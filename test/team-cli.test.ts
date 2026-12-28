import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLI_PATH, createSandbox, SESSION_ID, SUMMARY, valueAfter } from './team-cli-support.ts';

test('team discuss：透過 hc 執行、繼承 work 帳號，下一輪接續同一個 session', (context) => {
  const sandbox = createSandbox(context);
  const initialPrompt = '討論會員權限需求\n先釐清誰能授權。';

  const first = sandbox.call(
    ['discuss', '--runtime', 'headless', '--complex', '--task', 'demo'],
    initialPrompt,
    {
      CODEX_THREAD_ID: 'commander-id',
    },
  );
  assert.equal(first.status, 0, first.stderr);
  const firstOutput = JSON.parse(first.stdout);
  const screen = sandbox.screen(firstOutput.terminalName);
  assert.ok(screen.includes('7501;state=working:app=claude-code'));
  assert.ok(screen.includes('7501;state=done:app=claude-code'));
  assert.ok(screen.includes('fable · discuss'));
  assert.ok(!screen.includes(initialPrompt));
  assert.equal(firstOutput.report.status, 'done');
  assert.equal(firstOutput.report.summary, SUMMARY);

  const [firstCall] = sandbox.received();
  assert.ok(firstCall);
  assert.ok(firstCall.stdin.includes(initialPrompt), '需求必須從 stdin 送給 agent');
  assert.ok(!firstCall.args.some((argument) => argument.includes(initialPrompt)));
  assert.equal(valueAfter(firstCall.args, '--model'), 'claude-fable-5-2');
  assert.equal(valueAfter(firstCall.args, '--effort'), 'xhigh');
  assert.ok(!firstCall.args.includes('--resume'));
  assert.equal(firstCall.env.CLAUDE_CONFIG_DIR, join(sandbox.home, '.claude-work'));
  assert.equal(firstCall.env.CODEX_HOME, join(sandbox.home, '.codex-work'));
  assert.equal(firstCall.env.TEAM_WORKER, '1');

  const followUp = '主管能授權，成員只能檢視。';
  const second = sandbox.call(
    ['discuss', '--runtime', 'headless', '--complex', '--task', 'demo'],
    followUp,
  );
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).report.summary, SUMMARY);

  const calls = sandbox.received();
  assert.equal(calls.length, 2);
  assert.equal(valueAfter(calls[1]!.args, '--resume'), SESSION_ID);
  assert.ok(calls[1]!.stdin.includes(followUp));
  const commands = sandbox.hcCalls();
  const launches = commands.filter(([command]) => command === 'run');
  assert.equal(launches.length, 2);
  const spec = JSON.parse(readFileSync(join(launches[0]!.at(-1)!, 'spec.json'), 'utf8'));
  assert.deepEqual(spec.team.commander, {
    sessionId: 'commander-id',
    provider: 'codex',
    profile: 'personal',
  });
  assert.equal(spec.team.profile, 'work');
  for (const launch of launches) {
    const name = valueAfter(launch, '--name')!;
    assert.match(name, /^fable-discuss-[a-z0-9]+$/);
    assert.ok(name.length <= 32);
    assert.ok(commands.some(([action, ...args]) => action === 'get' && args.at(-1) === name));
    assert.ok(commands.some(([action, ...args]) => action === 'rm' && args.at(-1) === name));
    for (const label of ['owner=control-plane', 'model=fable', 'role=discuss', 'provider=claude'])
      assert.ok(launch.includes(label));
    assert.ok(launch.includes('--outlive-parent'));
    assert.ok(launch.includes('--no-notify'));
    assert.ok(!launch.includes('--no-parent'));
  }
  assert.ok(commands.some(([command]) => command === 'get'));
  assert.equal(commands.filter(([command]) => command === 'rm').length, 2);
});

