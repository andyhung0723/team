import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createSandbox } from './team-cli-support.ts';

const COMMANDER = ['--session', 'commander', '--task', 'demo'];
const HEADLESS = ['--runtime', 'headless', '--model', 'sonnet'];

function setup(t: TestContext) {
  const sandbox = createSandbox(t);
  const background = { TEST_BACKGROUND: '1' };
  function run(args: string[], input = '', environment = {}) {
    const { status, stdout, stderr } = sandbox.call([...args, ...COMMANDER], input, environment);
    return { status, error: stderr, output: stdout ? JSON.parse(stdout) : undefined };
  }
  function ok(args: string[], input = '', environment = {}) {
    const { status, error, output } = run(args, input, environment);
    assert.equal(status, 0, error);
    return output;
  }
  const dispatch = (role: string, input: string, ...flags: string[]) =>
    ok([role, ...HEADLESS, ...flags], input);
  const launches = () => sandbox.hcCalls().filter(([command]) => command === 'run');
  return { ...sandbox, run, ok, dispatch, launches, background };
}
type Team = ReturnType<typeof setup>;

async function until(condition: () => boolean, message: string) {
  for (let tries = 0; tries < 200; tries += 1) {
    if (condition()) return;
    await delay(50);
  }
  assert.fail('等不到：' + message);
}

function taskDirectory({ work, home }: Team) {
  const root = join(home, '.local/share/claude-team/work/projects');
  assert.ok(existsSync(root), work);
  return join(root, readdirSync(root)[0]!, 'demo');
}

/** 派出去之後砍掉派工的程式，Worker 繼續跑。 */
async function interrupt(team: Team, role: string, input: string) {
  const before = team.received().length;
  const commander = team.start([role, ...HEADLESS, ...COMMANDER], input);
  await until(() => team.received().length > before, 'Worker 收到簡報');
  assert.match(team.run(['continue'], '', team.background).error, /執行中/, '還在跑不能接手');
  assert.match(team.run(['continue', '--dry-run']).error, /執行中/, '預覽也一樣');
  commander.kill('SIGKILL');
  await once(commander, 'exit');
}

test('規劃完停下來等核准，核准後才派得出實作，只有原本的對話能核准', (t) => {
  const team = setup(t);
  assert.equal(team.ok(['begin']).workflow.next.role, 'plan');
  const planned = team.dispatch('plan', 'plan-fixture');
  assert.equal(planned.workflow.status, 'awaiting_approval');
  assert.equal(planned.accepted, false);

  const early = team.run(['implement', ...HEADLESS], 'brief');
  assert.notEqual(early.status, 0);
  assert.match(early.error, /核准/);
  assert.match(team.run(['continue']).error, /approve/);
  const stranger = team.call(
    ['continue', 'approve', '--task', 'demo', '--session', 'stranger'],
    '',
  );
  assert.match(stranger.stderr, /不同的/);
  assert.equal(team.launches().length, 1);

  assert.equal(team.ok(['continue', 'approve', '--dry-run']).workflow.status, 'ready');
  assert.equal(team.ok(['status']).workflow.status, 'awaiting_approval', '預覽不改紀錄');
  assert.equal(team.ok(['continue', 'approve']).workflow.next.role, 'implement');
  assert.equal(team.dispatch('implement', 'brief').workflow.next.role, 'review');
});

