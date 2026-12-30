import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  globSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { HEADLESS, dispatchSlowly, setup, until } from './team-progress-support.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const names = ({ tasks }: { tasks: { task: string }[] }) => tasks.map(({ task }) => task).sort();

test('在任何資料夾都列出所有帳號和專案的任務', (t) => {
  const team = setup(t);
  const [first, second, elsewhere] = ['first', 'second', 'elsewhere'].map(team.folder);
  team.dispatch('search', 'one', 'brief', first);
  team.ok(['search', '--task', 'two', '--profile', 'personal', ...HEADLESS], 'brief', {}, second);
  const listed = team.ok(['list'], '', {}, elsewhere);
  assert.deepEqual(names(listed), ['one', 'two']);
  const byName = Object.fromEntries(listed.tasks.map((entry: any) => [entry.task, entry]));
  assert.equal(byName.one.profile, 'work');
  assert.equal(byName.one.project, first);
  assert.equal(byName.two.profile, 'personal');
  assert.equal(byName.two.project, second);
  assert.ok(Math.abs(Date.now() - Date.parse(byName.one.updatedAt)) < 60_000);
});

test('不在 Claude 裡、也對不到帳號時一樣列得出來', (t) => {
  const team = setup(t);
  team.dispatch('search', 'one', 'brief');
  const outside = { CLAUDE_CONFIG_DIR: '/not/an/account' };
  assert.deepEqual(names(team.ok(['list'], '', outside)), ['one']);
});

test('清單可以用帳號、資料夾和天數篩選，預設最近 7 天', (t) => {
  const team = setup(t);
  const [first, second] = ['first', 'first-other'].map(team.folder);
  const inside = team.folder('first/packages');
  team.dispatch('search', 'one', 'brief', first);
  team.dispatch('search', 'inner', 'brief', inside);
  team.ok(['search', '--task', 'two', '--profile', 'personal', ...HEADLESS], 'brief', {}, second);
  assert.deepEqual(names(team.list('--profile', 'personal')), ['two']);
  assert.deepEqual(names(team.list(first!)), ['inner', 'one'], '名字開頭一樣的資料夾不算在裡面');
  assert.deepEqual(names(team.list('/')), ['inner', 'one', 'two']);
  assert.deepEqual(names(team.ok(['list', '.'], '', {}, second)), ['two']);

  const old = new Date(Date.now() - 8 * DAY_MS);
  utimesSync(team.stateFile('one'), old, old);
  assert.deepEqual(names(team.list()), ['inner', 'two']);
  assert.deepEqual(names(team.list('--days', '9')), ['inner', 'one', 'two']);
  assert.notEqual(team.call(['list', '--days', '0'], '').status, 0);
  assert.match(team.call(['list', '--profile', 'nobody'], '').stderr, /nobody/);
});

test('最近動過的排在前面', (t) => {
  const team = setup(t);
  for (const task of ['older', 'newer']) team.dispatch('search', task, 'brief');
  const earlier = new Date(Date.now() - 60_000);
  utimesSync(team.stateFile('older'), earlier, earlier);
  assert.deepEqual(
    team.list().tasks.map(({ task }: { task: string }) => task),
    ['newer', 'older'],
  );
});

test('從頭跑到尾的任務，每一步都有判斷好的狀態和目前的階段', (t) => {
  const team = setup(t);
  const seen = () => {
    const { status, phase, tier, kind } = team.find('demo');
    assert.equal(kind, 'flow');
    assert.equal(tier, 'standard');
    return [status, phase];
  };
  team.begin('demo');
  assert.deepEqual(seen(), ['ready', 'plan']);
  assert.equal(team.find('demo').project, team.project, '還沒派工也知道是哪個專案');
  team.dispatch('plan', 'demo', 'plan-fixture');
  assert.deepEqual(seen(), ['awaiting_approval', 'plan']);
  team.ok(['continue', 'approve', '--task', 'demo', '--session', 'commander']);
  assert.deepEqual(seen(), ['ready', 'implement']);
  team.dispatch('implement', 'demo', 'brief');
  for (const phase of ['fix', 'fix']) {
    team.dispatch('review', 'demo', 'reject-fixture');
    assert.deepEqual(seen(), ['ready', phase]);
    team.dispatch('implement', 'demo', 'brief');
  }
  team.reject('demo');
  assert.deepEqual(seen(), ['needs_decision', 're-review']);
  assert.match(team.find('demo').reason, /退回/);
  const accept = ['continue', 'accept', '--task', 'demo', '--session', 'commander'];
  team.ok(accept, 'PRIVATE-REASON');
  team.dispatch('e2e', 'demo', 'checked-fixture');
  assert.deepEqual(seen(), ['done', 'e2e']);
});

