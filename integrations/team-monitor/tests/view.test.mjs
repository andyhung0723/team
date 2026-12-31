import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

function fixture() {
  const state = {
    terminal: 't1',
    width: 276,
    panel: { hidden: false, active: 'context', px: 440 },
    copied: null,
    elapsed: 0,
    visible: true,
    revision: 0,
    pending: [],
    tasks: [],
    buttons: {},
    labels: [],
    timers: [],
    stallPolls: 0,
    stalled: { status: 'ready', flows: [] },
    terminals: [],
    agents: [],
    toasts: [],
    sounds: 0,
  };
  function element() {
    let id;
    const node = new Proxy(
      {},
      {
        get(_, key) {
          return (value) => {
            if (key === 'id') id = value;
            if (key === 'child' && typeof value === 'string') state.labels.push(value);
            if (key === 'on_click') {
              const click = () => value(null, cx);
              state.buttons[id] = click;
            }
            return node;
          };
        },
      },
    );
    return node;
  }
  const cx = {
    notify() {},
    write_to_clipboard: (value) => (state.copied = value),
    timer: {
      every(ms, fn) {
        state.timers.push({ ms, fn });
      },
    },
    spawn(fn) {
      const before = state.pending.length;
      const task = fn(cx);
      if (state.pending.length > before) state.tasks.push(task);
    },
  };
  const source = ['ui.js', 'flow.js', 'quota.js', 'environment.js', 'alerts.js', 'main.js']
    .map((name) =>
      readFileSync(new URL('../mods/team-monitor/' + name, import.meta.url), 'utf8')
        .replace(/^import [^;]+;/gm, '')
        .replace(/^export (default )?/gm, ''),
    )
    .join('\n');
  const exposed = `\n({ TeamMonitor, Alerts, arrange, columnsFor, currentRound, phaseLabel,
    flowLabel, stageLabel })`;
  const mod = runInNewContext(source + exposed, {
    View: class {},
    Date: class extends Date {
      static now = () => Date.now() + state.elapsed;
    },
    checking: () => false,
    shared: () => state.revision,
    appHome: () => '/tmp',
    home: () => '/home/me',
    focused: () => ({ terminal: state.terminal }),
    layout: () => ({
      children: [
        { id: 'sidebar', size: { px: state.width } },
        {
          id: 'panel',
          hidden: state.panel.hidden,
          size: { px: state.panel.px },
          children: [
            { id: 'panel-body', active: state.panel.active, children: [{ id: 'context' }] },
          ],
        },
      ],
    }),
    exec: (_, args) => {
      const asked = JSON.parse(args.at(-1));
      const reply = (d) => ({ code: 0, stdout: JSON.stringify(d) });
      if (asked.action === 'stalled') {
        state.stallPolls += 1;
        return Promise.resolve(reply(state.stalled));
      }
      state.asked = asked;
      return new Promise((resolve) => state.pending.push((d) => resolve(reply(d))));
    },
    div: element,
    h_flex: element,
    v_flex: element,
    TextView: {
      markdown: (_, value) => {
        state.labels.push(value);
        return element();
      },
    },
    theme: () => ({}),
    openOverlay: (spec) => (state.spec = spec),
    closeOverlay: (id) => {
      state.closed = id;
      state.toasts = state.toasts.filter((toast) => toast.id !== id);
    },
    terminals: () => state.terminals,
    agents: () => state.agents,
    notify: (toast) => {
      const id = 'toast-' + ++state.sounds;
      state.toasts.push({ id, ...toast });
      return id;
    },
    playSound: () => {},
    setShared: (_, value) => (state.revision = value),
    run: (name, args) => (state.ran = [name, args.terminal]),
    appWindow: () => ({ visible: state.visible }),
    window: { paint_path: element },
    PathBuilder: { stroke: element, fill: element },
  });
  Object.assign(state, mod);
  state.mount = (p) => {
    const view = new mod.TeamMonitor();
    view.init(p, cx);
    return view;
  };
  state.reload = (v) => {
    v.reload();
    v.tick(cx);
  };
  state.tick = () => state.timers.filter(({ ms }) => ms === 500).forEach(({ fn }) => fn(cx));
  state.finish = async (data) => {
    state.pending.shift()(data);
    await state.tasks.shift();
  };
  state.render = (v) => {
    state.labels = [];
    state.buttons = {};
    v.render(cx);
    return state.labels.join(' ');
  };
  return state;
}

const stats = { input: 100, output: 20, cacheKnown: true, cache: 40, tools: 3, kinds: { Read: 3 } };
const data = {
  status: 'ready',
  provider: 'codex',
  key: 'b/123456789',
  accountLabel: '客戶 B',
  model: 'gpt-6.3-astra',
  effort: 'high',
  context: 20,
  window: 100,
  session: stats,
  turn: { ...stats, input: 5 },
  team: { ...stats, input: 300 },
  workers: [],
  flows: [],
  flowProblem: null,
  quota: null,
};

const stage = (phase, state, fields = {}) => ({
  phase,
  state,
  own: false,
  model: 'opus',
  effort: 'medium',
  tokens: 1_200_000,
  partial: false,
  elapsedMs: 240_000,
  terminal: null,
  attempts: 1,
  parallel: false,
  ...fields,
});
const planned = (phase, state) =>
  stage(phase, state, { model: null, effort: null, attempts: 0, tokens: 0, elapsedMs: 0 });
/** 主對話自己做的，看不出模型、用量和做了多久。 */
const own = (phase, state) =>
  stage(phase, state, { own: true, model: null, effort: null, tokens: 0, elapsedMs: 0 });
const flow = {
  id: 'personal/abc/demo',
  task: 'demo',
  tier: 'standard',
  status: 'waiting_permission',
  phase: 'fix',
  reason: null,
  budget: null,
  tokens: 4_800_000,
  partial: false,
  nodes: [
    stage('implement', 'done'),
    stage('test', 'done', { attempts: 2 }),
    stage('review', 'changes_requested'),
    stage('fix', 'waiting_permission', { terminal: 't9', startedAt: Date.now() }),
    planned('retest', 'pending'),
    planned('re-review', 'pending'),
  ],
};