test('規格還沒寫成檔案之前，照規劃做的步驟都拿到完整的規劃，不是截斷的摘要', (t) => {
  const team = setup(t);
  const received = (role: string, input: string, ...flags: string[]) => {
    team.dispatch(role, input, ...flags);
    const lines = team.received().at(-1)!.stdin.split('\n');
    const plan = lines.find((line) => line.startsWith('{') && line.includes('"approach"'));
    return plan && JSON.parse(plan);
  };
  team.ok(['begin', '--signal', 'ambiguous', '--signal', 'design']);
  assert.equal(received('plan', 'long-plan'), undefined, '第一次規劃，前面沒有東西');
  const review = ['--model', 'opus'];
  for (const [role, input, flags] of [
    ['design', 'brief', []],
    ['plan-review', 'reject-fixture', review],
    ['plan', 'long-plan', ['--fresh']],
    ['design', 'brief', []],
    ['plan-review', 'approve-fixture', review],
  ] as const) {
    const plan = received(role, input, ...flags);
    assert.equal(plan?.steps.length, 40, role);
    assert.equal(plan.steps[39].title, '第 40 步');
    assert.deepEqual(plan.acceptance_criteria, ['下載得到檔案']);
    assert.deepEqual(plan.risks, ['舊資料沒有日期']);
  }
  team.ok(['continue', 'approve']);
  assert.equal(received('implement', 'brief').steps.length, 40);
  assert.equal(received('review', 'approve-fixture'), undefined, '審查看規格和差異');
});

test('第三次退回停下來，修正和接受都要寫原因，後面的步驟和驗收看得到', (t) => {
  const team = setup(t);
  team.ok(['begin', '--signal', 'light']);
  const reject = () => {
    team.dispatch('implement', 'evidence-fixture');
    return team.run(['review', ...HEADLESS], 'reject-fixture');
  };
  assert.equal(reject().status, 0);
  assert.equal(reject().status, 0);
  const third = reject();
  assert.equal(third.status, 2);
  assert.equal(third.output.workflow.status, 'blocked');
  assert.equal(third.output.report.findings[0].issue, 'lost contrast', '附上沒解決的意見');

  assert.match(team.run(['continue', 'fix']).error, /原因/);
  assert.match(team.run(['continue', 'approve']).error, /accept/);
  assert.match(team.run(['continue', 'skip'], '原因').error, /approve.*fix.*accept/);
  assert.equal(team.ok(['continue', 'fix'], '對比要到 4.5').workflow.next.phase, 'fix');
  assert.equal(reject().status, 2);
  const fixing = team.received().at(-2)!.stdin;
  assert.ok(fixing.includes('對比要到 4.5'));
  assert.ok(fixing.includes('lost contrast'));

  const accepted = team.ok(['continue', 'accept'], '舊版畫面下個月就下架');
  assert.equal(accepted.workflow.next.role, 'e2e');
  assert.ok(team.dispatch('e2e', 'checked-fixture').accepted);
  const checking = team.received().at(-1)!.stdin;
  assert.ok(checking.includes('舊版畫面下個月就下架'));
  assert.ok(!checking.includes('lost contrast'), '最後驗證不看審查的細節');
  const { decisions } = team.ok(['verify']).workflow;
  assert.deepEqual(
    decisions.map((d: { kind: string; phase: string; reason: string }) => [
      d.kind,
      d.phase,
      d.reason,
    ]),
    [
      ['fix', 're-review', '對比要到 4.5'],
      ['accept', 're-review', '舊版畫面下個月就下架'],
    ],
  );
});

test('接受過的差異會告訴後面的審查，要核對的是還沒解決的那一次', (t) => {
  const team = setup(t);
  team.ok(['begin', '--signal', 'light', '--with', 'security']);
  const implement = () => team.dispatch('implement', 'evidence-fixture');
  const reject = (role: string) => team.run([role, ...HEADLESS], 'reject-fixture').output;
  implement();
  reject('review');
  implement();
  team.dispatch('review', 'approve-fixture');
  const { runId } = reject('security');
  implement();
  const blocked = reject('review');
  assert.equal(blocked.workflow.status, 'blocked');
  team.ok(['continue', 'accept'], '舊版畫面下個月就下架');
  team.dispatch('security', 'approve-fixture');
  const { stdin } = team.received().at(-1)!;
  assert.match(stdin, /已經接受[^]*舊版畫面下個月就下架[^]*lost contrast/);
  assert.ok(stdin.includes('原回報 ' + runId));
  assert.ok(!stdin.includes('原回報 ' + blocked.runId));
});

