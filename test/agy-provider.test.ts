import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AgentEventBody } from '../src/executor/agent-event.ts';
import { agyProvider } from '../src/executor/providers/agy.ts';
import { providerFor } from '../src/executor/providers/provider.ts';
import { reviewReportJsonSchema } from '../src/executor/run-report.ts';
import type { ProviderOutcome } from '../src/executor/run-result.ts';
import type { RunSpec } from '../src/executor/run-spec.ts';
import { fixtureLines, matchesCommandPattern } from './executor-support.ts';

const spec: RunSpec = {
  run_id: 'run-20261215-140000-abcd',
  provider: 'agy',
  executable: '/usr/local/bin/agy',
  model: 'gemini-4-carbon',
  effort: 'high',
  cwd: '/work',
  access: 'read_only',
  prompt: '/這段任務內容以斜線開頭，不能被當成 CLI 的指令',
  report_schema: reviewReportJsonSchema,
  allowed_commands: ['git diff', 'git log', 'node --test'],
  timeout_seconds: 600,
  max_budget_usd: null,
  tool_server: null,
  can_draw: false,
  path: '/usr/bin',
};

interface SessionSettings {
  agentMode: string;
  toolPermission: string;
  permissions: { allow: string[]; deny: string[] };
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function settingsOf(args: string[]): SessionSettings {
  return JSON.parse(valueAfter(args, '--settings') ?? '') as SessionSettings;
}

/** 照 agy 的規則判斷一個指令會不會被拒絕規則擋下。 */
function isDenied(command: string, { permissions }: SessionSettings): boolean {
  return permissions.deny
    .filter((rule) => rule.startsWith('command(regex:'))
    .map((rule) => rule.slice('command(regex:'.length, -1))
    .some((pattern) => matchesCommandPattern(pattern, command));
}

function parse(lines: string[]): { events: AgentEventBody[]; outcome: ProviderOutcome } {
  const parser = agyProvider.createOutputParser();
  const events = lines.flatMap((line) => parser.parseLine(line));
  return { events, outcome: parser.outcome() };
}

function parseFixture(name: string): { events: AgentEventBody[]; outcome: ProviderOutcome } {
  return parse(fixtureLines(name));
}

function stepUpdate(step: Record<string, unknown>): string {
  return JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'c-1', ...step } });
}

test('agy 目前只接唯讀的執行', () => {
  assert.deepEqual(providerFor('agy').supports, ['read_only']);
});

test('指令：任務內容包成一行 JSON 從標準輸入送，不出現在參數列', () => {
  const { args, stdin } = agyProvider.buildCommand(spec);
  const message = JSON.parse(stdin) as { event: string; message: { content: string } };

  assert.ok(stdin.endsWith('\n'));
  assert.equal(stdin.trimEnd().includes('\n'), false, '整份內容必須在同一行');
  assert.equal(message.event, 'user');
  assert.ok(message.message.content.endsWith(spec.prompt));
  assert.ok(!args.some((arg) => arg.includes(spec.prompt)));
});

test('指令：先講清楚這個環境做得了什麼，再接任務內容', () => {
  const { stdin } = agyProvider.buildCommand(spec);
  const { content } = (JSON.parse(stdin) as { message: { content: string } }).message;

  assert.match(content, /^【執行環境】/);
  assert.match(content, /只放行這些開頭：git diff、git log、node --test。/);
  assert.match(content, /被拒絕就略過/);
});

test('指令：沒有放行任何指令時，直接說不能執行終端機指令', () => {
  const { stdin } = agyProvider.buildCommand({ ...spec, allowed_commands: [] });

  assert.match(stdin, /這次不能執行任何終端機指令。/);
});

test('指令：模型與強度照 spec，輸入輸出都是 stream-json，不展開斜線指令', () => {
  const { args } = agyProvider.buildCommand(spec);

  assert.equal(valueAfter(args, '--model'), 'gemini-4-carbon');
  assert.equal(valueAfter(args, '--effort'), 'high');
  assert.equal(valueAfter(args, '--input-format'), 'stream-json');
  assert.equal(valueAfter(args, '--output-format'), 'stream-json');
  assert.ok(args.includes('--disable-slash-commands'));
  assert.deepEqual(JSON.parse(valueAfter(args, '--json-schema') ?? ''), reviewReportJsonSchema);
});