test('slow response from previous terminal is discarded', async () => {
  const s = fixture(),
    v = s.mount({});
  s.terminal = 't2';
  s.tick();
  await s.finish(data);
  assert.doesNotMatch(s.render(v), /codex/);
  s.tick();
  await s.finish({ status: 'unbound', provider: 'agy' });
  assert.match(s.render(v), /對話 選擇 AGY Session/);
  s.buttons.pick();
  assert.equal(s.spec.props.terminal, 't2');
});
test('a read that never returns is given up and its late reply is ignored', async () => {
  const s = fixture(),
    v = s.mount({});
  const [lost] = s.pending;
  s.elapsed = 14_000;
  s.tick();
  assert.equal(s.pending.length, 1);
  s.elapsed = 16_000;
  s.tick();
  assert.equal(s.pending.length, 2);
  lost({ status: 'error' });
  await s.tasks.shift();
  assert.match(s.render(v), /讀取中/);
  s.tick();
  assert.equal(s.pending.length, 2);
  s.pending.shift();
  await s.finish(data);
  assert.match(s.render(v), /gpt-6\.3-astra/);
});
test('first row names the tool, account, model and effort of the latest reply', async () => {
  const s = fixture(),
    v = s.mount({});
  const firstRow = async (fields) => {
    s.reload(v);
    await s.finish({ ...data, ...fields });
    return s.render(v).split(' ↗')[0];
  };
  const claude = {
    provider: 'claude',
    key: 'a/1',
    accountLabel: '客戶 A',
    model: 'claude-opus-5-6',
    effort: 'xhigh',
  };
  assert.equal(await firstRow(claude), 'Claude 客戶 A Opus 5.6  · xhigh');
  assert.equal(
    await firstRow({ ...claude, accountLabel: 'main', model: 'claude-haiku-4-5-20251001' }),
    'Claude main Haiku 4.5  · xhigh',
  );
  assert.equal(
    await firstRow({ ...claude, model: 'claude-opus-4-20250514' }),
    'Claude 客戶 A Opus 4  · xhigh',
  );
  assert.equal(await firstRow({}), 'Codex 客戶 B gpt-6.3-astra  · high');
  assert.equal(await firstRow({ accountLabel: null }), 'Codex gpt-6.3-astra  · high');
  const agy = {
    provider: 'agy',
    key: 'shared/1',
    accountLabel: null,
    model: 'gemini-4-neon-medium',
    effort: 'medium',
  };
  assert.equal(await firstRow(agy), 'AGY Gemini 4 Neon  · medium');
  assert.equal(await firstRow({ effort: null }), 'Codex 客戶 B gpt-6.3-astra');
  assert.equal(await firstRow({ model: undefined, effort: null }), 'Codex 客戶 B');
});

test('sidebar counts only the current turn of the main conversation', async () => {
  const s = fixture(),
    v = s.mount({});
  const turn = { ...stats, input: 3_380_000, output: 20_000, tools: 43 };
  const workers = [{ model: 'opus', role: 'review', stats }];
  for (const flows of [[], [flow]]) {
    s.reload(v);
    await s.finish({ ...data, turn, workers, teamPartial: true, flows });
    const drawn = s.render(v);
    assert.match(drawn, /本輪 3\.4M · 43 次工具/);
    assert.doesNotMatch(drawn, /\bIn\b|\bOut\b|Cache|320|Team|≥/);
  }
  s.reload(v);
  await s.finish({ ...data, partial: true });
  assert.match(s.render(v), /本輪 ≥25 · 3 次工具/);
});

test('every sidebar row opens its own page', async () => {
  const s = fixture(),
    v = s.mount({});
  await s.finish({ ...data, flows: [flow], quota: claude });
  s.render(v);
  const opened = (row) => {
    s.buttons[row]();
    const { view, terminal, scope } = s.spec.props;
    return [s.spec.kind, view, terminal, scope].join();
  };
  assert.equal(opened('conversation'), 'window,environment,t1,team');
  assert.equal(opened('flow'), 'window,flow,t1,team');
  assert.equal(opened('context'), 'window,usage,t1,team');
  assert.equal(opened('turn'), 'window,usage,t1,turn');
  assert.equal(opened('quota'), 'window,quota,t1,team');
});

test('narrow sidebar keeps context and flow without the running total', async () => {
  const s = fixture(),
    v = s.mount({});
  s.width = 48;
  await s.finish(data);
  assert.equal(s.render(v), 'CTX 20% 詳情');
  s.buttons.detail();
  assert.equal(s.spec.props.view, 'usage');
  s.reload(v);
  await s.finish({ ...data, flows: [flow] });
  assert.equal(s.render(v), 'CTX 20% 詳情 修正!');
  s.buttons.detail();
  assert.equal(s.spec.props.view, 'flow');
});

test('sidebar wording stays the same when there is nothing to show', async () => {
  const s = fixture();
  s.terminal = '';
  assert.match(s.render(s.mount({})), /請選取 Agent/);
  s.terminal = 't1';
  const v = s.mount({});
  assert.match(s.render(v), /讀取中…/);
  await s.finish({ status: 'inactive' });
  assert.match(s.render(v), /尚未偵測到本機 Agent/);
  s.reload(v);
  await s.finish({ status: 'error' });
  assert.match(s.render(v), /讀取失敗，稍後重試/);
  s.reload(v);
  await s.finish({ ...data, context: 96_400, window: null });
  assert.match(s.render(v), /CTX 96k 本輪/);
  s.width = 48;
  assert.equal(s.render(v), 'CTX 96k 詳情');
});

test('usage page switches between turn, conversation and team', async () => {
  const s = fixture();
  const modal = s.mount({ overlay: 'overlay', terminal: 't1', view: 'usage', data });
  assert.match(s.render(modal), /320 tokens.*Read 3/);
  s.buttons['dlg-turn']();
  assert.match(s.render(modal), /25 tokens/);
  s.buttons['dlg-session']();
  assert.match(s.render(modal), /120 tokens/);
  s.buttons.pick();
  await s.finish(data);
  await s.finish({
    status: 'choose',
    provider: 'codex',
    choices: Array.from({ length: 9 }, (_, i) => ({ label: 'choice' + i, key: data.key })),
  });
  assert.match(s.render(modal), /choice0.*1 \/ 2/);
  s.buttons.next();
  assert.match(s.render(modal), /choice8.*2 \/ 2/);
});

test('team estimates are marked on the usage page', () => {
  const s = fixture();
  const workers = [{ model: 'opus', role: 'review', stats, pending: true, partial: true }];
  const modal = s.mount({
    overlay: 'overlay',
    terminal: 't1',
    view: 'usage',
    data: { ...data, teamPartial: true, workers },
  });
  const details = s.render(modal);
  assert.match(details, /≥320 tokens/);
  assert.match(details, /TEAM WORKERS · ≥200/);
  assert.match(details, /CONTEXT ≈/);
  s.buttons['dlg-session']();
  const session = s.render(modal);
  assert.match(session, /120 tokens/);
  assert.doesNotMatch(session, /≥|部分/);
});

