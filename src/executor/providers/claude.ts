import { isAbsolute, relative } from 'node:path';

import type { AgentEventBody, QuotaWindow, ToolKind } from '../agent-event.ts';
import type { PermissionDenial, ProviderOutcome } from '../run-result.ts';
import type { Access, RunSpec, ToolServer } from '../run-spec.ts';
import { teamWorkerNotes } from '../team-environment.ts';
import { jsonSection, section, type StepExcerpt, type StepSection } from '../step-transcript.ts';
import {
  numberOrNull,
  objectList,
  objectOrEmpty,
  parseObject,
  stringOrNull,
  timeOrNull,
  toSummary,
  truncate,
  type JsonObject,
} from './parsing.ts';
import type { Provider, ProviderCommand, ProviderOutputParser } from './provider.ts';

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return !path.startsWith('..') && !isAbsolute(path);
}

/** 和工作目錄重疊的不另外開放，否則擋編輯的規則會連工作目錄一起擋掉。 */
export function readableDirs({ team, cwd }: RunSpec): string[] {
  return (team?.readableDirs ?? []).filter((dir) => !contains(cwd, dir) && !contains(dir, cwd));
}

/** --add-dir 會連編輯一起開放，所以只給讀的資料夾要另外擋掉編輯。開頭的 // 是絕對路徑的寫法。 */
export function denyEdits(directories: string[]): string[] {
  return directories.map((directory) => `Edit(/${directory}/**)`);
}

export function addDirectories(directories: string[]): string[] {
  return directories.flatMap((directory) => ['--add-dir', directory]);
}

const TOOL_KINDS: Record<string, ToolKind> = {
  Read: 'read',
  Edit: 'edit',
  Write: 'edit',
  NotebookEdit: 'edit',
  Bash: 'command',
  Grep: 'search',
  Glob: 'search',
  ToolSearch: 'search',
  WebSearch: 'web',
  WebFetch: 'web',
  Task: 'delegate',
  Agent: 'delegate',
  StructuredOutput: 'report',
};

/**
 * 能改檔案的執行自動接受編輯；唯讀的執行每個動作都要核准，而沒有人能核准，
 * 所以只剩 CLI 本身認為安全的唯讀動作與明確放行的指令做得了。
 */
const PERMISSION_MODES: Record<Access, string> = { write: 'acceptEdits', read_only: 'manual' };

/** 使用者自己設定的 MCP 伺服器沒有載入，會出現的只有控制面給的工具，都是替 agent 跑東西的。 */
const MCP_PREFIX = 'mcp__';

/** 唯讀的執行連工具都不給，agent 一開始就知道自己不能改檔案，不會試了才被拒絕。 */
const EDITING_TOOLS = Object.keys(TOOL_KINDS).filter((tool) => TOOL_KINDS[tool] === 'edit');

/**
 * git diff、log、show 都能用 --output=<檔案> 把結果寫到任何地方，放行這些指令等於放行寫檔。
 * 拒絕優先於放行，所以唯讀時這個旗標不管接在哪個 git 指令後面都擋掉。
 */
const GIT_OUTPUT_FLAG = 'Bash(git * --output*)';

/**
 * 會把內容發布到 claude.ai 的工具。任務的內容要不要放到這台機器外面由人決定，
 * 無人值守的 agent 一律不給，連私人連結也不行。
 */
const PUBLISHING_TOOLS = ['Artifact', 'ArtifactData', 'ArtifactComments', 'DesignSync'];

/** 工具輸入裡最能說明「正在對什麼動手」的欄位，依序取第一個有值的。 */
const SUMMARY_FIELDS = [
  'file_path',
  'notebook_path',
  'command',
  'pattern',
  'query',
  'url',
  'description',
  'skill',
];

/** 訂閱額度用完。一時太多請求也是 HTTP 429，那種 CLI 自己會重試，所以不能只看狀態碼。 */
const USAGE_LIMIT_REACHED = 'usage_limit_reached';

/**
 * Claude Code 的非互動模式（claude --print）。
 * 輸出格式以 2.1.347 的實際輸出為準，欄位對不上的行一律略過，不讓整次執行失敗。
 */
export const claudeProvider = {
  supports: ['write', 'read_only'],
  buildCommand,
  createOutputParser,
  readStep,
} satisfies Provider;

