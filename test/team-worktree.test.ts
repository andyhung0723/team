import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { locations } from '../src/executor/team-mode.ts';
import { writeAccounts } from './accounts-support.ts';
import { createRunner, createSandbox, DirectTerminalHost, runRequest } from './executor-support.ts';

const CLI_PATH = fileURLToPath(new URL('../skills/team/scripts/team.ts', import.meta.url));
const HOOK_PATH = fileURLToPath(new URL('../skills/team/scripts/claude-hook.ts', import.meta.url));
const SYSTEM_PATH = '/usr/bin:/bin';
const SESSION = 'commander';

/** 每次執行都在工作目錄加一行，回報內容依簡報的最後一個詞決定。 */
const FAKE_CLAUDE = (log: string) => `
import { appendFileSync } from 'node:fs';
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
appendFileSync('app.txt', 'worker\\n');
appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  cwd: process.cwd(), path: process.env.PATH, args: process.argv.slice(2),
}) + '\\n');
const verdict = stdin.trim().split(/\\s/).at(-1);
const report = { status: 'done', summary: 'ok', verdict, evidence: ['checked'],
  checks: [{ item: 'demo', result: verdict === 'pass' ? 'pass' : 'fail', evidence: 'checked' }],
  findings: verdict === 'request_changes' ? [{ severity: 'must_fix', location: 'a', issue: 'b' }] : [] };
const session_id = '00000000-0000-4000-8000-00000000000b';
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id, model: 'test' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false,
  structured_output: report, session_id, permission_denials: [], num_turns: 1, duration_ms: 1,
  total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }));
`;

const FAKE_HC = `
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'run') {
  const [file, ...rest] = args.slice(args.indexOf('--') + 1);
  spawnSync(file, rest, { cwd: args[args.indexOf('--cwd') + 1], env: process.env });
}
console.log(JSON.stringify({ state: 'finished', exit_code: 0, signal: null }));
`;

function createProject(context: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'team-worktree-')));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const [home, repo, bin] = ['home', 'app', 'bin'].map((name) => join(root, name)) as [
    string,
    string,
    string,
  ];
  for (const directory of [home, repo, bin]) mkdirSync(directory);
  writeAccounts(home);
  const log = join(root, 'claude.ndjson');
  const executable = (name: string, source: string) =>
    writeFileSync(join(bin, name), `#!${process.execPath}\n${source}`, { mode: 0o755 });
  executable('claude', FAKE_CLAUDE(log));
  for (const unused of ['codex', 'agy']) executable(unused, 'process.exit(1);');
  executable('hc', FAKE_HC);

  const env = {
    HOME: home,
    PATH: `${bin}:${SYSTEM_PATH}`,
    CLAUDE_CONFIG_DIR: join(home, '.claude-work'),
  };
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'app.txt'), 'original\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial');

  const call = (args: string[], input = '', cwd = repo) =>
    spawnSync(process.execPath, [CLI_PATH, ...args, '--session', SESSION], {
      cwd,
      env,
      input,
      encoding: 'utf8',
      timeout: 30_000,
    });
  const succeed = (args: string[], input = '') => {
    const result = call(args, input);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  const fail = (args: string[], reason: RegExp, input = '', cwd = repo) => {
    const result = call(args, input, cwd);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr + result.stdout, reason);
    return result.stderr;
  };
  const records: string = succeed(['doctor']).project;
  return {
    root,
    home,
    repo,
    env,
    git,
    call,
    succeed,
    fail,
    configure: (config: object) => succeed(['config', 'workspace', 'set'], JSON.stringify(config)),
    stateFile: (task: string) => join(records, task, 'state.json'),
    worktree: (task: string) => join(root, '.worktrees', `app-${task}`),
    claudeCalls: () =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line): { cwd: string; path: string; args: string[] } => JSON.parse(line)),
  };
}

const HEADLESS = ['--runtime', 'headless'];
const begin = (task: string, ...args: string[]) => [
  'begin',
  '--task',
  task,
  '--worktree',
  ...HEADLESS,
  ...args,
];