test('worker list includes task, repair phase and review verdict', async () => {
  const s = fixture();
  const modal = s.mount({
    overlay: 'overlay',
    view: 'usage',
    data: {
      ...data,
      workers: [
        { model: 'astra', role: 're-review', task: 'demo', status: 'request_changes', stats },
      ],
    },
  });
  assert.match(s.render(modal), /astra · re-review 退回 demo/);
});

test('sidebar shows the current round and opens the flow window', async () => {
  const s = fixture(),
    v = s.mount({});
  await s.finish({ ...data, flows: [flow] });
  assert.match(s.render(v), /修正 ! ─ 重測 ○ ─ 複審 ○/);
});

test('retired flow leaves the sidebar but stays on the flow page', async () => {
  const s = fixture(),
    v = s.mount({});
  const retired = { ...flow, status: 'done', retired: true };
  await s.finish({ ...data, flows: [retired] });
  assert.doesNotMatch(s.render(v), /修正/);
  assert.equal(s.buttons.flow, undefined);
  s.width = 48;
  assert.equal(s.render(v), 'CTX 20% 詳情');
  const page = s.mount({ overlay: 'o', view: 'flow', data: { ...data, flows: [retired] } });
  assert.match(s.render(page), /demo 全部通過/);
});

test('flow page draws stages and previews an open worker', () => {
  const s = fixture();
  const other = {
    ...flow,
    id: 'personal/def/demo',
    tier: null,
    status: 'done',
    nodes: [flow.nodes[0]],
  };
  const page = s.mount({
    overlay: 'overlay',
    view: 'flow',
    data: { ...data, flows: [flow, other] },
  });
  const drawn = s.render(page);
  assert.match(drawn, /demo 等你核准.*1 \/ 2.*標準流程 · 4\.80M tokens · Worker 合計 16 分/);
  assert.match(drawn, /測試 ×2 ✓ 1\.20M · 4 分 opus · medium/);
  assert.match(drawn, /審查 退回 ✗/);
  assert.match(drawn, /重測 ○ 尚未派工/);
  assert.equal(s.buttons['stage-0'], undefined);
  s.buttons['stage-3']();
  assert.deepEqual(s.ran, ['terminal.peek', 't9']);
  s.buttons.older();
  // 規劃在主目錄、實作在 worktree 時，會有兩件同名的任務
  assert.match(s.render(page), /demo 完成.*2 \/ 2.*單次派工/);
  s.buttons.older();
  assert.match(s.render(page), /demo 等你核准.*1 \/ 2/);
  s.buttons['page-usage']();
  assert.match(s.render(page), /320 tokens/);
});

test('waiting for the spec reads differently from a worker asking for permission', async () => {
  const s = fixture();
  const sidebar = s.mount({});
  await s.finish(data);
  const planned = (phase, state) => stage(phase, state, { attempts: 0, terminal: null });
  const waiting = {
    ...flow,
    status: 'awaiting_approval',
    phase: 'approval',
    nodes: [
      stage('plan', 'done'),
      planned('approval', 'awaiting_approval'),
      planned('implement', 'pending'),
    ],
  };
  const page = s.mount({ overlay: 'o', view: 'flow', data: { ...data, flows: [waiting] } });
  const drawn = s.render(page);
  await s.finish({ ...data, flows: [waiting] });
  assert.match(drawn, /demo 等你核准規格/);
  assert.match(drawn, /核准規格 等你 ! 看過規格再決定/);
  s.reload(sidebar);
  await s.finish({ ...data, flows: [waiting] });
  assert.match(s.render(sidebar), /規劃 ✓ ─ 核准規格 等你 ! ─ 實作 ○/);
  const longer = [...waiting.nodes, planned('review', 'pending')];
  longer.splice(1, 0, stage('plan-review', 'done'));
  s.reload(sidebar);
  await s.finish({ ...data, flows: [{ ...waiting, nodes: longer }] });
  assert.match(s.render(sidebar), /↗ 審查規劃 ✓ ─ 核准規格 等你 ! ─ 實作 ○ CTX/);
  assert.doesNotMatch(drawn, /Worker 在等你核准/);

  const alerts = new s.Alerts();
  alerts.flows = [{ ...stuck, phase: 'approval', status: 'awaiting_approval', reason: null }];
  s.agents = [{ address: 't1', status: 'done' }];
  alerts.check(0);
  alerts.check(60_000);
  assert.equal(s.toasts[0].title, '流程停在核准規格');
  assert.equal(s.toasts[0].body, 'demo · 等你核准規格');
});

test('stage names follow the flow definition', () => {
  const { phaseLabel } = fixture();
  const source = readFileSync(
    new URL('../../../skills/team/scripts/flow.ts', import.meta.url),
    'utf8',
  );
  const steps = [...source.matchAll(/role: '([\w-]+)',\s+name: '([^']+)'/g)];
  assert.ok(steps.length >= 8);
  for (const [, role, name] of steps) assert.equal(phaseLabel(role), name);
  for (const phase of ['revise', 'redesign', 'redraw', 'plan-recheck', 'e2e-retest'])
    assert.notEqual(phaseLabel(phase), phase);
  // 主對話自己做的，名稱是說明的檔名
  const guide = readFileSync(
    new URL('../../../skills/team/scripts/guide.ts', import.meta.url),
    'utf8',
  );
  const [, listed] = /export const stages = \[([^\]]+)\]/.exec(guide);
  const stages = [...listed.matchAll(/'([\w-]+)'/g)].map(([, name]) => name);
  assert.ok(stages.length >= 16);
  // 最後驗證的階段在介面裡叫 e2e
  for (const name of stages.filter((stage) => stage !== 'final-check'))
    assert.notEqual(phaseLabel(name), name);
});

