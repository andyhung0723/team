import assert from 'node:assert/strict';
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { dispatchSlowly, setup, type Team } from './team-progress-support.ts';

const HEADLESS = ['--runtime', 'headless', '--model', 'sonnet'];
const names = ({ tasks }: { tasks: { task: string }[] }) => tasks.map(({ task }) => task).sort();

function dispatch(team: Team, task: string, session: string) {
  team.ok(['search', '--task', task, '--session', session, ...HEADLESS], 'brief');
}

function enter(team: Team, stage: string, task: string, session: string) {
  const { status, stderr } = team.call(['guide', stage, '--task', task, '--session', session], '');
  assert.equal(status, 0, stderr);
}

test('--conversation 只列那段對話的任務，還沒派工和主對話自己做的也算', (t) => {
  const team = setup(t);
  dispatch(team, 'mine', 'here');
  dispatch(team, 'theirs', 'there');
  enter(team, 'plan', 'own', 'here');
  team.ok(['begin', '--task', 'planned', '--session', 'here']);
  assert.deepEqual(names(team.list('--conversation', 'here')), ['mine', 'own', 'planned']);
  assert.deepEqual(names(team.list('--conversation', 'there')), ['theirs']);
  assert.deepEqual(names(team.list('--conversation', 'nobody')), []);
  assert.deepEqual(names(team.list()), ['mine', 'own', 'planned', 'theirs']);
});

test('任務換到另一段對話做，只算在最近的那段', (t) => {
  const team = setup(t);
  dispatch(team, 'demo', 'first');
  dispatch(team, 'demo', 'second');
  assert.deepEqual(names(team.list('--conversation', 'first')), []);
  assert.deepEqual(names(team.list('--conversation', 'second')), ['demo']);
  enter(team, 'implement', 'demo', 'first');
  assert.deepEqual(names(team.list('--conversation', 'first')), ['demo']);
  assert.deepEqual(names(team.list('--conversation', 'second')), []);
});

test('--conversation 不去問別段對話的終端機', async (t) => {
  const team = setup(t);
  const { dispatcher, terminal } = await dispatchSlowly(team, 'demo');
  const asked = () =>
    team.hcCalls().filter(([command, ...args]) => command === 'get' && args.includes(terminal));
  const before = asked().length;
  team.list('--conversation', 'nobody');
  assert.equal(asked().length, before);
  assert.deepEqual(names(team.list('--conversation', 'commander')), ['demo']);
  assert.ok(asked().length > before);
  dispatcher.kill('SIGKILL');
  process.kill(team.workerPid(terminal), 'SIGKILL');
});

test('查詢途中被另一段對話接手，不會列在原本那段', async (t) => {
  const team = setup(t);
  await dispatchSlowly(team, 'demo');
  const file = team.stateFile('demo');
  const [spec] = globSync(join(dirname(file), 'runs/*/spec.json'));
  const taken = JSON.parse(readFileSync(spec!, 'utf8'));
  taken.team.commander.sessionId = 'other';
  const next = join(team.home, 'next.json');
  writeFileSync(next, JSON.stringify(taken));
  const during = {
    TEST_BACKGROUND: '1',
    TEST_DURING_GET: `/bin/cp '${next}' '${spec}'; echo >> '${file}'`,
  };
  const listed = team.ok(['list', '--conversation', 'commander', '--stages'], '', during);
  assert.deepEqual(names(listed), []);
  assert.deepEqual(names(team.ok(['list', '--conversation', 'other'], '', during)), ['demo']);
});

test('一個 Worker 的終端機問不到，不會拖住其他任務', async (t) => {
  const team = setup(t);
  await dispatchSlowly(team, 'stuck');
  team.begin('waiting');
  const asked = Date.now();
  const stuck = { TEST_BACKGROUND: '1', TEST_DURING_GET: '/bin/sleep 12' };
  const { tasks } = team.ok(['list'], '', stuck);
  assert.ok(Date.now() - asked < 6000, '面板 7 秒沒等到就放棄');
  const status = Object.fromEntries(tasks.map((entry: any) => [entry.task, entry.status]));
  assert.deepEqual(status, { stuck: 'unknown', waiting: 'ready' });
});

test('--stages 一次帶出每件任務的核准和階段，和 show 一樣', (t) => {
  const team = setup(t);
  team.begin('flow', '--without', 'plan');
  team.dispatch('implement', 'flow', 'PRIVATE-BRIEF');
  team.begin('waiting');
  enter(team, 'plan', 'own', 'commander');
  const listed = team.list('--stages');
  assert.deepEqual(names(listed), ['flow', 'own', 'waiting']);
  for (const { stages, approval, ...task } of listed.tasks) {
    const shown = team.show(task.id);
    assert.deepEqual(stages, shown.stages);
    assert.equal(approval, shown.approval);
    assert.deepEqual(task, shown.task);
  }
  assert.doesNotMatch(JSON.stringify(listed), /PRIVATE-BRIEF/);
  for (const task of team.list().tasks) {
    assert.ok(!('stages' in task));
    assert.ok(!('approval' in task));
  }
});

test('--stages 遇到壞掉的那一次執行，其他階段照列，位置只列一次', (t) => {
  const team = setup(t);
  dispatch(team, 'demo', 'here');
  dispatch(team, 'demo', 'here');
  enter(team, 'review', 'demo', 'here');
  const [notes] = globSync(join(team.records, '**/stages.ndjson'));
  const [first] = globSync(join(team.records, '**/runs/*/spec.json')).sort();
  writeFileSync(first!, '{');
  writeFileSync(notes!, 'broken\n');
  const { tasks, unreadable } = team.list('--stages');
  assert.equal(tasks[0].stages.length, 1);
  assert.deepEqual(unreadable.sort(), [dirname(first!), notes].sort());
});

test('有設定 token 預算的流程列出預算', (t) => {
  const team = setup(t);
  team.begin('limited', '--token-budget', '5000');
  team.begin('open');
  assert.equal(team.find('limited').tokenBudget, 5000);
  assert.equal(team.find('open').tokenBudget, null);
});
