import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advance, checkStage, decide, startGate, type Gate } from '../skills/team/scripts/gate.ts';
import type { Role } from '../skills/team/scripts/config.ts';
import type { Adjustment } from '../skills/team/scripts/flow.ts';
import { workflow } from '../skills/team/scripts/workflow.ts';

function checks(verdict: string | undefined, evidence: string[]) {
  return [
    { item: '匯出 CSV', result: verdict === 'fail' ? 'fail' : 'pass', evidence: evidence.join() },
  ];
}
function step(gate: Gate, verdict?: string, evidence: string[] = ['verified'], blocked = false) {
  const finalCheck = gate.next!.role === 'e2e';
  return advance(gate, {
    ...gate.next!,
    alias: 'opus',
    effort: 'medium',
    runId: 'run-20260101-120000-0000',
    outcome: blocked ? 'needs_decision' : 'done',
    report: {
      summary: 'report',
      status: blocked ? 'needs_decision' : 'done',
      ...(finalCheck ? { checks: checks(verdict, evidence) } : { verdict, evidence }),
    },
    tokens: null,
    durationMs: 10,
    resumed: false,
  });
}
const phases = (gate: Gate) => gate.queue.map(({ phase }) => phase);

test('資安審查或最後驗證退回，修完從審查重跑到最後驗證', () => {
  const { stages, tier, complex } = workflow('auto', ['sensitive'], false);
  const reviewed = step(step(step(step(startGate(stages, tier, complex)), 'approve')), 'approve');
  assert.deepEqual(phases(reviewed), ['security', 'e2e']);
  const repair = ['fix', 're-review', 'security-recheck'];
  assert.deepEqual(phases(step(reviewed, 'request_changes')), [...repair, 'e2e']);
  assert.deepEqual(phases(step(step(reviewed, 'approve'), 'fail')), [...repair, 'e2e-retest']);
  assert.equal(step(step(reviewed, 'approve'), 'pass').status, 'approved');
});
test('輕量審查退回，修完直接複審，不多排補測試', () => {
  const { stages, tier, complex } = workflow('auto', ['light'], false);
  const rejected = step(step(startGate(stages, tier, complex)), 'request_changes');
  assert.deepEqual(phases(rejected), ['fix', 're-review', 'e2e']);
});
test('審查規劃退回，設計和繪圖跟著新的規劃重做，再複審', () => {
  const { stages, tier, complex } = workflow('auto', ['sensitive', 'design', 'images'], false);
  const drawn = step(step(step(startGate(stages, tier, complex))));
  assert.equal(drawn.next?.role, 'plan-review');
  assert.deepEqual(phases(step(drawn, 'request_changes')).slice(0, 5), [
    'revise',
    'redesign',
    'redraw',
    'plan-recheck',
    'implement',
  ]);
});
function finalCheck(report: object) {
  const gate = startGate(['implement', 'e2e'], 'standard', false);
  return advance(step(gate), {
    role: 'e2e',
    phase: 'e2e',
    alias: 'opus',
    effort: 'medium',
    runId: 'run-20260101-120000-0000',
    outcome: 'done',
    report: { status: 'done', summary: 'checked', ...report },
    tokens: null,
    durationMs: 10,
    resumed: false,
  });
}
test('最後驗證照核准頁有一條沒過才退回，探索看到的問題和沒驗到的不退回', () => {
  const passed = { item: '匯出 CSV', result: 'pass', evidence: 'a.png' };
  const observations = [{ issue: '手機寬度按鈕被切掉', steps: '寬度 375 打開列表' }];
  const accepted = finalCheck({
    checks: [passed, { item: '寄信', result: 'not_checked', evidence: '本機沒有寄信服務' }],
    observations,
  });
  assert.equal(accepted.status, 'approved');
  assert.equal(accepted.history.at(-1)?.verdict, 'pass');
  const failed = { item: '沒有權限', result: 'fail', evidence: 'GET /export 回 200' };
  const rejected = finalCheck({ checks: [passed, failed], observations });
  assert.equal(rejected.next?.phase, 'fix');
  assert.equal(rejected.history.at(-1)?.verdict, 'fail');
});
test('最後驗證沒有一條驗到，或寫過了卻沒有證據，都停下來', () => {
  const none = finalCheck({ checks: [{ item: '匯出', result: 'not_checked', evidence: '' }] });
  assert.equal(none.status, 'paused');
  assert.match(none.reason!, /沒有一條/);
  const blank = finalCheck({ checks: [{ item: '匯出', result: 'pass', evidence: ' ' }] });
  assert.equal(blank.status, 'paused');
  assert.match(blank.reason!, /證據/);
});
test('改版前排好的任務照原本的步驟和順序走完，退回也照原本的順序重跑', () => {
  let g = startGate(
    ['plan', 'plan-review', 'implement', 'test', 'e2e', 'review', 'security'],
    'complex',
    true,
    'owner',
  );
  g = step(step(g), 'request_changes');
  assert.deepEqual(
    g.queue.slice(0, 2).map((x) => x.phase),
    ['revise', 'plan-recheck'],
  );
  assert.equal(step(step(g), 'request_changes').status, 'blocked');
  g = step(step(g), 'approve');
  g = step(step(step(step(step(g), 'pass'), 'pass'), 'approve'), 'request_changes');
  assert.deepEqual(
    g.queue.map((x) => x.phase),
    ['fix', 'retest', 'e2e-retest', 're-review', 'security-recheck'],
  );
  assert.throws(() => checkStage(g, 'implement', 'wrong', false));
  g = step(step(step(step(g), 'pass'), 'pass'), 'approve');
  assert.equal(step(g, 'approve').status, 'approved');
});
test('測試失敗必須先修，環境受阻及空證據不能通過', () => {
  const g = step(startGate(['implement', 'test', 'review'], 'standard', false));
  const failed = step(g, 'fail');
  assert.equal(failed.next?.phase, 'fix');
  const paused = step(g, 'fail', [], true);
  assert.equal(paused.status, 'paused');
  assert.throws(() => checkStage(paused, 'test', undefined, false));
  checkStage(paused, 'test', undefined, true);
  assert.equal(step(g, 'pass', []).status, 'paused');
  assert.equal(step(step(g, 'pass'), 'approve', [' ']).status, 'paused');
});
test('預算依已回報用量跨階段暫停，不消耗修正機會', () => {
  const gate = startGate(['implement', 'review'], 'light', false);
  gate.tokenBudget = 10;
  const over = advance(gate, {
    ...gate.next!,
    runId: 'run-20261221-130000-1111',
    alias: 'opus',
    effort: 'medium',
    outcome: 'done',
    tokens: 12,
    resumed: false,
    durationMs: 100,
    report: { status: 'done', summary: 'implemented' },
  });
  assert.equal(over.status, 'paused');
  assert.equal(over.next?.role, 'review');
  assert.equal(over.knownTokens, 12);
  assert.throws(() => checkStage(over, 'review', undefined, false));
  checkStage(over, 'review', undefined, true);
});