test('config workspace 查看、設定、預覽與還原，不讀 repo 內的同名檔案', (context) => {
  const { repo, succeed, fail, configure } = createProject(context);
  writeFileSync(join(repo, 'workspace.json'), JSON.stringify({ setup: ['exit 9'] }));
  const defaults = {
    root: '../.worktrees',
    branch: 'team/{task}',
    copy: [],
    setup: [],
    path: [],
    source: 'default',
  };
  const show = () => succeed(['config', 'workspace']);
  assert.deepEqual(show(), defaults);

  const custom = { branch: 'fix/{task}', setup: ['true'], path: ['/opt/node/bin'] };
  const preview = succeed(['config', 'workspace', 'set', '--dry-run'], JSON.stringify(custom));
  assert.equal(preview.requested.branch, 'fix/{task}');
  assert.deepEqual(show(), defaults);
  configure(custom);
  assert.deepEqual(show(), { ...defaults, ...custom, source: 'project' });

  for (const invalid of [
    { branch: 'fixed' },
    { branch: '-{task}' },
    { copy: ['/etc/hosts'] },
    { copy: ['../secret'] },
    { copy: ['a/../../b'] },
    { path: ['relative/bin'] },
    { path: ['/a:/b'] },
    { setup: [''] },
    { unknown: true },
  ]) {
    fail(['config', 'workspace', 'set'], /./, JSON.stringify(invalid));
  }
  assert.equal(show().branch, 'fix/{task}');
  succeed(['config', 'workspace', 'reset', '--dry-run']);
  assert.equal(show().source, 'project');
  succeed(['config', 'workspace', 'reset']);
  assert.deepEqual(show(), defaults);
});

test('主目錄有未 commit 的修改時跑完整條流程，主目錄完全不變', (context) => {
  const project = createProject(context);
  const { repo, env, git, succeed, configure, worktree, claudeCalls } = project;
  const extra = join(project.root, 'project-node');
  mkdirSync(extra);
  configure({ path: [extra], setup: ['printf %s "$PATH" > setup-path.txt'] });
  writeFileSync(join(repo, 'app.txt'), 'uncommitted\n');
  writeFileSync(join(repo, 'untracked.txt'), 'draft');
  const status = git('status', '--porcelain');
  const head = git('rev-parse', 'HEAD').trim();

  const created = succeed(begin('demo', '--signal', 'light'));
  const workspace = {
    path: worktree('demo'),
    branch: 'team/demo',
    baseBranch: 'main',
    baseCommit: head,
  };
  assert.deepEqual(created.workflow.workspace, workspace);
  assert.ok(readFileSync(join(worktree('demo'), 'setup-path.txt'), 'utf8').startsWith(extra + ':'));

  const run = (role: string, verdict = '') => {
    const model = role === 'implement' ? [] : ['--model', 'sonnet'];
    const output = succeed([role, '--task', 'demo', ...HEADLESS, ...model], `簡報 ${verdict}`);
    assert.deepEqual(output.workflow.workspace, workspace);
    return output.workflow;
  };
  const hook = (event: object) => {
    const input = JSON.stringify({ cwd: repo, session_id: SESSION, ...event });
    const result = spawnSync(process.execPath, [HOOK_PATH], { cwd: repo, env, input });
    assert.equal(result.status, 0, String(result.stderr));
    return String(result.stdout);
  };
  run('implement');
  hook({ hook_event_name: 'UserPromptSubmit', prompt: '你好' });
  assert.equal(run('review', 'request_changes').next.phase, 'fix');
  assert.match(hook({ hook_event_name: 'Stop' }), /demo 尚未驗收。下一階段 fix/);
  run('implement');
  assert.ok(claudeCalls().at(-1)!.args.includes('--resume'));
  assert.equal(run('review', 'approve').next.phase, 'e2e');
  assert.equal(run('e2e', 'pass').status, 'approved');
  assert.deepEqual(succeed(['verify', '--task', 'demo']).workflow.workspace, workspace);
  assert.deepEqual(succeed(['status', '--task', 'demo']).workflow.workspace, workspace);

  assert.equal(claudeCalls().length, 5);
  for (const { cwd, path } of claudeCalls()) {
    assert.equal(cwd, worktree('demo'));
    assert.ok(path.startsWith(extra + ':'));
  }
  assert.match(readFileSync(join(worktree('demo'), 'app.txt'), 'utf8'), /^original\nworker\n/);
  assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'uncommitted\n');
  assert.equal(git('status', '--porcelain'), status);
  assert.equal(git('rev-parse', 'HEAD').trim(), head);
});

