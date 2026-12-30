import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  globSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { dispatchSlowly, HEADLESS, setup, until, type Team } from './team-progress-support.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const BACKGROUND = { TEST_BACKGROUND: '1' };

type Shown = { phase: string; status: string; executor: string };

/** 主對話進到一個階段之前讀它的說明。 */
function enter(team: Team, stage: string, task = 'demo') {
  const { status, stdout, stderr } = team.call(
    ['guide', stage, '--task', task, '--session', 'commander'],
    '',
  );
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  return stdout;
}

function shown(team: Team, task = 'demo') {
  const { stages } = team.show(team.find(task).id);
  return stages.map(({ phase, executor, status }: Shown) => [phase, executor, status]);
}

const notes = (team: Team) => globSync(join(team.records, '**/stages.ndjson'));

test('主對話讀說明時帶 --task，還沒派過工的任務也列得出來', (t) => {
  const team = setup(t);
  const guide = enter(team, 'implement');
  assert.equal(guide, team.call(['guide', 'implement'], '').stdout, '說明的內容不變');

  const task = team.find('demo');
  assert.equal(task.status, 'started');
  assert.equal(task.phase, 'implement');
  assert.equal(task.kind, 'dispatch');
  assert.equal(task.project, team.project);
  assert.equal(task.session.id, 'commander');
  assert.deepEqual(task.terminals, []);
  const { stages, unreadable } = team.show(task.id, '--full');
  assert.equal(stages.length, 1);
  const { startedAt, ...stage } = stages[0];
  assert.ok(Math.abs(Date.now() - Date.parse(startedAt)) < 60_000);
  assert.equal(startedAt, task.startedAt);
  assert.deepEqual(stage, {
    ...{ runId: null, phase: 'implement', role: 'implement', executor: 'commander' },
    ...{ status: 'started', verdict: null, reason: null, provider: 'claude', model: null },
    ...{ alias: null, effort: null, terminal: null, finishedAt: null, tokens: null },
    ...{ brief: null, report: null },
  });
  assert.deepEqual(unreadable, []);
});

test('自己做的和派出去的照先後列在一起，為了派工而讀的說明不另外列', (t) => {
  const team = setup(t);
  for (const stage of ['plan', 'implement', 'review']) enter(team, stage);
  assert.equal(team.find('demo').phase, 'review', '還沒派出去之前先顯示主對話在準備');
  team.dispatch('review', 'demo', 'approve-fixture');
  assert.equal(team.find('demo').status, 'done');
  assert.deepEqual(shown(team), [
    ['plan', 'commander', 'done'],
    ['implement', 'commander', 'done'],
    ['review', 'team', 'done'],
  ]);

  enter(team, 'final-check');
  assert.deepEqual(shown(team).at(-1), ['e2e', 'commander', 'started'], '和派出去的用同一個名稱');
  enter(team, 'deliver');
  const { status, phase } = team.find('demo');
  assert.deepEqual([status, phase], ['started', 'deliver']);
  assert.deepEqual(shown(team).slice(-2), [
    ['e2e', 'commander', 'done'],
    ['deliver', 'commander', 'started'],
  ]);
});

test('退回之後開始修，任務變成主對話在做，每一輪各算一次', (t) => {
  const team = setup(t);
  enter(team, 'implement');
  team.dispatch('review', 'demo', 'reject-fixture');
  enter(team, 'review');
  assert.equal(team.find('demo').status, 'changes_requested', '只是重看審查的說明');
  enter(team, 'implement');
  assert.deepEqual([team.find('demo').status, team.find('demo').phase], ['started', 'implement']);
  team.dispatch('review', 'demo', 'approve-fixture');
  assert.deepEqual(shown(team), [
    ['implement', 'commander', 'done'],
    ['review', 'team', 'changes_requested'],
    ['implement', 'commander', 'done'],
    ['review', 'team', 'done'],
  ]);
});

test('同一個階段的說明重讀幾次只算一次，時間是第一次的', (t) => {
  const team = setup(t);
  enter(team, 'implement');
  const { startedAt } = team.find('demo');
  enter(team, 'implement');
  assert.equal(team.find('demo').startedAt, startedAt);
  assert.deepEqual(shown(team), [['implement', 'commander', 'started']]);
});

