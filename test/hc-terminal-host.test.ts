/**
 * 經過真正的 hc 跑一遍。CLI 仍是假的，不花額度，但會在本機的 herdr-core 開終端機再移除。
 * 這台機器沒有 hc 或 core 沒在跑時整組略過。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { loadAccounts } from '../src/executor/accounts.ts';
import { findExecutable } from '../src/executor/executable.ts';
import { HcTerminalHost } from '../src/executor/terminal-host.ts';
import { createRunner, createSandbox, runRequest, runToCompletion } from './executor-support.ts';

const hcPath = findHc();
const skip = hcPath ? false : '這台機器沒有可用的 hc';

function findHc(): string | null {
  try {
    const path = findExecutable('hc');
    execFileSync(path, ['ls', '--json'], { timeout: 10_000, stdio: 'ignore' });
    return path;
  } catch {
    return null;
  }
}

/** 照 Claude 的方式經 hook 收簡報與交付，向 Herdr 回報狀態，交付後留在畫面上。 */
const INTERACTIVE_CLI = `
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const args = process.argv.slice(2);
const after = (flag) => args[args.indexOf(flag) + 1];
const { hooks } = JSON.parse(readFileSync(after('--settings'), 'utf8'));
const show = (state) => process.stdout.write('\\x1b]7501;state=' + state + ':app=claude-code\\x1b\\\\');
function hook(hook_event_name, fields) {
  execFileSync('/bin/sh', ['-c', hooks[hook_event_name][0].hooks[0].command], {
    input: JSON.stringify({ hook_event_name, session_id: after('--session-id'), ...fields }),
  });
}
show('working');
hook('UserPromptSubmit', { prompt: args.at(-1) });
const report = { status: 'done', summary: 'ok', completed: [], files_changed: [], evidence: [], unfinished_and_risks: [], decision_needed: '無' };
hook('Stop', { last_assistant_message: JSON.stringify(report) });
setTimeout(() => show('done'), 300);
setInterval(() => {}, 1000);
`;

function terminals(): HcTerminalHost {
  return new HcTerminalHost(hcPath ?? '');
}

test('一般背景任務預設不繼承 Herdr 父終端機', async (context) => {
  const dir = mkdtempSync(join(tmpdir(), 'hc-parent-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = join(dir, 'hc');
  writeFileSync(stub, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\n', { mode: 0o700 });
  await new HcTerminalHost(stub).launch({ name: 'background', cwd: dir, argv: ['true'] });
  const args = readFileSync(stub + '.args', 'utf8').split('\n');
  assert.ok(args.includes('--no-parent'));
  assert.ok(!args.includes('--outlive-parent'));
  assert.ok(!args.includes('--no-notify'));
});

test('指定父終端機時不看環境變數記得的那個', { skip }, async (context) => {
  const names = ['parent', 'child'].map((role) => `team-test-${role}-${process.pid}`);
  const [parentName, childName] = names as [string, string];
  const argv = ['/bin/sleep', '30'];
  const stale = process.env.HC_TERMINAL_ID;
  process.env.HC_TERMINAL_ID = 't-closed';
  context.after(async () => {
    if (stale === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = stale;
    for (const name of names) {
      await terminals().kill(name);
      await terminals().remove(name);
    }
  });
  const get = (name: string) =>
    JSON.parse(execFileSync(hcPath!, ['get', '--json', name], { encoding: 'utf8' }));

  await terminals().launch({ name: parentName, cwd: tmpdir(), argv });
  const { address } = get(parentName);
  await new HcTerminalHost(hcPath!, { address }).launch({ name: childName, cwd: tmpdir(), argv });

  assert.equal(get(childName).parent, address);
  assert.equal(get(childName).die_with_parent, false);
});

test('經 hc 跑完一次執行：判定為完成，事件完整，終端機用完移除', { skip }, async (context) => {
  const sandbox = createSandbox(context, {
    output: 'claude-2.1.347-done.ndjson',
    line_delay_ms: 50,
  });
  const host = terminals();

  const { completion, events, terminalName } = await runToCompletion(
    createRunner(sandbox, host),
    runRequest(sandbox),
  );

  assert.equal(completion.verdict.outcome, 'done');
  assert.equal(events.at(0)?.type, 'run_started');
  assert.equal(events.at(-1)?.type, 'run_finished');
  assert.equal(events.length, 9);
  assert.deepEqual(await host.status(terminalName), { state: 'missing' });
});

test('經 hc 中止執行中的終端機：判定為被中止，終端機用完移除', { skip }, async (context) => {
  const sandbox = createSandbox(context, { hang: true });
  const host = terminals();
  const run = await createRunner(sandbox, host).start(runRequest(sandbox), () => {});
  context.after(() => host.kill(run.terminalName).then(() => host.remove(run.terminalName)));

  await waitUntil(() => existsSync(join(sandbox.workDir, 'fake-cli-received.json')));
  assert.equal((await host.status(run.terminalName)).state, 'live');

  await host.kill(run.terminalName);
  const completion = await run.completion;

  assert.equal(completion.verdict.outcome === 'failed' && completion.verdict.reason, 'terminated');
  assert.deepEqual(await host.status(run.terminalName), { state: 'missing' });
});

test(
  '經 hc 開啟的互動 Worker 交付後不會自己結束，由 Team 關閉並移除',
  { skip },
  async (context) => {
    const sandbox = createSandbox(context, {});
    const cli = join(sandbox.workDir, 'interactive-cli');
    writeFileSync(cli, `#!${process.execPath}\n${INTERACTIVE_CLI}`, { mode: 0o755 });
    const host = terminals();
    const run = await createRunner(sandbox, host, cli).start(
      runRequest(sandbox, {
        access: 'read_only',
        team: {
          // hc 要用真的家目錄，帳號名稱看這台電腦的設定。
          profile: Object.keys(loadAccounts())[0]!,
          runtime: 'interactive',
          worker: { role: 'search', model: 'haiku', task: 'close' },
        },
      }),
      () => {},
    );
    context.after(() => host.kill(run.terminalName).then(() => host.remove(run.terminalName)));

    const { verdict, terminalClosed } = await run.completion;

    assert.equal(verdict.outcome, 'done');
    assert.equal(terminalClosed, true);
    assert.deepEqual(await host.status(run.terminalName), { state: 'missing' });
  },
);

test('讀取 Herdr 回報的執行狀態與回合數', async (context) => {
  const dir = mkdtempSync(join(tmpdir(), 'hc-status-test-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = join(dir, 'hc');
  const terminal = { state: 'live', status: { state: 'working' }, turn: 2 };
  writeFileSync(stub, `#!/bin/sh\necho '${JSON.stringify(terminal)}'\n`, { mode: 0o755 });
  assert.deepEqual(await new HcTerminalHost(stub).status('worker'), {
    state: 'live',
    blocked: false,
    working: true,
    turns: 2,
  });
});

test('查詢、中止、移除不存在的終端機都不出錯', { skip }, async () => {
  const host = terminals();

  assert.deepEqual(await host.status('run-00000000-000000-0000'), { state: 'missing' });
  await host.kill('run-00000000-000000-0000');
  await host.remove('run-00000000-000000-0000');
});

async function waitUntil(condition: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('等待的條件一直沒有成立');
    await delay(25);
  }
}