test('專案層 solo 會擋下 worktree 任務，AgentRunner 也用主專案判斷', async (context) => {
  const { succeed, fail, stateFile } = createProject(context);
  succeed(begin('demo', '--signal', 'light'));
  const before = readFileSync(stateFile('demo'), 'utf8');
  succeed(['config', 'mode', 'solo', '--project']);
  fail(['implement', '--task', 'demo', ...HEADLESS], /solo/, '簡報');
  assert.equal(readFileSync(stateFile('demo'), 'utf8'), before);

  const home = mkdtempSync(join(tmpdir(), 'team-worktree-home-'));
  writeAccounts(home);
  const { HOME, TEAM_WORKER } = process.env;
  process.env.HOME = home;
  delete process.env.TEAM_WORKER;
  context.after(() => {
    process.env.HOME = HOME;
    if (TEAM_WORKER !== undefined) process.env.TEAM_WORKER = TEAM_WORKER;
    rmSync(home, { recursive: true, force: true });
  });
  assert.equal(homedir(), home);
  const projectDir = join(home, 'app');
  const { projectMode, project } = locations('work', projectDir);
  mkdirSync(project, { recursive: true });
  writeFileSync(projectMode, '"solo"');
  const sandbox = createSandbox(context, {});
  const terminals = new DirectTerminalHost();
  const start = (directory: string) =>
    createRunner(sandbox, terminals).start(
      runRequest(sandbox, { team: { profile: 'work' }, modeOptions: { projectDir: directory } }),
      () => {},
    );
  await assert.rejects(start(projectDir), /solo/);
  await assert.rejects(start('app'), /絕對路徑/);
  assert.equal(terminals.launchCount, 0);
});

test('準備失敗不留任務紀錄，修正後同一個指令直接成功', (context) => {
  const { repo, git, succeed, fail, configure, stateFile, worktree } = createProject(context);
  git('config', '--global', 'status.showUntrackedFiles', 'no');
  assert.equal(
    git('config', '--show-scope', '--get', 'status.showUntrackedFiles').trim(),
    'global\tno',
  );
  writeFileSync(join(repo, '.git', 'info', 'exclude'), 'leftover\n');
  configure({ setup: ['touch leftover; echo install-broken; exit 4'] });
  fail(begin('demo'), /第 1 步[^]*結束代碼 4[^]*install-broken/);
  assert.ok(!existsSync(stateFile('demo')));
  assert.ok(!existsSync(worktree('demo')));
  assert.equal(git('branch', '--list', 'team/demo'), '');
  configure({ setup: ['true'] });
  assert.equal(succeed(begin('demo')).workflow.workspace.path, worktree('demo'));
  fail(begin('demo'), /任務已存在/);
  assert.ok(existsSync(worktree('demo')));
});

test('準備失敗但有未追蹤的檔案時保留 worktree，執行清理指令後可重跑同一任務', (context) => {
  const { repo, env, git, succeed, fail, configure, stateFile, worktree } = createProject(context);
  git('config', '--global', 'status.showUntrackedFiles', 'no');
  assert.equal(
    git('config', '--show-scope', '--get', 'status.showUntrackedFiles').trim(),
    'global\tno',
  );
  configure({ setup: ['echo draft > draft.txt; exit 4'] });
  const message = fail(
    begin('demo'),
    /請先檢查內容[^]*git worktree remove --force '[^]*git branch -D -- 'team/,
  );
  assert.ok(!existsSync(stateFile('demo')));
  assert.equal(readFileSync(join(worktree('demo'), 'draft.txt'), 'utf8'), 'draft\n');
  assert.notEqual(git('branch', '--list', 'team/demo'), '');

  const cleanup = message
    .split('\n')
    .find((line) => line.startsWith('git worktree remove --force '));
  assert.ok(cleanup);
  execFileSync('/bin/sh', ['-c', cleanup], { cwd: repo, env, stdio: 'pipe' });
  assert.ok(!existsSync(worktree('demo')));
  assert.equal(git('branch', '--list', 'team/demo'), '');
  configure({ setup: ['true'] });
  assert.equal(succeed(begin('demo')).workflow.workspace.path, worktree('demo'));
  assert.ok(existsSync(stateFile('demo')));
});

