import type { AgentEventBody, ToolKind } from '../agent-event.ts';
import type { PermissionDenial, ProviderOutcome } from '../run-result.ts';
import type { RunSpec } from '../run-spec.ts';
import { teamWorkerNotes } from '../team-environment.ts';
import { jsonSection, section, type StepExcerpt } from '../step-transcript.ts';
import { patternsForCommandsOutside } from './command-pattern.ts';
import {
  numberOrNull,
  objectList,
  objectOrEmpty,
  parseObject,
  stringOrNull,
  toSummary,
  truncate,
  type JsonObject,
} from './parsing.ts';
import type { Provider, ProviderCommand, ProviderOutputParser } from './provider.ts';

const TOOL_KINDS: Record<string, ToolKind> = {
  read_file: 'read',
  view_file: 'read',
  list_dir: 'read',
  read_resource: 'read',
  grep_search: 'search',
  find_by_name: 'search',
  run_command: 'command',
  command_status: 'command',
  send_command_input: 'command',
  write_file: 'edit',
  write_to_file: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  sed_file: 'edit',
  notebook_edit: 'edit',
  search_web: 'web',
  read_url_content: 'web',
  invoke_subagent: 'delegate',
  browser_subagent: 'delegate',
  finish: 'report',
};

/** 工具參數裡最能說明「正在對什麼動手」的欄位。agy 的參數名稱大小寫不一致，比對時不分大小寫。 */
const SUMMARY_FIELDS = ['commandline', 'path', 'targetfile', 'query', 'pattern', 'url'];

const ANY_WORD = '.*';
/**
 * git diff、log、show 都能用 --output=<檔案> 把結果寫到任何地方，放行這些指令等於放行寫檔。
 * 指令的樣式是逐詞比對，沒辦法寫「後面任何位置」，所以把旗標可能出現的位置逐一列出來。
 */
const GIT_OUTPUT_FLAG_PATTERNS = Array.from({ length: 8 }, (_, wordsBetween) =>
  ['git', ANY_WORD, ...Array<string>(wordsBetween).fill(ANY_WORD), '--output.*'].join(' '),
);

/** 拒絕訊息的開頭。規則明確拒絕、沒有人能核准而自動拒絕，都是這個開頭。 */
const PERMISSION_FAILURE = 'permission check failed';

/**
 * 額度用完的錯誤。執行檔裡找得到的說法有「You have exhausted your quota on this model」、
 * 「individual quota reached」與 API 的 RESOURCE_EXHAUSTED，都沒有附重置時間；還沒有實際碰到過。
 */
const QUOTA_FAILURE = /\bquota\b|RESOURCE_EXHAUSTED/i;

/**
 * Antigravity CLI 的無人值守模式。目前只接唯讀的執行（規劃、審核規劃、審查）。
 * 旗標、輸出格式與權限規則的行為都以 1.5.31 實測為準，欄位對不上的行一律略過。
 *
 * 和 Claude Code 最大的差別：需要核准而沒有人能核准的動作不只是被拒絕，整次執行會當場結束、
 * 不交回報。所以這裡不靠「沒放行就會被擋」，而是把放行範圍以外的指令逐條寫成拒絕規則，
 * agent 拿到的是一個錯誤，可以換個做法繼續把工作做完。
 */
export const agyProvider = {
  supports: ['read_only'],
  buildCommand,
  createOutputParser,
  readStep,
} satisfies Provider;

function buildCommand(spec: RunSpec): ProviderCommand {
  const args = [
    '--model',
    spec.model,
    '--effort',
    spec.effort,
    // 任務內容從標準輸入送，不放在參數列；這個模式要求輸入輸出都是 stream-json
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--json-schema',
    JSON.stringify(spec.report_schema),
    // 任務內容是別人寫的，裡面以斜線開頭的字不該被當成 CLI 的指令
    '--disable-slash-commands',
    // 只對這一次執行生效，不會寫回使用者自己的 settings.json
    '--settings',
    JSON.stringify(sessionSettings(spec)),
  ];
  if (spec.team?.resume) args.push('--conversation', spec.team.resume);
  const prompt = `${environmentNotes(spec)}${teamWorkerNotes(spec)}\n\n${spec.prompt}`;

  return { args, stdin: `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n` };
}

