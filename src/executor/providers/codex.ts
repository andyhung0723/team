import type { AgentEventBody, ToolKind } from '../agent-event.ts';
import type { ProviderOutcome } from '../run-result.ts';
import type { Access, RunSpec, ToolServer } from '../run-spec.ts';
import { teamWorkerNotes } from '../team-environment.ts';
import { jsonSection, section, type StepExcerpt } from '../step-transcript.ts';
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
import type { Provider, ProviderCommand, ProviderOutputParser, RunFiles } from './provider.ts';

const SANDBOX_MODES: Record<Access, string> = { write: 'workspace-write', read_only: 'read-only' };

const WRITABLE_AREAS: Record<Access, string> = {
  write: '只能寫目前的工作目錄與系統的暫存目錄，其他地方寫不進去',
  read_only: '不能寫任何檔案',
};

/**
 * 預設開著、但無人值守時不該有的能力：
 * - 子代理：它下的指令不會出現在這次執行的事件裡，事後看不出做過什麼。
 * - 操作電腦、瀏覽器、外部應用：都碰得到工作目錄以外的東西，瀏覽器還等於繞過沙盒連網。
 *
 * 產生圖片只有畫圖的角色（spec 的 can_draw）才開。
 */
const DISABLED_FEATURES = [
  'multi_agent',
  'computer_use',
  'browser_use',
  'browser_use_external',
  'in_app_browser',
  'apps',
];

/** Codex 讀檔與搜尋也是下指令，照指令的第一個詞分類，工作台才看得出它在讀還是在跑東西。 */
const COMMAND_KINDS: Record<string, ToolKind> = {
  cat: 'read',
  head: 'read',
  tail: 'read',
  sed: 'read',
  nl: 'read',
  wc: 'read',
  ls: 'read',
  tree: 'read',
  stat: 'read',
  rg: 'search',
  grep: 'search',
  find: 'search',
  fd: 'search',
};

/** 模型內建的工具。事件裡只有名稱，看不到它在看哪張圖、畫什麼。 */
const BUILT_IN_TOOL_KINDS: Record<string, ToolKind> = {
  view_image: 'read',
  image_generation: 'draw',
};

