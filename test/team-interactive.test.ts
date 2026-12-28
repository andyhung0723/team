import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { untrustedFolders } from '../src/executor/folder-trust.ts';
import { handleInteractiveHook, readTurn } from '../src/executor/interactive-claude.ts';
import { RunDirectory } from '../src/executor/run-directory.ts';
import type { Access, ProviderName } from '../src/executor/run-spec.ts';
import type {
  TerminalHost,
  TerminalLaunch,
  TerminalStatus,
} from '../src/executor/terminal-host.ts';
import { useTemporaryHome, writeAccounts } from './accounts-support.ts';
import { createRunner, createSandbox, FAKE_CLI_PATH, runRequest } from './executor-support.ts';

const report = {
  status: 'done',
  summary: '確認完成',
  completed: ['閱讀完成'],
  files_changed: [],
  evidence: ['README.md'],
  unfinished_and_risks: [],
  decision_needed: '無',
};

// 信任清單和帳號都從家目錄找，不能讀到跑測試的人自己的設定。
useTemporaryHome();

class InteractiveHost implements TerminalHost {
  launches: TerminalLaunch[] = [];
  state: TerminalStatus = { state: 'live' };
  killed = false;
  removed = false;
  async launch(input: TerminalLaunch) {
    this.launches.push(input);
  }
  async status() {
    return this.state;
  }
  async kill() {
    this.killed = true;
    this.state = { state: 'missing' };
  }
  async remove() {
    assert.ok(this.killed, '要先結束程式才能移除');
    this.removed = true;
  }
}

async function setup(
  t: TestContext,
  timeoutSeconds = 4,
  {
    role = 'discuss',
    keepTerminal,
    prompt = 'private-brief',
    access = 'read_only',
    readableDirs,
    provider,
  }: {
    provider?: ProviderName;
    role?: string;
    keepTerminal?: boolean;
    prompt?: string;
    access?: Access;
    readableDirs?: string[];
  } = {},
) {
  const sandbox = createSandbox(t, {});
  // Codex 只有在 git 專案裡才會問信任。
  if (provider === 'codex') spawnSync('git', ['init', '-q', sandbox.workDir]);
  const host = new InteractiveHost();
  const runner = createRunner(sandbox, host, FAKE_CLI_PATH, 400);
  const request = runRequest(sandbox, {
    ...(provider && { provider }),
    access,
    timeoutSeconds,
    prompt,
    team: {
      profile: 'work',
      runtime: 'interactive',
      keepTerminal,
      readableDirs,
      worker: { role, model: 'haiku', task: 'test' },
    },
  });
  const events: string[] = [];
  const run = await runner.start(request, (e) => events.push(e.type));
  const dir = new RunDirectory(run.directory);
  const turn = readTurn(dir);
  const args = host.launches[0]!.argv;
  function send(hook_event_name: string, extra: Record<string, unknown> = {}) {
    return handleInteractiveHook(dir, { hook_event_name, session_id: turn.session, ...extra });
  }
  function submit() {
    return send('UserPromptSubmit', { prompt: args.at(-1) });
  }
  return { host, run, request, runner, dir, turn, args, send, submit, events };
}

test('原生 Claude 啟動參數、Hook shell 引號、帳號與回報，終端機留在 live', async (t) => {
  const { run, args, turn, events, host, dir } = await setup(t);
  assert.deepEqual(args.slice(0, 2), ['/usr/bin/env', '-i']);
  assert.ok(args.some((a) => a.startsWith('CLAUDE_CONFIG_DIR=') && a.endsWith('/.claude-work')));
  assert.ok(args.includes('TEAM_WORKER=1'));
  for (const flag of [
    '--restricted',
    '--strict-mcp-config',
    '--disable-slash-commands',
    'default',
    'Read,Glob,Grep',
  ])
    assert.ok(args.includes(flag));
  assert.doesNotMatch(args.join(' '), /--print|run-wrapper|private-brief|API_KEY/);
  const settings = JSON.parse(readFileSync(args[args.indexOf('--settings') + 1]!, 'utf8'));
  function invoke(event: string, extra: Record<string, unknown>) {
    const command = settings.hooks[event][0].hooks[0].command;
    const call = spawnSync('/bin/sh', ['-c', command], {
      env: { TEAM_WORKER: '1' },
      input: JSON.stringify({ hook_event_name: event, session_id: turn.session, ...extra }),
      encoding: 'utf8',
    });
    assert.equal(call.status, 0, call.stderr);
    return call.stdout;
  }
  const context = JSON.parse(invoke('UserPromptSubmit', { prompt: args.at(-1) }));
  assert.match(context.hookSpecificOutput.additionalContext, /private-brief/);
  invoke('Stop', { last_assistant_message: JSON.stringify(report) });
  const { verdict, result } = await run.completion;
  assert.equal(verdict.outcome, 'done');
  assert.equal(result?.session_id, turn.session);
  assert.deepEqual(events, ['run_started', 'session_started', 'run_finished']);
  assert.equal(host.state.state, 'live');
  invoke('SessionEnd', {});
  assert.deepEqual(dir.readResult(), result);
});