test('指令：不會自動核准任何東西，也不沿用使用者平常存的模式', () => {
  const { args } = agyProvider.buildCommand(spec);
  const settings = settingsOf(args);

  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.ok(!args.includes('--mode'));
  assert.equal(settings.agentMode, '');
  assert.equal(settings.toolPermission, 'request-review');
});

test('指令：只放行 spec 列的指令開頭；改檔案、讀網頁、MCP 一律拒絕', () => {
  const { permissions } = settingsOf(agyProvider.buildCommand(spec).args);

  assert.deepEqual(permissions.allow, [
    'command(git diff)',
    'command(git log)',
    'command(node --test)',
  ]);
  for (const rule of ['write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']) {
    assert.ok(permissions.deny.includes(rule), `缺少 ${rule}`);
  }
});

test('指令：放行範圍以外的指令明確拒絕，執行才不會因為沒人能核准而中途結束', () => {
  const settings = settingsOf(agyProvider.buildCommand(spec).args);

  for (const command of ['ls -la', 'cat src/add.mjs', 'git push', 'git show HEAD', 'node x.mjs']) {
    assert.ok(isDenied(command, settings), `${command} 應該被拒絕`);
  }
  for (const command of ['git diff a b', 'git log --oneline -3', 'node --test src']) {
    assert.ok(!isDenied(command, settings), `${command} 不該被拒絕`);
  }
});

test('指令：git 的 --output 不管接在第幾個詞都拒絕，放行的指令也不能拿來寫檔', () => {
  const settings = settingsOf(agyProvider.buildCommand(spec).args);

  for (const command of [
    'git diff --output=leak.txt HEAD',
    'git diff HEAD --stat --output=leak.txt',
    'git log -1 --format=%H --output=/tmp/leak.txt',
    'git diff a b -- src lib test docs --output leak.txt',
  ]) {
    assert.ok(isDenied(command, settings), `${command} 應該被拒絕`);
  }
});

test('完成的執行：讀檔與指令變成事件，交回報算一個動作，回報與用量取自結果行', () => {
  const { events, outcome } = parseFixture('agy-1.5.31-done.ndjson');

  assert.deepEqual(events[0], {
    type: 'session_started',
    session_id: '00000000-0000-4000-8000-000000000004',
    model: 'gemini-4-carbon',
  });
  assert.deepEqual(
    events.filter((event) => event.type === 'tool_started'),
    [
      {
        type: 'tool_started',
        tool_use_id: 'step-2',
        tool: 'read_file',
        kind: 'read',
        summary: '/work/agy-probe/src/add.mjs',
      },
      {
        type: 'tool_started',
        tool_use_id: 'step-3',
        tool: 'run_command',
        kind: 'command',
        summary: 'git log --oneline -3',
      },
      {
        type: 'tool_started',
        tool_use_id: 'step-4',
        tool: 'run_command',
        kind: 'command',
        summary: 'node --test',
      },
      { type: 'tool_started', tool_use_id: 'step-6', tool: 'finish', kind: 'report', summary: '' },
    ],
  );
  assert.ok(events.filter((event) => event.type === 'tool_finished').every((event) => event.ok));
  assert.equal(
    events.some((event) => event.type === 'message'),
    false,
    '以文字再出現一次的 JSON 回報不算 agent 說的話',
  );

  assert.equal(outcome.session_id, '00000000-0000-4000-8000-000000000004');
  assert.equal((outcome.report as { outcome: string }).outcome, 'approved');
  assert.equal(outcome.provider_error, null);
  assert.deepEqual(outcome.permission_denials, []);
  assert.deepEqual(outcome.usage, {
    cost_usd: null,
    turns: 2,
    duration_ms: 15993,
    input_tokens: 19130,
    output_tokens: 251,
  });
});