test('setup 成功但切走分支時不建立任務', (context) => {
  const { fail, configure, stateFile, worktree } = createProject(context);
  configure({ setup: ['git checkout -q --detach'] });
  fail(begin('demo'), /分支不符/);
  assert.ok(!existsSync(stateFile('demo')));
  assert.ok(!existsSync(worktree('demo')));
});

test('PATH 有相對路徑時，仍執行主專案目錄解析到的 CLI', (context) => {
  const { root, repo, env, succeed, worktree, claudeCalls } = createProject(context);
  mkdirSync(join(repo, 'tools'));
  copyFileSync(join(root, 'bin', 'claude'), join(repo, 'tools', 'claude'));
  env.PATH = `tools:${env.PATH}`;
  succeed(begin('demo', '--signal', 'light'));
  mkdirSync(join(worktree('demo'), 'tools'));
  writeFileSync(join(worktree('demo'), 'tools', 'claude'), '#!/bin/sh\nexit 9\n', { mode: 0o755 });

  succeed(['implement', '--task', 'demo', ...HEADLESS], '簡報');
  assert.equal(claudeCalls().at(-1)!.cwd, worktree('demo'));
});

test('建立與複製失敗不留任務紀錄，保留既有目錄與分支，排除原因後可重跑', (context) => {
  const { repo, git, succeed, fail, configure, stateFile, worktree } = createProject(context);
  const path = worktree('demo');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'keep.txt'), 'existing');
  fail(begin('demo'), /目錄已存在/);
  assert.equal(readFileSync(join(path, 'keep.txt'), 'utf8'), 'existing');
  assert.ok(!existsSync(stateFile('demo')));
  rmSync(path, { recursive: true });

  git('branch', 'team/demo');
  const branch = git('rev-parse', 'team/demo');
  fail(begin('demo'), /分支已存在/);
  assert.equal(git('rev-parse', 'team/demo'), branch);
  assert.ok(!existsSync(path));
  assert.ok(!existsSync(stateFile('demo')));
  git('branch', '-d', 'team/demo');

  const hook = join(repo, '.git', 'hooks', 'post-checkout');
  writeFileSync(hook, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  fail(begin('demo'), /git worktree 失敗/);
  assert.ok(!existsSync(stateFile('demo')));
  assert.ok(!existsSync(path));
  assert.equal(git('branch', '--list', 'team/demo'), '');
  rmSync(hook);

  writeFileSync(join(repo, 'local.txt'), 'fake-secret');
  configure({ copy: ['local.txt'] });
  fail(begin('demo'), /沒有被 gitignore 忽略/);
  assert.ok(!existsSync(stateFile('demo')));
  assert.ok(!existsSync(path));
  assert.equal(git('branch', '--list', 'team/demo'), '');
  assert.equal(readFileSync(join(repo, 'local.txt'), 'utf8'), 'fake-secret');
  configure({});
  assert.equal(succeed(begin('demo')).workflow.workspace.path, path);
});

test('worktree 不在或分支不符時拒絕派工，狀態不變', (context) => {
  const { git, succeed, fail, stateFile, worktree } = createProject(context);
  succeed(begin('demo', '--signal', 'light'));
  const before = readFileSync(stateFile('demo'), 'utf8');
  const implement = ['implement', '--task', 'demo', ...HEADLESS];
  git('-C', worktree('demo'), 'checkout', '-q', '--detach');
  fail(implement, /分支不符/, '簡報');
  rmSync(worktree('demo'), { recursive: true });
  fail(implement, /不存在/, '簡報');
  assert.equal(readFileSync(stateFile('demo'), 'utf8'), before);
  assert.ok(!existsSync(join(stateFile('demo'), '..', 'active')));
});

