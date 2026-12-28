import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AgentEventBody } from '../src/executor/agent-event.ts';
import { codexProvider } from '../src/executor/providers/codex.ts';
import { acceptanceReportJsonSchema } from '../src/executor/run-report.ts';
import type { ProviderOutcome } from '../src/executor/run-result.ts';
import type { RunSpec } from '../src/executor/run-spec.ts';
import { fixtureLines } from './executor-support.ts';

const spec: RunSpec = {
  run_id: 'run-20261215-140000-abcd',
  provider: 'codex',
  executable: '/usr/local/bin/codex',
  model: 'gpt-6.2-sol',
  effort: 'medium',
  cwd: '/work',
  access: 'write',
  prompt: '--這段任務內容以連字號開頭，不能被當成旗標',
  report_schema: acceptanceReportJsonSchema,
  allowed_commands: ['node --test'],
  timeout_seconds: 600,
  max_budget_usd: null,
  tool_server: null,
  can_draw: false,
  path: '/usr/bin',
};
const files = { reportSchemaPath: '/runs/run-20261215-140000-abcd/report-schema.json' };

function parseLines(lines: string[]): { events: AgentEventBody[]; outcome: ProviderOutcome } {
  const parser = codexProvider.createOutputParser();
  const events = lines.flatMap((line) => parser.parseLine(line));
  return { events, outcome: parser.outcome() };
}

const parseFixture = (name: string) => parseLines(fixtureLines(name));

function valuesAfter(args: string[], flag: string): string[] {
  return args.flatMap((arg, index) => (arg === flag ? [args[index + 1] ?? ''] : []));
}

function toolStarts(events: AgentEventBody[]) {
  return events.flatMap((event) => (event.type === 'tool_started' ? [event] : []));
}

test('指令：任務內容走標準輸入，前面先講清楚沙盒的限制', () => {
  const { args, stdin } = codexProvider.buildCommand(spec, files);

  assert.equal(args[0], 'exec');
  assert.equal(args.at(-1), '-');
  assert.ok(!args.includes(spec.prompt));
  assert.match(stdin, /^【執行環境】/);
  assert.match(stdin, /只能寫目前的工作目錄與系統的暫存目錄/);
  assert.match(stdin, /連不上網路/);
  assert.match(stdin, /不交辦給其他 agent（不要用 spawn_agent）/);
  assert.ok(stdin.endsWith(spec.prompt));
});

test('指令：模型與強度照 spec，回報格式給的是檔案路徑，輸出是一行一筆 JSON', () => {
  const { args } = codexProvider.buildCommand(spec, files);

  assert.ok(args.includes('--json'));
  assert.deepEqual(valuesAfter(args, '--model'), ['gpt-6.2-sol']);
  assert.deepEqual(valuesAfter(args, '--output-schema'), [files.reportSchemaPath]);
  assert.ok(valuesAfter(args, '--config').includes('model_reasoning_effort="medium"'));
});

test('指令：只有說好要畫圖的執行才有畫圖的工具', () => {
  const plain = codexProvider.buildCommand(spec, files).args;
  const drawing = codexProvider.buildCommand({ ...spec, can_draw: true }, files).args;

  assert.ok(valuesAfter(plain, '--disable').includes('image_generation'));
  assert.ok(!valuesAfter(drawing, '--disable').includes('image_generation'));
  assert.deepEqual(valuesAfter(drawing, '--sandbox'), ['workspace-write']);
});

test('畫圖：生成圖片算一個「畫圖」的動作，最後的回報讀得出來', () => {
  const { events, outcome } = parseFixture('illustration-done.ndjson');

  assert.deepEqual(
    toolStarts(events).map(({ tool, kind }) => [tool, kind]),
    [
      ['image_generation', 'draw'],
      ['final_answer', 'report'],
    ],
  );
  assert.equal((outcome.report as { summary: string }).summary, '畫好了空紙箱。');
});

