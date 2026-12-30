import assert from 'node:assert/strict';
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { HEADLESS, setup } from './team-progress-support.ts';

test('show 列出一件任務的每個階段：誰做、模型、結論、時間和用量', (t) => {
  const team = setup(t);
  team.begin('demo', '--without', 'plan');
  team.dispatch('implement', 'demo', 'brief');
  team.dispatch('review', 'demo', 'reject-fixture');
  const { id } = team.find('demo');
  const shown = team.show(id);
  assert.equal(shown.task.id, id);
  assert.deepEqual(
    shown.stages.map(({ phase, role, status, verdict }: Record<string, string>) => [
      phase,
      role,
      status,
      verdict,
    ]),
    [
      ['implement', 'implement', 'done', null],
      ['review', 'review', 'changes_requested', 'request_changes'],
      ['fix', 'implement', 'pending', null],
      ['re-review', 'review', 'pending', null],
      ['e2e', 'e2e', 'pending', null],
    ],
  );
  const [done, , pending] = shown.stages;
  assert.equal(done.provider, 'claude');
  assert.equal(done.model, 'claude-sonnet-5-6');
  assert.ok(done.effort);
  assert.deepEqual(done.tokens, { input: 1, output: 1 });
  assert.ok(Date.parse(done.startedAt) <= Date.parse(done.finishedAt));
  assert.equal(pending.model, null);
  assert.equal(pending.startedAt, null);
});

test('使用者接受差異的那一步標成已接受', (t) => {
  const team = setup(t);
  team.begin('demo', '--without', 'plan');
  team.dispatch('implement', 'demo', 'brief');
  for (let round = 0; round < 2; round += 1) {
    team.dispatch('review', 'demo', 'reject-fixture');
    team.dispatch('implement', 'demo', 'brief');
  }
  team.reject('demo');
  const accept = ['continue', 'accept', '--task', 'demo', '--session', 'commander'];
  team.ok(accept, 'PRIVATE-REASON');
  const { id } = team.find('demo');
  const { stages, decisions } = team.show(id);
  const reviews = stages.filter(({ role }: { role: string }) => role === 'review');
  assert.deepEqual(
    reviews.map(({ status }: { status: string }) => status),
    ['changes_requested', 'changes_requested', 'accepted'],
  );
  assert.deepEqual(
    decisions.map(({ kind, phase }: { kind: string; phase: string }) => [kind, phase]),
    [['accept', 're-review']],
  );
});

test('預設不含簡報、回報全文和決定的原因，加 --full 才有', (t) => {
  const team = setup(t);
  team.dispatch('review', 'demo', 'PRIVATE-BRIEF reject-fixture');
  const { id } = team.find('demo');
  const secrets = /PRIVATE-BRIEF|lost contrast|已確認需求/;
  assert.doesNotMatch(JSON.stringify([team.list(), team.show(id)]), secrets);
  const [stage] = team.show(id, '--full').stages;
  assert.match(stage.brief, /PRIVATE-BRIEF/);
  assert.equal(stage.report.findings[0].issue, 'lost contrast');
});

test('show 遇到壞掉的那一次執行，其他階段照列', (t) => {
  const team = setup(t);
  for (const role of ['search', 'explore']) team.dispatch(role, 'demo', 'brief');
  const specs = globSync(join(team.records, '**/runs/*/spec.json'));
  // 名稱的尾碼是隨機的，同一秒派出去的不能用名稱分先後。
  const first = specs.find(
    (file) => JSON.parse(readFileSync(file, 'utf8')).team.worker.role === 'search',
  )!;
  writeFileSync(first, '{');
  const { stages, unreadable } = team.show(team.find('demo').id);
  assert.deepEqual(
    stages.map(({ phase }: { phase: string }) => phase),
    ['explore'],
  );
  assert.deepEqual(unreadable, [dirname(first)]);
});

test('show 遇到壞掉的紀錄，只說檔案在哪裡', (t) => {
  const team = setup(t);
  team.dispatch('search', 'demo', 'brief');
  const { id } = team.find('demo');
  writeFileSync(team.stateFile('demo'), 'SECRET-CONTENT');
  const { status, stderr } = team.call(['show', id], '');
  assert.notEqual(status, 0);
  assert.ok(stderr.includes(team.stateFile('demo')));
  assert.doesNotMatch(stderr, /SECRET/);
});

test('執行失敗的階段寫出原因', (t) => {
  const team = setup(t);
  team.call(['review', '--task', 'demo', ...HEADLESS], 'brief');
  const { id, reason } = team.find('demo');
  assert.equal(reason, 'invalid_report');
  assert.equal(team.show(id).stages[0].reason, 'invalid_report');
});

test('show 找不到任務時說明怎麼查', (t) => {
  const team = setup(t);
  for (const id of ['work/000000000000/demo', '../../etc', 'demo']) {
    const { status, stderr } = team.call(['show', id], '');
    assert.notEqual(status, 0);
    assert.match(stderr, /list/);
  }
});

test('輸出帶版本號，欄位和文件一致', (t) => {
  const team = setup(t);
  team.begin('demo', '--without', 'plan');
  team.dispatch('implement', 'demo', 'brief');
  const listed = team.list();
  const shown = team.show(listed.tasks[0].id, '--full');
  assert.equal(listed.version, 1);
  assert.equal(shown.version, 1);
  const task = [
    ...['id', 'task', 'profile', 'project', 'session', 'kind', 'tier', 'status', 'phase'],
    ...['reason', 'tokenBudget', 'terminals', 'startedAt', 'updatedAt'],
  ];
  const stage = [
    ...[
      'runId',
      'phase',
      'role',
      'executor',
      'status',
      'verdict',
      'reason',
      'provider',
      'model',
      'alias',
      'effort',
    ],
    ...['terminal', 'startedAt', 'finishedAt', 'tokens', 'brief', 'report'],
  ];
  // 拿掉欄位或改變意思，要把版本號加一。只加欄位不用。
  assert.deepEqual(Object.keys(listed), ['version', 'generatedAt', 'tasks', 'unreadable']);
  assert.deepEqual(Object.keys(listed.tasks[0]), task);
  assert.deepEqual(Object.keys(shown), [
    ...['version', 'generatedAt', 'task', 'approval', 'decisions', 'stages', 'unreadable'],
  ]);
  assert.deepEqual(Object.keys(shown.task), task);
  for (const entry of shown.stages) assert.deepEqual(Object.keys(entry), stage);

  const documented = readFileSync(new URL('../docs/progress.md', import.meta.url), 'utf8');
  for (const field of [...task, ...stage]) assert.ok(documented.includes('`' + field + '`'), field);
});