export function sessionSettings(spec: RunSpec): JsonObject {
  return {
    // 使用者平常存的模式可能是 auto 或 plan；這裡固定回到預設模式，能做什麼只看下面的規則
    agentMode: '',
    toolPermission: 'request-review',
    permissions: {
      allow: spec.allowed_commands.map((command) => `command(${command})`),
      // 拒絕優先於放行。列在這裡的動作會回給 agent 一個錯誤，執行不會因此結束
      deny: [
        'write_file(*)',
        'read_url(*)',
        'execute_url(*)',
        'mcp(*)',
        ...(spec.team ? ['invoke_subagent(*)', 'browser_subagent(*)'] : []),
        ...[...patternsForCommandsOutside(spec.allowed_commands), ...GIT_OUTPUT_FLAG_PATTERNS].map(
          (pattern) => `command(regex:${pattern})`,
        ),
      ],
    },
  };
}

/** 這個環境做得了什麼，先講清楚，agent 才不會試了被拒絕才知道。這是控制面說的，不是任務內容。 */
function environmentNotes(spec: RunSpec): string {
  const commands =
    spec.allowed_commands.length > 0
      ? `終端機指令只放行這些開頭：${spec.allowed_commands.join('、')}。一次只下一個指令，不要用管線、重導向、分號、&& 或 $( )。`
      : '這次不能執行任何終端機指令。';

  return [
    '【執行環境】以下是這次執行的環境限制，由控制面設定：',
    '- 讀檔、搜尋、列目錄都用內建的檔案工具，不要用 cat、ls、grep、find 這類指令。',
    `- ${commands}`,
    '- 其他指令、改檔案、上網讀網頁都會被拒絕。被拒絕就略過，或換成上面做得到的方式，不要重試。',
  ].join('\n');
}

function createOutputParser(): ProviderOutputParser {
  let sessionId: string | null = null;
  let resultLine: JsonObject | null = null;
  let modelResponses = 0;
  const textByStep = new Map<number, string>();
  const startedSteps = new Set<number>();
  const denials: PermissionDenial[] = [];

  return {
    parseLine(line) {
      const entry = parseObject(line);
      if (!entry) return [];

      switch (entry.event) {
        case 'init': {
          sessionId = stringOrNull(entry.conversation_id);
          if (!sessionId) return [];
          const model = stringOrNull(objectOrEmpty(entry.init).model) ?? '';
          return [{ type: 'session_started', session_id: sessionId, model }];
        }
        case 'step_update':
          return stepEvents(objectOrEmpty(entry.step_update));
        case 'result':
          resultLine = objectOrEmpty(entry.result);
          return [];
        default:
          return [];
      }
    },

    outcome: () => toOutcome(sessionId, resultLine, modelResponses, denials),
  };

  function stepEvents(step: JsonObject): AgentEventBody[] {
    const index = numberOrNull(step.step_index);
    if (index === null) return [];
    const isOver = step.state === 'DONE' || step.state === 'ERROR';

    switch (step.step_type) {
      case 'agent_response': {
        const text = (textByStep.get(index) ?? '') + (stringOrNull(step.text_delta) ?? '');
        textByStep.set(index, text);
        if (!isOver) return [];

        textByStep.delete(index);
        modelResponses += 1;
        const message = text.trim();
        // 最後交出的結構化回報也會以文字出現一次，它會在 result 行再來，不當成 agent 說的話
        return message && !parseObject(message) ? [{ type: 'message', text: message }] : [];
      }
      case 'tool':
        return toolEvents(index, step, isOver);
      case 'finish':
        return isOver ? reportEvents(index) : [];
      default:
        return [];
    }
  }

  function toolEvents(index: number, step: JsonObject, isOver: boolean): AgentEventBody[] {
    const info = objectOrEmpty(step.tool_info);
    const tool = stringOrNull(step.tool_name) ?? stringOrNull(info.name);
    if (!tool) return [];

    const toolUseId = stepId(index);
    const summary = summarizeParameters(info.parameters);
    const events: AgentEventBody[] = [];

    if (!startedSteps.has(index)) {
      startedSteps.add(index);
      events.push({
        type: 'tool_started',
        tool_use_id: toolUseId,
        tool,
        kind: kindOf(tool),
        summary,
      });
    }
    if (isOver) {
      const failed = step.state === 'ERROR';
      if (failed && isPermissionFailure(info.error)) denials.push({ tool, summary });
      events.push({ type: 'tool_finished', tool_use_id: toolUseId, ok: !failed });
    }
    return events;
  }
}