function addedDirs(args: string[]) {
  return args.flatMap((arg, at) => (arg === '--add-dir' ? [args[at + 1]!] : []));
}
/** Claude Code 會把超過這個長度的 hook 內容換成檔案路徑和前 2,000 字。 */
const HOOK_LIMIT = 10_000;

/** 跑完一次交付，回傳 Worker 實際收到的內容。 */
async function deliver(t: TestContext, options: Parameters<typeof setup>[2]) {
  const started = await setup(t, 4, { role: 'search', ...options });
  const context: string = started.submit()!.hookSpecificOutput.additionalContext;
  started.host.state = idle;
  started.send('Stop', finalReport);
  assert.equal((await started.run.completion).verdict.outcome, 'done');
  return { ...started, context };
}

test('簡報太長時改成讀檔：先要求讀完整份，回報格式仍直接給', async (t) => {
  const prompt = '開頭\n' + '很長的簡報\n'.repeat(2_000) + 'LAST-LINE';
  const { args, context, dir } = await deliver(t, { prompt });
  const [briefDir] = addedDirs(args);
  const file = join(briefDir!, 'brief.md');
  assert.ok(context.length <= HOOK_LIMIT);
  assert.match(context, /先用 Read 讀完整份/);
  assert.ok(context.includes(JSON.stringify(file)));
  assert.ok(context.includes(JSON.stringify(dir.readSpec().report_schema)));
  assert.ok(!context.includes('LAST-LINE'));
  assert.equal(readFileSync(file, 'utf8'), prompt);
  assert.deepEqual(readdirSync(briefDir!), ['brief.md'], '開放的資料夾只有簡報，沒有結果和設定');
  assert.doesNotMatch(args.join(' '), /很長的簡報/);
});

test('簡報剛好到上限時照舊直接給，多一個字就改成讀檔', async (t) => {
  const overhead = (await deliver(t, { prompt: 'x' })).context.length - 1;
  const fits = 'x'.repeat(HOOK_LIMIT - overhead);
  const exact = await deliver(t, { prompt: fits });
  assert.equal(exact.context.length, HOOK_LIMIT);
  assert.deepEqual(addedDirs(exact.args), []);
  const over = await deliver(t, { prompt: fits + 'x' });
  assert.match(over.context, /先用 Read 讀完整份/);
  assert.equal(addedDirs(over.args).length, 1);
});

test('開放讀取的資料夾只能讀，可寫角色也不能改', async (t) => {
  const readableDirs = ['/opt/team/skills'];
  for (const access of ['read_only', 'write'] as const) {
    const { args } = await deliver(t, { role: 'implement', access, readableDirs });
    assert.deepEqual(addedDirs(args), readableDirs, access);
    assert.match(args[args.indexOf('--add-dir') + 2]!, /^--/, '後面要接旗標，才不會被當成資料夾');
    const { permissions } = JSON.parse(readFileSync(args[args.indexOf('--settings') + 1]!, 'utf8'));
    assert.deepEqual(permissions.deny, ['Edit(//opt/team/skills/**)'], access);
  }
});