test('team worker 拒絕再次派工，且不會啟動 hc 或模型', (context) => {
  const sandbox = createSandbox(context);

  const result = sandbox.call(
    ['discuss', '--runtime', 'headless', '--complex', '--task', 'demo'],
    '再開一個團隊',
    {
      TEAM_WORKER: '1',
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /worker|遞迴|派工|recursive/i);
  assert.deepEqual(sandbox.hcCalls(), []);
  assert.deepEqual(sandbox.received(), []);
});

test('設定依單次、專案、帳號與內建值套用，預覽不會啟動任何模型', (context) => {
  const sandbox = createSandbox(context);
  function command(...args: string[]) {
    const result = sandbox.call(args, '');
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const preview = (...args: string[]) => command('review', '--task', 'demo', '--dry-run', ...args);
  assert.equal(preview().alias, 'astra');
  assert.equal(preview('--complex').effort, 'xhigh');
  command('config', 'set', 'review', 'carbon', 'high');
  assert.equal(preview().alias, 'carbon');
  command('config', 'set', 'review', 'astra', 'medium', '--project');
  assert.equal(preview().effort, 'medium');
  assert.equal(preview('--effort', 'low').effort, 'low');
  assert.equal(preview('--profile', 'personal').effort, 'high');
  command('config', 'reset', 'review', '--project');
  assert.equal(preview().alias, 'carbon');
  command('config', 'reset', 'review');
  assert.equal(preview().alias, 'astra');
  for (const args of [
    ['config', 'set', 'implement', 'neon', 'high'],
    ['config', 'set', 'test', 'sol', 'max'],
    ['config', 'set', 'implement', 'opus', 'high', '--complex'],
    ['discuss', '--task', '../bad', '--dry-run'],
  ]) {
    assert.notEqual(sandbox.call(args, '').status, 0);
  }
  assert.deepEqual(sandbox.hcCalls(), []);
});

test('複雜度只改變需求、規劃和審核角色', (context) => {
  const sandbox = createSandbox(context);
  const settings = JSON.parse(sandbox.call(['config', 'show'], '').stdout).roles;
  for (const role of ['implement', 'design', 'draw', 'test', 'e2e']) {
    assert.deepEqual(settings[role].normal, settings[role].complex);
  }
  for (const role of ['design', 'implement']) {
    assert.equal(settings[role].normal.model, 'claude-opus-5-6');
    assert.equal(settings[role].complex.model, 'claude-opus-5-6');
  }
  assert.equal(settings.implement.complex.effort, 'medium');
  assert.equal(settings.discuss.normal.alias, 'neon');
  assert.equal(settings.plan.complex.alias, 'fable');
  assert.equal(settings.review.normal.alias, 'astra');
  assert.equal(settings.security.normal.alias, 'carbon');
  assert.equal(settings.review.normal.access, 'read_only');
  assert.notEqual(sandbox.call(['profile'], '', { CLAUDE_CONFIG_DIR: '/unknown' }).status, 0);
});

test('route 根據需求選階段，單步不外派，討論不啟動寫入流程', (context) => {
  const sandbox = createSandbox(context);
  function route(intent: string, ...signals: string[]) {
    const result = sandbox.call(['route', intent, ...signals.flatMap((s) => ['--signal', s])], '');
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).stages.map((stage: { role: string }) => stage.role);
  }
  assert.deepEqual(route('auto', 'trivial'), []);
  assert.deepEqual(route('auto'), ['plan', 'implement', 'review', 'e2e']);
  assert.deepEqual(route('discuss', 'sensitive'), ['discuss']);
  assert.deepEqual(route('plan', 'cross-module'), ['plan', 'plan-review']);
  assert.deepEqual(route('auto', 'sensitive', 'trivial', 'ambiguous', 'browser'), [
    'plan',
    'plan-review',
    'implement',
    'review',
    'security',
    'e2e',
  ]);
  assert.deepEqual(route('review', 'sensitive'), ['review', 'security']);
  assert.deepEqual(route('auto', 'design', 'images'), [
    'plan',
    'design',
    'draw',
    'implement',
    'review',
    'e2e',
  ]);
  assert.deepEqual(sandbox.hcCalls(), []);
});
test('Codex 單獨啟動時由 CODEX_HOME 辨識 Work，未知來源拒絕派工', (context) => {
  const sandbox = createSandbox(context);
  const result = sandbox.call(['profile'], '', {
    CLAUDE_CONFIG_DIR: undefined,
    CODEX_HOME: join(sandbox.home, '.codex-work'),
  });
  assert.equal(JSON.parse(result.stdout).profile, 'work');
  assert.notEqual(
    sandbox.call(['profile'], '', { CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: '/unknown' }).status,
    0,
  );
});

test('solo 優先序、reset、profile 與 session 隔離，直接派工也被擋下', (context) => {
  const sandbox = createSandbox(context);
  function call(...args: string[]) {
    const response = sandbox.call(args, '');
    assert.equal(response.status, 0, response.stderr);
    return JSON.parse(response.stdout);
  }
  assert.equal(call('mode').mode, 'auto');
  assert.equal(call('config', 'mode', 'solo', '--dry-run').effective.mode, 'auto');
  assert.equal(call('config', 'mode', 'solo').effective.source, 'profile');
  assert.equal(call('mode', '--profile', 'personal').mode, 'auto');
  assert.equal(call('config', 'mode', 'auto', '--project').effective.source, 'project');
  assert.equal(call('mode', 'solo', '--session', 'A').effective.mode, 'solo');
  assert.equal(call('mode', '--session', 'B').mode, 'auto');
  assert.equal(call('mode', '--session', 'A', '--mode', 'auto').source, 'task');
  const local = call('route', 'auto', '--signal', 'sensitive', '--session', 'A');
  assert.deepEqual(local.stages, []);
  assert.equal(local.executor, 'commander');
  for (const role of ['implement', 'review', 'explore']) {
    const denied = sandbox.call([role, '--task', 'work', '--session', 'A'], 'do not start');
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /solo/);
  }
  assert.equal(call('mode', 'reset', '--session', 'A').effective.source, 'project');
  assert.equal(call('config', 'mode', 'reset', '--project').effective.source, 'profile');
  assert.equal(call('config', 'mode', 'reset').effective.source, 'default');
  assert.equal(call('route', 'test', '--mode', 'solo').executor, 'commander');
  assert.equal(call('mode').mode, 'auto');
  assert.deepEqual(sandbox.hcCalls(), []);
});