test('派工的程式斷掉，接回還在跑的那一次，同時接兩個只有一個成功', async (t) => {
  const team = setup(t);
  team.ok(['begin', '--signal', 'light']);
  assert.equal(team.ok(['status']).interrupted, undefined);
  await interrupt(team, 'implement', 'slow-fixture evidence-fixture');
  const status = team.ok(['status']);
  assert.equal(status.interrupted, true);
  assert.equal(status.workflow.status, 'running');
  assert.match(team.run(['implement', ...HEADLESS], 'brief').error, /continue/);

  const contenders = [1, 2].map(() => {
    const child = team.start(['continue', ...COMMANDER], '');
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    return once(child, 'close').then(([code]) => ({ code, stdout }));
  });
  await delay(700);
  team.release();
  const results = await Promise.all(contenders);
  const [winner, ...others] = results.filter(({ code }) => code === 0);
  assert.equal(others.length, 0);
  const output = JSON.parse(winner!.stdout);
  assert.deepEqual(output.report.evidence, ['pnpm test：12 過']);
  assert.equal(output.workflow.next.role, 'review');
  assert.equal(output.workflow.history.length, 1);
  assert.equal(team.launches().length, 1, '沒有另外派一個');
  assert.match(team.run(['continue']).error, /沒有停/);
});

test('斷掉期間已經交出結果，直接採用。單獨派的也一樣', async (t) => {
  const team = setup(t);
  await interrupt(team, 'review', 'slow-fixture approve-fixture');
  team.release();
  const runs = join(taskDirectory(team), 'runs');
  await until(
    () => readdirSync(runs).some((id) => existsSync(join(runs, id, 'result.json'))),
    'Worker 交出結果',
  );
  const adopted = team.ok(['continue'], '', team.background);
  assert.equal(adopted.report.verdict, 'approve');
  assert.equal(adopted.workflow, undefined);
  assert.equal(team.launches().length, 1);
  assert.equal(team.ok(['status']).outcome, 'done');
});

test('改版前單獨派的紀錄沒有記 phase，一樣採用已經交出的結果', async (t) => {
  const team = setup(t);
  await interrupt(team, 'review', 'slow-fixture approve-fixture');
  team.release();
  const directory = taskDirectory(team);
  const { phase, runtime, ...old } = team.ok(['status']);
  assert.ok(phase && runtime);
  await until(() => existsSync(join(directory, 'runs', old.runId, 'result.json')), '結果');
  delete old.interrupted;
  writeFileSync(join(directory, 'state.json'), JSON.stringify(old));
  const adopted = team.ok(['continue'], '', team.background);
  assert.equal(adopted.report.verdict, 'approve');
  assert.equal(adopted.phase, 'review');
});

test('平行派的兩個都接回來，結果合在一起', async (t) => {
  const team = setup(t);
  const flags = ['--complex', ...HEADLESS, ...COMMANDER];
  const commander = team.start(['search', ...flags], 'slow-fixture');
  await until(() => team.received().length === 2, '兩個 Worker 都收到簡報');
  commander.kill('SIGKILL');
  await once(commander, 'exit');
  team.release();
  const adopted = team.ok(['continue'], '', team.background);
  assert.equal(adopted.outcome, 'done');
  assert.equal(adopted.parallel.length, 2);
  assert.ok(adopted.parallel.every((run: { report: object }) => run.report));
  assert.equal(team.launches().length, 2);
});

test('終端機不在又沒有結果，就算失敗，可以重試同一步', async (t) => {
  const team = setup(t);
  team.ok(['begin', '--signal', 'light']);
  await interrupt(team, 'implement', 'slow-fixture');
  const { runId } = team.ok(['status']);
  const [name] = team.launches().map((args) => args[args.indexOf('--name') + 1]!);
  process.kill(team.workerPid(name!), 'SIGKILL');
  await delay(100);
  assert.ok(!existsSync(join(taskDirectory(team), 'runs', runId, 'result.json')));
  const lost = team.run(['continue'], '', team.background);
  assert.equal(lost.status, 1);
  assert.equal(lost.output.workflow.status, 'paused');
  assert.equal(lost.output.workflow.next.role, 'implement');
  assert.match(team.run(['continue']).error, /--retry/);
  assert.equal(
    team.dispatch('implement', 'evidence-fixture', '--retry').workflow.next.role,
    'review',
  );
});