test('接回斷掉很久的執行，時限從接回時重新算，不會一接上就中止', async (t) => {
  const { runner, run, dir, turn, host, submit, send } = await setup(t);
  submit();
  const longAgo = new Date(Date.now() - 3_600_000).toISOString();
  writeFileSync(join(dir.path, 'turn.json'), JSON.stringify({ ...turn, startedAt: longAgo }));
  const attached = runner.attach(run.runId, () => {}, { restartClock: true });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(host.killed, false);
  host.state = idle;
  send('Stop', finalReport);
  assert.equal((await attached!.completion).verdict.outcome, 'done');
  await run.completion;
});

test('拒絕錯誤 session、首輪前的 Stop 與人工接手後的舊回報', async (t) => {
  const { run, dir, submit, send } = await setup(t);
  send('Stop', { last_assistant_message: JSON.stringify(report) });
  submit();
  send('UserPromptSubmit', { prompt: '<task-notification>completed</task-notification>' });
  send('Stop', { session_id: 'other', last_assistant_message: JSON.stringify(report) });
  assert.equal(dir.readResult(), null);
  send('UserPromptSubmit', { prompt: '我接手了' });
  send('Stop', { last_assistant_message: JSON.stringify(report) });
  assert.equal((await run.completion).verdict.outcome, 'needs_decision');
});
for (const [event, last] of [
  ['Stop', 'not JSON'],
  ['Stop', JSON.stringify({ ...report, files_changed: ['a'] })],
  ['StopFailure', ''],
  ['SessionEnd', ''],
] as const) {
  test('失敗回合不能判為完成 ' + event + ' ' + last.slice(0, 8), async (t) => {
    const { run, send, submit } = await setup(t);
    submit();
    send(event, { last_assistant_message: last });
    assert.equal((await run.completion).verdict.outcome, 'failed');
  });
}
test('逾時只終止該次工作，晚到回報不能改判', async (t) => {
  const { host, run, send, submit, dir } = await setup(t, 1);
  submit();
  assert.equal((await run.completion).result?.timed_out, true);
  assert.ok(host.killed);
  send('Stop', { last_assistant_message: JSON.stringify(report) });
  assert.equal(dir.readResult()?.timed_out, true);
});
test('控制面重新接上時使用原本回合，不重派', async (t) => {
  const { runner, host, run, send, submit } = await setup(t);
  submit();
  const attached = runner.attach(run.runId, () => {});
  assert.ok(attached);
  send('Stop', { last_assistant_message: JSON.stringify(report) });
  const results = await Promise.all([run.completion, attached.completion]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(host.launches.length, 1);
});
test('未回報就失去終端機，不會改成 headless 重派', async (t) => {
  const { host, run } = await setup(t);
  host.state = { state: 'missing' };
  assert.equal((await run.completion).verdict.outcome, 'failed');
  assert.equal(host.launches.length, 1);
});

test('Claude 等待人工核准不自動回答，也不耗用執行時間', async (t) => {
  const { send, submit, run, host } = await setup(t, 1);
  submit();
  assert.equal(send('PermissionRequest', { tool_name: 'Bash' }), undefined);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(host.killed, false);
  send('PostToolUse');
  send('Stop', { last_assistant_message: JSON.stringify(report) });
  assert.equal((await run.completion).verdict.outcome, 'done');
});
test('Herdr 回報 blocked 時等待人工操作', async (t) => {
  const { send, submit, run, host } = await setup(t, 1);
  submit();
  host.state = { state: 'live', blocked: true };
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(host.killed, false);
  host.state = { state: 'live' };
  send('Stop', { last_assistant_message: JSON.stringify(report) });
  assert.equal((await run.completion).verdict.outcome, 'done');
});

for (const blocked of [true, false])
  test(`第一輪開始前${blocked ? '停在信任畫面不計時' : '沒有動靜超過 90 秒就失敗'}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { host, run, submit, send } = await setup(t, 1800);
    host.state = { state: 'live', blocked };
    await pause(1200);
    t.mock.timers.tick(100_000);
    await pause(1200);
    assert.equal(host.killed, !blocked);
    if (blocked) {
      host.state = { state: 'live' };
      submit();
      send('Stop', { last_assistant_message: JSON.stringify(report) });
    }
    const { verdict } = await run.completion;
    assert.equal(verdict.outcome, blocked ? 'done' : 'failed');
    if (verdict.outcome === 'failed') assert.match(verdict.detail, /90 秒/);
  });

const TRUST_LISTS = {
  claude: {
    file: '.claude-work/.claude.json',
    trusting: (...folders: string[]) =>
      JSON.stringify({
        projects: Object.fromEntries(
          folders.map((folder) => [folder, { hasTrustDialogAccepted: true }]),
        ),
      }),
  },
  codex: {
    file: '.codex-work/config.toml',
    trusting: (...folders: string[]) =>
      folders
        .map((folder) => `[projects.${JSON.stringify(folder)}]\ntrust_level = "trusted"\n`)
        .join(''),
  },
  agy: {
    file: '.gemini/antigravity-cli/settings.json',
    trusting: (...folders: string[]) => JSON.stringify({ trustedWorkspaces: folders }),
  },
};

/** 換一個家目錄，信任清單一開始只有不相干的資料夾。 */
function untrustedHome(t: TestContext, provider: keyof typeof TRUST_LISTS) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'team-trust-')));
  writeAccounts(home);
  const original = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = original;
    rmSync(home, { recursive: true, force: true });
  });
  const { file, trusting } = TRUST_LISTS[provider];
  const list = join(home, file);
  mkdirSync(dirname(list), { recursive: true });
  const trust = (folder: string, ...more: string[]) =>
    writeFileSync(list, trusting(folder, ...more));
  trust('/elsewhere');
  return { home, trust };
}

for (const provider of ['claude', 'codex', 'agy'] as const)
  test(`${provider} 還沒信任資料夾時不計時，Herdr 認不出信任畫面也一樣，信任後才開始算`, async (t) => {
    const { trust } = untrustedHome(t, provider);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });

    const { host, run, request } = await setup(t, 1800, { provider });
    await pause(600);
    t.mock.timers.tick(100_000);
    await pause(600);
    assert.equal(host.killed, false);

    trust(realpathSync(request.cwd));
    await pause(600);
    t.mock.timers.tick(100_000);
    await pause(600);
    const expired = host.killed;
    host.state = { state: 'missing' };
    const { verdict } = await run.completion;
    assert.equal(expired, true, '信任後要開始計時');
    assert.equal(verdict.outcome, 'failed');
    if (verdict.outcome === 'failed') assert.match(verdict.detail, /90 秒/);
  });

test('Claude 要連開放讀取的資料夾和放長簡報的資料夾都信任才算', async (t) => {
  const { home, trust } = untrustedHome(t, 'claude');
  const skills = join(home, 'skills');
  mkdirSync(skills);
  const { run, host, dir, request } = await setup(t, 4, {
    readableDirs: [skills],
    prompt: 'x'.repeat(HOOK_LIMIT),
  });
  const cwd = realpathSync(request.cwd);
  const brief = realpathSync(join(dir.path, 'brief'));
  const untrusted = await untrustedFolders(dir.findSpec()!, dir);
  assert.deepEqual(untrusted(), [cwd, skills, brief]);
  trust(cwd, skills);
  assert.deepEqual(untrusted(), [brief]);
  trust(cwd, home, dirname(brief));
  assert.deepEqual(untrusted(), [], '上層信任過也算');
  host.state = { state: 'missing' };
  await run.completion;
});

const idle: TerminalStatus = { state: 'live', working: false, turns: 1 };
const finalReport = { last_assistant_message: JSON.stringify(report) };
const undecided = {
  last_assistant_message: JSON.stringify({
    ...report,
    status: 'needs_decision',
    decision_needed: '要不要繼續？',
  }),
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('完成的 Worker 等 CLI 停下來才關閉並移除終端機', async (t) => {
  const { host, run, submit, send } = await setup(t, 4, { role: 'search' });
  submit();
  host.state = { state: 'live', working: true, turns: 0 };
  send('Stop', finalReport);
  await pause(200);
  assert.equal(host.killed, false);
  host.state = idle;
  const { verdict, terminalClosed } = await run.completion;
  assert.equal(verdict.outcome, 'done');
  assert.equal(terminalClosed, true);
  assert.ok(host.removed);
});

for (const [reason, state] of [
  ['續談中', { state: 'live', working: true, turns: 1 }],
  ['已續談過', { state: 'live', working: false, turns: 2 }],
  ['等待核准', { state: 'live', blocked: true, turns: 1 }],
  ['查不到回合數', { state: 'live' }],
] as const) {
  test('交付後保留終端機：' + reason, async (t) => {
    const { host, run, runner, submit, send } = await setup(t, 4, { role: 'search' });
    submit();
    host.state = state;
    send('Stop', finalReport);
    const { verdict, terminalClosed } = await run.completion;
    assert.equal(verdict.outcome, 'done');
    assert.equal(terminalClosed, false);
    await runner.closeDelivered();
    assert.equal(host.killed, false);
  });
}

test('CLI 啟動時先算掉一輪，仍能分辨首輪結束與續談', async (t) => {
  const { host, run, runner, submit, send } = await setup(t, 4, { role: 'search' });
  submit();
  host.state = { state: 'live', working: true, turns: 1 };
  await pause(200);
  send('Stop', undecided);
  assert.equal((await run.completion).verdict.outcome, 'needs_decision');
  host.state = { state: 'live', working: false, turns: 3 };
  await runner.closeDelivered();
  assert.equal(host.killed, false);
  host.state = { state: 'live', working: false, turns: 2 };
  await runner.closeDelivered();
  assert.ok(host.removed);
});

for (const [reason, options] of [
  ['討論', { role: 'discuss' }],
  ['使用者指定保留', { role: 'search', keepTerminal: true }],
] as const) {
  test('閒置也不自動關閉：' + reason, async (t) => {
    const { host, run, runner, submit, send } = await setup(t, 4, options);
    submit();
    host.state = idle;
    send('Stop', finalReport);
    assert.equal((await run.completion).terminalClosed, false);
    await runner.closeDelivered();
    assert.equal(host.killed, false);
  });
}

for (const [outcome, last] of [
  ['needs_decision', undecided],
  ['failed', { last_assistant_message: 'not JSON' }],
] as const) {
  test('沒有完成時先保留，派下一個階段前才關閉：' + outcome, async (t) => {
    const { host, run, runner, submit, send } = await setup(t, 4, { role: 'search' });
    submit();
    host.state = idle;
    send('Stop', last);
    const { verdict, terminalClosed } = await run.completion;
    assert.equal(verdict.outcome, outcome);
    assert.equal(terminalClosed, false);
    assert.equal(host.killed, false);
    await runner.closeDelivered();
    assert.ok(host.removed);
  });
}

test('交付前就被接手的終端機，派下一個階段時也不關', async (t) => {
  const { host, run, runner, dir, submit, send } = await setup(t, 4, { role: 'search' });
  submit();
  host.state = idle;
  send('UserPromptSubmit', { prompt: '我接手了' });
  assert.equal((await run.completion).verdict.outcome, 'needs_decision');
  assert.equal(dir.readResult()?.taken_over, true);
  await runner.closeDelivered();
  assert.equal(host.killed, false);
});

test('還沒交付的 Worker 與損壞的紀錄不影響清理', async (t) => {
  const { host, run, runner, submit, send } = await setup(t, 4, { role: 'search' });
  host.state = idle;
  const broken = new RunDirectory(join(dirname(run.directory), 'run-broken'));
  mkdirSync(broken.path);
  writeFileSync(join(broken.path, 'spec.json'), '{');
  await runner.closeDelivered();
  assert.equal(host.killed, false);
  submit();
  send('Stop', finalReport);
  assert.equal((await run.completion).terminalClosed, true);
});

test('關閉失敗不影響已經交付的結果', async (t) => {
  const { host, run, submit, send } = await setup(t, 4, { role: 'search' });
  host.kill = async () => {
    throw Error('hc 沒有回應');
  };
  submit();
  host.state = idle;
  send('Stop', finalReport);
  const { verdict, terminalClosed } = await run.completion;
  assert.equal(verdict.outcome, 'done');
  assert.equal(terminalClosed, false);
});
