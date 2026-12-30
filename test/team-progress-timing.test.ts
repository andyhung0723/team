import assert from 'node:assert/strict';
import { once } from 'node:events';
import { globSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { dispatchSlowly, HEADLESS, setup, until, type Team } from './team-progress-support.ts';

const BACKGROUND = { TEST_BACKGROUND: '1' };
const SESSION = ['--session', 'commander'];

type Shown = { phase: string; status: string; reason: string | null; model: string | null };

function phases(team: Team, task: string, environment = {}) {
  const { stages } = team.ok(['show', team.find(task, environment).id], '', environment);
  return stages.map(({ phase, status }: Shown) => [phase, status]);
}

function edit(file: string, change: (value: any) => object) {
  writeFileSync(file, JSON.stringify(change(JSON.parse(readFileSync(file, 'utf8')))));
}

test('Worker 停在信任畫面時是等使用者，信任之後才是執行中', async (t) => {
  const team = setup(t, true);
  const trust = join(team.home, '.gemini/antigravity-cli/settings.json');
  mkdirSync(dirname(trust), { recursive: true });
  const trustOnly = (...folders: string[]) =>
    writeFileSync(trust, JSON.stringify({ trustedWorkspaces: folders }));
  trustOnly();
  const args = ['plan-review', '--model', 'neon', '--task', 'demo', ...SESSION];
  const dispatcher = team.start(args, 'PRIVATE_BRIEF wait-for-trust-fixture');
  const closed = once(dispatcher, 'close');
  const launched = () => globSync(join(team.records, '**/turn.json')).length > 0;
  await until(launched, 'Worker 啟動');
  assert.equal(team.find('demo', BACKGROUND).status, 'waiting_permission');
  trustOnly(team.project);
  assert.notEqual(team.find('demo', BACKGROUND).status, 'waiting_permission');
  await closed;
  assert.equal(team.find('demo').status, 'done');
});

test('斷掉之後用 continue 結案的那一次是失敗，不再算中斷，也不重複列出要重試的階段', async (t) => {
  const team = setup(t);
  team.begin('demo', '--without', 'plan');
  const { dispatcher, terminal } = await dispatchSlowly(team, 'demo', 'implement');
  dispatcher.kill('SIGKILL');
  await once(dispatcher, 'exit');
  process.kill(team.workerPid(terminal), 'SIGKILL');
  await until(() => team.find('demo', BACKGROUND).status === 'lost', '變成中斷');
  assert.deepEqual(phases(team, 'demo', BACKGROUND)[0], ['implement', 'lost']);

  team.call(['continue', '--task', 'demo', ...SESSION], '', BACKGROUND);
  assert.equal(team.find('demo').status, 'paused');
  assert.deepEqual(phases(team, 'demo'), [
    ['implement', 'failed'],
    ['review', 'pending'],
    ['e2e', 'pending'],
  ]);
  assert.equal(team.show(team.find('demo').id).stages[0].reason, 'terminated');
});

test('查詢途中剛好交付，不會誤報中斷', async (t) => {
  const team = setup(t);
  await dispatchSlowly(team, 'demo', 'search');
  const state = team.stateFile('demo');
  // 第一次查終端機時讓 Worker 交付，等派工的程式記完、放開鎖才回答。假環境的 PATH 沒有系統指令。
  const lock = join(dirname(state), 'active');
  const finish = `/usr/bin/touch '${team.releasePath}'; while [ -d '${lock}' ]; do /bin/sleep 0.05; done`;
  const during = { ...BACKGROUND, TEST_DURING_GET: finish };
  assert.equal(team.find('demo', during).status, 'done');
});

test('show 對同一個 Worker 只問一次 Herdr，任務和階段的狀態一致', async (t) => {
  const team = setup(t);
  const { terminal } = await dispatchSlowly(team, 'demo', 'search');
  const { id } = team.find('demo', BACKGROUND);
  const blocked = [{ address: terminal, status: { state: 'blocked' } }];
  const environment = {
    TEST_TERMINALS: JSON.stringify(blocked),
    TEST_DURING_GET: 'echo x >> asked',
  };
  const { task, stages } = team.ok(['show', id], '', environment);
  assert.equal(task.status, 'waiting_permission');
  assert.equal(stages[0].status, 'waiting_permission');
  assert.equal(readFileSync(join(team.project, 'asked'), 'utf8'), 'x\n');
});

test('剛派出去、指示還沒寫好就斷掉，目前的階段照樣列出來', (t) => {
  const team = setup(t);
  team.begin('demo', '--without', 'plan');
  const job = {
    ...{ role: 'implement', phase: 'implement', runId: 'run-20260102-030405-abcd' },
    ...{ provider: 'claude', model: 'claude-opus-5-6', alias: 'opus', effort: 'medium' },
  };
  edit(team.stateFile('demo'), (state) => ({
    ...state,
    ...job,
    outcome: 'running',
    workflow: { ...state.workflow, status: 'running' },
  }));
  assert.equal(team.find('demo').status, 'lost');
  const { stages, unreadable } = team.show(team.find('demo').id);
  assert.deepEqual(
    stages.map(({ phase, status, model }: Shown) => [phase, status, model]),
    [
      ['implement', 'lost', 'claude-opus-5-6'],
      ['review', 'pending', null],
      ['e2e', 'pending', null],
    ],
  );
  assert.deepEqual(unreadable, []);

  team.call(['continue', '--task', 'demo', ...SESSION], '');
  assert.deepEqual(phases(team, 'demo'), [
    ['implement', 'failed'],
    ['review', 'pending'],
    ['e2e', 'pending'],
  ]);
});

test('同一秒派出去的，照實際的先後排', (t) => {
  const team = setup(t);
  for (const role of ['search', 'explore']) team.dispatch(role, 'demo', 'brief');
  const runs = join(dirname(team.stateFile('demo')), 'runs');
  const [first, second] = globSync('*', { cwd: runs }).sort();
  // 尾碼是隨機的，先派的可能比較大。
  for (const [from, to] of [
    [first!, 'run-20260102-030405-ffff'],
    [second!, 'run-20260102-030405-0000'],
  ] as const)
    renameSync(join(runs, from), join(runs, to));
  edit(team.stateFile('demo'), (state) => ({ ...state, runId: 'run-20260102-030405-0000' }));
  assert.deepEqual(phases(team, 'demo'), [
    ['search', 'done'],
    ['explore', 'done'],
  ]);
});

test('執行的檔案不見了，流程紀錄裡的階段照樣列出來', (t) => {
  const team = setup(t);
  team.begin('demo', '--without', 'plan');
  team.dispatch('implement', 'demo', 'brief');
  team.call(['review', '--task', 'demo', ...HEADLESS], 'reject-fixture');
  rmSync(join(dirname(team.stateFile('demo')), 'runs'), { recursive: true });
  assert.deepEqual(phases(team, 'demo').slice(0, 3), [
    ['implement', 'done'],
    ['review', 'changes_requested'],
    ['fix', 'pending'],
  ]);
});

test('結案之後才寫好的結果檔，不會推翻記下來的結論', (t) => {
  const team = setup(t);
  team.dispatch('search', 'demo', 'brief');
  edit(team.stateFile('demo'), ({ report: _, ...state }) => ({
    ...state,
    outcome: 'failed',
    reason: 'terminated',
  }));
  const { task, stages } = team.show(team.find('demo').id);
  assert.equal(task.status, 'failed');
  assert.deepEqual([stages[0].status, stages[0].reason], ['failed', 'terminated']);
});