test('every status Team documents has its own wording', () => {
  const { flowLabel, stageLabel } = fixture();
  const source = readFileSync(new URL('../../../docs/progress.md', import.meta.url), 'utf8');
  const rows = [...source.matchAll(/^\| `(\w+)` +\|[^|]+\| (.) +\| (.) +\|$/gm)];
  assert.ok(rows.length >= 14);
  const fallback = flowLabel({ status: 'something-new' });
  assert.equal(fallback, '無法確認');
  for (const [, status, ofTask, ofStage] of rows) {
    if (status === 'unknown') continue;
    if (ofTask === '●') assert.notEqual(flowLabel({ status }), fallback, status);
    const node = { phase: 'review', state: status };
    if (ofStage === '●') assert.notEqual(stageLabel(node), fallback, status);
  }
  assert.equal(flowLabel({ status: 'done', tier: 'light' }), '全部通過');
  assert.equal(flowLabel({ status: 'done', tier: null }), '完成');
});

test('a failed run says why in words', () => {
  const s = fixture();
  const source = readFileSync(new URL('../../../src/executor/verdict.ts', import.meta.url), 'utf8');
  const [, listed] = /export type FailureReason =([^;]+);/.exec(source);
  const codes = [...listed.matchAll(/\| '(\w+)'/g)].map(([, code]) => code);
  assert.ok(codes.length >= 9);
  for (const reason of codes) {
    const failed = { ...flow, status: 'failed', reason };
    const page = s.mount({ overlay: 'o', view: 'flow', data: { ...data, flows: [failed] } });
    assert.doesNotMatch(s.render(page), new RegExp(reason));
  }
});

test('stages of the main conversation have no model or duration', async () => {
  const s = fixture(),
    v = s.mount({});
  const nodes = [own('plan', 'done'), own('implement', 'started')];
  const mine = { ...flow, tier: null, status: 'started', phase: 'implement', tokens: 0, nodes };
  await s.finish({ ...data, flows: [mine] });
  assert.match(s.render(v), /規劃 主對話 ✓ ─ 實作 主對話 ●/);
  const handed = [...nodes.slice(0, 1), stage('review', 'running', { startedAt: Date.now() })];
  s.reload(v);
  const running = { ...mine, status: 'running', phase: 'review', nodes: handed };
  await s.finish({ ...data, flows: [running] });
  assert.match(s.render(v), /規劃 主對話 ✓ ─ 審查 ●/);
  const long = ['plan', 'plan-review', 'design'].map((phase) => stage(phase, 'done'));
  s.reload(v);
  await s.finish({ ...data, flows: [{ ...mine, nodes: [...long, own('implement', 'started')] }] });
  assert.match(s.render(v), /↗ 審查規劃 ✓ ─ 設計 ✓ ─ 實作 主對話 ● CTX/);
  const page = s.mount({ overlay: 'o', view: 'flow', data: { ...data, flows: [mine] } });
  const drawn = s.render(page);
  assert.match(drawn, /demo 已開始 主對話自己做 /);
  assert.match(drawn, /規劃 ✓ 主對話 .*實作 已開始 ● 主對話/);
  assert.doesNotMatch(drawn, /尚未派工|0 · |Worker 合計/);

  const mixed = { ...mine, status: 'done', tokens: 1_200_000 };
  mixed.nodes = [own('implement', 'done'), stage('review', 'done')];
  const both = s.mount({ overlay: 'o', view: 'flow', data: { ...data, flows: [mixed] } });
  assert.match(s.render(both), /demo 完成 單次派工 · 1\.20M tokens · Worker 合計 4 分/);
});

test('sidebar follows the task when the main conversation reads ahead', async () => {
  const s = fixture(),
    v = s.mount({});
  await s.finish(data);
  const strip = async (status, phase, nodes) => {
    s.reload(v);
    await s.finish({ ...data, flows: [{ ...flow, tier: null, status, phase, nodes }] });
    return s.render(v);
  };
  const next = own('implement', 'started');
  const review = (state) => stage('review', state, { startedAt: Date.now() });
  assert.match(
    await strip('running', 'review', [review('running'), next]),
    /↗ 審查 ● ─ 實作 主對話 ● CTX/,
  );
  const rejected = [own('implement', 'done'), review('changes_requested'), next];
  const drawn = await strip('changes_requested', 'review', rejected);
  assert.match(drawn, /↗ 實作 主對話 ✓ ─ 審查 ✗ ─ 實作 主對話 ● CTX/);
  s.width = 48;
  assert.match(s.render(v), /審查✗/);
});

test('sidebar names every stage of the main conversation and drops one to fit', async () => {
  const s = fixture(),
    v = s.mount({});
  const nodes = [
    own('plan', 'done'),
    own('implement', 'done'),
    stage('review', 'running', { startedAt: Date.now() }),
    planned('e2e', 'pending'),
  ];
  await s.finish({ ...data, flows: [{ ...flow, status: 'running', phase: 'review', nodes }] });
  assert.match(s.render(v), /↗ 實作 主對話 ✓ ─ 審查 ● ─ 最後驗證 ○ CTX/);
});

test('sidebar shows as many stages as fit and always the current one', async () => {
  const s = fixture(),
    v = s.mount({});
  const strip = async (width, phase, nodes) => {
    s.width = width;
    s.reload(v);
    await s.finish({ ...data, flows: [{ ...flow, status: 'started', phase, nodes }] });
    return s.render(v).match(/(?:─ )?(?:[^ ]+ (?:主對話 )?[✓●○](?: ─ )?)+/)[0];
  };
  await s.finish(data);
  const alone = [own('implement', 'done'), own('review', 'done'), own('e2e', 'started')];
  assert.equal(await strip(276, 'e2e', alone), '審查 主對話 ✓ ─ 最後驗證 主對話 ●');
  assert.equal(await strip(320, 'e2e', alone), '實作 主對話 ✓ ─ 審查 主對話 ✓ ─ 最後驗證 主對話 ●');
  assert.equal(await strip(200, 'e2e', alone), '最後驗證 主對話 ●');
  const sent = ['implement', 'review', 'security'].map((phase) => stage(phase, 'done'));
  sent.push(stage('e2e', 'done'));
  assert.equal(await strip(276, 'e2e', sent), '實作 ✓ ─ 審查 ✓ ─ 資安審查 ✓ ─ 最後驗證 ✓');
  assert.equal(await strip(200, 'e2e', sent), '資安審查 ✓ ─ 最後驗證 ✓');
});

test('sidebar can draw a flow whose only run is unreadable', async () => {
  const s = fixture(),
    v = s.mount({});
  const nodes = [planned('review', 'pending'), planned('e2e', 'pending')];
  await s.finish({ ...data, flows: [{ ...flow, status: 'lost', phase: 'implement', nodes }] });
  assert.match(s.render(v), /審查 ○ ─ 最後驗證 ○/);
  s.width = 48;
  assert.match(s.render(v), /審查○/);
});