test('指令：能改檔案的執行只能寫工作目錄，唯讀的執行完全不能寫', () => {
  const writable = codexProvider.buildCommand(spec, files);
  const readOnly = codexProvider.buildCommand({ ...spec, access: 'read_only' }, files);

  assert.deepEqual(valuesAfter(writable.args, '--sandbox'), ['workspace-write']);
  assert.deepEqual(valuesAfter(readOnly.args, '--sandbox'), ['read-only']);
  assert.match(readOnly.stdin, /不能寫任何檔案/);
});

test('指令：不問人也不自動核准，不拿掉沙盒，不沿用使用者的設定與放行規則', () => {
  const { args } = codexProvider.buildCommand(spec, files);

  assert.ok(valuesAfter(args, '--config').includes('approval_policy="never"'));
  assert.ok(args.includes('--ignore-user-config'));
  assert.ok(args.includes('--ignore-rules'));
  assert.ok(!args.includes('--approve-for-me'));
  assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(!valuesAfter(args, '--sandbox').includes('danger-full-access'));
});

test('指令：子代理、操作電腦、瀏覽器與外部應用都關掉', () => {
  const disabled = valuesAfter(codexProvider.buildCommand(spec, files).args, '--disable');

  for (const feature of ['multi_agent', 'computer_use', 'browser_use', 'in_app_browser', 'apps']) {
    assert.ok(disabled.includes(feature), `${feature} 應該被關掉`);
  }
});

test('解析：對話開始、邊做邊說的話、讀檔、改檔、交回報各成一筆事件', () => {
  const { events } = parseFixture('codex-0.177.3-done.ndjson');
  const [session] = events;
  const started = toolStarts(events);

  assert.deepEqual(session, {
    type: 'session_started',
    session_id: '01a27a00-0000-7000-8000-000000000102',
    model: '',
  });
  assert.ok(events.some((event) => event.type === 'message' && /先補上 slugify/.test(event.text)));
  assert.deepEqual(
    started.map(({ tool, kind }) => [tool, kind]),
    [
      ['shell', 'read'],
      ['apply_patch', 'edit'],
      ['spawn_agent', 'delegate'],
      ['shell', 'command'],
      ['wait', 'delegate'],
      ['final_answer', 'report'],
    ],
  );
  assert.equal(started[0]?.summary, 'cat src/slugify.test.mjs');
  assert.match(started[1]?.summary ?? '', /src\/slugify\.test\.mjs$/);
});

test('解析：每個動作的開始與結束成對，最後的回報不當成 agent 說的話', () => {
  const { events } = parseFixture('codex-0.177.3-done.ndjson');
  const finishedIds = events.flatMap((event) =>
    event.type === 'tool_finished' ? [event.tool_use_id] : [],
  );

  assert.deepEqual(
    toolStarts(events).map((event) => event.tool_use_id),
    finishedIds,
  );
  assert.ok(!events.some((event) => event.type === 'message' && event.text.startsWith('{')));
});

test('解析：結構化回報、對話編號與用量都拿得到；沒有金額', () => {
  const { outcome } = parseFixture('codex-0.177.3-done.ndjson');

  assert.equal(outcome.session_id, '01a27a00-0000-7000-8000-000000000102');
  assert.equal((outcome.report as { status: string }).status, 'done');
  assert.equal(outcome.provider_error, null);
  assert.deepEqual(outcome.permission_denials, []);
  assert.deepEqual(outcome.usage, {
    cost_usd: null,
    turns: 1,
    duration_ms: null,
    input_tokens: 113503,
    output_tokens: 537,
  });
});

test('解析：指令以非零代碼結束記成失敗；包在雙引號裡的指令也還原得回來', () => {
  const { events } = parseFixture('codex-0.177.3-command-failed.ndjson');
  const curl = toolStarts(events).find((event) => event.summary.startsWith('curl'));
  const finished = events.find(
    (event) => event.type === 'tool_finished' && event.tool_use_id === curl?.tool_use_id,
  );

  assert.equal(curl?.summary, "curl -sS -m 5 -o /dev/null -w '%{http_code}' https://example.com");
  assert.deepEqual(finished, { type: 'tool_finished', tool_use_id: curl?.tool_use_id, ok: false });
});

