import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { AgentRunner } from '../src/executor/agent-runner.ts';
import {
  createRunner,
  createSandbox,
  DirectTerminalHost,
  FAKE_CLI_PATH,
  fixtureLines,
  runRequest,
  runToCompletion,
} from './executor-support.ts';

test('完成的執行：事件即時交出、判定為完成、結果帶用量', async (context) => {
  const sandbox = createSandbox(context, { output: 'claude-2.1.347-done.ndjson' });
  const terminals = new DirectTerminalHost();

  const { completion, events, terminalName } = await runToCompletion(
    createRunner(sandbox, terminals),
    runRequest(sandbox),
  );

  assert.equal(completion.verdict.outcome, 'done');
  assert.equal(completion.result?.usage?.turns, 4);
  assert.deepEqual(
    events.map((event) => event.type),
    [
      'run_started',
      'session_started',
      'tool_started',
      'quota',
      'tool_finished',
      'message',
      'tool_started',
      'tool_finished',
      'run_finished',
    ],
  );
  assert.deepEqual(
    events.map((event) => event.seq),
    events.map((_, index) => index),
  );
  assert.equal(terminals.has(terminalName), false, '結束後終端機應該被移除');
});

test('完成的執行：CLI 從標準輸入收到任務內容，原始輸出完整留在 run 目錄', async (context) => {
  const sandbox = createSandbox(context, { output: 'claude-2.1.347-done.ndjson' });
  const prompt = '--以連字號開頭的任務\n第二行';

  const { completion } = await runToCompletion(
    createRunner(sandbox, new DirectTerminalHost()),
    runRequest(sandbox, { prompt }),
  );

  const received = sandbox.receivedByCli();
  assert.ok(received.stdin.endsWith(`\n\n${prompt}`));
  assert.ok(received.args.includes('--print'));
  assert.ok(!received.args.includes(prompt));

  const runDir = join(sandbox.runsDir, completion.runId);
  assert.deepEqual(
    readFileSync(join(runDir, 'output.ndjson'), 'utf8').split('\n').filter(Boolean),
    fixtureLines('claude-2.1.347-done.ndjson'),
  );
});

test('執行紀錄只有自己讀得到', async (context) => {
  const sandbox = createSandbox(context, {
    output: 'claude-2.1.347-done.ndjson',
    stderr: '錯誤輸出',
  });
  const { completion } = await runToCompletion(
    createRunner(sandbox, new DirectTerminalHost()),
    runRequest(sandbox),
  );
  const directory = join(sandbox.runsDir, completion.runId);
  const modeOf = (path: string) => (statSync(path).mode & 0o777).toString(8);
  assert.equal(modeOf(directory), '700');
  const files = readdirSync(directory);
  for (const file of ['spec.json', 'events.ndjson', 'output.ndjson', 'stderr.log', 'result.json'])
    assert.ok(files.includes(file), file);
  for (const file of files) assert.equal(modeOf(join(directory, file)), '600', file);
});

test('動作被拒絕、agent 回報 needs_decision：判定為需要人決定，並列出被拒的動作', async (context) => {
  const sandbox = createSandbox(context, { output: 'claude-2.1.347-denied.ndjson' });

  const { completion } = await runToCompletion(
    createRunner(sandbox, new DirectTerminalHost()),
    runRequest(sandbox),
  );

  assert.equal(completion.verdict.outcome, 'needs_decision');
  assert.deepEqual(completion.result?.permission_denials, [
    { tool: 'Write', summary: '/outside/outside.txt' },
  ]);
});

test('CLI 回報錯誤並以非零代碼結束：判定為失敗，錯誤輸出留在 stderr.log', async (context) => {
  const sandbox = createSandbox(context, {
    output: 'claude-2.1.347-budget.ndjson',
    exit_code: 1,
    stderr: '額外的錯誤輸出',
  });

  const { completion } = await runToCompletion(
    createRunner(sandbox, new DirectTerminalHost()),
    runRequest(sandbox),
  );

  assert.deepEqual(completion.verdict, {
    outcome: 'failed',
    reason: 'cli_error',
    detail: 'budget_exhausted：Reached maximum budget ($0.0001)',
  });
  assert.match(
    readFileSync(join(sandbox.runsDir, completion.runId, 'stderr.log'), 'utf8'),
    /額外的錯誤輸出/,
  );
});

test('CLI 正常結束但什麼都沒輸出：判定為失敗（沒有回報）', async (context) => {
  const sandbox = createSandbox(context, {});

  const { completion } = await runToCompletion(
    createRunner(sandbox, new DirectTerminalHost()),
    runRequest(sandbox),
  );

  assert.equal(completion.verdict.outcome, 'failed');
  assert.equal(
    completion.verdict.outcome === 'failed' && completion.verdict.reason,
    'invalid_report',
  );
});

test('超過時限：包裝程式中止 CLI，判定為逾時', async (context) => {
  const sandbox = createSandbox(context, { hang: true });

  const { completion, events } = await runToCompletion(
    createRunner(sandbox, new DirectTerminalHost()),
    runRequest(sandbox, { timeoutSeconds: 1 }),
  );

  assert.equal(completion.verdict.outcome === 'failed' && completion.verdict.reason, 'timed_out');
  assert.equal(completion.result?.timed_out, true);
  assert.equal(events.at(-1)?.type, 'run_finished');
});