test('都在同一秒發生，也照實際的先後排', async (t) => {
  const team = setup(t);
  for (const stage of ['implement', 'review']) enter(team, stage);
  await dispatchSlowly(team, 'demo');
  enter(team, 'implement');
  const [run] = globSync('runs/*', { cwd: dirname(team.stateFile('demo')) });
  const [, date, time] = /(\d{8})-(\d{6})/.exec(run!)!;
  const digits = [date!.slice(0, 4), date!.slice(4, 6), date!.slice(6)].join('-');
  const at = `${digits}T${time!.match(/../g)!.join(':')}.900Z`; // 派工的紀錄只到秒。
  const [file] = notes(team);
  const lines = readFileSync(file!, 'utf8').trim().split('\n');
  writeFileSync(
    file!,
    lines.map((line) => JSON.stringify({ ...JSON.parse(line), at }) + '\n').join(''),
  );
  const { stages } = team.ok(['show', team.find('demo', BACKGROUND).id], '', BACKGROUND);
  assert.deepEqual(
    stages.map(({ phase, executor, status }: Shown) => [phase, executor, status]),
    [
      ['implement', 'commander', 'done'],
      ['review', 'team', 'running'],
      ['implement', 'commander', 'started'],
    ],
  );
});

test('審查還在跑就先讀實作的說明，退回後重看審查不算接手，再讀實作才算', async (t) => {
  const team = setup(t);
  await dispatchSlowly(team, 'demo');
  enter(team, 'implement');
  team.release();
  await until(() => team.find('demo', BACKGROUND).status !== 'running', 'Worker 交付');
  const delivered = team.find('demo');
  enter(team, 'review');
  const { updatedAt: _, ...unchanged } = team.find('demo');
  assert.deepEqual({ ...unchanged, updatedAt: delivered.updatedAt }, delivered);
  enter(team, 'implement');
  assert.deepEqual([team.find('demo').status, team.find('demo').phase], ['started', 'implement']);
  assert.deepEqual(
    shown(team).map(([phase, executor]: string[]) => [phase, executor]),
    [
      ['review', 'team'],
      ['implement', 'commander'],
    ],
  );
});

test('派工前讀了說明，又回頭改了一下才派，說明不會變成多一次審查', (t) => {
  const team = setup(t);
  for (const stage of ['implement', 'review', 'implement']) enter(team, stage);
  team.dispatch('review', 'demo', 'approve-fixture');
  assert.deepEqual(shown(team), [
    ['implement', 'commander', 'done'],
    ['review', 'team', 'done'],
  ]);
});

test('改版前的派工沒有 ID，接著自己做時清單和明細說法一致', (t) => {
  const team = setup(t);
  team.dispatch('review', 'demo', 'approve-fixture');
  const { runId: _, ...old } = JSON.parse(readFileSync(team.stateFile('demo'), 'utf8'));
  writeFileSync(team.stateFile('demo'), JSON.stringify(old));
  rmSync(join(dirname(team.stateFile('demo')), 'runs'), { recursive: true });
  for (const stage of ['review', 'implement']) {
    enter(team, stage);
    const { status, phase } = team.find('demo');
    assert.deepEqual([phase, 'commander', status], shown(team).at(-1));
  }
});

test('沒開成的派工被下一次蓋掉，之間自己做的還是排在下一次前面', (t) => {
  const team = setup(t);
  team.dispatch('search', 'demo', 'brief');
  enter(team, 'plan');
  const dispatched = JSON.parse(readFileSync(team.stateFile('demo'), 'utf8'));
  // 還沒建立資料夾就失敗的派工，只有 state.json 裡有。時間和上一次在同一秒。
  const failed = {
    ...dispatched,
    runId: dispatched.runId.slice(0, -4) + 'ffff',
    outcome: 'failed',
  };
  writeFileSync(team.stateFile('demo'), JSON.stringify(failed));
  enter(team, 'implement');
  assert.equal(team.find('demo').status, 'started');
  team.dispatch('review', 'demo', 'approve-fixture');
  assert.equal(team.find('demo').status, 'done');
  assert.deepEqual(shown(team), [
    ['search', 'team', 'done'],
    ['plan', 'commander', 'done'],
    ['implement', 'commander', 'done'],
    ['review', 'team', 'done'],
  ]);
});