test('解析：模型不存在時沒有回報，錯誤訊息是 CLI 自己說的那一句', () => {
  const { outcome } = parseFixture('codex-0.177.3-bad-model.ndjson');

  assert.equal(outcome.report, null);
  assert.match(outcome.provider_error ?? '', /'gpt-does-not-exist' model is not supported/);
  assert.equal(outcome.usage, null);
});

test('解析：訂閱額度用完認得出來；重置時間寫在訊息裡，是當地時間，當天的不寫日期', () => {
  const resetsAfter = (message: string) =>
    parseLines([JSON.stringify({ type: 'turn.failed', error: { message } })]).outcome
      .quota_exhausted;
  const today = new Date();
  today.setHours(15, 5, 0, 0);

  assert.deepEqual(resetsAfter('You’ve hit your usage limit. Try again at 3:05 PM.'), {
    resets_at: today.toISOString(),
  });
  assert.deepEqual(
    resetsAfter(
      'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 22nd, 2026 9:40 AM.',
    ),
    { resets_at: new Date(2026, 11, 22, 9, 40).toISOString() },
  );
  assert.deepEqual(resetsAfter('You’ve hit your usage limit. Try again later.'), {
    resets_at: null,
  });
  assert.equal(resetsAfter('stream disconnected before completion'), null);
});

test('解析：中途的錯誤事件之後照常做完，不算失敗', () => {
  const { outcome } = parseLines([
    '{"type":"thread.started","thread_id":"t-1"}',
    '{"type":"error","message":"Reconnecting... 1/5"}',
    '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"{\\"status\\":\\"done\\",\\"summary\\":\\"好了\\"}"}}',
    '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}',
  ]);

  assert.equal(outcome.provider_error, null);
  assert.deepEqual(outcome.report, { status: 'done', summary: '好了' });
});

test('解析：看不懂的行與沒見過的事件一律略過', () => {
  const { events, outcome } = parseLines([
    'not json',
    '{"type":"something.new","payload":1}',
    '{"type":"item.completed","item":{"id":"item_9","type":"todo_list","items":[]}}',
  ]);

  assert.deepEqual(events, []);
  assert.equal(outcome.report, null);
  assert.equal(outcome.provider_error, null);
});

const TOOL_SERVER: NonNullable<RunSpec['tool_server']> = {
  name: 'e2e',
  argv: ['/usr/local/bin/node', '/control-plane/e2e-tool-server.ts', '{"command":"pnpm e2e"}'],
  tools: ['run_e2e'],
  call_timeout_seconds: 330,
};

test('指令：有附工具時用這次執行專用的設定掛上去，等它的時間也一起給；沒有就不帶', () => {
  const settings = valuesAfter(
    codexProvider.buildCommand({ ...spec, tool_server: TOOL_SERVER }, files).args,
    '--config',
  );

  assert.ok(settings.includes('mcp_servers.e2e.command="/usr/local/bin/node"'));
  assert.ok(settings.includes('mcp_servers.e2e.tool_timeout_sec=330'));
  const args = settings.find((each) => each.startsWith('mcp_servers.e2e.args=')) ?? '';
  assert.deepEqual(JSON.parse(args.slice(args.indexOf('=') + 1)), TOOL_SERVER.argv.slice(1));
  assert.ok(
    !codexProvider.buildCommand(spec, files).args.some((arg) => arg.includes('mcp_servers')),
  );
});

test('事件：呼叫控制面給的工具算執行，看截圖算讀取；包在指令外面的 exec 不另外列', () => {
  const item = (body: object) => JSON.stringify({ type: 'item.completed', item: body });
  const { events } = parseLines([
    item({ id: 'a', type: 'tool_call', tool: 'exec' }),
    item({
      id: 'b',
      type: 'mcp_tool_call',
      server: 'e2e',
      tool: 'run_e2e',
      arguments: {},
      status: 'completed',
    }),
    item({ id: 'c', type: 'tool_call', tool: 'view_image' }),
  ]);

  assert.deepEqual(
    toolStarts(events).map(({ tool, kind }) => [tool, kind]),
    [
      ['e2e.run_e2e', 'command'],
      ['view_image', 'read'],
    ],
  );
});