test('環境強制 solo，缺少 session ID 不寫入其他層級，錯誤模式不允許派工', (context) => {
  const sandbox = createSandbox(context);
  const result = sandbox.call(['route', 'auto', '--mode', 'auto'], '', { TEAM_MODE: 'solo' });
  assert.equal(JSON.parse(result.stdout).source, 'environment');
  assert.equal(JSON.parse(result.stdout).executor, 'commander');
  for (const args of [
    ['mode', 'solo'],
    ['config', 'mode', 'bogus'],
    ['route', 'auto', '--mode', 'wrong'],
  ]) {
    assert.notEqual(sandbox.call(args, '').status, 0);
  }
  assert.equal(JSON.parse(sandbox.call(['mode'], '').stdout).mode, 'auto');
  assert.notEqual(
    sandbox.call(['implement', '--task', 'demo', '--mode', 'auto'], 'x', { TEAM_MODE: 'solo' })
      .status,
    0,
  );
  assert.deepEqual(sandbox.hcCalls(), []);
});

test('自動選擇對話識別，跨 session 不共用 solo', (context) => {
  const sandbox = createSandbox(context);
  for (const name of ['CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'TEAM_SESSION_ID']) {
    const env = { [name]: name + '-A' };
    assert.equal(sandbox.call(['mode', 'solo'], '', env).status, 0);
    assert.equal(JSON.parse(sandbox.call(['mode'], '', env).stdout).mode, 'solo');
    assert.equal(
      JSON.parse(sandbox.call(['mode'], '', { [name]: name + '-B' }).stdout).mode,
      'auto',
    );
  }
});

test('四種調查流程只讀，複雜搜尋分工，不會接實作', (context) => {
  const sandbox = createSandbox(context);
  function route(role: string, ...flags: string[]) {
    const result = sandbox.call(['route', role, ...flags], '');
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).stages;
  }
  for (const role of ['explore', 'search', 'research', 'debug']) {
    assert.deepEqual(route(role, '--signal', 'trivial'), []);
    const [worker] = route(role);
    assert.equal(worker.alias, role === 'search' ? 'sol' : 'neon');
    assert.equal(worker.access, 'read_only');
    const stages = route(role, '--complex');
    assert.equal(stages.length, 1);
    const assignments = stages[0].parallel ?? stages;
    assert.deepEqual(
      assignments.map((job: { alias: string }) => job.alias),
      role === 'explore' ? ['neon', 'sol'] : role === 'search' ? ['sol', 'sol'] : ['fable'],
    );
    for (const job of assignments) assert.equal(job.access, 'read_only');
  }
  assert.deepEqual(sandbox.hcCalls(), []);
});