/** 指令在事件裡是包在 shell 裡的樣子，例如 /bin/zsh -lc 'node --test'。 */
const SHELL_WRAPPER = /^\S*(?:zsh|bash|sh) -l?c (['"])([\s\S]*)\1$/;

/**
 * 額度用完時 CLI 只給一句話，沒有代碼。說法照 0.178.0 的原始碼（protocol/src/error.rs），還沒有實際碰到過：
 * 「You’ve hit your usage limit. … try again at 3:05 PM.」，不是當天的會帶日期（Dec 18th, 2026 3:05 PM）。
 */
const USAGE_LIMIT = /hit your usage limit/i;
const RETRY_AT =
  /try again at (?:([A-Z][a-z]{2} \d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}:\d{2} [AP]M)/i;

/**
 * Codex CLI 的非互動模式（codex exec）。旗標與輸出格式以 0.177.3 實測為準，欄位對不上的行一律略過。
 *
 * 和另外兩家最大的差別：能做什麼不是逐條放行指令，而是作業系統層的沙盒。
 * 任何指令都能跑，但寫不出工作目錄（唯讀時完全不能寫）、連不上網、動不了 git 的狀態；
 * spec 的 allowed_commands 在這裡沒有作用。沒有人能核准的動作直接失敗，不會卡住等人。
 */
export const codexProvider = {
  supports: ['write', 'read_only'],
  canDraw: true,
  buildCommand,
  createOutputParser,
  readStep,
} satisfies Provider;

function buildCommand(spec: RunSpec, files: RunFiles): ProviderCommand {
  const disabled = spec.can_draw ? DISABLED_FEATURES : [...DISABLED_FEATURES, 'image_generation'];
  const args = [
    'exec',
    ...(spec.team ? ['--no-subagents', '--disable', 'multi_agent_v2'] : []),
    '--json',
    // 使用者自己的設定可能開著自動核准、結束時的通知與另一組預設模型，無人值守時都不沿用
    '--ignore-user-config',
    // 使用者平常按「永遠允許」累積下來的規則會讓指令跳過沙盒執行（例如放行 curl 就等於能連網）
    '--ignore-rules',
    // 在哪個目錄跑由控制面決定，不需要 CLI 再確認一次那是不是 git repo
    '--skip-git-repo-check',
    ...disabled.flatMap((feature) => ['--disable', feature]),
    '--model',
    spec.model,
    '--config',
    `model_reasoning_effort="${spec.effort}"`,
    // 需要核准的動作不問人，直接失敗；沙盒照樣生效
    '--config',
    'approval_policy="never"',
    '--sandbox',
    SANDBOX_MODES[spec.access],
    ...(spec.tool_server ? toolServerArgs(spec.tool_server) : []),
    '--output-schema',
    files.reportSchemaPath,
    // 任務內容從標準輸入讀
    '-',
  ];

  return { args, stdin: `${environmentNotes(spec)}${teamWorkerNotes(spec)}\n\n${spec.prompt}` };
}

/** 設定值是 TOML；字串與字串陣列用 JSON 寫出來剛好也是合法的 TOML。 */
function toolServerArgs({ name, argv, call_timeout_seconds }: ToolServer): string[] {
  const [command, ...args] = argv;
  const settings = { command, args, tool_timeout_sec: call_timeout_seconds };
  return Object.entries(settings).flatMap(([key, value]) => [
    '--config',
    `mcp_servers.${name}.${key}=${JSON.stringify(value)}`,
  ]);
}

/** 這個環境做得了什麼，先講清楚，agent 才不會試了失敗才知道。這是控制面說的，不是任務內容。 */
function environmentNotes(spec: RunSpec): string {
  return [
    '【執行環境】以下是這次執行的環境限制，由控制面設定：',
    `- 指令在沙盒裡執行：${WRITABLE_AREAS[spec.access]}，也連不上網路。`,
    '- git 的狀態改不了：git add、commit、stash、checkout 都會失敗；git diff、log、show、status 可以用。',
    '- 被沙盒擋下的動作沒有人能核准。被擋就略過，或換成上面做得到的方式，不要重試，也不要要求提高權限。',
    // 交辦出去的指令不會出現在輸出裡，控制面與使用者都看不到；使用者自己的全域規則可能要求交辦，這裡明講這一趟不適用
    '- 這次執行不交辦給其他 agent（不要用 spawn_agent），即使你的其他規則要求把工作分派出去：每一個指令都由你自己執行，過程才看得到。',
  ].join('\n');
}

function createOutputParser(): ProviderOutputParser {
  let sessionId: string | null = null;
  let report: JsonObject | null = null;
  let usage: JsonObject | null = null;
  let turns = 0;
  let turnFailure: string | null = null;
  let lastError: string | null = null;
  const startedItems = new Set<string>();

  return {
    parseLine(line) {
      const entry = parseObject(line);
      if (!entry) return [];

      switch (entry.type) {
        case 'thread.started':
          sessionId = stringOrNull(entry.thread_id);
          return sessionId ? [{ type: 'session_started', session_id: sessionId, model: '' }] : [];
        case 'item.started':
          return itemEvents(objectOrEmpty(entry.item), false);
        case 'item.completed':
          return itemEvents(objectOrEmpty(entry.item), true);
        case 'turn.completed':
          turns += 1;
          usage = objectOrEmpty(entry.usage);
          return [];
        case 'turn.failed':
          turnFailure = stringOrNull(objectOrEmpty(entry.error).message) ?? '沒有錯誤訊息';
          return [];
        case 'error':
          // 連線中斷後重試也會發這種事件，之後可能照常做完，所以只先記著
          lastError = stringOrNull(entry.message) ?? lastError;
          return [];
        default:
          return [];
      }
    },

    outcome: () => {
      const failure = turnFailure ?? (turns === 0 && !report ? lastError : null);
      return {
        session_id: sessionId,
        report,
        provider_error: failure && truncate(failure, 500),
        quota_exhausted:
          failure && USAGE_LIMIT.test(failure) ? { resets_at: resetTimeIn(failure) } : null,
        // 被沙盒擋下的指令不會出現在事件裡（實測），所以列不出來
        permission_denials: [],
        usage: usage ? toUsage(usage, turns) : null,
      };
    },
  };

  function itemEvents(item: JsonObject, isOver: boolean): AgentEventBody[] {
    const id = stringOrNull(item.id);
    if (!id) return [];

    switch (item.type) {
      case 'agent_message':
        return isOver ? messageEvents(id, item) : [];
      case 'reasoning':
        return isOver ? [{ type: 'thinking' }] : [];
      case 'command_execution': {
        const command = unwrapShell(stringOrNull(item.command) ?? '');
        const tool = { tool: 'shell', kind: commandKind(command), summary: toSummary(command) };
        return toolEvents(id, tool, isOver, item.exit_code === 0);
      }
      case 'file_change': {
        const tool = { tool: 'apply_patch', kind: 'edit', summary: changedPaths(item) } as const;
        return toolEvents(id, tool, isOver, item.status === 'completed');
      }
      case 'web_search': {
        const tool = { tool: 'web_search', kind: 'web', summary: summaryOf(item.query) } as const;
        return toolEvents(id, tool, isOver, true);
      }
      case 'collab_tool_call': {
        const name = stringOrNull(item.tool) ?? 'agent';
        const tool = { tool: name, kind: 'delegate', summary: '' } as const;
        return toolEvents(id, tool, isOver, item.status === 'completed');
      }
      case 'tool_call': {
        // 沒列在表裡的是 exec：包在 command_execution 外面的那一層，裡面的指令各有自己的事件
        const name = stringOrNull(item.tool) ?? '';
        const kind = BUILT_IN_TOOL_KINDS[name];
        return kind ? toolEvents(id, { tool: name, kind, summary: '' }, isOver, true) : [];
      }
      case 'mcp_tool_call': {
        const name = [item.server, item.tool].filter((part) => typeof part === 'string').join('.');
        // 使用者自己設定的 MCP 伺服器沒有載入，會出現的只有控制面給的工具，都是替 agent 跑東西的
        const tool = { tool: name || 'mcp', kind: 'command', summary: '' } as const;
        return toolEvents(id, tool, isOver, item.status === 'completed');
      }
      default:
        return [];
    }
  }

  /** 最後交出的結構化回報是一則內容為 JSON 的訊息；其餘訊息是 agent 邊做邊說的話。 */
  function messageEvents(id: string, item: JsonObject): AgentEventBody[] {
    const text = stringOrNull(item.text)?.trim();
    if (!text) return [];

    const structured = item.phase === 'commentary' ? null : parseObject(text);
    if (!structured) return [{ type: 'message', text }];

    report = structured;
    return [
      { type: 'tool_started', tool_use_id: id, tool: 'final_answer', kind: 'report', summary: '' },
      { type: 'tool_finished', tool_use_id: id, ok: true },
    ];
  }

  /** 有的動作只會來一筆「完成」，沒有「開始」；兩種情況都補成一對事件。 */
  function toolEvents(
    id: string,
    tool: { tool: string; kind: ToolKind; summary: string },
    isOver: boolean,
    ok: boolean,
  ): AgentEventBody[] {
    const events: AgentEventBody[] = [];
    if (!startedItems.has(id)) {
      startedItems.add(id);
      events.push({ type: 'tool_started', tool_use_id: id, ...tool });
    }
    if (isOver) events.push({ type: 'tool_finished', tool_use_id: id, ok });
    return events;
  }
}

const CHANGE_LABELS: Record<string, string> = { add: '新增', update: '修改', delete: '刪除' };

function readStep(line: string, toolUseId: string): StepExcerpt {
  const entry = parseObject(line);
  const { id, type, status, ...rest } = objectOrEmpty(entry?.item);
  if (id !== toolUseId) return {};

  const isOver = entry?.type === 'item.completed';
  switch (type) {
    case 'command_execution':
      return {
        input: [section('command', unwrapShell(stringOrNull(rest.command) ?? ''))],
        ...(isOver && { output: [commandResult(rest)] }),
      };
    case 'file_change':
      return { input: [section('files', describeChanges(rest.changes))] };
    case 'agent_message':
      return {};
    default:
      return { input: [jsonSection('parameters', rest)] };
  }
}

function commandResult({ aggregated_output, exit_code }: JsonObject) {
  const output = stringOrNull(aggregated_output) ?? '';
  return exit_code === 0
    ? section('output', output)
    : section('error', `Exit code ${exit_code ?? '未知'}\n${output}`);
}

/** Codex 只報動了哪些檔案，不報改了什麼內容。 */
function describeChanges(changes: unknown): string {
  return objectList(changes)
    .map(({ kind, path }) => `${CHANGE_LABELS[String(kind)] ?? kind} ${path}`)
    .join('\n');
}

/** 訊息寫的是這台機器的當地時間。讀不出時間（「try again later」）是 null。 */
function resetTimeIn(message: string): string | null {
  const [, day, year, time] = RETRY_AT.exec(message) ?? [];
  if (!time) return null;

  const resetsAt = new Date(`${day ? `${day}, ${year}` : new Date().toDateString()} ${time}`);
  return Number.isNaN(resetsAt.getTime()) ? null : resetsAt.toISOString();
}

function toUsage(usage: JsonObject, turns: number): ProviderOutcome['usage'] {
  return {
    // Codex 用的是訂閱額度，不回報金額
    cost_usd: null,
    turns,
    duration_ms: null,
    // 讀快取與推理的量已經分別算在這兩個數字裡，不用另外加
    input_tokens: numberOrNull(usage.input_tokens),
    output_tokens: numberOrNull(usage.output_tokens),
  };
}

function unwrapShell(command: string): string {
  const [, quote, inner] = SHELL_WRAPPER.exec(command) ?? [];
  if (inner === undefined) return command;

  return quote === "'" ? inner.replaceAll(`'\\''`, "'") : inner.replaceAll(/\\(["\\$`])/g, '$1');
}

function commandKind(command: string): ToolKind {
  const [firstWord = ''] = command.trim().split(/\s+/);
  return COMMAND_KINDS[firstWord.split('/').at(-1) ?? ''] ?? 'command';
}

function changedPaths(item: JsonObject): string {
  const paths = objectList(item.changes).flatMap((change) => stringOrNull(change.path) ?? []);
  return toSummary(paths.join('、'));
}

function summaryOf(value: unknown): string {
  return toSummary(stringOrNull(value) ?? '');
}