for (const [name, role, brief, status] of [
  ['查完', 'search', 'brief', 'done'],
  ['審查通過', 'review', 'approve-fixture', 'done'],
  ['審查退回', 'review', 'reject-fixture', 'changes_requested'],
  ['沒交出合格的回報', 'review', 'brief', 'failed'],
] as const) {
  test(`單獨派的任務，${name}是 ${status}`, (t) => {
    const team = setup(t);
    team.call([role, '--task', 'demo', ...HEADLESS], brief);
    const found = team.find('demo');
    assert.equal(found.status, status);
    assert.equal(found.kind, 'dispatch');
    assert.equal(found.phase, role);
    assert.equal(found.tier, null);
    const { stages } = team.show(found.id);
    assert.deepEqual(
      stages.map((stage: { status: string }) => stage.status),
      [status],
    );
  });
}

test('同一個 ID 重新跑過流程，開始時間算最早那次，對話算最近那次', (t) => {
  const team = setup(t);
  team.begin('demo');
  team.dispatch('plan', 'demo', 'plan-fixture');
  const runs = join(dirname(team.stateFile('demo')), 'runs');
  const earlier = join(runs, 'run-20200102-030405-abcd');
  renameSync(join(runs, readdirSync(runs)[0]!), earlier);
  const spec = JSON.parse(readFileSync(join(earlier, 'spec.json'), 'utf8'));
  spec.team.commander.sessionId = 'earlier';
  writeFileSync(join(earlier, 'spec.json'), JSON.stringify(spec));
  rmSync(team.stateFile('demo'));

  team.begin('demo');
  team.dispatch('plan', 'demo', 'plan-fixture');
  const { startedAt, session } = team.find('demo');
  assert.deepEqual([startedAt, session.id], ['2020-01-02T03:04:05.000Z', 'commander']);
});

test('Worker 停下來等核准或斷掉，狀態馬上跟著變', async (t) => {
  const team = setup(t);
  const { dispatcher, terminal } = await dispatchSlowly(team, 'demo');
  const background = { TEST_BACKGROUND: '1' };
  const running = team.find('demo', background);
  assert.equal(running.status, 'running');
  assert.deepEqual(running.terminals, [terminal]);

  const blocked = [{ address: terminal, status: { state: 'blocked' } }];
  const waiting = { TEST_TERMINALS: JSON.stringify(blocked) };
  assert.equal(team.find('demo', waiting).status, 'waiting_permission');

  dispatcher.kill('SIGKILL');
  await once(dispatcher, 'exit');
  assert.equal(team.find('demo', background).status, 'running', 'Worker 還活著');
  const pid = team.workerPid(terminal);
  process.kill(pid, 'SIGKILL');
  await until(() => team.find('demo', background).status === 'lost', '變成中斷');
  assert.deepEqual(team.find('demo', background).terminals, []);
});

test('Worker 交付了，但派工的程式已經斷掉，算中斷', async (t) => {
  const team = setup(t);
  const { dispatcher } = await dispatchSlowly(team, 'demo');
  dispatcher.kill('SIGKILL');
  await once(dispatcher, 'exit');
  team.release();
  const delivered = () => globSync(join(team.records, '**/result.json')).length > 0;
  await until(delivered, 'Worker 交付');
  assert.equal(team.find('demo', { TEST_BACKGROUND: '1' }).status, 'lost');
});

test('連不上 Herdr 時照樣列出，執行中的標成無法確認', async (t) => {
  const team = setup(t);
  team.dispatch('search', 'finished', 'brief');
  const earlier = team.received().length;
  team.start(['review', '--task', 'demo', ...HEADLESS], 'slow-fixture');
  await until(() => team.received().length > earlier, 'Worker 收到簡報');
  const withoutHerdr = { PATH: '/usr/bin:/bin' };
  assert.equal(team.find('demo', withoutHerdr).status, 'unknown');
  assert.equal(team.find('finished', withoutHerdr).status, 'done');
});

test('沒有任務就是空清單，不算錯誤', (t) => {
  const team = setup(t);
  assert.ok(!existsSync(team.records));
  const { tasks, unreadable } = team.list();
  assert.deepEqual([tasks, unreadable], [[], []]);
  assert.ok(!existsSync(team.records), '只查不寫');
});