test('複雜搜尋在同一任務內啟動兩個唯讀 Worker 並合併結果', (context) => {
  const sandbox = createSandbox(context);
  const result = sandbox.call(
    ['search', '--runtime', 'headless', '--complex', '--model', 'opus', '--task', 'find'],
    '找出所有呼叫',
  );
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.outcome, 'done');
  assert.equal(output.parallel.length, 2);
  assert.notEqual(output.parallel[0].runId, output.parallel[1].runId);
  const calls = sandbox.received();
  assert.equal(calls.length, 2);
  assert.ok(
    calls.every((call) => call.args.includes('Edit') && call.stdin.includes('找出所有呼叫')),
  );
  assert.ok(calls.some((call) => call.stdin.includes('定義、宣告')));
  assert.ok(calls.some((call) => call.stdin.includes('呼叫端')));
  assert.deepEqual(JSON.parse(sandbox.call(['status', '--task', 'find'], '').stdout), output);
});

test('CLI 正常退出但缺少規劃欄位時，狀態與失敗保留採用相同判定', (context) => {
  const sandbox = createSandbox(context);
  const result = sandbox.call(
    ['plan', '--runtime', 'headless', '--model', 'opus', '--task', 'invalid-plan'],
    '規劃',
  );
  assert.equal(result.status, 1);
  const output = JSON.parse(result.stdout);
  assert.equal(output.reason, 'invalid_report');
  const screen = sandbox.screen(output.terminalName);
  assert.match(screen, /失敗 · invalid_report/);
  assert.doesNotMatch(screen, /state=done/);
  assert.ok(!sandbox.hcCalls().some(([action]) => action === 'rm'));
});

test('平行調查任一失敗，保留另一份成功的回報並釋放任務鎖', (context) => {
  const sandbox = createSandbox(context);
  const result = sandbox.call(
    ['search', '--runtime', 'headless', '--complex', '--model', 'opus', '--task', 'partial'],
    '追查所有引用',
    { TEST_FAIL_DEFINITION: '1' },
  );
  assert.equal(result.status, 1);
  const output = JSON.parse(result.stdout);
  assert.equal(output.outcome, 'failed');
  assert.equal(output.parallel[0].outcome, 'failed');
  assert.equal(output.parallel[0].reason, 'cli_error');
  assert.ok(
    sandbox.screen(output.parallel[0].terminalName).includes('7501;state=error:app=claude-code'),
  );
  assert.equal(output.parallel[1].report.summary, SUMMARY);
  const removed = sandbox.hcCalls().filter(([action]) => action === 'rm');
  assert.deepEqual(
    removed.map((args) => args.at(-1)),
    [output.parallel[1].terminalName],
  );
  assert.ok(result.stderr.includes('hc read --lines 100 ' + output.parallel[0].terminalName));
  assert.equal(
    sandbox.call(
      ['debug', '--runtime', 'headless', '--model', 'opus', '--task', 'partial'],
      '重新分析',
    ).status,
    0,
  );
});