function buildCommand(spec: RunSpec): ProviderCommand {
  const args = [
    '--print',
    '--model',
    spec.model,
    '--effort',
    spec.effort,
    '--output-format',
    'stream-json',
    // stream-json 必須搭配 --verbose，否則 CLI 拒絕執行
    '--verbose',
    '--json-schema',
    JSON.stringify(spec.report_schema),
    '--permission-mode',
    PERMISSION_MODES[spec.access],
    // 沒有人能回答核准提示：需要核准的動作直接拒絕並記錄，不會卡住等人
    '--permission-prompts',
    'none',
    ...addDirectories(readableDirs(spec)),
    // 不載入使用者平常設定的 MCP 伺服器，避免啟動時間與額外權限
    '--strict-mcp-config',
  ];
  const readOnlyLimits = spec.access === 'read_only' ? [...EDITING_TOOLS, GIT_OUTPUT_FLAG] : [];
  args.push(
    '--disallowedTools',
    ...PUBLISHING_TOOLS,
    ...readOnlyLimits,
    ...denyEdits(readableDirs(spec)),
    ...(spec.team ? ['Agent', 'Task', 'Skill'] : []),
  );
  if (spec.team) args.push('--disable-slash-commands');
  if (spec.team?.resume) args.push('--resume', spec.team.resume);
  if (spec.max_budget_usd !== null) args.push('--max-budget-usd', String(spec.max_budget_usd));
  if (spec.tool_server) args.push('--mcp-config', mcpConfig(spec.tool_server));

  const allowedTools = [
    ...spec.allowed_commands.map((command) => `Bash(${command}:*)`),
    ...(spec.tool_server ? toolNames(spec.tool_server) : []),
  ];
  if (allowedTools.length > 0) args.push('--allowedTools', ...allowedTools);

  return { args, stdin: `${environmentNotes(spec)}${teamWorkerNotes(spec)}\n\n${spec.prompt}` };
}

function mcpConfig({ name, argv, call_timeout_seconds }: ToolServer): string {
  const [command, ...args] = argv;
  const server = { type: 'stdio', command, args, timeout: call_timeout_seconds * 1000 };
  return JSON.stringify({ mcpServers: { [name]: server } });
}

function toolNames({ name, tools }: ToolServer): string[] {
  return tools.map((tool) => `${MCP_PREFIX}${name}__${tool}`);
}

/** 這個環境做得了什麼，先講清楚，agent 才不會試了被拒絕才知道。這是控制面說的，不是任務內容。 */
function environmentNotes({ allowed_commands }: RunSpec): string {
  const commands =
    allowed_commands.length > 0
      ? `只另外放行這些開頭：${allowed_commands.join('、')}。照著這個開頭下指令，換成做同一件事的別種寫法（例如 npx，或直接叫 node_modules 裡的執行檔）會被拒絕`
      : '其他指令一律會被拒絕';

  return [
    '【執行環境】以下是這次執行的環境限制，由控制面設定：',
    `- 終端機指令除了只讀不寫的（ls、cat、git status 這類），${commands}。`,
    '- 好幾個指令串在一起時，只要有一段沒放行，整條都會被拒絕。',
    '- 被拒絕的動作沒有人能核准，換成上面做得到的方式，不要重試同一個指令。',
  ].join('\n');
}

function createOutputParser(): ProviderOutputParser {
  let sessionId: string | null = null;
  let resultLine: JsonObject | null = null;
  let quotaResetsAt: string | null = null;

  return {
    parseLine(line) {
      const entry = parseObject(line);
      if (!entry) return [];

      switch (entry.type) {
        case 'system': {
          if (entry.subtype !== 'init') return [];
          sessionId = stringOrNull(entry.session_id);
          if (!sessionId) return [];
          return [
            {
              type: 'session_started',
              session_id: sessionId,
              model: stringOrNull(entry.model) ?? '',
            },
          ];
        }
        case 'assistant':
          return contentBlocks(entry).flatMap(assistantBlockEvents);
        case 'user':
          return contentBlocks(entry).flatMap(toolResultEvents);
        case 'rate_limit_event': {
          const info = objectOrEmpty(entry.rate_limit_info);
          if (info.status === 'rejected') quotaResetsAt = timeOrNull(info.resetsAt);
          return quotaEvents(info);
        }
        case 'result':
          resultLine = entry;
          return [];
        default:
          return [];
      }
    },

    outcome: () => toOutcome(sessionId, resultLine, quotaResetsAt),
  };
}

function assistantBlockEvents(block: JsonObject): AgentEventBody[] {
  switch (block.type) {
    case 'thinking':
      return [{ type: 'thinking' }];
    case 'text': {
      const text = stringOrNull(block.text)?.trim();
      return text ? [{ type: 'message', text }] : [];
    }
    case 'tool_use': {
      const toolUseId = stringOrNull(block.id);
      const tool = stringOrNull(block.name);
      if (!toolUseId || !tool) return [];

      const kind = TOOL_KINDS[tool] ?? (tool.startsWith(MCP_PREFIX) ? 'command' : 'other');
      return [
        {
          type: 'tool_started',
          tool_use_id: toolUseId,
          tool,
          kind,
          summary: kind === 'report' ? '' : summarizeInput(block.input),
        },
      ];
    }
    default:
      return [];
  }
}

function toolResultEvents(block: JsonObject): AgentEventBody[] {
  const toolUseId = stringOrNull(block.tool_use_id);
  if (block.type !== 'tool_result' || !toolUseId) return [];

  return [{ type: 'tool_finished', tool_use_id: toolUseId, ok: block.is_error !== true }];
}