test('終端機被中止（hangup）：包裝程式仍寫下結果，判定為被中止', async (context) => {
  const sandbox = createSandbox(context, { hang: true });
  const terminals = new DirectTerminalHost();
  const run = await createRunner(sandbox, terminals).start(runRequest(sandbox), () => {});

  await waitUntil(() => existsSync(join(sandbox.workDir, 'fake-cli-received.json')));
  await terminals.kill(run.terminalName);
  const completion = await run.completion;

  assert.equal(completion.verdict.outcome === 'failed' && completion.verdict.reason, 'terminated');
  assert.equal(completion.result?.signal, 'SIGHUP');
});

test('包裝程式被強制結束、來不及寫結果：判定為被中止', async (context) => {
  const sandbox = createSandbox(context, { hang: true });
  const terminals = new DirectTerminalHost();
  const run = await createRunner(sandbox, terminals).start(runRequest(sandbox), () => {});

  await waitUntil(() => existsSync(join(sandbox.workDir, 'fake-cli-received.json')));
  terminals.killWithoutCleanup(run.terminalName);
  const completion = await run.completion;

  assert.equal(completion.result, null);
  assert.equal(completion.verdict.outcome === 'failed' && completion.verdict.reason, 'terminated');
  assert.match(
    completion.verdict.outcome === 'failed' ? completion.verdict.detail : '',
    /沒有留下結果/,
  );
});

test('CLI 的路徑不存在：判定為失敗，說明無法啟動', async (context) => {
  const sandbox = createSandbox(context, {});

  const { completion } = await runToCompletion(
    createRunner(sandbox, new DirectTerminalHost(), '/nonexistent/agent-cli'),
    runRequest(sandbox),
  );

  assert.equal(completion.verdict.outcome === 'failed' && completion.verdict.reason, 'cli_error');
  assert.match(
    completion.verdict.outcome === 'failed' ? completion.verdict.detail : '',
    /無法啟動 \/nonexistent\/agent-cli/,
  );
});

test('這家 CLI 沒有接的執行方式：啟動前就拒絕，不開終端機', async (context) => {
  const sandbox = createSandbox(context, {});
  const terminals = new DirectTerminalHost();
  const runner = createRunner(sandbox, terminals);

  await assert.rejects(
    runner.start(runRequest(sandbox, { provider: 'agy', access: 'write' }), () => {}),
    /agy 沒有接「可以改檔案」這種執行方式/,
  );
  await assert.rejects(
    runner.start(runRequest(sandbox, { provider: 'agy' }), () => {}),
    /agy 沒有接「可以改檔案」這種執行方式/,
    '沒指定就是可以改檔案',
  );
  assert.equal(terminals.launchCount, 0);
});

test('這台機器沒裝那家 CLI：啟動前就拒絕，說明找不到', async (context) => {
  const sandbox = createSandbox(context, {});
  const terminals = new DirectTerminalHost();
  const runner = new AgentRunner({
    runsDir: sandbox.runsDir,
    terminals,
    executables: { claude: FAKE_CLI_PATH },
    path: process.env.PATH ?? '',
  });

  await assert.rejects(
    runner.start(runRequest(sandbox, { provider: 'agy', access: 'read_only' }), () => {}),
    /PATH 裡找不到 agy/,
  );
  assert.equal(terminals.launchCount, 0);
});

test('agy 的唯讀執行：任務內容包成 JSON 從標準輸入送，輸出照 agy 的格式解讀', async (context) => {
  const sandbox = createSandbox(context, { review: { output: 'agy-1.5.31-done.ndjson' } });

  const { completion, events } = await runToCompletion(
    createRunner(sandbox, new DirectTerminalHost()),
    runRequest(sandbox, {
      provider: 'agy',
      model: 'gemini-4-carbon',
      access: 'read_only',
      allowedCommands: ['git diff'],
    }),
  );
  const received = JSON.parse(
    readFileSync(join(sandbox.workDir, 'fake-cli-received-review.json'), 'utf8'),
  ) as { args: string[]; stdin: string };

  assert.ok(received.args.includes('--settings'));
  assert.match(received.stdin, /^\{"event":"user"/);
  assert.match(received.stdin, /建立 hello\.txt/);
  assert.deepEqual(
    events.filter((event) => event.type === 'tool_started').map((event) => event.kind),
    ['read', 'command', 'command', 'report'],
  );
  assert.equal(completion.result?.usage?.cost_usd, null);
  assert.equal(completion.result?.session_id, '00000000-0000-4000-8000-000000000004');
  // 樣本的回報是探測時用的格式，不是驗收回報，所以這裡只會判成格式不符
  assert.equal(completion.verdict.outcome, 'failed');
  assert.equal(
    completion.verdict.outcome === 'failed' && completion.verdict.reason,
    'invalid_report',
  );
});

test('工作目錄不是絕對路徑或不存在：啟動前就拒絕，不開終端機', async (context) => {
  const sandbox = createSandbox(context, {});
  const runner = createRunner(sandbox, new DirectTerminalHost());

  await assert.rejects(
    runner.start(runRequest(sandbox, { cwd: 'relative/dir' }), () => {}),
    /絕對路徑/,
  );
  await assert.rejects(
    runner.start(runRequest(sandbox, { cwd: join(sandbox.workDir, 'missing') }), () => {}),
    /不存在/,
  );
  assert.equal(existsSync(sandbox.runsDir), false);
});

test('放行的指令開頭帶有括號：啟動前就拒絕，不會變成壞掉的權限規則', async (context) => {
  const sandbox = createSandbox(context, {});
  const runner = createRunner(sandbox, new DirectTerminalHost());

  await assert.rejects(
    runner.start(runRequest(sandbox, { allowedCommands: ['rm -rf /) Bash(*'] }), () => {}),
    /不能包含括號或換行/,
  );
  assert.equal(existsSync(sandbox.runsDir), false);
});

async function waitUntil(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('等待的條件一直沒有成立');
    await delay(25);
  }
}