test('同一個 profile 下的兩個專案不共用模式', (context) => {
  const sandbox = createSandbox(context);
  const other = join(sandbox.home, 'other');
  mkdirSync(other);
  assert.equal(sandbox.call(['config', 'mode', 'solo', '--project'], '').status, 0);
  const result = spawnSync(process.execPath, [CLI_PATH, 'mode'], {
    cwd: other,
    env: { HOME: sandbox.home, CLAUDE_CONFIG_DIR: join(sandbox.home, '.claude-work') },
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(result.stdout).mode, 'auto');
  assert.equal(JSON.parse(sandbox.call(['mode'], '').stdout).mode, 'solo');
});

test('runtime 預設 auto，單次優先於專案和 Profile，solo 不派工', (context) => {
  const sandbox = createSandbox(context);
  function call(...args: string[]) {
    const result = sandbox.call(args, '');
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const preview = (...args: string[]) =>
    call('discuss', '--task', 'preview', '--model', 'opus', '--dry-run', ...args);
  assert.equal(preview().runtime, 'interactive');
  call('config', 'runtime', 'auto');
  assert.equal(preview().runtime, 'interactive');
  assert.equal(call('route', 'discuss').stages[0].runtime, 'interactive');
  assert.equal(call('route', 'discuss', '--complex').stages[0].runtime, 'interactive');
  call('config', 'runtime', 'headless', '--project');
  assert.equal(preview().runtime, 'headless');
  assert.equal(preview('--runtime', 'interactive').runtime, 'interactive');
  call('config', 'runtime', 'reset', '--project');
  assert.equal(preview().runtime, 'interactive');
  assert.deepEqual(preview('--mode', 'solo', '--runtime', 'interactive').stages, []);
  for (const role of ['implement', 'review', 'discuss']) {
    assert.equal(
      call(role, '--task', 'worker', '--runtime', 'interactive', '--dry-run').runtime,
      'interactive',
    );
  }
  assert.deepEqual(sandbox.hcCalls(), []);
});

test('互動討論透過獨立環境直接啟動，拒絕重複 session，關閉後可 resume 或 fresh', (context) => {
  const sandbox = createSandbox(context);
  const args = ['discuss', '--complex', '--task', 'native-discuss', '--runtime', 'interactive'];
  const first = sandbox.call(args, 'PRIVATE_BRIEF', { ANTHROPIC_API_KEY: 'secret' });
  assert.equal(first.status, 0, first.stderr + first.stdout);
  const result = JSON.parse(first.stdout);
  assert.equal(result.outcome, 'done');
  assert.equal(result.runtime, 'interactive');
  assert.equal(result.resumable, true);
  const calls = () => sandbox.hcCalls().filter(([cmd]) => cmd === 'run');
  const session = valueAfter(calls()[0]!, '--session-id');
  assert.ok(session);
  assert.doesNotMatch(JSON.stringify(calls()), /PRIVATE_BRIEF|secret|run-wrapper/);
  const blocked = sandbox.call(args, 'PRIVATE_BRIEF', { TEST_LIVE: '1' });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout, /討論仍開啟/);
  assert.equal(calls().length, 1);
  const resumed = sandbox.call(args, 'PRIVATE_BRIEF next');
  assert.equal(resumed.status, 0, resumed.stderr + resumed.stdout);
  assert.equal(valueAfter(calls()[1]!, '--resume'), session);
  const fresh = sandbox.call([...args, '--fresh'], 'PRIVATE_BRIEF new');
  assert.equal(fresh.status, 0, fresh.stderr + fresh.stdout);
  assert.notEqual(valueAfter(calls()[2]!, '--session-id'), session);
});

for (const profile of ['work', 'personal'] as const) {
  test(`互動模式 ${profile} 使用系統帳號與獨立設定目錄，隔離父程序憑證`, (context) => {
    const sandbox = createSandbox(context);
    const suffix = profile === 'work' ? '-work' : '';
    const args = ['discuss', '--model', 'opus', '--runtime', 'interactive', '--task', 'auth'];
    const result = sandbox.call(args, 'PRIVATE_BRIEF', {
      USER: 'wrong-parent',
      LOGNAME: 'wrong-parent',
      CLAUDE_CONFIG_DIR: join(sandbox.home, '.claude' + suffix),
      CODEX_HOME: join(sandbox.home, profile === 'work' ? '.codex' : '.codex-work'),
      ANTHROPIC_API_KEY: 'parent-secret',
      CLAUDE_CODE_OAUTH_TOKEN: 'parent-secret',
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(JSON.parse(result.stdout).profile, profile);
    const launch = sandbox.hcCalls().find(([command]) => command === 'run')!;
    const argv = launch.slice(launch.indexOf('--') + 1);
    assert.deepEqual(argv.slice(0, 2), ['/usr/bin/env', '-i']);
    const username = userInfo().username;
    for (const [key, value] of Object.entries({
      USER: username,
      LOGNAME: username,
      HOME: sandbox.home,
      CLAUDE_CONFIG_DIR: join(sandbox.home, '.claude' + suffix),
      CODEX_HOME: join(sandbox.home, '.codex' + suffix),
    }))
      assert.deepEqual(
        argv.filter((a) => a.startsWith(key + '=')),
        [key + '=' + value],
      );
    assert.doesNotMatch(
      JSON.stringify(argv),
      /parent-secret|wrong-parent|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN/,
    );
  });
  test(`互動模式 ${profile} 登入失敗回傳錯誤碼與 profile，不轉發原始錯誤內容`, (context) => {
    const sandbox = createSandbox(context);
    const result = sandbox.call(
      [
        'discuss',
        '--model',
        'opus',
        '--runtime',
        'interactive',
        '--task',
        'auth',
        '--profile',
        profile,
      ],
      'PRIVATE_BRIEF SIMULATE_AUTH_FAILURE',
    );
    assert.equal(result.status, 1);
    const output = JSON.parse(result.stdout);
    assert.equal(output.reason, 'cli_error');
    assert.match(output.detail, /authentication_failed/);
    assert.ok(output.detail.includes(profile));
    assert.doesNotMatch(result.stdout + result.stderr, /private-details|private-output/);
    assert.equal(sandbox.hcCalls().filter(([cmd]) => cmd === 'run').length, 1);
  });
}

test('輕量退回後跨 CLI 呼叫鎖定原模型、複審、最後驗證，禁止直接結案', (context) => {
  const s = createSandbox(context);
  function call(role: string, brief = '', args: string[] = [], ok = true) {
    const r = s.call(
      [role, '--runtime', 'headless', '--task', 'contrast', '--session', 'commander', ...args],
      brief,
    );
    if (!ok) {
      assert.notEqual(r.status, 0, r.stdout);
      return;
    }
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).workflow;
  }
  assert.equal(call('begin', '', ['--signal', 'light']).next.role, 'implement');
  call('begin', '', [], false);
  call('review', 'approve-fixture', ['--model', 'sonnet'], false);
  call('implement', 'initial');
  const capability = s.call(
    ['review', '--dry-run', '--task', 'contrast', '--session', 'commander', '--model', 'sonnet'],
    '',
  );
  assert.equal(capability.status, 0);
  assert.equal(JSON.parse(capability.stdout).phase, 'review');
  const rejection = call('review', 'reject-fixture', ['--model', 'sonnet']);
  assert.equal(rejection.next.phase, 'fix');
  call('verify', '', [], false);
  call('review', 'approve-fixture', [], false);
  call('implement', 'fix', ['--model', 'haiku'], false);
  assert.equal(call('implement', 'fix evidence-fixture').next.phase, 're-review');
  const fix = s.received().at(-1)!;
  assert.equal(valueAfter(fix.args, '--resume'), SESSION_ID);
  assert.match(fix.stdin, /lost contrast/);
  call('e2e', 'checked-fixture', ['--model', 'haiku'], false);
  assert.equal(call('review', 'approve-fixture').next.phase, 'e2e');
  const review = s.received().at(-1)!;
  assert.equal(valueAfter(review.args, '--model'), 'claude-sonnet-5-6');
  assert.equal(valueAfter(review.args, '--resume'), SESSION_ID);
  assert.match(review.stdin, /lost contrast/);
  assert.match(review.stdin, /pnpm test：12 過/, '審查拿得到實作回報的測試證據');
  assert.equal(
    call('e2e', 'checked-fixture', ['--model', 'haiku']).status,
    'approved',
    '探索看到的問題不退回',
  );
  const finalCheck = s.received().at(-1)!.stdin;
  assert.match(finalCheck, /只操作和回報，不改檔案/);
  assert.doesNotMatch(finalCheck, /pnpm test：12 過|已確認需求與驗收條件/, '不給實作和審查的說明');
  const saved = s.call(['config', 'approval', 'manual'], '');
  assert.equal(saved.status, 0, saved.stderr);
  writeFileSync(JSON.parse(saved.stdout).file, '{');
  const final = call('verify');
  assert.equal(final.knownTokens, 10);
  assert.equal(final.history.length, 5);
  assert.equal(s.received().length, 5);
});
test('派工前檢查 Codex 連接埠及網路限制，不開啟終端', (context) => {
  const s = createSandbox(context);
  for (const capability of ['port', 'network']) {
    const native = s.call(['test', '--task', 'karma', '--requires', capability, '--dry-run'], '');
    assert.equal(JSON.parse(native.stdout).runtime, 'interactive');
    const r = s.call(
      ['test', '--runtime', 'headless', '--task', 'karma', '--requires', capability],
      'karma',
    );
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Codex Worker/);
  }
  assert.deepEqual(s.hcCalls(), []);
});
for (const model of ['astra', 'neon'])
  for (const profile of ['work', 'personal']) {
    test(
      '互動式 ' + model + ' ' + profile + ' 使用原生 CLI 與獨立回合，驗證審查 schema',
      (context) => {
        const s = createSandbox(context, true);
        const r = s.call(
          ['review', '--task', 'native', '--model', model, '--profile', profile],
          'PRIVATE_BRIEF',
        );
        assert.equal(r.status, 0, r.stdout + r.stderr);
        const out = JSON.parse(r.stdout);
        assert.equal(out.report.verdict, 'approve');
        assert.equal(out.tokens, 8);
        const launch = s.hcCalls().find((x) => x[0] === 'run')!;
        const args = launch.slice(launch.indexOf('--') + 1);
        assert.ok(
          args.includes(
            'CODEX_HOME=' + join(s.home, profile === 'work' ? '.codex-work' : '.codex'),
          ),
        );
        assert.doesNotMatch(
          args.join(' '),
          /PRIVATE_BRIEF|run-wrapper|--print|--ignore-rules|--ignore-user-config|--yolo|bypass|--json-schema/,
        );
        if (model === 'astra') {
          assert.equal(valueAfter(args, '--ask-for-approval'), 'on-request');
          assert.equal(valueAfter(args, '--sandbox'), 'read-only');
          assert.ok(!args.includes('exec'));
        } else {
          assert.equal(
            JSON.parse(valueAfter(args, '--settings')!).toolPermission,
            'request-review',
          );
        }
        const invalid = s.call(
          ['review', '--task', 'bad', '--model', model, '--profile', profile],
          'PRIVATE_BRIEF BAD_REPORT',
        );
        assert.equal(invalid.status, 1);
        assert.equal(JSON.parse(invalid.stdout).reason, 'invalid_report');
      },
    );
  }
test('Sol 互動測試能送出 port 核准請求，採用 workspace-write，沒有 bypass', (context) => {
  const s = createSandbox(context, true);
  const r = s.call(['test', '--task', 'karma', '--requires', 'port'], 'PRIVATE_BRIEF');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const args = s.hcCalls().find((c) => c[0] === 'run')!;
  assert.equal(valueAfter(args, '--ask-for-approval'), 'on-request');
  assert.equal(valueAfter(args, '--sandbox'), 'workspace-write');
  assert.equal(valueAfter(args, '--model'), 'gpt-6.2-sol');
  assert.doesNotMatch(
    args.join(' '),
    /bypass|danger-full-access|--ignore-rules|approval_policy="never"/,
  );
  assert.equal(JSON.parse(r.stdout).report.verdict, 'pass');
});
test('互動 Worker 交付後關閉終端機，--keep 保留，headless 不接受 --keep', (context) => {
  const s = createSandbox(context, true);
  const killed = () => s.hcCalls().filter(([command]) => command === 'kill').length;
  function review(task: string, ...args: string[]) {
    return s.call(['review', '--task', task, '--model', 'astra', ...args], 'PRIVATE_BRIEF', {
      TEST_LIVE: '1',
    });
  }
  const closed = review('closes');
  assert.equal(closed.status, 0, closed.stdout + closed.stderr);
  assert.equal(JSON.parse(closed.stdout).terminalClosed, true);
  assert.equal(killed(), 1);

  const kept = review('keeps', '--keep');
  assert.equal(kept.status, 0, kept.stdout + kept.stderr);
  assert.equal(JSON.parse(kept.stdout).terminalClosed, false);
  assert.equal(killed(), 1);

  const headless = review('headless', '--keep', '--runtime', 'headless');
  assert.equal(headless.status, 1);
  assert.match(headless.stderr, /--keep 只適用互動模式/);
});
test('派下一個階段前關閉同一任務留下的終端機', (context) => {
  const s = createSandbox(context, true);
  const args = ['review', '--task', 'leftover', '--model', 'astra'];
  const failed = s.call(args, 'PRIVATE_BRIEF BAD_REPORT', { TEST_LIVE: '1' });
  assert.equal(failed.status, 1);
  const { terminalName } = JSON.parse(failed.stdout);
  assert.ok(!s.hcCalls().some(([command]) => command === 'kill'));
  s.call(args, 'PRIVATE_BRIEF', { TEST_LIVE: '1' });
  const calls = s.hcCalls().map((call) => [call[0], call.at(-1)]);
  const closedAt = calls.findIndex(
    ([command, name]) => command === 'kill' && name === terminalName,
  );
  assert.ok(closedAt > 0);
  assert.ok(closedAt < calls.findLastIndex(([command]) => command === 'run'));
});

test('派工時自動帶入那個階段的說明，單獨派也一樣，簡報放最後', (context) => {
  const s = createSandbox(context);
  const dispatch = (role: string, brief: string) => {
    const flags = ['--runtime', 'headless', '--task', role, '--model', 'sonnet'];
    const r = s.call([role, ...flags], brief);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return s.received().at(-1)!;
  };
  const review = dispatch('review', 'approve-fixture');
  assert.match(review.stdin, /^# 審查$/m);
  assert.doesNotMatch(review.stdin, /退回之後，主對話怎麼處理/);
  assert.ok(review.stdin.endsWith('任務簡報\napprove-fixture'));
  assert.match(valueAfter(review.args, '--add-dir')!, /\/skills$/);
  assert.match(dispatch('test', 'pass-fixture').stdin, /只補測試並執行，不改產品程式/);
  const plan = dispatch('plan', 'plan-fixture');
  assert.match(plan.stdin, /\]\(\/[^)]+\/stages\/parallel\.md\)/, '連結是完整路徑');
  const finalCheck = dispatch('e2e', 'checked-fixture');
  assert.match(finalCheck.stdin, /只操作和回報，不改檔案/);
  assert.doesNotMatch(finalCheck.stdin, /只改 E2E 測試/);
  assert.ok(JSON.parse(valueAfter(finalCheck.args, '--json-schema')!).properties.checks);
});