test('被規則拒絕的動作：逐筆記下來，執行照常跑完並交出回報', () => {
  const { events, outcome } = parseFixture('agy-1.5.31-rule-denied.ndjson');

  assert.deepEqual(
    outcome.permission_denials.map((denial) => denial.summary),
    [
      'ls -la',
      'cat src/add.mjs',
      'git push',
      'git difftool HEAD',
      'node src/add.mjs',
      'gitk',
      'git status --short; touch probe-chain.txt',
      'git status --short > probe-redirect.txt',
    ],
  );
  assert.equal(events.filter((event) => event.type === 'tool_finished' && !event.ok).length, 8);
  assert.equal(outcome.provider_error, null);
  assert.notEqual(outcome.report, null);
});

test('動作需要核准而沒人能核准：agy 當場結束、沒有回報，這裡把原因講明', () => {
  const { outcome } = parseFixture('agy-1.5.31-stopped-on-approval.ndjson');

  assert.equal(outcome.report, null);
  assert.match(outcome.provider_error ?? '', /碰到需要核准的動作就結束了/);
  assert.match(outcome.provider_error ?? '', /git status --short; touch probe-chain\.txt/);
  assert.equal(outcome.usage?.input_tokens, 15975 + 22634, '讀快取的量也算進輸入');
});

test('模型不存在：回報錯誤的第一行，不帶後面那一長串可用的模型', () => {
  const { events, outcome } = parseFixture('agy-1.5.31-bad-model.ndjson');

  assert.deepEqual(events, []);
  assert.match(outcome.provider_error ?? '', /^ERROR：invalid model selection/);
  assert.match(outcome.provider_error ?? '', /no-such-model-xyz is not recognized/);
  assert.doesNotMatch(outcome.provider_error ?? '', /Available models/);
});

// 以下幾個測試的輸入是照錄下來的格式手寫的，用來固定錄到的樣本剛好沒有涵蓋的情況
test('解析：額度用完認得出來，agy 沒說什麼時候重置；其他錯誤不算', () => {
  const quotaAfter = (error: string) =>
    parse([JSON.stringify({ event: 'result', result: { status: 'ERROR', error } })]).outcome
      .quota_exhausted;

  assert.deepEqual(quotaAfter('You have exhausted your quota on this model.'), { resets_at: null });
  assert.deepEqual(quotaAfter('RESOURCE_EXHAUSTED (code 429)'), { resets_at: null });
  assert.equal(quotaAfter('model unreachable'), null);
  assert.equal(parseFixture('agy-1.5.31-bad-model.ndjson').outcome.quota_exhausted, null);
});

test('agent 說的話分好幾段送來：講完才合成一則訊息', () => {
  const { events } = parse([
    stepUpdate({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '先看' }),
    stepUpdate({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '改動' }),
    stepUpdate({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '。\n' }),
  ]);

  assert.deepEqual(events, [{ type: 'message', text: '先看改動。' }]);
});

test('工具的參數名稱大小寫不一：照樣摘出正在對什麼動手', () => {
  const { events } = parse([
    stepUpdate({
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'search_web',
      tool_info: { name: 'search_web', parameters: { query: 'node test runner' } },
    }),
    stepUpdate({
      step_index: 3,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'browser_click_element',
      tool_info: { name: 'browser_click_element', parameters: {} },
    }),
  ]);

  assert.deepEqual(
    events.map((event) => event.type === 'tool_started' && [event.kind, event.summary]),
    [
      ['web', 'node test runner'],
      ['web', ''],
    ],
  );
});

test('工具沒有先報開始就直接報結束：補上開始，事件仍然成對', () => {
  const { events } = parse([
    stepUpdate({
      step_index: 4,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'read_file',
      tool_info: { name: 'read_file', parameters: { Path: '/work/a.txt' } },
    }),
  ]);

  assert.deepEqual(
    events.map((event) => event.type),
    ['tool_started', 'tool_finished'],
  );
});

test('看不懂的行與沒見過的事件一律略過', () => {
  const { events, outcome } = parse([
    'jetski: warming up',
    '{"event":"something_new","payload":1}',
    stepUpdate({ step_index: 9, state: 'DONE', step_type: 'user_input' }),
    stepUpdate({ state: 'DONE', step_type: 'tool', tool_name: 'read_file' }),
  ]);

  assert.deepEqual(events, []);
  assert.deepEqual(outcome, {
    session_id: null,
    report: null,
    provider_error: null,
    quota_exhausted: null,
    permission_denials: [],
    usage: null,
  });
});