test('派工的紀錄不見了就列出檔案位置，不猜狀態，下次派工後恢復正常', (t) => {
  const team = setup(t);
  team.dispatch('review', 'demo', 'approve-fixture');
  const { id } = team.find('demo');
  const file = team.stateFile('demo');
  rmSync(file);
  enter(team, 'implement');
  const { tasks, unreadable } = team.list();
  assert.deepEqual([tasks, unreadable], [[], [file]]);
  const { status, stderr } = team.call(['show', id], '');
  assert.notEqual(status, 0);
  assert.ok(stderr.includes(file), stderr);

  team.dispatch('review', 'demo', 'approve-fixture');
  assert.deepEqual(team.list().unreadable, []);
  assert.deepEqual(
    shown(team).map(([phase, executor]: string[]) => [phase, executor]),
    [
      ['review', 'team'],
      ['implement', 'commander'],
      ['review', 'team'],
    ],
  );
});

test('任務的開始時間是最先發生的那一筆，派工後不會往前跳', (t) => {
  const team = setup(t);
  /** 把主對話的紀錄改到派工的同一秒，派工的 ID 只記到秒。 */
  function moveToDispatchSecond(task: string) {
    const [run] = globSync('runs/*', { cwd: dirname(team.stateFile(task)) });
    const [, date, time] = /(\d{8})-(\d{6})/.exec(run!)!;
    const digits = [date!.slice(0, 4), date!.slice(4, 6), date!.slice(6)].join('-');
    const second = `${digits}T${time!.match(/../g)!.join(':')}`;
    const file = join(dirname(team.stateFile(task)), 'stages.ndjson');
    const entry = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...entry, at: `${second}.200Z` }));
    return second;
  }
  enter(team, 'implement', 'own-first');
  team.dispatch('review', 'own-first', 'approve-fixture');
  const ownFirst = moveToDispatchSecond('own-first');
  assert.equal(team.find('own-first').startedAt, `${ownFirst}.200Z`);

  team.dispatch('review', 'team-first', 'approve-fixture');
  enter(team, 'implement', 'team-first');
  const teamFirst = moveToDispatchSecond('team-first');
  assert.equal(team.find('team-first').startedAt, `${teamFirst}.000Z`);
  // 派工先寫 state.json 才建立資料夾，中間讀說明也一樣。
  rmSync(join(dirname(team.stateFile('team-first')), 'runs'), { recursive: true });
  assert.equal(team.find('team-first').startedAt, `${teamFirst}.000Z`);
});

test('平行派出去的算同一個階段，之後主對話自己搜尋照樣列', (t) => {
  const team = setup(t);
  team.ok(['config', 'set', 'search', 'sonnet', 'high']);
  enter(team, 'explore');
  team.ok(['explore', '--complex', '--task', 'demo', ...HEADLESS], 'brief');
  const { stages } = team.show(team.find('demo').id);
  assert.deepEqual(stages.map(({ role }: { role: string }) => role).sort(), ['explore', 'search']);
  assert.ok(stages.every(({ executor }: Shown) => executor === 'team'));
  enter(team, 'explore');
  assert.equal(team.find('demo').status, 'done', '只是重看說明');
  enter(team, 'search');
  assert.deepEqual([team.find('demo').status, team.find('demo').phase], ['started', 'search']);
  assert.deepEqual(shown(team).at(-1), ['search', 'commander', 'started']);
  assert.equal(shown(team).length, 3);
});

test('Worker 還在跑時先讀下一步的說明，任務照 Worker 的狀態', async (t) => {
  const team = setup(t);
  await dispatchSlowly(team, 'demo', 'search');
  enter(team, 'implement');
  const running = team.find('demo', BACKGROUND);
  assert.deepEqual([running.status, running.phase], ['running', 'search']);
  team.release();
  await until(() => team.find('demo', BACKGROUND).status !== 'running', 'Worker 交付');
  const delivered = team.find('demo');
  assert.deepEqual([delivered.status, delivered.phase], ['done', 'search']);
});

test('沒有任務、不是階段的說明，和 begin 的任務都不記', (t) => {
  const team = setup(t);
  team.call(['guide', 'implement'], '');
  team.call(['guide', '--task', 'demo'], '');
  team.call(['guide', 'implement', '--task', 'demo', '--dry-run'], '');
  // test 是派工才用的角色，自己寫測試算在實作。
  for (const stage of ['report', 'parallel', 'test']) enter(team, stage);
  assert.deepEqual(team.list().tasks, []);

  team.begin('flow', '--without', 'plan');
  enter(team, 'implement', 'flow');
  assert.deepEqual(notes(team), []);
  assert.equal(team.find('flow').status, 'ready');
});