test('flow page says why the flows cannot be read, other pages carry on', () => {
  const s = fixture();
  const broken = { ...data, flowProblem: '找不到安裝時用的 Node，重跑 install.py' };
  const page = s.mount({ overlay: 'o', view: 'flow', data: broken });
  assert.match(s.render(page), /找不到安裝時用的 Node，重跑 install\.py/);
  assert.doesNotMatch(s.render(page), /沒有 Team/);
  s.buttons['page-usage']();
  assert.match(s.render(page), /320 tokens/);
  const empty = s.mount({ overlay: 'o', view: 'flow', data });
  assert.match(s.render(empty), /最近 7 天沒有 Team 任務/);
});

test('status that cannot be confirmed is not drawn as interrupted', () => {
  const s = fixture();
  const nodes = [stage('implement', 'done'), stage('review', 'unknown', { startedAt: 1 })];
  const unsure = { ...flow, status: 'unknown', nodes };
  const page = s.mount({ overlay: 'o', view: 'flow', data: { ...data, flows: [unsure] } });
  const drawn = s.render(page);
  assert.match(drawn, /demo 無法確認.*連不上 Herdr/);
  assert.match(drawn, /審查 無法確認 \?/);
  assert.doesNotMatch(drawn, /中斷/);
});

test('accepted difference continues on the same line', () => {
  const { arrange } = fixture();
  const nodes = [stage('re-review', 'accepted'), stage('e2e', 'next')];
  assert.equal(arrange(nodes).at(-1).link, 'next');
});

test('headless worker shows live tool count until usage is reported', () => {
  const s = fixture();
  const headless = stage('implement', 'running', {
    tokens: 0,
    partial: true,
    elapsedMs: 0,
    startedAt: Date.now() - 360_000,
    tools: 37,
  });
  const running = { ...flow, status: 'running', tokens: 0, partial: true, nodes: [headless] };
  const page = s.mount({ overlay: 'o', view: 'flow', data: { ...data, flows: [running] } });
  assert.match(s.render(page), /用量待回報 · Worker 合計 6 分.*37 次工具 · 6 分/);
});

test('repair starts a new line and parallel runs have no arrow', () => {
  const { arrange, currentRound } = fixture();
  const shape = (nodes) => arrange(nodes).map((x) => [x.line, x.column, x.link].join());
  assert.deepEqual(shape([...flow.nodes, { end: true }]), [
    '0,0,',
    '0,1,next',
    '0,2,next',
    '1,0,repair',
    '1,1,next',
    '1,2,next',
    '1,3,next',
  ]);
  const long = Array.from({ length: 5 }, () => stage('test', 'done'));
  assert.equal(shape(long).at(-1), '1,0,wrap');
  assert.deepEqual(shape([long[0], { ...long[1], parallel: true }]), ['0,0,', '0,1,']);
  assert.equal(shape([stage('review', 'changes_requested'), { end: true }]).at(-1), '0,1,next');

  const planning = ['plan', 'plan-review', 'implement', 'test', 'e2e', 'review'];
  const at = (index) =>
    currentRound({
      phase: planning[index],
      nodes: planning.map((phase, i) =>
        stage(phase, i < index ? 'done' : i > index ? 'pending' : 'running'),
      ),
    });
  const names = (round) => [...round.nodes.map((node) => node.phase), round.current].join();
  assert.equal(names(at(0)), 'plan,plan-review,implement,test,0');
  assert.equal(names(at(2)), 'plan-review,implement,test,e2e,1');
  assert.equal(names(at(5)), 'implement,test,e2e,review,3');
});

test('window keeps following its own terminal', async () => {
  const s = fixture();
  const page = s.mount({ overlay: 'overlay', terminal: 't1', view: 'flow', data });
  s.terminal = 't2';
  s.tick();
  await s.finish({ ...data, flows: [flow] });
  assert.match(s.render(page), /demo 等你核准/);
});

test('switching session during a refresh is neither dropped nor overwritten', async () => {
  const s = fixture();
  const page = s.mount({ overlay: 'overlay', terminal: 't1', view: 'usage', data });
  s.render(page);
  s.buttons.pick();
  await s.finish({ ...data, key: 'b/stale' });
  await s.finish({
    status: 'choose',
    provider: 'codex',
    identity: 'id',
    choices: [{ label: 'recent', key: data.key, accountLabel: data.accountLabel }],
  });
  assert.match(s.render(page), /客戶 B · 123456789.*recent/);
  s.tick();
  assert.equal(s.pending.length, 0);
  s.buttons.pick0();
  await s.finish({ status: 'saved' });
  assert.equal(s.closed, undefined);
  s.tick();
  await s.finish({ ...data, flows: [flow] });
  assert.match(s.render(page), /320 tokens/);
});

test('polling stops while the app is hidden', () => {
  const s = fixture();
  s.visible = false;
  s.mount({});
  assert.equal(s.pending.length, 0);
  s.visible = true;
  s.tick();
  assert.equal(s.pending.length, 1);
});

const minutes = (n) => Date.now() + n * 60_000 + 500;
const claude = {
  provider: 'claude',
  account: 'a',
  label: '客戶 A',
  at: Date.now() - 5 * 60_000,
  failed: false,
  windows: [
    { minutes: 300, used: 88, resetsAt: minutes(80), expired: false },
    { minutes: 10080, used: 25, resetsAt: minutes(3000), expired: false },
    {
      minutes: null,
      used: 58,
      resetsAt: null,
      expired: false,
      spent: 175.29,
      limit: 300,
      currency: 'USD',
    },
  ],
};
const codex = {
  provider: 'codex',
  account: 'default',
  label: null,
  at: Date.now() - 300 * 60_000,
  failed: false,
  windows: [{ minutes: 300, used: 40, resetsAt: minutes(-60), expired: true }],
};
const agy = {
  provider: 'agy',
  account: 'Gemini',
  label: 'Gemini',
  at: minutes(-1),
  failed: true,
  windows: [],
};

test('sidebar shows the quota of the current account', async () => {
  const s = fixture(),
    v = s.mount({});
  await s.finish({ ...data, quota: claude });
  assert.deepEqual(s.asked, { terminal: 't1' });
  const drawn = s.render(v);
  assert.match(drawn, /5h.*88%.*7d.*25%/);
  assert.doesNotMatch(drawn, /額外/);
  s.buttons.quota();
  assert.equal(s.spec.props.view, 'quota');
});