test('單獨派實作只做那一次，不建立流程，可以再派', (context) => {
  const s = createSandbox(context);
  for (const brief of ['first', 'second']) {
    const r = s.call(['implement', '--runtime', 'headless', '--task', 'once'], brief);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).workflow, undefined);
  }
  assert.equal(s.received().length, 2);
  for (const session of [[], ['--session', 'commander']])
    assert.match(
      s.call(['verify', '--task', 'once', ...session], '').stderr,
      /once 沒有用 begin.*回報.*差異/,
    );
});

test('begin 加減步驟，選錯就拒絕，不建立任務', (context) => {
  const s = createSandbox(context);
  const begin = (task: string, ...flags: string[]) =>
    s.call(['begin', '--task', task, ...flags], '');
  const created = begin('picked', '--signal', 'light', '--with', 'security', '--without', 'e2e');
  assert.equal(created.status, 0, created.stderr);
  assert.deepEqual(JSON.parse(created.stdout).workflow.stages, ['implement', 'review', 'security']);
  const preview = begin('preview', '--with', 'security', '--dry-run');
  assert.deepEqual(
    JSON.parse(preview.stdout).stages.map(({ role }: { role: string }) => role),
    ['plan', 'implement', 'review', 'security', 'e2e'],
    '預覽和建立的步驟一樣',
  );
  for (const [flags, error] of [
    [['--without', 'implement'], /實作一定要做/],
    [['--with', 'tests'], /沒有 tests 這一步.*security（資安審查）/s],
  ] as const) {
    const r = begin('refused', ...flags);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, error);
  }
  const status = s.call(['status', '--task', 'refused'], '');
  assert.equal(JSON.parse(status.stdout).status, 'unknown');
  const misplaced = s.call(['route', 'auto', '--with', 'security'], '');
  assert.match(misplaced.stderr, /--with 與 --without 僅適用於 begin/);
});