function begin(signals: string[], adjustment?: Adjustment) {
  const plan = workflow('auto', signals, false, 'auto', adjustment);
  return startGate(plan.stages, plan.tier, plan.complex, undefined, plan.approval);
}
const approved = (signals: string[]) => {
  let gate = begin(signals);
  while (gate.status === 'ready') gate = step(gate, 'approve');
  return decide(gate, 'approve');
};
/** 一路照結論走，停下來為止。 */
const run = (gate: Gate, ...verdicts: string[]) =>
  verdicts.reduce((current, verdict) => step(current, verdict), gate);

test('標準和完整規劃完停下來等核准，這時派實作會被拒絕，核准後才能派', () => {
  for (const signals of [[], ['design'], ['architecture'], ['sensitive']]) {
    let gate = begin(signals);
    const planning = gate.stages.slice(0, gate.stages.indexOf('implement'));
    for (const role of planning) {
      assert.equal(gate.next?.role, role, signals.join());
      gate = step(gate, 'approve');
    }
    assert.equal(gate.status, 'awaiting_approval', signals.join());
    assert.equal(gate.next, null);
    assert.throws(() => checkStage(gate, 'implement', undefined, false), /核准/);
    assert.throws(() => checkStage(gate, 'implement', undefined, true), /核准/);
    const next = decide(gate, 'approve');
    assert.equal(next.status, 'ready');
    checkStage(next, 'implement', undefined, false);
    assert.equal(next.decisions.at(-1)?.kind, 'approve');
  }
});
test('輕量不停，標準拿掉規劃就沒有東西要核准', () => {
  assert.equal(begin(['light']).next?.role, 'implement');
  assert.equal(step(begin(['light'], { with: ['plan'] })).next?.role, 'implement');
  assert.equal(begin([], { without: ['plan'] }).next?.role, 'implement');
});
test('核准之後退回修正，不會再問一次', () => {
  let gate = approved(['sensitive']);
  gate = run(gate, 'ok', 'request_changes');
  assert.equal(gate.next?.phase, 'fix');
  gate = run(gate, 'ok', 'approve', 'approve', 'pass');
  assert.equal(gate.status, 'approved');
});
test('審查規劃退回，規劃改一次，還沒過就停在核准，要寫原因才能接受', () => {
  let gate = run(begin(['sensitive']), 'ok', 'request_changes');
  assert.equal(gate.next?.phase, 'revise');
  gate = run(gate, 'ok', 'request_changes');
  assert.equal(gate.status, 'awaiting_approval');
  assert.match(gate.reason!, /沒解決/);
  assert.throws(() => decide(gate, 'approve'), /沒解決/);
  assert.throws(() => decide(gate, 'accept', ' '), /原因/);
  const accepted = decide(gate, 'accept', '匯出量小，先不分頁');
  assert.equal(accepted.next?.role, 'implement');
  assert.deepEqual(
    accepted.decisions.map(({ kind, phase, reason }) => ({ kind, phase, reason })),
    [{ kind: 'accept', phase: 'plan-recheck', reason: '匯出量小，先不分頁' }],
  );
  const again = decide(gate, 'fix', '補上分頁');
  assert.deepEqual(phases(again).slice(0, 3), ['revise', 'plan-recheck', 'implement']);
  assert.equal(run(again, 'ok', 'approve').status, 'awaiting_approval');
  assert.equal(run(again, 'ok', 'request_changes').status, 'awaiting_approval');
});
test('核准前想改規劃，寫原因就回到規劃，改完再停下來等核准', () => {
  const gate = step(begin(['design']));
  const waiting = step(gate);
  assert.equal(waiting.status, 'awaiting_approval');
  assert.throws(() => decide(waiting, 'accept', '沒差'), /approve/);
  const again = decide(waiting, 'fix', '改用抽屜');
  assert.deepEqual(phases(again).slice(0, 3), ['revise', 'redesign', 'implement']);
  assert.equal(run(again, 'ok', 'ok').status, 'awaiting_approval');
});
test('審查、資安審查、最後驗證合起來退回修兩次，第三次停下來', () => {
  let gate = run(approved(['sensitive']), 'ok', 'request_changes');
  gate = run(gate, 'ok', 'approve', 'request_changes');
  assert.equal(gate.status, 'ready', '第二次退回還會修');
  assert.deepEqual(phases(gate), ['fix', 're-review', 'security-recheck', 'e2e']);
  gate = run(gate, 'ok', 'approve', 'approve', 'fail');
  assert.equal(gate.status, 'blocked');
  assert.match(gate.reason!, /3 次/);
  assert.throws(() => checkStage(gate, 'implement', undefined, true), /決定/);
});
test('審查規劃退回的次數另外算，不會用掉程式的', () => {
  let gate = run(begin(['sensitive']), 'ok', 'request_changes', 'ok', 'approve');
  gate = run(decide(gate, 'approve'), 'ok', 'request_changes', 'ok', 'request_changes');
  assert.equal(gate.status, 'ready');
  assert.equal(gate.next?.phase, 'fix');
});
test('停下來後選再修一次或接受差異，都要寫原因，紀錄留在任務裡', () => {
  const light = begin(['light']);
  const rejected = ['ok', 'request_changes'];
  const blocked = run(light, ...rejected, ...rejected, ...rejected);
  assert.equal(blocked.status, 'blocked');
  for (const kind of ['fix', 'accept'] as const) {
    assert.throws(() => decide(blocked, kind), /原因/);
    assert.throws(() => decide(blocked, kind, '  '), /原因/);
  }
  assert.throws(() => decide(blocked, 'approve'), /fix.*accept/);

  const fixing = decide(blocked, 'fix', '只剩一個，再修一次');
  assert.deepEqual(phases(fixing), ['fix', 're-review', 'e2e']);
  assert.equal(run(fixing, ...rejected).status, 'blocked', '再退回還是停下來問');

  const accepting = decide(blocked, 'accept', '舊瀏覽器不支援');
  assert.deepEqual(phases(accepting), ['e2e'], '接受之後從下一步繼續');
  const done = step(accepting, 'pass');
  assert.equal(done.status, 'approved');
  const [decision] = done.decisions;
  assert.equal(decision?.phase, 're-review');
  assert.equal(decision?.reason, '舊瀏覽器不支援');
  assert.ok(decision?.runId);
});
test('接受最後一步的差異，流程就算走完', () => {
  const failed = ['ok', 'approve', 'fail'];
  const blocked = run(begin(['light']), ...failed, ...failed, ...failed);
  assert.equal(blocked.status, 'blocked');
  assert.equal(decide(blocked, 'accept', '這台測試機沒有寄信').status, 'approved');
});
test('還能往下走的任務不接受決定', () => {
  for (const kind of ['approve', 'fix', 'accept'] as const)
    assert.throws(() => decide(begin(['light']), kind, '原因'), /沒有停下來/);
});
test('改版前停住的任務也能接著走，不會多出核准', () => {
  const rejected = { outcome: 'done', verdict: 'request_changes' } as const;
  const entry = (role: Role, phase: string, rest: object = { outcome: 'done' }) => ({
    ...{ role, phase, alias: 'opus', effort: 'medium', tokens: null, durationMs: 1 },
    ...{ runId: 'run-20260101-120000-0000' as const, resumed: false, outcome: 'done' },
    ...rest,
  });
  const old = (stages: Role[], history: Gate['history']): Gate => ({
    ...startGate(stages, 'complex', true),
    ...{ history, status: 'blocked', queue: [], next: null, reason: '已退回' },
  });
  const code = old(
    ['implement', 'test', 'review'],
    [
      entry('implement', 'fix'),
      entry('test', 'retest', { outcome: 'done', verdict: 'pass' }),
      entry('review', 're-review', rejected),
    ],
  );
  assert.deepEqual(phases(decide(code, 'fix', '再一次')), ['fix', 'retest', 're-review']);
  assert.equal(decide(code, 'accept', '可以接受').status, 'approved');

  const plan = old(
    ['plan', 'plan-review', 'implement', 'review'],
    [entry('plan', 'revise'), entry('plan-review', 'plan-recheck', rejected)],
  );
  assert.deepEqual(phases(decide(plan, 'accept', '可以接受')), ['implement', 'review']);
  const fixing = decide(plan, 'fix', '再一次');
  assert.deepEqual(phases(fixing), ['revise', 'plan-recheck', 'implement', 'review']);
  assert.equal(run(fixing, 'ok', 'approve').next?.role, 'implement');
});
test('規劃做完剛好超過預算，停在核准並提醒，不用另外重試', () => {
  const gate = begin([]);
  gate.tokenBudget = 10;
  const over = advance(gate, {
    ...{ role: 'plan', phase: 'plan', alias: 'opus', effort: 'medium', outcome: 'done' },
    ...{ runId: 'run-20261221-130000-1111', tokens: 12, resumed: false, durationMs: 1 },
    report: { status: 'done', summary: 'planned' },
  });
  assert.equal(over.status, 'awaiting_approval');
  assert.match(over.reason!, /預算/);
  assert.equal(decide(over, 'approve').status, 'ready');
});
