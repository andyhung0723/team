import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CLI_PATH, createSandbox, valueAfter, writeExecutable } from './team-cli-support.ts';

test('互動 Claude 寫入角色預設 auto，--approval manual 逐次核准，兩者都帶 ask 規則', (context) => {
  const s = createSandbox(context);
  for (const [task, flags, approval, source, mode] of [
    ['write', [], 'auto', 'default', 'auto'],
    ['write-manual', ['--approval', 'manual'], 'manual', 'task', 'default'],
  ] as const) {
    const r = s.call(['implement', '--task', task, ...flags], 'PRIVATE_BRIEF');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const args = s.hcCalls().findLast((c) => c[0] === 'run')!;
    assert.equal(valueAfter(args, '--permission-mode'), mode);
    assert.match(valueAfter(args, '--tools')!, /Bash/);
    assert.ok(!args.includes('--allowedTools'));
    const settings = JSON.parse(readFileSync(valueAfter(args, '--settings')!, 'utf8'));
    assert.ok(settings.permissions.ask.includes('Bash(git push*)'));
    const output = JSON.parse(r.stdout);
    assert.equal(output.approval, approval);
    assert.equal(output.approvalSource, source);
    assert.equal(output.workflow, undefined);
    const status = JSON.parse(s.call(['status', '--task', task], '').stdout);
    assert.equal(status.approval, approval);
  }
});
test('approval 依單次、專案、profile、預設套用，reset 與 dry-run 不影響其他層', (context) => {
  const s = createSandbox(context);
  function call(...args: string[]) {
    const r = s.call(args, '');
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  function preview(...args: string[]) {
    const { approval, approvalSource } = call('implement', '--task', 'p', '--dry-run', ...args);
    return [approval, approvalSource];
  }
  const config = (...args: string[]) => call('config', 'approval', ...args);
  assert.deepEqual(config(), { approval: 'auto', source: 'default' });
  assert.deepEqual(preview(), ['auto', 'default']);
  assert.equal(config('manual', '--dry-run').effective.source, 'default');
  const saved = config('manual');
  assert.ok(saved.file.startsWith(join(s.home, '.local/share/claude-team')));
  assert.deepEqual(saved.effective, { approval: 'manual', source: 'profile' });
  assert.deepEqual(preview(), ['manual', 'profile']);
  assert.deepEqual(preview('--profile', 'personal'), ['auto', 'default']);
  config('auto', '--project');
  assert.deepEqual(preview(), ['auto', 'project']);
  assert.deepEqual(preview('--approval', 'manual'), ['manual', 'task']);
  assert.deepEqual(call('config', 'show').approval, { approval: 'auto', source: 'project' });
  assert.equal(config('reset', '--project', '--dry-run').effective.source, 'project');
  assert.equal(config('reset', '--project').effective.source, 'profile');
  assert.equal(config('reset').effective.source, 'default');
  for (const args of [
    ['config', 'approval', 'always'],
    ['config', 'approval', ''],
    ['config', 'approval', '', '--project'],
    ['config', 'approval', '--approval', 'manual'],
    ['config', 'approval', 'manual', '--approval', 'auto'],
    ['config', 'approval', 'manual', 'extra'],
    ['implement', '--task', 'p', '--dry-run', '--approval', 'always'],
  ])
    assert.notEqual(s.call(args, '').status, 0, args.join(' '));
  assert.deepEqual(config(), { approval: 'auto', source: 'default' });
  assert.deepEqual(s.hcCalls(), []);
});
test('approval 只顯示在互動模式的 Codex 與可寫 Claude', (context) => {
  const s = createSandbox(context);
  const preview = (...args: string[]) => {
    const r = s.call([...args, '--task', 'p', '--dry-run', '--approval', 'auto'], '');
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  for (const args of [
    ['implement', '--runtime', 'headless'],
    ['plan'],
    ['discuss', '--model', 'opus'],
  ]) {
    const output = preview(...args);
    assert.ok(!('approval' in output) && !('approvalSource' in output), args.join(' '));
  }
  assert.equal(preview('test').approval, 'auto');
  for (const flags of [[], ['--approval', 'auto']]) {
    const r = s.call(['review', '--task', 'p', '--dry-run', ...flags], '');
    assert.equal(r.status, 0, r.stderr);
    const { approval, approvalSource } = JSON.parse(r.stdout);
    assert.deepEqual([approval, approvalSource], ['manual', 'role']);
  }
  const { stages } = JSON.parse(s.call(['route', 'auto'], '').stdout);
  assert.deepEqual(
    stages.map((stage: { role: string; approval?: string; approvalSource?: string }) => [
      stage.role,
      stage.approval,
      stage.approvalSource,
    ]),
    [
      ['plan', undefined, undefined],
      ['implement', 'auto', 'default'],
      ['review', 'manual', 'role'],
      ['e2e', 'auto', 'default'],
    ],
  );
});
test('approval.json 損壞或值不合法時，查詢及派工預覽拒絕並保留原檔', (context) => {
  const s = createSandbox(context);
  for (const flags of [[], ['--project']]) {
    const saved = s.call(['config', 'approval', 'manual', ...flags], '');
    assert.equal(saved.status, 0, saved.stderr);
    const { file } = JSON.parse(saved.stdout);
    assert.ok(file.startsWith(join(s.home, '.local/share/claude-team')));
    for (const [contents, error] of [
      ['{', /JSON/],
      ['"always"', /auto.*manual/],
    ] as const) {
      writeFileSync(file, contents);
      for (const args of [
        ['config', 'approval'],
        ['implement', '--task', 'p', '--dry-run'],
      ]) {
        const result = s.call(args, '');
        assert.equal(result.status, 1, args.join(' '));
        assert.match(result.stderr, error);
        assert.equal(result.stdout, '');
        assert.equal(readFileSync(file, 'utf8'), contents);
      }
    }
    assert.equal(s.call(['config', 'approval', 'reset', ...flags], '').status, 0);
    assert.ok(!existsSync(file));
  }
  assert.deepEqual(s.hcCalls(), []);
});
for (const [name, saved, other] of [
  ['approval', 'manual', 'auto'],
  ['runtime', 'headless', 'interactive'],
] as const) {
  // 內容不是合法的 JSON，而且帶有不該出現在錯誤訊息的文字。
  const broken = 'PRIVATE_CONTENT';
  function createSetting(context: TestContext) {
    const s = createSandbox(context);
    const elsewhere = join(s.home, 'elsewhere');
    mkdirSync(elsewhere);
    const config = (...args: string[]) => s.call(['config', name, ...args], '');
    function ok(...args: string[]) {
      const r = config(...args);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    }
    function fails(file: string, ...args: string[]) {
      const r = config(...args);
      assert.equal(r.status, 1, args.join(' ') + r.stdout);
      assert.equal(r.stdout, '');
      assert.ok(r.stderr.includes(file), r.stderr);
      assert.match(r.stderr, new RegExp(`config ${name} reset`));
      assert.doesNotMatch(r.stderr, /PRIVATE/);
    }
    function fromElsewhere() {
      const r = spawnSync(process.execPath, [CLI_PATH, 'config', name], {
        cwd: elsewhere,
        env: { HOME: s.home, CLAUDE_CONFIG_DIR: join(s.home, '.claude-work') },
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    }
    const profileFile: string = ok(saved).file;
    const projectFile: string = ok(other, '--project').file;
    assert.ok(profileFile.startsWith(s.home) && projectFile.startsWith(s.home));
    return { ok, fails, fromElsewhere, profileFile, projectFile };
  }

  test(`config ${name}：專案設定損壞時，修改 profile 失敗且兩層都不變`, (context) => {
    const { ok, fails, fromElsewhere, profileFile, projectFile } = createSetting(context);
    const before = readFileSync(profileFile, 'utf8');
    for (const contents of [broken, '"PRIVATE_VALUE"']) {
      writeFileSync(projectFile, contents);
      for (const args of [['reset'], [other], ['reset', '--dry-run'], []]) {
        fails(projectFile, ...args);
        assert.equal(readFileSync(profileFile, 'utf8'), before);
        assert.equal(readFileSync(projectFile, 'utf8'), contents);
      }
      assert.deepEqual(fromElsewhere(), { [name]: saved, source: 'profile' });
    }
    assert.deepEqual(ok('reset', '--project').effective, { [name]: saved, source: 'profile' });
    assert.ok(!existsSync(projectFile));
    writeFileSync(projectFile, broken);
    assert.deepEqual(ok(other, '--project').effective, { [name]: other, source: 'project' });
    assert.deepEqual(ok(), { [name]: other, source: 'project' });
  });

  test(`config ${name}：profile 設定損壞時，專案有值就不受影響`, (context) => {
    const { ok, fails, profileFile, projectFile } = createSetting(context);
    writeFileSync(profileFile, broken);
    assert.deepEqual(ok(), { [name]: other, source: 'project' });
    assert.deepEqual(ok(saved, '--project').effective, { [name]: saved, source: 'project' });
    // 移除專案設定後要用到損壞的 profile，所以拒絕並保留專案設定。
    const before = readFileSync(projectFile, 'utf8');
    for (const flags of [[], ['--dry-run']]) fails(profileFile, 'reset', '--project', ...flags);
    assert.equal(readFileSync(projectFile, 'utf8'), before);
    assert.equal(readFileSync(profileFile, 'utf8'), broken);
    assert.deepEqual(ok('reset').effective, { [name]: saved, source: 'project' });
    assert.ok(!existsSync(profileFile));
    assert.deepEqual(ok('reset', '--project').effective, { [name]: 'auto', source: 'default' });
  });

  test(`config ${name}：失效的符號連結算設定損壞，不會退回下一層`, (context) => {
    const { ok, fails, profileFile, projectFile } = createSetting(context);
    const target = profileFile + '.missing';
    const before = readFileSync(projectFile, 'utf8');
    rmSync(profileFile);
    symlinkSync(target, profileFile);
    fails(profileFile, 'reset', '--project');
    assert.equal(readFileSync(projectFile, 'utf8'), before);
    assert.ok(lstatSync(profileFile).isSymbolicLink());

    assert.deepEqual(ok(saved).effective, { [name]: other, source: 'project' });
    assert.ok(!existsSync(target));
    const profile = readFileSync(profileFile, 'utf8');
    rmSync(projectFile);
    symlinkSync(target, projectFile);
    fails(projectFile);
    assert.deepEqual(ok('reset', '--project').effective, { [name]: saved, source: 'profile' });
    assert.equal(lstatSync(projectFile, { throwIfNoEntry: false }), undefined);
    assert.equal(readFileSync(profileFile, 'utf8'), profile);
  });

  test(`config ${name}：專案連到 profile 檔案時，回報的值和再次查詢相同`, (context) => {
    const { ok, profileFile, projectFile } = createSetting(context);
    rmSync(projectFile);
    symlinkSync(profileFile, projectFile);
    const { effective } = ok(other);
    assert.deepEqual(effective, { [name]: other, source: 'project' });
    assert.deepEqual(effective, ok());
  });

  test(`config ${name}：循環連結拒絕讀取，reset 只移除設定目錄項目`, (context) => {
    const { ok, fails, profileFile, projectFile } = createSetting(context);
    const before = readFileSync(projectFile, 'utf8');
    const profileTarget = profileFile + '.target';
    rmSync(profileFile);
    symlinkSync(profileTarget, profileFile);
    symlinkSync(profileFile, profileTarget);

    fails(profileFile, 'reset', '--project');
    assert.equal(readFileSync(projectFile, 'utf8'), before);
    assert.ok(lstatSync(profileFile).isSymbolicLink());
    assert.ok(lstatSync(profileTarget).isSymbolicLink());
    assert.deepEqual(ok('reset').effective, { [name]: other, source: 'project' });
    assert.equal(lstatSync(profileFile, { throwIfNoEntry: false }), undefined);
    assert.ok(lstatSync(profileTarget).isSymbolicLink());

    const target = projectFile + '.target';
    rmSync(projectFile);
    symlinkSync(projectFile, projectFile);
    fails(projectFile, saved);
    assert.equal(lstatSync(profileFile, { throwIfNoEntry: false }), undefined);
    assert.ok(lstatSync(projectFile).isSymbolicLink());
    assert.deepEqual(ok('reset', '--project').effective, { [name]: 'auto', source: 'default' });
    assert.equal(lstatSync(projectFile, { throwIfNoEntry: false }), undefined);

    writeFileSync(target, JSON.stringify(saved));
    for (const [file, flags] of [
      [profileFile, []],
      [projectFile, ['--project']],
    ] as const) {
      symlinkSync(target, file);
      assert.deepEqual(ok(), { [name]: saved, source: flags.length ? 'project' : 'profile' });
      assert.deepEqual(ok('reset', ...flags).effective, { [name]: 'auto', source: 'default' });
      assert.equal(lstatSync(file, { throwIfNoEntry: false }), undefined);
      assert.equal(readFileSync(target, 'utf8'), JSON.stringify(saved));
    }
  });
}
test('可寫 Codex 依 approval 指定審核者，唯讀固定由使用者核准，AGY 不帶', (context) => {
  const s = createSandbox(context, true);
  const launch = (role: string, task: string, ...flags: string[]) => {
    const r = s.call([role, '--task', task, ...flags], 'PRIVATE_BRIEF');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return s.hcCalls().findLast((c) => c[0] === 'run')!;
  };
  for (const [role, approval, reviewer] of [
    ['test', 'auto', 'auto_review'],
    ['test', 'manual', 'user'],
    ['review', 'auto', 'user'],
    ['review', 'manual', 'user'],
  ] as const) {
    const args = launch(role, role + '-' + approval, '--approval', approval);
    assert.ok(args.includes(`approvals_reviewer="${reviewer}"`), role + approval);
  }
  const agy = launch('review', 'agy', '--model', 'neon', '--approval', 'auto');
  assert.doesNotMatch(agy.join(' '), /approvals_reviewer/);
});
test('headless 不受 --approval 影響，spec 也不記錄', (context) => {
  const s = createSandbox(context);
  const r = s.call(
    ['implement', '--task', 'h', '--runtime', 'headless', '--approval', 'auto'],
    'headless',
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(valueAfter(s.received()[0]!.args, '--permission-mode'), 'acceptEdits');
  const directory = s
    .hcCalls()
    .find((c) => c[0] === 'run')!
    .at(-1)!;
  const { team } = JSON.parse(readFileSync(join(directory, 'spec.json'), 'utf8'));
  assert.equal(team.runtime, 'headless');
  assert.ok(!('approval' in team));
});
test('修正階段沿用原模型時，單次 --approval 仍生效', (context) => {
  const s = createSandbox(context);
  const flags = ['--task', 'fix', '--session', 'commander'];
  const call = (args: string[], brief = '') => {
    const r = s.call([...args, ...flags], brief);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  call(['begin', '--signal', 'light']);
  call(['implement', '--runtime', 'headless'], 'initial');
  call(['review', '--runtime', 'headless', '--model', 'sonnet'], 'reject-fixture');
  const fix = call(['implement', '--approval', 'manual', '--dry-run']);
  assert.equal(fix.phase, 'fix');
  assert.equal(fix.approval, 'manual');
  assert.equal(fix.approvalSource, 'task');
});
test('首輪送出前失敗才提示改用 manual，工作中失敗不提示', (context) => {
  const s = createSandbox(context);
  const hinted = (task: string, brief: string, ...flags: string[]) => {
    const r = s.call(['implement', '--task', task, ...flags], brief);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    return r.stderr.includes('--approval manual');
  };
  // 假 CLI 取得首輪簡報後，發現不含 PRIVATE_BRIEF 就直接結束。
  assert.equal(hinted('working', 'x'), false);
  assert.equal(hinted('auth', 'PRIVATE_BRIEF SIMULATE_AUTH_FAILURE'), false);
  assert.equal(hinted('invalid', 'PRIVATE_BRIEF SIMULATE_BAD_REPORT'), false);
  writeExecutable(join(s.home, '../bin/claude'), 'process.exit(1);');
  assert.equal(hinted('startup', 'x'), true);
  assert.equal(hinted('startup-manual', 'x', '--approval', 'manual'), false);
});
test('begin 拒絕 --approval，不建立任務紀錄', (context) => {
  const s = createSandbox(context);
  const begin = ['begin', '--task', 'demo', '--signal', 'light'];
  const env = { HOME: s.home, PATH: join(s.home, '../bin') + ':/usr/bin:/bin' };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: s.work, env, encoding: 'utf8', stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-qm',
    'fixture',
  );
  const branches = git('branch', '--list');
  const worktrees = git('worktree', 'list', '--porcelain');
  for (const flags of [[], ['--dry-run'], ['--worktree']]) {
    const r = s.call([...begin, '--approval', 'manual', ...flags], '', env);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /begin 不會記住 --approval/);
  }
  assert.equal(git('branch', '--list'), branches);
  assert.equal(git('worktree', 'list', '--porcelain'), worktrees);
  assert.ok(!existsSync(join(s.work, '../.worktrees')));
  assert.equal(JSON.parse(s.call(['status', '--task', 'demo'], '').stdout).status, 'unknown');
  assert.equal(s.call(begin, '').status, 0);
});
test('approval.json 損壞只擋下用得到它的 Worker', (context) => {
  const s = createSandbox(context, true);
  const saved = s.call(['config', 'approval', 'manual'], '');
  writeFileSync(JSON.parse(saved.stdout).file, '{');
  const preview = ['--task', 'demo', '--dry-run'];
  for (const args of [
    ['status', '--task', 'demo'],
    ['implement', '--runtime', 'headless', ...preview],
    ['plan', ...preview],
    ['discuss', '--model', 'opus', ...preview],
    ['review', ...preview],
  ]) {
    const r = s.call(args, '');
    assert.equal(r.status, 0, args.join(' ') + r.stderr);
  }
  for (const role of ['implement', 'test']) {
    assert.equal(s.call([role, ...preview], '').status, 1, role);
    const result = s.call([role, '--task', 'demo'], 'PRIVATE_BRIEF');
    assert.equal(result.status, 1, role);
    assert.match(result.stderr, /JSON/);
  }
  // 單次的值即使這次的 Worker 用不到，也要檢查。
  assert.equal(s.call(['plan', '--approval', 'always', ...preview], '').status, 1);
  assert.equal(s.call(['status', '--task', 'demo', '--approval', 'always'], '').status, 1);
  assert.deepEqual(s.hcCalls(), []);
  for (const [task, ...args] of [
    ['headless', 'implement', '--runtime', 'headless'],
    ['agy', 'plan'],
    ['read-only', 'discuss', '--model', 'opus'],
  ]) {
    const result = s.call([...args, '--task', task!], 'PRIVATE_BRIEF');
    assert.equal(result.status, 0, args.join(' ') + result.stdout + result.stderr);
    assert.ok(!('approval' in JSON.parse(result.stdout)));
  }
  const review = s.call(['review', '--task', 'review'], 'PRIVATE_BRIEF');
  assert.equal(review.status, 0, review.stdout + review.stderr);
  const { approval, approvalSource } = JSON.parse(review.stdout);
  assert.deepEqual([approval, approvalSource], ['manual', 'role']);
  assert.equal(s.hcCalls().filter(([command]) => command === 'run').length, 4);
});
