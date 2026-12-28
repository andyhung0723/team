/** 派工當下的環境：資料夾有沒有被信任，Worker 掛在哪個終端機底下。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createSandbox, SESSION_ID, valueAfter } from './team-cli-support.ts';

type Sandbox = ReturnType<typeof createSandbox>;

const launches = (sandbox: Sandbox) => sandbox.hcCalls().filter(([command]) => command === 'run');

function trustOnly(sandbox: Sandbox, ...folders: string[]) {
  const file = join(sandbox.home, '.gemini/antigravity-cli/settings.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ trustedWorkspaces: folders }));
}

const TRUST_REMINDER = /agy 還沒信任/;

test('agy 還沒信任資料夾照樣派工，說明要到哪裡按信任，按完自動繼續', async (context) => {
  const sandbox = createSandbox(context, true);
  const work = realpathSync(sandbox.work);
  const dispatch = ['plan-review', '--model', 'neon', '--task', 'demo'];
  trustOnly(sandbox, dirname(work));

  const commander = sandbox.start(dispatch, 'PRIVATE_BRIEF wait-for-trust-fixture');
  const closed = once(commander, 'close');
  let stdout = '';
  let stderr = '';
  commander.stdout.on('data', (chunk) => (stdout += chunk));
  await new Promise<void>((resolve) => {
    commander.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (TRUST_REMINDER.test(stderr)) resolve();
    });
    commander.once('close', () => resolve());
  });
  const reminder = stderr.split('\n').find((line) => TRUST_REMINDER.test(line)) ?? '';
  const [run] = launches(sandbox);
  assert.ok(run, stderr);
  assert.ok(reminder.includes(work), stderr);
  assert.ok(reminder.includes(valueAfter(run, '--name')!), stderr);

  const status = sandbox.call(['status', '--task', 'demo'], '');
  assert.equal(JSON.parse(status.stdout).outcome, 'running');
  assert.equal(commander.exitCode, null);

  trustOnly(sandbox, work);
  assert.equal((await closed)[0], 0, stdout + stderr);
  assert.equal(JSON.parse(stdout).outcome, 'done');
  assert.equal(launches(sandbox).length, 1, '沒有重派');

  assert.doesNotMatch(sandbox.call(dispatch, 'PRIVATE_BRIEF').stderr, TRUST_REMINDER);
});

test('接回還停在信任畫面的 agy，再提醒一次', (context) => {
  const sandbox = createSandbox(context, true);
  const task = ['--task', 'demo'];
  trustOnly(sandbox);
  const { status, stdout } = sandbox.call(
    ['plan-review', '--model', 'neon', ...task],
    'PRIVATE_BRIEF',
  );
  assert.equal(status, 0);
  const projects = join(sandbox.home, '.local/share/claude-team/work/projects');
  const state = join(projects, readdirSync(projects)[0]!, 'demo/state.json');
  writeFileSync(state, JSON.stringify({ ...JSON.parse(stdout), outcome: 'running' }));

  assert.match(sandbox.call(['continue', ...task], '').stderr, TRUST_REMINDER);
  assert.equal(launches(sandbox).length, 1);
});

test('預覽、無人值守的 agy 和其他模型都不提醒信任', (context) => {
  const sandbox = createSandbox(context, true);
  trustOnly(sandbox);
  for (const [launched, ...args] of [
    [0, 'plan-review', '--model', 'neon', '--task', 'preview', '--dry-run'],
    [1, 'plan-review', '--model', 'neon', '--task', 'headless', '--runtime', 'headless'],
    [1, 'review', '--task', 'other-provider', '--model', 'astra'],
  ] as const) {
    const before = launches(sandbox).length;
    const { stdout, stderr } = sandbox.call([...args], 'PRIVATE_BRIEF');
    assert.equal(launches(sandbox).length - before, launched, stdout + stderr);
    assert.doesNotMatch(stderr, TRUST_REMINDER);
  }
});

const THREAD = '調整 登入 | 流程';
const NAMED = { address: 't2', agent: 'codex', title: `⠏ ${THREAD} | app` };

/** Codex 每次改名都會在這個檔案多一行。 */
function nameThread(sandbox: Sandbox, names: string[]) {
  const codexHome = join(sandbox.home, '.codex');
  mkdirSync(codexHome, { recursive: true });
  const index = [
    ...names.map((thread_name) => ({ id: SESSION_ID, thread_name })),
    { id: 'another-thread', thread_name: '別的對話' },
  ];
  writeFileSync(
    join(codexHome, 'session_index.jsonl'),
    index.map((line) => JSON.stringify(line) + '\n').join(''),
  );
}

/** 從 Codex 派一次工，回傳 Worker 掛在哪個終端機。沒有指定時是 undefined，由 hc 看環境變數。 */
function parentFrom(sandbox: Sandbox, terminals: object[], names: string[] = ['舊名稱', THREAD]) {
  nameThread(sandbox, names);
  const result = sandbox.call(
    ['review', '--task', 'parent', '--model', 'astra', '--mode', 'auto'],
    'PRIVATE_BRIEF',
    {
      CODEX_THREAD_ID: SESSION_ID,
      HC_TERMINAL_ID: 't-closed',
      TEST_TERMINALS: JSON.stringify(terminals),
    },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const launch = launches(sandbox).at(-1)!;
  assert.ok(launch.includes('--outlive-parent') && launch.includes('--no-notify'));
  assert.ok(!launch.includes('--no-parent'));
  return valueAfter(launch, '--parent');
}

test('從 Codex 派工時掛在標題是這段對話的終端機底下', (context) => {
  const sandbox = createSandbox(context, true);
  const others = [
    { address: 't1', agent: 'codex', title: '別的對話 | app' },
    { address: 't3', agent: 'codex', title: `${THREAD}續 | app` },
    { address: 't4', agent: 'claude-code', title: `${THREAD} | app` },
    { address: 't5', agent: 'codex', title: null },
  ];
  assert.equal(parentFrom(sandbox, [...others, NAMED]), 't2');
  for (const title of [THREAD, `app | ${THREAD}`, `[ ! ] Action Required | ${THREAD} | app`])
    assert.equal(parentFrom(sandbox, [...others, { ...NAMED, title }]), 't2', title);
});

test('對話名稱太長時用 Codex 截短後的標題比對', (context) => {
  const long = '一'.repeat(49);
  const title = `${'一'.repeat(45)}... | app`;
  assert.equal(
    parentFrom(createSandbox(context, true), [{ ...NAMED, title }], [long]),
    NAMED.address,
  );
});

test('對不到或不只一個終端機時不猜，照原本的方式派工', (context) => {
  const sandbox = createSandbox(context, true);
  assert.equal(parentFrom(sandbox, []), undefined);
  assert.equal(parentFrom(sandbox, [NAMED, { ...NAMED, address: 't9' }]), undefined);
  assert.equal(parentFrom(sandbox, [NAMED], []), undefined);
  assert.equal(parentFrom(sandbox, [{ ...NAMED, title: '舊名稱 | app' }]), undefined);
});

test('從 Claude 派工不查 Codex 的終端機', (context) => {
  const sandbox = createSandbox(context, true);
  nameThread(sandbox, [THREAD]);
  const result = sandbox.call(['review', '--task', 'claude', '--model', 'astra'], 'PRIVATE_BRIEF', {
    CLAUDE_CODE_SESSION_ID: SESSION_ID,
    TEST_TERMINALS: JSON.stringify([NAMED]),
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(sandbox.hcCalls().every(([command]) => command !== 'ls'));
  assert.equal(valueAfter(launches(sandbox)[0]!, '--parent'), undefined);
});