test('quota page asks for every account and refreshes AGY on demand', async () => {
  const s = fixture();
  const page = s.mount({ overlay: 'o', terminal: 't1', view: 'quota', data });
  assert.match(s.render(page), /讀取中/);
  assert.deepEqual(s.asked, { terminal: 't1', quotas: true, refresh: false });
  await s.finish({ ...data, quota: claude, quotas: [claude, codex, agy] });
  const drawn = s.render(page);
  assert.match(drawn, /Claude 客戶 A 目前.*5 分前更新/);
  assert.doesNotMatch(drawn, /default|null/);
  assert.match(drawn, /88% 1 時 20 分後重置/);
  assert.match(drawn, /額外 58% \$175\.29 \/ \$300/);
  assert.match(drawn, /5h — 已過重置時間/);
  assert.match(drawn, /AGY Gemini.*讀取失敗.*尚無紀錄/);
  s.buttons.refresh();
  assert.equal(s.asked.refresh, true);
  assert.match(s.render(page), /更新中/);
  await s.finish({ ...data, quotas: [agy] });
  assert.doesNotMatch(s.render(page), /更新中/);
});

test('opening the quota page during a refresh asks again right away', async () => {
  const s = fixture();
  const page = s.mount({ overlay: 'o', terminal: 't1', view: 'usage', data });
  s.render(page);
  s.buttons['page-quota']();
  await s.finish(data);
  assert.match(s.render(page), /讀取中/);
  s.tick();
  assert.equal(s.asked.quotas, true);
});

const approval = (address, status, labels = {}) => ({
  address,
  status,
  state: 'live',
  labels: { owner: 'team', role: 'test', model: 'sol', where: 'Demo', ...labels },
});

test('worker waiting for approval notifies once and clears itself', () => {
  const s = fixture();
  const alerts = new s.Alerts();
  s.terminals = [approval('t9', 'blocked'), approval('t8', 'working')];
  alerts.check(0);
  alerts.check(1000);
  assert.equal(s.toasts.length, 0);
  alerts.check(2000);
  alerts.check(9000);
  assert.equal(s.toasts.length, 1);
  const [toast] = s.toasts;
  assert.equal(toast.title, '測試 Worker 等你核准');
  assert.equal(toast.body, 'sol · Demo');
  assert.equal(toast.action.args.terminal, 't9');
  s.terminals = [approval('t9', 'working')];
  alerts.check(10_000);
  assert.equal(s.toasts.length, 0);
  s.terminals = [approval('t9', 'blocked')];
  alerts.check(11_000);
  alerts.check(13_000);
  assert.equal(s.toasts.length, 1);
});

test('worker opened before the label was renamed still notifies', () => {
  const s = fixture();
  const alerts = new s.Alerts();
  s.terminals = [approval('t9', 'blocked', { owner: 'control-plane' })];
  alerts.check(0);
  alerts.check(2000);
  assert.equal(s.toasts.length, 1);
});

test('no approval alert for other agents or the terminal in view', () => {
  const s = fixture();
  const alerts = new s.Alerts();
  s.terminal = 't9';
  s.terminals = [approval('t9', 'blocked'), approval('t7', 'blocked', { owner: undefined })];
  alerts.check(0);
  alerts.check(5000);
  assert.equal(s.sounds, 0);
  s.visible = false;
  s.terminals = [approval('t6', 'blocked')];
  alerts.check(6000);
  alerts.check(8000);
  assert.equal(s.sounds, 1);
});

const stuck = {
  key: 'k',
  task: 'demo',
  phase: 'review',
  status: 'paused',
  reason: 'needs_decision',
  updatedAt: 1,
  terminal: 't1',
};

test('stalled flow notifies after a minute unless the conversation was seen', () => {
  const s = fixture();
  const alerts = new s.Alerts();
  alerts.flows = [stuck];
  const main = (status) => (s.agents = [{ address: 't1', status }]);
  main('working');
  alerts.check(0);
  main('done');
  alerts.check(100_000);
  alerts.check(150_000);
  assert.equal(s.toasts.length, 0);
  alerts.check(160_000);
  assert.equal(s.toasts[0].title, '流程停在審查');
  assert.equal(s.toasts[0].body, 'demo · Worker 需要你決定');
  main('idle');
  alerts.check(161_000);
  assert.equal(s.toasts.length, 0);
  main('done');
  alerts.check(300_000);
  alerts.check(400_000);
  assert.equal(s.sounds, 1);
});

test('stalled flows wait while Team cannot be asked', async () => {
  const s = fixture();
  s.stalled = { status: 'ready', flows: [stuck] };
  const v = s.mount({});
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const poll = async () => {
    s.timers.filter(({ ms }) => ms === 15_000).forEach(({ fn }) => fn({ spawn: (work) => work() }));
    await settle();
  };
  await settle();
  s.agents = [{ address: 't1', status: 'done' }];
  v.alerts.check(0);
  s.stalled = { status: 'error' };
  await poll();
  v.alerts.check(100_000);
  assert.equal(s.toasts.length, 0, '不知道現在怎樣，先不通知');
  s.stalled = { status: 'ready', flows: [stuck] };
  await poll();
  v.alerts.check(101_000);
  assert.equal(s.toasts.length, 0, '中間可能動過又停下來，重新計時');
  v.alerts.check(161_000);
  assert.equal(s.toasts.length, 1);
  s.stalled = { status: 'error' };
  await poll();
  v.alerts.check(162_000);
  assert.equal(s.toasts.length, 1, '已經跳出來的不收掉');
  s.stalled = { status: 'ready', flows: [] };
  await poll();
  v.alerts.check(163_000);
  assert.equal(s.toasts.length, 0);
});

test('lost worker notifies even after the conversation was seen, but only once', () => {
  const s = fixture();
  const alerts = new s.Alerts();
  alerts.flows = [{ ...stuck, status: 'lost', reason: null }];
  s.agents = [{ address: 't1', status: 'idle' }];
  alerts.check(0);
  alerts.check(60_000);
  assert.match(s.toasts[0].body, /找不到執行中的 Worker/);
  s.agents = [{ address: 't1', status: 'working' }];
  alerts.check(61_000);
  assert.equal(s.toasts.length, 0);
  s.agents = [{ address: 't1', status: 'idle' }];
  alerts.check(62_000);
  alerts.check(200_000);
  assert.equal(s.sounds, 1);
});

