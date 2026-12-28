import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AgentEventBody } from '../src/executor/agent-event.ts';
import { claudeProvider } from '../src/executor/providers/claude.ts';
import { acceptanceReportJsonSchema } from '../src/executor/run-report.ts';
import type { ProviderOutcome } from '../src/executor/run-result.ts';
import type { RunSpec } from '../src/executor/run-spec.ts';
import { fixtureLines } from './executor-support.ts';

const spec: RunSpec = {
  run_id: 'run-20261215-140000-abcd',
  provider: 'claude',
  executable: '/usr/local/bin/claude',
  model: 'claude-opus-5-6',
  effort: 'medium',
  cwd: '/work',
  access: 'write',
  prompt: '--這段任務內容以連字號開頭，不能被當成旗標',
  report_schema: acceptanceReportJsonSchema,
  allowed_commands: [],
  timeout_seconds: 600,
  max_budget_usd: null,
  tool_server: null,
  can_draw: false,
  path: '/usr/bin',
};

function parseFixture(name: string): { events: AgentEventBody[]; outcome: ProviderOutcome } {
  const parser = claudeProvider.createOutputParser();
  const events = fixtureLines(name).flatMap((line) => parser.parseLine(line));
  return { events, outcome: parser.outcome() };
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

test('指令：任務內容走標準輸入，不出現在參數列', () => {
  const { args, stdin } = claudeProvider.buildCommand(spec);

  assert.ok(stdin.endsWith(`\n\n${spec.prompt}`));
  assert.ok(!args.some((arg) => arg.includes(spec.prompt)));
});

test('指令：任務內容前面先講清楚這次放行哪些指令，agent 不用試了才知道', () => {
  const allowed = claudeProvider.buildCommand({ ...spec, allowed_commands: ['pnpm test'] }).stdin;
  const none = claudeProvider.buildCommand({ ...spec, allowed_commands: [] }).stdin;

  assert.match(allowed, /^【執行環境】/);
  assert.match(allowed, /只另外放行這些開頭：pnpm test。/);
  assert.match(none, /其他指令一律會被拒絕。/);
});

test('指令：無人值守所需的旗標都在，模型與強度照 spec', () => {
  const { args } = claudeProvider.buildCommand(spec);

  assert.ok(args.includes('--print'));
  assert.ok(args.includes('--verbose'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(valueAfter(args, '--model'), 'claude-opus-5-6');
  assert.equal(valueAfter(args, '--effort'), 'medium');
  assert.equal(valueAfter(args, '--output-format'), 'stream-json');
  assert.equal(valueAfter(args, '--permission-mode'), 'acceptEdits');
  assert.equal(valueAfter(args, '--permission-prompts'), 'none');
  assert.deepEqual(JSON.parse(valueAfter(args, '--json-schema') ?? ''), acceptanceReportJsonSchema);
});

/** 會把內容送到 claude.ai 的工具，無人值守時誰都不給。 */
const PUBLISHING_TOOLS = ['Artifact', 'ArtifactData', 'ArtifactComments', 'DesignSync'];

test('指令：能改檔案的執行只擋掉會把內容發佈出去的工具', () => {
  const { args } = claudeProvider.buildCommand({ ...spec, allowed_commands: ['git diff'] });

  assert.deepEqual(
    args.slice(args.indexOf('--disallowedTools') + 1, args.indexOf('--allowedTools')),
    PUBLISHING_TOOLS,
  );
});

test('指令：唯讀的執行不自動接受編輯，連改檔案的工具都不給，放行的 git 指令也不能用 --output 寫檔', () => {
  const { args } = claudeProvider.buildCommand({
    ...spec,
    access: 'read_only',
    allowed_commands: ['git diff'],
  });
  const disallowed = args.slice(
    args.indexOf('--disallowedTools') + 1,
    args.indexOf('--allowedTools'),
  );

  assert.equal(valueAfter(args, '--permission-mode'), 'manual');
  assert.equal(valueAfter(args, '--permission-prompts'), 'none');
  assert.deepEqual(disallowed, [
    ...PUBLISHING_TOOLS,
    'Edit',
    'Write',
    'NotebookEdit',
    'Bash(git * --output*)',
  ]);
  assert.deepEqual(args.slice(args.indexOf('--allowedTools')), [
    '--allowedTools',
    'Bash(git diff:*)',
  ]);
});

test('指令：有設預算上限才帶 --max-budget-usd', () => {
  assert.ok(!claudeProvider.buildCommand(spec).args.includes('--max-budget-usd'));

  const { args } = claudeProvider.buildCommand({ ...spec, max_budget_usd: 1.5 });
  assert.equal(valueAfter(args, '--max-budget-usd'), '1.5');
});

test('指令：放行的指令開頭轉成 Bash 權限規則，沒放行就不帶 --allowedTools', () => {
  assert.ok(!claudeProvider.buildCommand(spec).args.includes('--allowedTools'));

  const { args } = claudeProvider.buildCommand({
    ...spec,
    allowed_commands: ['node --test', 'pnpm test'],
  });
  const start = args.indexOf('--allowedTools');
  assert.deepEqual(args.slice(start), [
    '--allowedTools',
    'Bash(node --test:*)',
    'Bash(pnpm test:*)',
  ]);
});

test('解析：完成的執行轉成依序的事件', () => {
  const { events } = parseFixture('claude-2.1.347-done.ndjson');

  assert.deepEqual(
    events.map((event) => event.type),
    [
      'session_started',
      'tool_started',
      'quota',
      'tool_finished',
      'message',
      'tool_started',
      'tool_finished',
    ],
  );
  assert.deepEqual(events[0], {
    type: 'session_started',
    session_id: '00000000-0000-4000-8000-000000000003',
    model: 'claude-haiku-5-5',
  });
});

test('解析：工具呼叫歸類成動作種類，摘要取指令的第一行', () => {
  const { events } = parseFixture('claude-2.1.347-done.ndjson');
  const [command, report] = events.filter((event) => event.type === 'tool_started');

  assert.equal(command?.tool, 'Bash');
  assert.equal(command?.kind, 'command');
  assert.match(command?.summary ?? '', /^printf 'hello\\n' > "\/work\/hello\.txt"/);
  assert.equal(report?.kind, 'report');
  assert.equal(report?.summary, '');
});

test('解析：額度事件帶各時間窗的使用率與重置時間', () => {
  const { events } = parseFixture('claude-2.1.347-done.ndjson');
  const quota = events.find((event) => event.type === 'quota');

  assert.deepEqual(quota?.windows, [
    { window: 'five_hour', utilization: 0.09, resets_at: '2026-12-15T10:40:00.000Z' },
    { window: 'seven_day', utilization: 0.18, resets_at: '2026-12-16T06:00:00.000Z' },
  ]);
});

test('解析：完成的執行整理出回報、用量與 session', () => {
  const { outcome } = parseFixture('claude-2.1.347-done.ndjson');

  assert.equal(outcome.session_id, '00000000-0000-4000-8000-000000000003');
  assert.equal(outcome.provider_error, null);
  assert.deepEqual(outcome.permission_denials, []);
  assert.equal((outcome.report as { status: string }).status, 'done');
  assert.deepEqual(outcome.usage, {
    cost_usd: 0.00824344,
    turns: 4,
    duration_ms: 5315,
    input_tokens: 8 + 36456 + 72394,
    output_tokens: 455,
  });
});

test('解析：被自動拒絕的動作標成失敗，並列在結果裡', () => {
  const { events, outcome } = parseFixture('claude-2.1.347-denied.ndjson');
  const write = events.find((event) => event.type === 'tool_started');
  const writeResult = events.find((event) => event.type === 'tool_finished');

  assert.equal(write?.kind, 'edit');
  assert.equal(write?.summary, '/outside/outside.txt');
  assert.equal(writeResult?.ok, false);
  assert.deepEqual(outcome.permission_denials, [
    { tool: 'Write', summary: '/outside/outside.txt' },
  ]);
  assert.equal((outcome.report as { status: string }).status, 'needs_decision');
});

test('解析：模型不存在時 subtype 仍是 success，要從 is_error 認出錯誤', () => {
  const { outcome } = parseFixture('claude-2.1.347-bad-model.ndjson');

  assert.match(outcome.provider_error ?? '', /^api_error：.*claude-not-a-model-0.*（HTTP 404）$/);
  assert.equal(outcome.report, null);
});

test('解析：訂閱額度用完認得出來，重置時間取自被擋下的那個額度', () => {
  const { outcome } = parseFixture('claude-2.1.348-usage-limit.ndjson');

  assert.deepEqual(outcome.quota_exhausted, { resets_at: '2026-12-16T10:30:00.000Z' });
  assert.match(outcome.provider_error ?? '', /hit your 5-hour limit.*（HTTP 429）$/);
  assert.equal(outcome.report, null);
});

test('解析：其他錯誤不算額度用完，一時太多請求的 429 也不算', () => {
  const parser = claudeProvider.createOutputParser();
  parser.parseLine(
    '{"type":"result","is_error":true,"api_error_status":429,"api_error":"rate_limited","result":"Too many requests"}',
  );

  assert.equal(parser.outcome().quota_exhausted, null);
  assert.equal(parseFixture('claude-2.1.347-budget.ndjson').outcome.quota_exhausted, null);
});

test('解析：預算用盡的錯誤訊息取自 errors 欄位', () => {
  const { outcome } = parseFixture('claude-2.1.347-budget.ndjson');

  assert.equal(outcome.provider_error, 'budget_exhausted：Reached maximum budget ($0.0001)');
});

test('解析：不是 JSON、不是物件或不認得的行一律略過', () => {
  const parser = claudeProvider.createOutputParser();

  for (const line of ['', 'not json', '[1,2]', '"text"', '{"type":"future_event","x":1}']) {
    assert.deepEqual(parser.parseLine(line), []);
  }
  assert.deepEqual(parser.outcome(), {
    session_id: null,
    report: null,
    provider_error: null,
    quota_exhausted: null,
    permission_denials: [],
    usage: null,
  });
});

const TOOL_SERVER: NonNullable<RunSpec['tool_server']> = {
  name: 'e2e',
  argv: ['/usr/local/bin/node', '/control-plane/e2e-tool-server.ts', '{"command":"pnpm e2e"}'],
  tools: ['run_e2e'],
  call_timeout_seconds: 330,
};

test('指令：有附工具時只放行那一個工具，不會連帶載入使用者自己的 MCP 設定；沒有就不帶', () => {
  const { args } = claudeProvider.buildCommand({ ...spec, tool_server: TOOL_SERVER });
  const { mcpServers } = JSON.parse(valueAfter(args, '--mcp-config') ?? '{}');

  assert.deepEqual(Object.keys(mcpServers), ['e2e']);
  assert.equal(mcpServers.e2e.command, '/usr/local/bin/node');
  assert.deepEqual(mcpServers.e2e.args, TOOL_SERVER.argv.slice(1));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('mcp__e2e__run_e2e'));
  assert.ok(!claudeProvider.buildCommand(spec).args.some((arg) => arg.includes('mcp__')));
});