test('有紀錄壞掉時其他照列，壞的列出檔案位置，不附內容', (t) => {
  const team = setup(t);
  for (const task of ['good', 'broken', 'odd']) team.dispatch('search', task, 'brief');
  team.dispatch('review', 'findings', 'reject-fixture');
  team.dispatch('search', 'parallel', 'brief');
  const [broken, odd, findings, parallel] = ['broken', 'odd', 'findings', 'parallel'].map(
    team.stateFile,
  );
  writeFileSync(broken!, '{"task": "SECRET-CONTENT');
  writeFileSync(odd!, '[]');
  const edit = (file: string, change: (state: any) => object) =>
    writeFileSync(file, JSON.stringify(change(JSON.parse(readFileSync(file, 'utf8')))));
  edit(parallel!, (state) => ({ ...state, parallel: [] }));
  edit(findings!, (state) => ({
    ...state,
    report: { ...state.report, verdict: 'approve', evidence: ['x'], findings: [null] },
  }));
  const listed = team.list();
  assert.deepEqual(names(listed), ['good']);
  assert.deepEqual(listed.unreadable.sort(), [broken, odd, findings, parallel].sort());
  assert.doesNotMatch(JSON.stringify(listed), /SECRET-CONTENT/);
  assert.deepEqual(team.list(team.folder('elsewhere')).unreadable, [], '別的專案壞掉不關這裡的事');
});

test('改版前的專案有任務的資料夾壞掉，其他任務照列，專案也查得到', (t) => {
  const team = setup(t);
  for (const task of ['a-broken', 'good']) team.dispatch('search', task, 'brief');
  const broken = dirname(team.stateFile('a-broken'));
  rmSync(join(dirname(broken), 'project.json'));
  rmSync(join(broken, 'runs'), { recursive: true });
  writeFileSync(join(broken, 'runs'), '');
  const { tasks, unreadable } = team.list();
  assert.deepEqual(names({ tasks }), ['good']);
  assert.equal(tasks[0].project, team.project);
  assert.deepEqual(unreadable, [team.stateFile('a-broken')]);
});

test('整個帳號的紀錄讀不到，其他帳號照列', (t) => {
  const team = setup(t);
  team.dispatch('search', 'good', 'brief');
  const projects = join(team.records, 'locked/projects');
  mkdirSync(dirname(projects));
  writeFileSync(projects, '');
  const listed = team.list();
  assert.deepEqual(names(listed), ['good']);
  assert.deepEqual(listed.unreadable, [projects]);
});

test('整個專案的紀錄讀不到，只有篩選別的資料夾時不列', (t) => {
  const team = setup(t);
  const other = team.folder('other');
  team.dispatch('search', 'good', 'brief');
  team.dispatch('search', 'hidden', 'brief', other);
  const locked = dirname(dirname(team.stateFile('hidden')));
  chmodSync(locked, 0o300); // 可以打開裡面的檔案，但列不出有哪些。
  try {
    assert.deepEqual(team.list().unreadable, [locked]);
    assert.deepEqual(team.list(other).unreadable, [locked]);
    const elsewhere = team.list(team.project);
    assert.deepEqual([names(elsewhere), elsewhere.unreadable], [['good'], []]);
  } finally {
    chmodSync(locked, 0o700);
  }
});

test('改版前的任務也列得出來，查不到專案就標不明', (t) => {
  const team = setup(t);
  team.dispatch('search', 'known', 'brief');
  const projectDir = dirname(dirname(team.stateFile('known')));
  rmSync(join(projectDir, 'project.json'));
  assert.equal(team.find('known').project, team.project, '從派工紀錄認出專案');

  const [spec] = globSync(join(team.records, '**/runs/*/spec.json'));
  const moved = { ...JSON.parse(readFileSync(spec!, 'utf8')), cwd: '/worktree/of/demo' };
  writeFileSync(spec!, JSON.stringify(moved));
  assert.equal(team.find('known').project, null, 'worktree 的路徑不是專案的路徑');

  const key = createHash('sha256').update('/gone').digest('hex');
  const legacy = join(team.records, 'work/projects', key, 'legacy');
  mkdirSync(legacy, { recursive: true });
  const state = { task: 'legacy', profile: 'work', role: 'review', outcome: 'done' };
  writeFileSync(join(legacy, 'state.json'), JSON.stringify(state));
  const found = team.find('legacy');
  assert.equal(found.project, null);
  assert.equal(found.phase, 'review');
  assert.deepEqual(team.show(found.id).stages, []);
});