function readStep(line: string, toolUseId: string): StepExcerpt {
  const step = objectOrEmpty(parseObject(line)?.step_update);
  const index = numberOrNull(step.step_index);
  if (step.step_type !== 'tool' || index === null || stepId(index) !== toolUseId) return {};

  const { parameters, output, error } = objectOrEmpty(step.tool_info);
  const command = stringOrNull(objectOrEmpty(parameters).CommandLine);
  const failure = stringOrNull(objectOrEmpty(error).message);
  const result = failure
    ? section('error', failure)
    : typeof output === 'string'
      ? section('output', output)
      : null;

  return {
    input: [command ? section('command', command) : jsonSection('parameters', parameters ?? {})],
    ...(result && { output: [result] }),
  };
}

function reportEvents(index: number): AgentEventBody[] {
  const toolUseId = stepId(index);
  return [
    { type: 'tool_started', tool_use_id: toolUseId, tool: 'finish', kind: 'report', summary: '' },
    { type: 'tool_finished', tool_use_id: toolUseId, ok: true },
  ];
}

function toOutcome(
  sessionId: string | null,
  result: JsonObject | null,
  modelResponses: number,
  denials: PermissionDenial[],
): ProviderOutcome {
  if (!result) {
    return {
      session_id: sessionId,
      report: null,
      provider_error: null,
      quota_exhausted: null,
      permission_denials: denials,
      usage: null,
    };
  }

  const report = result.structured_output ?? null;
  const usage = objectOrEmpty(result.usage);
  const seconds = numberOrNull(result.duration_seconds);

  return {
    session_id: sessionId ?? stringOrNull(result.conversation_id),
    report,
    provider_error: describeFailure(result, report, denials),
    quota_exhausted: isOutOfQuota(result) ? { resets_at: null } : null,
    permission_denials: denials,
    usage: {
      // agy 不回報金額，額度是訂閱制的
      cost_usd: null,
      turns: modelResponses > 0 ? modelResponses : null,
      duration_ms: seconds === null ? null : Math.round(seconds * 1000),
      // 讀快取的量另外列，不算進 input_tokens，加回來才是實際送進模型的量
      input_tokens: sumOrNull(usage.input_tokens, usage.cache_read_tokens),
      output_tokens: sumOrNull(usage.output_tokens, usage.thinking_tokens),
    },
  };
}

function describeFailure(
  result: JsonObject,
  report: unknown,
  denials: PermissionDenial[],
): string | null {
  if (result.status !== 'SUCCESS') {
    const status = stringOrNull(result.status) ?? 'ERROR';
    // 模型不存在時錯誤訊息後面會接一長串可用的模型，只留第一行
    const [reason = ''] = (stringOrNull(result.error) ?? '沒有錯誤訊息').split('\n');
    return truncate(`${status}：${reason}`, 500);
  }

  // 正常結束、沒有回報、又有動作因為沒人能核准而被擋下：這是 agy 自己中途收掉的
  const stoppedOnApproval = report === null && objectList(result.denied_actions).length > 0;
  if (!stoppedOnApproval) return null;

  const last = denials.at(-1);
  const blocked = last ? `${last.tool} ${last.summary}`.trim() : '不明的動作';
  return truncate(`agy 碰到需要核准的動作就結束了，沒有交出回報。被擋下的是：${blocked}`, 500);
}

function isOutOfQuota({ status, error }: JsonObject): boolean {
  return status !== 'SUCCESS' && QUOTA_FAILURE.test(stringOrNull(error) ?? '');
}

function isPermissionFailure(error: unknown): boolean {
  return (stringOrNull(objectOrEmpty(error).message) ?? '').startsWith(PERMISSION_FAILURE);
}

function kindOf(tool: string): ToolKind {
  return TOOL_KINDS[tool] ?? (tool.startsWith('browser_') ? 'web' : 'other');
}

function summarizeParameters(parameters: unknown): string {
  const byLowerName = new Map(
    Object.entries(objectOrEmpty(parameters)).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const value = SUMMARY_FIELDS.map((field) => byLowerName.get(field)).find(
    (candidate) => typeof candidate === 'string' && candidate.trim() !== '',
  );
  return typeof value === 'string' ? toSummary(value) : '';
}

/** agy 的工具呼叫沒有自己的 id，同一次執行裡步驟編號不會重複，拿它當 id。 */
function stepId(index: number): string {
  return `step-${index}`;
}

function sumOrNull(...parts: unknown[]): number | null {
  const numbers = parts.filter((part) => typeof part === 'number');
  return numbers.length > 0 ? numbers.reduce((sum, part) => sum + part, 0) : null;
}