test('先談過才用 begin 的任務，談的階段列在前面，狀態照流程', (t) => {
  const team = setup(t);
  enter(team, 'discuss');
  team.begin('demo', '--without', 'plan');
  const { status, phase, kind } = team.find('demo');
  assert.deepEqual([status, phase, kind], ['ready', 'implement', 'flow']);
  assert.deepEqual(shown(team), [
    ['discuss', 'commander', 'done'],
    ['implement', 'team', 'pending'],
    ['review', 'team', 'pending'],
    ['e2e', 'team', 'pending'],
  ]);
});

test('紀錄寫不進去時說明照樣印，只提醒沒有記', (t) => {
  const team = setup(t);
  enter(team, 'plan', 'first');
  const project = dirname(dirname(notes(team)[0]!));
  chmodSync(project, 0o500);
  try {
    const { status, stdout, stderr } = team.call(['guide', 'implement', '--task', 'demo'], '');
    assert.equal(status, 0);
    assert.match(stdout, /^# 實作/);
    assert.match(stderr, /沒有記/);
  } finally {
    chmodSync(project, 0o700);
  }
});

test('派工的紀錄壞掉時說明照樣印，提醒裡不帶出內容', (t) => {
  const team = setup(t);
  team.dispatch('review', 'demo', 'approve-fixture');
  writeFileSync(team.stateFile('demo'), 'SECRET-CONTENT');
  const { status, stdout, stderr } = team.call(['guide', 'implement', '--task', 'demo'], '');
  assert.equal(status, 0);
  assert.match(stdout, /^# 實作/);
  assert.match(stderr, /沒有記/);
  assert.doesNotMatch(stderr, /SECRET/);
});

test('有一行寫壞了，其他階段照列，檔案位置另外列出', (t) => {
  const team = setup(t);
  enter(team, 'plan');
  const [file] = notes(team);
  appendFileSync(file!, '\n{"stage": "SECRET'); // 寫到一半斷掉，下一筆不會接在它後面。
  enter(team, 'implement');
  const listed = team.list();
  assert.deepEqual(listed.unreadable, [file]);
  assert.equal(listed.tasks[0].phase, 'implement');
  const detail = team.show(listed.tasks[0].id);
  assert.deepEqual(detail.unreadable, [file]);
  assert.equal(detail.stages.length, 2);
  assert.doesNotMatch(JSON.stringify([listed, detail]), /SECRET/);

  team.dispatch('review', 'demo', 'approve-fixture');
  chmodSync(file!, 0o000);
  const partial = team.list();
  assert.deepEqual([partial.tasks[0].status, partial.unreadable], ['done', [file]]);
  chmodSync(file!, 0o600);
  assert.deepEqual(shown(team).at(-1), ['review', 'team', 'done']);
});

test('主對話的紀錄一行都讀不懂，又沒派過工，就只列出檔案位置', (t) => {
  const team = setup(t);
  enter(team, 'plan');
  const [file] = notes(team);
  writeFileSync(file!, 'SECRET-CONTENT\n');
  const empty = team.list();
  assert.deepEqual([empty.tasks, empty.unreadable], [[], [file]], '一行都讀不到就沒有東西可以列');
});

test('只有主對話做過的任務，也照最後一次動過的時間篩選', (t) => {
  const team = setup(t);
  enter(team, 'implement');
  const [file] = notes(team);
  const old = new Date(Date.now() - 8 * DAY_MS);
  utimesSync(file!, old, old);
  assert.deepEqual(team.list().tasks, []);
  assert.equal(team.list('--days', '9').tasks[0].updatedAt, old.toISOString());

  team.dispatch('review', 'demo', 'approve-fixture');
  utimesSync(team.stateFile('demo'), old, old);
  enter(team, 'final-check');
  assert.equal(team.list().tasks.length, 1, '兩種紀錄只要有一種最近動過就列');
});

test('任務名稱不對就說明，不會寫到別的地方', (t) => {
  const team = setup(t);
  const { status, stdout } = team.call(['guide', 'plan', '--task', '../../escape'], '');
  assert.notEqual(status, 0);
  assert.equal(stdout, '');
  assert.equal(existsSync(team.records), false);
});

test('單獨派工照常用同一個 ID，派工紀錄的內容不受影響', (t) => {
  const plain = setup(t);
  const noted = setup(t);
  enter(noted, 'implement');
  const state = (team: Team) => {
    team.call(['review', '--task', 'demo', ...HEADLESS], 'approve-fixture');
    const saved = JSON.parse(readFileSync(team.stateFile('demo'), 'utf8'));
    return { ...saved, runId: null, terminalName: null, durationMs: null };
  };
  assert.deepEqual(state(noted), state(plain));
});