test('worktree 目錄換成有同名分支的其他 repo 時拒絕派工，狀態不變', (context) => {
  const { repo, git, succeed, fail, stateFile, worktree } = createProject(context);
  succeed(begin('demo', '--signal', 'light'));
  const before = readFileSync(stateFile('demo'), 'utf8');
  rmSync(worktree('demo'), { recursive: true });
  git('clone', '-q', '--branch', 'team/demo', repo, worktree('demo'));
  fail(['implement', '--task', 'demo', ...HEADLESS], /不屬於主專案/, '簡報');
  assert.equal(readFileSync(stateFile('demo'), 'utf8'), before);
  assert.equal(readFileSync(join(worktree('demo'), 'app.txt'), 'utf8'), 'original\n');
});

test('互動 Codex 沒有信任主專案一樣建立和派工，並提醒使用者按信任', (context) => {
  const { home, repo, call, succeed, stateFile, worktree } = createProject(context);
  succeed(['begin', '--task', 'demo', '--worktree', '--signal', 'light']);
  succeed(['implement', '--task', 'demo', ...HEADLESS], '簡報');
  const review = ['review', '--task', 'demo', '--model', 'astra', '--runtime', 'interactive'];
  const reminder = `Codex 還沒信任 ${worktree('demo')}`;
  const before = readFileSync(stateFile('demo'), 'utf8');

  assert.ok(call(review, '簡報').stderr.includes(reminder));
  assert.notEqual(readFileSync(stateFile('demo'), 'utf8'), before);

  mkdirSync(join(home, '.codex-work'), { recursive: true });
  const config = join(home, '.codex-work', 'config.toml');
  writeFileSync(config, `[projects."${repo}"]\ntrust_level = "trusted"\n`);
  assert.doesNotMatch(call([...review, '--retry'], '簡報').stderr, /還沒信任/);
});