function readStep(line: string, toolUseId: string): StepExcerpt {
  const blocks = contentBlocks(parseObject(line) ?? {});

  const use = blocks.find(({ type, id }) => type === 'tool_use' && id === toolUseId);
  if (use) return { input: inputSections(use.name, objectOrEmpty(use.input)) };

  const result = blocks.find(
    ({ type, tool_use_id }) => type === 'tool_result' && tool_use_id === toolUseId,
  );
  if (!result) return {};
  return {
    output: [section(result.is_error === true ? 'error' : 'output', resultText(result.content))],
  };
}

function inputSections(tool: unknown, input: JsonObject): StepSection[] {
  const path = stringOrNull(input.file_path);
  const text = (field: string) => stringOrNull(input[field]) ?? '';

  switch (tool) {
    case 'Bash':
      return [section('command', text('command'))];
    case 'Write':
      return [section('added', text('content'), path)];
    case 'Edit':
      return [
        section('removed', text('old_string'), path),
        section('added', text('new_string'), path),
      ];
    default:
      return [jsonSection(TOOL_KINDS[String(tool)] === 'report' ? 'report' : 'parameters', input)];
  }
}

/** 工具的結果可能是一段文字，也可能是好幾塊；圖片那種塊沒有文字可以顯示。 */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  return objectList(content)
    .map((block) => stringOrNull(block.text) ?? `［${stringOrNull(block.type) ?? '其他內容'}］`)
    .join('\n');
}

function quotaEvents(info: JsonObject): AgentEventBody[] {
  const windows = Object.entries(objectOrEmpty(info.unifiedWindows)).flatMap(
    ([window, value]): QuotaWindow[] => {
      const { utilization, resetsAt } = objectOrEmpty(value);
      const resetTime = timeOrNull(resetsAt);
      if (typeof utilization !== 'number' || !resetTime) return [];
      return [{ window, utilization, resets_at: resetTime }];
    },
  );

  return windows.length > 0 ? [{ type: 'quota', windows }] : [];
}

function toOutcome(
  sessionId: string | null,
  result: JsonObject | null,
  quotaResetsAt: string | null,
): ProviderOutcome {
  if (!result) {
    return {
      session_id: sessionId,
      report: null,
      provider_error: null,
      quota_exhausted: null,
      permission_denials: [],
      usage: null,
    };
  }

  return {
    session_id: sessionId ?? stringOrNull(result.session_id),
    report: result.structured_output ?? null,
    // 模型不存在時 subtype 仍是 success，所以只能看 is_error
    provider_error: result.is_error === true ? describeError(result) : null,
    quota_exhausted:
      result.is_error === true && result.api_error === USAGE_LIMIT_REACHED
        ? { resets_at: quotaResetsAt }
        : null,
    permission_denials: objectList(result.permission_denials).map(toPermissionDenial),
    usage: {
      cost_usd: numberOrNull(result.total_cost_usd),
      turns: numberOrNull(result.num_turns),
      duration_ms: numberOrNull(result.duration_ms),
      input_tokens: totalInputTokens(objectOrEmpty(result.usage)),
      output_tokens: numberOrNull(objectOrEmpty(result.usage).output_tokens),
    },
  };
}

function describeError(result: JsonObject): string {
  const category = stringOrNull(result.terminal_reason) ?? stringOrNull(result.subtype) ?? 'error';
  const reportedErrors = Array.isArray(result.errors)
    ? result.errors.filter((error) => typeof error === 'string')
    : [];
  const message = reportedErrors.join('；') || stringOrNull(result.result) || '沒有錯誤訊息';
  const httpStatus =
    typeof result.api_error_status === 'number' ? `（HTTP ${result.api_error_status}）` : '';

  return truncate(`${category}：${message}${httpStatus}`, 500);
}

function toPermissionDenial(denial: JsonObject): PermissionDenial {
  return {
    tool: stringOrNull(denial.tool_name) ?? 'unknown',
    summary: summarizeInput(denial.tool_input),
  };
}

/** 快取讀寫也算進輸入量，否則長對話只會顯示個位數的 token。 */
function totalInputTokens(usage: JsonObject): number | null {
  const parts = [
    usage.input_tokens,
    usage.cache_creation_input_tokens,
    usage.cache_read_input_tokens,
  ].filter((part) => typeof part === 'number');

  return parts.length > 0 ? parts.reduce((sum, part) => sum + part, 0) : null;
}

function summarizeInput(input: unknown): string {
  const fields = objectOrEmpty(input);
  const value = SUMMARY_FIELDS.map((field) => fields[field]).find(
    (candidate) => typeof candidate === 'string' && candidate.trim() !== '',
  );
  return typeof value === 'string' ? toSummary(value) : '';
}

function contentBlocks(entry: JsonObject): JsonObject[] {
  return objectList(objectOrEmpty(entry.message).content);
}