test('改版前開始的任務照當初排好的步驟走完，審查仍拿補測試的證據', (context) => {
  const s = createSandbox(context);
  const { project } = JSON.parse(s.call(['doctor'], '').stdout);
  const stages = ['implement', 'test', 'review'];
  const queue = stages.map((role) => ({ role, phase: role }));
  mkdirSync(join(project, 'legacy'), { recursive: true });
  writeFileSync(
    join(project, 'legacy/state.json'),
    JSON.stringify({
      profile: 'work',
      task: 'legacy',
      outcome: 'pending',
      workflow: {
        owner: 'commander',
        tier: 'standard',
        complex: false,
        stages,
        queue,
        history: [],
        status: 'ready',
        next: queue[0],
        knownTokens: 0,
        incompleteUsage: false,
      },
    }),
  );
  const call = (role: string, brief: string) => {
    const model = role === 'implement' ? [] : ['--model', 'sonnet'];
    const flags = ['--task', 'legacy', '--session', 'commander', '--runtime', 'headless', ...model];
    const r = s.call([role, ...flags], brief);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout).workflow;
  };
  assert.equal(call('implement', 'evidence-fixture').next.phase, 'test');
  assert.equal(call('test', 'pass-fixture').next.phase, 'review');
  assert.equal(call('review', 'approve-fixture').status, 'approved');
  const review = s.received().at(-1)!.stdin;
  assert.match(review, /unit tests passed/);
});