test('還沒啟動 Worker 就斷掉，也算失敗，可以重試', (t) => {
  const team = setup(t);
  team.ok(['begin', '--signal', 'light']);
  const directory = taskDirectory(team);
  const state = team.ok(['status']);
  writeFileSync(
    join(directory, 'state.json'),
    JSON.stringify({
      ...{ task: 'demo', profile: 'work', role: 'implement', phase: 'implement', alias: 'opus' },
      ...{ effort: 'medium', runtime: 'interactive', runId: 'run-20260101-120000-0000' },
      ...{ provider: 'claude', model: 'claude-opus-5-6', access: 'write', outcome: 'running' },
      workflow: { ...state.workflow, status: 'running' },
    }),
  );
  mkdirSync(join(directory, 'active'));
  const gone = { pid: 999_999, started: 'gone' };
  writeFileSync(join(directory, 'active/holder-1.json'), JSON.stringify(gone));
  const lost = team.run(['continue']);
  assert.equal(lost.status, 1);
  assert.match(lost.output.detail, /還沒啟動/);
  assert.equal(lost.output.workflow.status, 'paused');
  assert.ok(!existsSync(join(directory, 'active')));
});

test('結果已經存好才斷掉，留下的鎖不會擋住下一步', (t) => {
  const team = setup(t);
  team.ok(['begin', '--signal', 'light']);
  const lock = join(taskDirectory(team), 'active');
  mkdirSync(lock);
  writeFileSync(join(lock, 'holder-1.json'), JSON.stringify({ pid: 999_999, started: 'gone' }));
  assert.equal(team.ok(['status']).interrupted, undefined);
  assert.equal(team.dispatch('implement', 'evidence-fixture').workflow.next.role, 'review');
  assert.ok(!existsSync(lock));
});

test('改版前就停住的任務，用同一個指令接著走', (t) => {
  const team = setup(t);
  team.ok(['begin', '--signal', 'light']);
  const directory = taskDirectory(team);
  const runId = 'run-20260101-120000-0000';
  mkdirSync(join(directory, 'runs', runId), { recursive: true });
  writeFileSync(
    join(directory, 'runs', runId, 'result.json'),
    JSON.stringify({ report: { summary: '退回', findings: [{ issue: 'old issue' }] } }),
  );
  const step = { runId, alias: 'sonnet', effort: 'medium', tokens: 1, durationMs: 1 };
  writeFileSync(
    join(directory, 'state.json'),
    JSON.stringify({
      ...{ task: 'demo', profile: 'work', outcome: 'done' },
      workflow: {
        ...{ owner: 'commander', tier: 'standard', complex: false, queue: [], next: null },
        ...{ status: 'blocked', reason: '已退回', knownTokens: 1, incompleteUsage: false },
        stages: ['implement', 'review'],
        history: [
          { ...step, role: 'implement', phase: 'fix', outcome: 'done', resumed: false },
          {
            ...{ ...step, role: 'review', phase: 're-review', outcome: 'done', resumed: false },
            verdict: 'request_changes',
          },
        ],
      },
    }),
  );
  assert.equal(team.ok(['continue', 'fix'], '再修一次').workflow.next.phase, 'fix');
  assert.equal(team.dispatch('implement', 'brief').workflow.next.phase, 're-review');
  assert.ok(team.received().at(-1)!.stdin.includes('old issue'));
});

test('沒有這件任務，或單獨派的任務，說明不能做什麼', (t) => {
  const team = setup(t);
  assert.match(team.run(['continue']).error, /沒有 demo 這件任務/);
  team.dispatch('review', 'approve-fixture');
  assert.match(team.run(['continue', 'accept'], '原因').error, /begin/);
  assert.match(team.run(['continue']).error, /沒有停/);
});