test('Claude 要信任的是主專案和 skill 所在的專案，說明怎麼做以後就不再問', (context) => {
  const { home, repo, call, succeed, worktree } = createProject(context);
  succeed(['begin', '--task', 'demo', '--worktree', '--signal', 'light']);
  succeed(['implement', '--task', 'demo', ...HEADLESS], '簡報');
  const review = ['review', '--task', 'demo', '--model', 'sonnet', '--runtime', 'interactive'];
  const list = join(home, '.claude-work', '.claude.json');
  const trust = (...folders: string[]) => {
    const accepted = folders.map((folder) => [folder, { hasTrustDialogAccepted: true }]);
    mkdirSync(dirname(list), { recursive: true });
    writeFileSync(list, JSON.stringify({ projects: Object.fromEntries(accepted) }));
  };
  const commonDirectory = execFileSync(
    'git',
    ['-C', import.meta.dirname, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    { encoding: 'utf8' },
  );
  const teamRepo = dirname(commonDirectory.trim());

  trust(dirname(repo));
  const { stderr } = call(review, '簡報');
  assert.ok(stderr.includes(`Claude 還沒信任 ${repo}、${teamRepo}，`), stderr);
  assert.ok(!stderr.includes(worktree('demo') + '，'));
  assert.ok(
    stderr.includes(`cd '${teamRepo}' && CLAUDE_CONFIG_DIR='${join(home, '.claude-work')}' claude`),
    stderr,
  );

  trust(repo);
  assert.match(call([...review, '--retry'], '簡報').stderr, /Claude 還沒信任 [^、]+，/);
  trust(repo, teamRepo);
  assert.doesNotMatch(call([...review, '--retry'], '簡報').stderr, /還沒信任/);
});

test('照貼信任的指令時，資料夾名稱裡的特殊字元不會被執行', (context) => {
  const { root, home, env, call, succeed, claudeCalls } = createProject(context);
  const folder = join(root, "$(touch pwned) `touch pwned` it's $HOME");
  mkdirSync(folder);
  writeFileSync(join(folder, 'SKILL.md'), '---\nname: odd\ndescription: 測試\n---\n');
  mkdirSync(join(home, '.claude-work/skills'), { recursive: true });
  symlinkSync(folder, join(home, '.claude-work/skills/odd'));
  writeFileSync(join(home, '.claude-work/.claude.json'), JSON.stringify({ projects: {} }));
  succeed(['config', 'skills', 'add', 'review', 'odd']);
  const review = ['review', '--task', 'demo', '--model', 'sonnet', '--runtime', 'interactive'];
  const { stderr } = call(review, '簡報');
  const pasted = stderr
    .split('\n')
    .find((line) => line.startsWith('cd ') && line.includes('pwned'));
  assert.ok(pasted, stderr);
  const { status, stderr: error } = spawnSync('/bin/sh', ['-c', pasted], {
    cwd: root,
    env: { ...env, CLAUDE_CONFIG_DIR: '' },
    input: '',
    encoding: 'utf8',
  });
  assert.equal(status, 0, error);
  assert.equal(claudeCalls().at(-1)!.cwd, folder);
  for (const place of [root, folder]) assert.equal(existsSync(join(place, 'pwned')), false);
});

test('簡報太長另外放檔案時，請使用者信任 Team 的紀錄資料夾，不是每次都不同的那一個', (context) => {
  const { home, call } = createProject(context);
  const list = join(home, '.claude-work', '.claude.json');
  mkdirSync(dirname(list), { recursive: true });
  const records = join(home, '.local/share/claude-team');
  const review = ['review', '--model', 'sonnet', '--runtime', 'interactive', '--task'];
  writeFileSync(list, JSON.stringify({ projects: { '/elsewhere': {} } }));
  const { stderr } = call([...review, 'long'], '簡報'.repeat(6000));
  assert.ok(stderr.includes(`、${records}，`), stderr);
  assert.doesNotMatch(stderr, /還沒信任.*brief/);
  assert.ok(!call([...review, 'short'], '簡報').stderr.includes(records + '，'));
});

test('worktree 裡的 agy 要信任的是 worktree，信任主專案不算', (context) => {
  const { home, repo, call, succeed, worktree } = createProject(context);
  succeed(['config', 'runtime', 'headless']);
  succeed(begin('demo', '--signal', 'light'));
  succeed(['implement', '--task', 'demo'], '簡報');
  const review = ['review', '--task', 'demo', '--model', 'neon', '--runtime', 'interactive'];
  const settings = join(home, '.gemini/antigravity-cli/settings.json');
  mkdirSync(dirname(settings), { recursive: true });

  writeFileSync(settings, JSON.stringify({ trustedWorkspaces: [repo] }));
  assert.ok(call(review, '簡報').stderr.includes(`agy 還沒信任 ${worktree('demo')}`));

  writeFileSync(settings, JSON.stringify({ trustedWorkspaces: [worktree('demo')] }));
  assert.doesNotMatch(call([...review, '--retry'], '簡報').stderr, /agy 還沒信任/);
});

test('--worktree 的使用限制與 --base', (context) => {
  const { root, repo, git, succeed, fail } = createProject(context);
  mkdirSync(join(repo, 'sub'));
  fail(begin('demo'), /根目錄/, '', join(repo, 'sub'));
  fail(begin('demo'), /git repo/, '', root);
  fail(begin('demo', '--base', 'missing'), /找不到基準/);
  fail(['begin', '--task', 'demo', '--base', 'main'], /--base 需要搭配 --worktree/);
  fail(['implement', '--task', 'demo', '--worktree'], /僅適用於 begin/);
  assert.equal(succeed(['begin', '--task', 'plain']).workflow.workspace, undefined);

  git('checkout', '-q', '--detach');
  assert.equal(succeed(begin('detached')).workflow.workspace.baseBranch, null);
  assert.equal(succeed(begin('based', '--base', 'main')).workflow.workspace.baseBranch, 'main');
});

test('同一個任務同時 begin 兩次只有一次成功，結果不受影響', async (context) => {
  const { repo, env, configure, succeed, worktree } = createProject(context);
  configure({ setup: ['sleep 1'] });
  const codes = await Promise.all(
    [0, 1].map(async () => {
      const child = spawn(process.execPath, [CLI_PATH, ...begin('demo'), '--session', SESSION], {
        cwd: repo,
        env,
        stdio: 'ignore',
      });
      const [code] = await once(child, 'close');
      return code;
    }),
  );
  assert.deepEqual(codes.sort(), [0, 1]);
  assert.ok(existsSync(join(worktree('demo'), 'app.txt')));
  assert.equal(succeed(['status', '--task', 'demo']).workflow.status, 'ready');
});