test('only the sidebar copy watches for alerts', () => {
  const s = fixture();
  s.mount({ overlay: 'w', terminal: 't1', data });
  assert.equal(s.stallPolls, 0);
  s.visible = false;
  s.mount({});
  assert.equal(s.stallPolls, 1);
});

test('reloading the panel keeps the open alert, removing it clears the alert', () => {
  const s = fixture();
  s.terminals = [approval('t9', 'blocked')];
  const before = new s.Alerts();
  before.check(0);
  before.check(2000);
  const reloaded = new s.Alerts();
  reloaded.check(5000);
  assert.equal(s.sounds, 1);
  assert.equal(s.toasts.length, 1);
  reloaded.clear();
  assert.equal(s.toasts.length, 0);
});

const rule = (scope, name, lines, state = 'same') => ({
  scope,
  name,
  lines,
  state,
  path: '/home/' + scope + '/' + name,
});
const server = (source, name, status, tools = null) => ({ source, name, status, tools });
const SESSION = '12345678-2222-4333-8444-555555555555';
const conversation = {
  id: SESSION,
  folder: '/home/me/app',
  file: '/home/me/logs/' + SESSION + '.jsonl',
  resume: 'cd /home/me/app && codex resume ' + SESSION,
};
const environment = {
  status: 'recorded',
  conversation,
  isolated: false,
  unreadable: false,
  rules: [rule('user', 'CLAUDE.md', 50), rule('memory', 'MEMORY.md', 13)],
  skills: { own: ['review', 'team'], plugin: [], claudeai: ['docs'], builtin: ['init'] },
  servers: [
    server('settings', 'browser', 'ready', 33),
    server('plugin', 'hub', 'ready', 22),
    server('claudeai', 'Notes', 'ready'),
    server('claudeai', 'Gmail', 'signin'),
  ],
  plugins: [
    { name: 'tools', skills: 2, servers: 1, silent: false },
    { name: 'theme', skills: 0, servers: 0, silent: true },
  ],
  changes: [],
};
const changes = [
  { name: 'old', kind: 'plugin', state: 'removed' },
  { name: 'vercel', kind: 'mcp', state: 'added' },
];
const mountPage = (s, fields, base = data) => {
  const page = s.mount({ overlay: 'o', terminal: 't1', view: 'environment', data });
  return s.finish({ ...base, environment: { ...environment, ...fields } }).then(() => page);
};

test('sidebar marks a conversation that no longer matches the settings', async () => {
  const s = fixture(),
    v = s.mount({});
  await s.finish({ ...data, drift: true });
  assert.match(s.render(v), /· high ! ↗/);
  s.reload(v);
  await s.finish({ ...data, drift: false });
  assert.match(s.render(v), /· high ↗/);
});

test('environment page lists what the conversation loaded', async () => {
  const s = fixture();
  const page = s.mount({ overlay: 'o', terminal: 't1', view: 'environment', data });
  assert.match(s.render(page), /讀取中/);
  assert.deepEqual(s.asked, { terminal: 't1', environment: true });
  await s.finish({ ...data, environment });
  const drawn = s.render(page);
  assert.match(drawn, /^Codex 客戶 B gpt-6\.3-astra  · high 12345678 .*流程 用量 環境 額度/);
  assert.match(drawn, /規則 2 份 全域 CLAUDE\.md 50 行 › 記憶 MEMORY\.md 13 行 ›/);
  assert.match(drawn, /Skill 4 個 自己的 2 › claude\.ai 1 › 內建 1 ›/);
  assert.match(drawn, /MCP 3 可用 · 1 要登入 設定檔 browser 33 個工具 外掛 hub 22 個工具/);
  assert.match(drawn, /claude\.ai Notes 可用 claude\.ai Gmail 要登入/);
  assert.match(drawn, /外掛 2 個 tools 2 個 skill · 1 台 MCP theme$/);
  assert.doesNotMatch(drawn, /不一樣|舊版|還有/);
});

test('long server lists are folded with problems on top', async () => {
  const s = fixture();
  const servers = [
    server('settings', 'broken', 'failed'),
    ...Array.from({ length: 8 }, (_, i) => server('settings', 's' + i, 'ready', 1)),
  ];
  const page = await mountPage(s, { servers });
  assert.match(
    s.render(page),
    /8 可用 · 1 連線失敗 設定檔 broken 連線失敗.*s4 1 個工具 還有 3 台 ›/,
  );
  s.buttons['more-servers']();
  const all = s.render(page);
  assert.match(all, /s7 1 個工具/);
  assert.doesNotMatch(all, /還有/);
});

test('differences say what changed and what makes them apply', async () => {
  const s = fixture();
  const rules = [rule('project', 'CLAUDE.md', 5, 'changed'), rule('user', 'OLD.md', 9, 'missing')];
  const claudeData = { ...data, provider: 'claude' };
  let drawn = s.render(await mountPage(s, { changes, rules }, claudeData));
  assert.match(drawn, /和現在的設定不一樣，重開這段對話才會更新/);
  assert.match(drawn, /old 外掛 設定已移除，這段還載著 vercel MCP 設定已啟用，這段沒載入/);
  assert.match(drawn, /這段對話還在用舊版規則/);
  assert.match(drawn, /專案 CLAUDE\.md 在載入後改過，壓縮或重開後才會用新的。/);
  assert.match(drawn, /全域 OLD\.md 已經刪除，壓縮或重開後才會消失。/);
  drawn = s.render(await mountPage(s, { rules }));
  assert.match(drawn, /CLAUDE\.md 在載入後改過，重開後才會用新的。/);
  assert.doesNotMatch(drawn, /和現在的設定不一樣/);
});

test('pages without a load record explain why', async () => {
  const s = fixture();
  const shown = async (fields) => s.render(await mountPage(s, fields));
  const missing = { status: 'missing', rules: null, skills: null, servers: null, plugins: [] };
  assert.match(
    await shown(missing),
    /這段對話沒有留下載入紀錄，可能是舊版 CLI 開的。流程、用量和額度不受影響。 對話 .*接回指令/,
  );
  assert.match(await shown({ status: 'failed', rules: null }), /讀不到載入紀錄/);
  const agyPage = await shown({
    status: 'settings',
    servers: [server('settings', 'docs', null)],
    rules: [rule('user', 'GEMINI.md', 3, null)],
  });
  assert.match(agyPage, /AGY 不會記錄載入了什麼。下面是設定檔的內容，不代表這段對話已經載入。/);
  assert.match(agyPage, /MCP 1 台 設定檔 docs/);
  assert.doesNotMatch(agyPage, /可用|沒載入/);
  const partly = await shown({ rules: null, servers: null, unreadable: true, isolated: true });
  assert.match(partly, /規則 沒有紀錄/);
  assert.match(partly, /MCP 沒有紀錄/);
  assert.match(partly, /部分載入紀錄讀不懂/);
  assert.match(partly, /啟動時指定了自己的設定/);
});

test('conversation details are copied one by one or all together', async () => {
  const s = fixture();
  const page = await mountPage(s, {});
  const drawn = s.render(page);
  assert.match(drawn, /對話 全部複製 Session ID 12345678-2222-4333-8444-555555555555 複製/);
  assert.match(drawn, /資料夾 ~\/app 複製 紀錄檔 ~\/logs\/12345678\S+\.jsonl 複製/);
  assert.match(drawn, /接回指令 cd ~\/app && codex resume 12345678\S+ 複製 規則/);
  for (const key of ['id', 'folder', 'file', 'resume']) {
    s.buttons['copy-' + key]();
    assert.equal(s.copied, conversation[key]);
  }
  assert.match(s.render(page), /紀錄檔 \S+ 複製 接回指令 .* 已複製 規則/);
  s.buttons['copy-all']();
  assert.equal(
    s.copied,
    [
      'Codex 客戶 B · gpt-6.3-astra · high',
      'Session ID：' + SESSION,
      '資料夾：/home/me/app',
      '紀錄檔：/home/me/logs/' + SESSION + '.jsonl',
      '接回指令：cd /home/me/app && codex resume ' + SESSION,
    ].join('\n'),
  );
  assert.match(s.render(page), /對話 已複製 Session ID \S+ 複製/);
  s.elapsed = 3000;
  s.tick();
  assert.doesNotMatch(s.render(page), /已複製/);
});

test('rule opens the loaded text and copies its path', async () => {
  const s = fixture();
  const page = await mountPage(s, { rules: [rule('project', 'CLAUDE.md', 5, 'changed')] });
  s.render(page);
  s.buttons['rule-0']();
  assert.deepEqual(s.asked, {
    terminal: 't1',
    action: 'rule',
    path: '/home/project/CLAUDE.md',
    scope: 'project',
  });
  assert.match(s.render(page), /讀取中/);
  await s.finish({ status: 'rule', text: '# 載入的版本' });
  const drawn = s.render(page);
  assert.match(drawn, /‹ 環境 CLAUDE\.md 複製路徑 \/home\/project\/CLAUDE\.md/);
  assert.match(drawn, /檔案已經改過，這裡是這段對話載入的版本。 # 載入的版本$/);
  s.buttons.copy();
  assert.equal(s.copied, '/home/project/CLAUDE.md');
  assert.match(s.render(page), /CLAUDE\.md 已複製/);
  s.buttons.back();
  assert.match(s.render(page), /規則 1 份/);
  s.buttons['rule-0']();
  await s.finish({ status: 'changed' });
  assert.match(s.render(page), /讀不到內容/);
});

test('skill group shows descriptions one at a time', async () => {
  const s = fixture();
  const page = await mountPage(s, {});
  s.render(page);
  s.buttons['skills-own']();
  assert.equal(s.asked.action, 'skills');
  await s.finish({ status: 'notes', notes: { review: '找問題' } });
  assert.match(s.render(page), /‹ 環境 自己的 2 個 review › team ›$/);
  s.buttons['skill-0']();
  assert.match(s.render(page), /review ⌄ 找問題 team ›$/);
  s.buttons['skill-1']();
  assert.match(s.render(page), /review › team ⌄ 沒有說明$/);
  s.buttons['page-usage']();
  s.buttons['page-environment']();
  assert.match(s.render(page), /Skill 4 個/);
});

test('late detail does not reopen after going back', async () => {
  const s = fixture();
  const page = await mountPage(s, {});
  s.render(page);
  s.buttons['rule-0']();
  s.render(page);
  s.buttons.back();
  await s.finish({ status: 'rule', text: '太晚' });
  assert.match(s.render(page), /規則 2 份/);
});

const panel = { place: 'panel' };

test('right panel shows the same pages for the selected conversation', async () => {
  const s = fixture(),
    v = s.mount(panel);
  assert.deepEqual(s.asked, { terminal: 't1', environment: true });
  await s.finish({ ...data, environment, flows: [flow], quota: claude });
  const drawn = s.render(v);
  assert.match(
    drawn,
    /^Codex 客戶 B gpt-6\.3-astra  · high 12345678 切換 流程 用量 環境 額度 對話/,
  );
  assert.doesNotMatch(drawn, /關閉/);
  s.panel.px = 280;
  assert.match(s.render(v), /^Codex 客戶 B gpt-6\.3-astra  · high 切換 流程/);
  s.panel.px = 440;
  s.buttons['page-flow']();
  assert.match(s.render(v), /demo 等你核准/);
  s.terminal = 't2';
  s.tick();
  assert.match(s.render(v), /讀取中/);
  assert.equal(s.asked.terminal, 't2');
  assert.equal(s.stallPolls, 0);
});

test('right panel reads nothing while another panel is shown', () => {
  const s = fixture();
  s.panel.active = 'todo';
  s.mount(panel);
  s.panel = { ...s.panel, active: 'context', hidden: true };
  s.tick();
  assert.equal(s.pending.length, 0);
  s.panel.hidden = false;
  s.tick();
  assert.equal(s.pending.length, 1);
});

test('right panel offers the session list without leaving the panel', async () => {
  const s = fixture(),
    v = s.mount(panel);
  await s.finish({ status: 'inactive' });
  assert.match(s.render(v), /尚未偵測到本機 Agent/);
  s.reload(v);
  await s.finish({ status: 'unbound', provider: 'codex' });
  assert.match(s.render(v), /選擇 Codex Session/);
  s.buttons.pick();
  assert.equal(s.spec, undefined);
  await s.finish({ status: 'choose', provider: 'codex', identity: 'id', choices: [] });
  assert.match(s.render(v), /未找到本機紀錄/);
});

test('flow chart fits as many columns as the width allows', () => {
  const { columnsFor } = fixture();
  assert.deepEqual([254, 414, 480, 614, 874].map(columnsFor), [1, 2, 3, 4, 4]);
});

test('shortcut opens the environment page of the conversation in view', () => {
  const s = fixture();
  s.mount({ overlay: 'o' });
  assert.deepEqual(s.asked, { terminal: 't1', environment: true });
});
