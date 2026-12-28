import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { isAgyTrusted } from '../src/workspace/agy-trust.ts';
import { claudeTrustFolders, untrustedByClaude } from '../src/workspace/claude-trust.ts';
import { codexTrustFolders, isCodexTrusted } from '../src/workspace/codex-trust.ts';
import { mainRepoRoot, resolveBase } from '../src/workspace/git.ts';
import {
  assertWorkspaceReady,
  prepareWorkspace,
  type Preparation,
} from '../src/workspace/prepare.ts';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';

function createRepo(context: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-test-')));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'app');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const commit = (message: string) => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };

  git('init', '-q', '-b', 'main');
  write('.gitignore', '.env*\nlocal/\n/inner\n');
  write('app.txt', 'original\n');
  const head = commit('initial');

  const workspace = {
    path: join(root, 'worktrees', 'app-demo'),
    branch: 'team/demo',
    baseBranch: 'main',
    baseCommit: head,
  };
  const prepare = (overrides: Partial<Preparation> = {}) =>
    prepareWorkspace({
      repoRoot: repo,
      workspace,
      copy: [],
      setup: [],
      path: process.env.PATH ?? '',
      ...overrides,
    });
  const assertDiscarded = () => {
    assert.ok(!existsSync(workspace.path));
    assert.equal(git('branch', '--list', workspace.branch), '');
    assert.equal(git('worktree', 'list').split('\n').length, 1);
  };
  return { root, repo, git, write, commit, head, workspace, prepare, assertDiscarded };
}

test('只接受主 repo 根目錄，子目錄、worktree 與非 git 目錄都拒絕', async (context) => {
  const { root, repo, git, write } = createRepo(context);
  assert.equal(await mainRepoRoot(repo), repo);
  symlinkSync(repo, join(root, 'alias'));
  assert.equal(await mainRepoRoot(join(root, 'alias')), repo);

  write('sub/file', '');
  await assert.rejects(mainRepoRoot(join(repo, 'sub')), /根目錄/);
  await assert.rejects(mainRepoRoot(root), /根目錄/);
  git('worktree', 'add', '-q', '-b', 'other', join(root, 'linked'));
  await assert.rejects(mainRepoRoot(join(root, 'linked')), /已經是 worktree/);
});

test('基準只在本機解析，只有本機分支才記錄 baseBranch', async (context) => {
  const { repo, git, write, commit, head } = createRepo(context);
  assert.deepEqual(await resolveBase(repo), { baseBranch: 'main', baseCommit: head });
  assert.deepEqual(await resolveBase(repo, head), { baseBranch: null, baseCommit: head });
  git('branch', 'feature');
  assert.deepEqual(await resolveBase(repo, 'feature'), { baseBranch: 'feature', baseCommit: head });

  write('app.txt', 'next\n');
  const next = commit('next');
  git('tag', 'feature', next);
  assert.deepEqual(await resolveBase(repo, 'feature'), { baseBranch: null, baseCommit: next });

  git('branch', 'same');
  git('tag', 'same');
  for (const [ref, baseBranch, baseCommit] of [
    ['main', 'main', next],
    ['refs/heads/main', 'main', next],
    ['main~1', null, head],
    ['main@{0}', null, next],
    ['same', null, next],
    ['refs/heads/same', 'same', next],
    ['refs/heads/feature', 'feature', head],
  ] as const) {
    assert.deepEqual(await resolveBase(repo, ref), { baseBranch, baseCommit }, ref);
  }

  git('checkout', '-q', '--detach');
  assert.deepEqual(await resolveBase(repo), { baseBranch: null, baseCommit: next });
  for (const ref of ['missing', '--all', '']) {
    await assert.rejects(resolveBase(repo, ref), /找不到基準/);
  }
});

test('Codex 信任只認清單裡一模一樣的資料夾', (context) => {
  const { root, repo } = createRepo(context);
  const check = (toml: string) => {
    writeFileSync(join(root, 'config.toml'), toml);
    return isCodexTrusted(root, [join(repo, 'src'), repo]);
  };
  const trusted = 'trust_level = "trusted"';
  for (const toml of [
    `model = "x"\n[projects."${repo}"]\n${trusted}\n`,
    `[projects."${repo}/src"]\n${trusted}\n`,
    `[projects.'${repo}'] # note\r\n${trusted} # note\r\n`,
    `[projects."${repo.replace('app', '\\u0061pp')}"]\n${trusted}`,
  ])
    assert.equal(check(toml), true, toml);
  for (const toml of [
    '',
    `[projects."${root}"]\n${trusted}`,
    `[projects."${repo}-other"]\n${trusted}`,
    `[projects."${repo}"]\ntrust_level = "untrusted"`,
    `# [projects."${repo}"]\n${trusted}`,
    `[projects."${repo}"]\n# ${trusted}`,
    `[projects."${repo}"]\n[other]\n${trusted}`,
  ])
    assert.equal(check(toml), false, toml);

  rmSync(join(root, 'config.toml'));
  assert.equal(isCodexTrusted(root, [repo]), false, '還沒有設定檔');
  assert.equal(isCodexTrusted(root, []), true, 'Codex 不會問的資料夾');
  assert.ok(!existsSync(join(root, 'config.toml')));
});

test('Codex 看工作目錄、worktree 和主專案，不在 git 裡就不會問', async (context) => {
  const { root, repo, git, workspace } = createRepo(context);
  mkdirSync(join(repo, 'src'));
  git('worktree', 'add', '-q', '-b', workspace.branch, workspace.path);
  mkdirSync(join(workspace.path, 'src'));

  assert.deepEqual(new Set(await codexTrustFolders(repo)), new Set([repo]));
  assert.deepEqual(
    new Set(await codexTrustFolders(join(repo, 'src'))),
    new Set([join(repo, 'src'), repo]),
  );
  assert.deepEqual(
    new Set(await codexTrustFolders(join(workspace.path, 'src'))),
    new Set([join(workspace.path, 'src'), workspace.path, repo]),
  );
  assert.deepEqual(await codexTrustFolders(root), []);
});

test('agy 信任只認一模一樣的資料夾，讀不到清單就當成信任', (context) => {
  const { root, repo } = createRepo(context);
  const settings = join(root, '.gemini/antigravity-cli/settings.json');
  const check = (content: string) => {
    writeFileSync(settings, content);
    return isAgyTrusted(repo, root);
  };
  const trusting = (...folders: unknown[]) => JSON.stringify({ trustedWorkspaces: folders });
  const link = join(root, 'link');
  symlinkSync(repo, link);

  assert.equal(isAgyTrusted(repo, root), true, '沒有設定檔');
  mkdirSync(dirname(settings), { recursive: true });
  for (const content of [
    trusting('/elsewhere', repo),
    trusting(link),
    '{ 壞掉的 JSON',
    '{}',
    'null',
    '{"trustedWorkspaces":"all"}',
    trusting(1),
  ])
    assert.equal(check(content), true, content);

  for (const content of [trusting(), trusting(root), trusting(`${repo}-other`, join(repo, 'src'))])
    assert.equal(check(content), false, content);
  assert.equal(readFileSync(settings, 'utf8'), trusting(`${repo}-other`, join(repo, 'src')));
});

test('Claude 在 git 專案裡只認主專案的根目錄，不在的話上層信任過也算', async (context) => {
  const { root, repo, git, workspace } = createRepo(context);
  const plain = join(root, 'plain');
  const nested = join(repo, 'inner');
  for (const directory of [join(repo, 'src'), join(plain, 'deep'), nested])
    mkdirSync(directory, { recursive: true });
  execFileSync('git', ['init', '-q', nested]);
  git('worktree', 'add', '-q', '-b', workspace.branch, workspace.path);
  mkdirSync(join(workspace.path, 'src'));
  symlinkSync(repo, join(root, 'alias'));

  for (const folder of [repo, join(repo, 'src'), join(workspace.path, 'src'), join(root, 'alias')])
    assert.deepEqual(await claudeTrustFolders(folder), [repo], folder);
  assert.deepEqual(await claudeTrustFolders(nested), [nested]);
  assert.deepEqual((await claudeTrustFolders(join(plain, 'deep'))).slice(0, 3), [
    join(plain, 'deep'),
    plain,
    root,
  ]);
});

test('列出 Claude 還沒信任的資料夾，讀不到清單就當成都信任', (context) => {
  const { root, repo } = createRepo(context);
  const list = join(root, '.claude.json');
  const places = [[repo], [join(root, 'plain'), root], [repo]];
  assert.deepEqual(untrustedByClaude(root, places), [], '沒有設定檔');
  const check = (content: unknown) => {
    writeFileSync(list, typeof content === 'string' ? content : JSON.stringify(content));
    return untrustedByClaude(root, places);
  };
  const yes = { hasTrustDialogAccepted: true, other: 1 };
  const no = { hasTrustDialogAccepted: false };
  assert.deepEqual(check({ projects: { [repo]: yes, [root]: yes } }), []);
  assert.deepEqual(check({ projects: { [root]: yes } }), [repo], '上層信任過，git 專案不算');
  assert.deepEqual(check({ projects: { [repo]: yes, [root]: no } }), [join(root, 'plain')]);
  assert.deepEqual(check({ projects: { [repo]: {} } }), [repo, join(root, 'plain')]);
  for (const content of ['{ 壞掉的 JSON', '{}', 'null', { projects: 'all' }])
    assert.deepEqual(check(content), [], JSON.stringify(content));
});

test('複製忽略的檔案，symlink 不展開，setup 依序執行並套用 PATH', async (context) => {
  const { root, repo, write, workspace, prepare } = createRepo(context);
  write('.env', 'SECRET=1');
  write('local/deep/settings', 'nested');
  symlinkSync('../missing-target', join(repo, '.env.link'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'project-tool'), '#!/bin/sh\necho from-project\n', { mode: 0o755 });

  await prepare({
    copy: ['.env', 'local/deep/settings', '.env.link'],
    setup: ['project-tool > local/order', 'cat .env >> local/order'],
    path: `${bin}:${process.env.PATH}`,
  });

  const read = (path: string) => readFileSync(join(workspace.path, path), 'utf8');
  assert.equal(read('local/deep/settings'), 'nested');
  assert.equal(read('local/order'), 'from-project\nSECRET=1');
  assert.equal(readlinkSync(join(workspace.path, '.env.link')), '../missing-target');
  await assertWorkspaceReady(repo, workspace);
});

test('不安全的複製來源一律拒絕並收尾，訊息不含檔案內容', async (context) => {
  const { root, repo, git, write, workspace, prepare, assertDiscarded } = createRepo(context);
  write('plain.txt', 'SECRET');
  write('.env.tracked', 'SECRET');
  git('add', '-f', '.env.tracked');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'tracked');
  const tracked = { ...workspace, baseCommit: git('rev-parse', 'HEAD') };
  mkdirSync(join(root, 'outside'));
  writeFileSync(join(root, 'outside', 'key'), 'SECRET');
  symlinkSync(join(root, 'outside'), join(repo, 'local'));

  for (const [file, reason] of [
    ['plain.txt', /沒有被 gitignore 忽略/],
    ['.env.tracked', /沒有被 gitignore 忽略/],
    ['.env.missing', /不存在/],
    ['local/key', /不在專案內/],
    ['../outside/key', /不在專案內/],
  ] as const) {
    await assert.rejects(prepare({ workspace: tracked, copy: [file] }), (error: Error) => {
      assert.match(error.message, reason);
      assert.ok(error.message.includes(file));
      assert.doesNotMatch(error.message, /SECRET/);
      return true;
    });
    assertDiscarded();
  }
});

test('來源已被追蹤，即使指定的舊基準會忽略該檔案也不能複製', async (context) => {
  const { git, write, prepare, assertDiscarded } = createRepo(context);
  write('.env', 'fake-secret');
  git('add', '-f', '.env');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'tracked');

  await assert.rejects(prepare({ copy: ['.env'] }), (error: Error) => {
    assert.match(error.message, /沒有被 gitignore 忽略/);
    assert.doesNotMatch(error.message, /fake-secret/);
    return true;
  });
  assertDiscarded();
});

test('來源被忽略但指定的基準已追蹤該檔案時也不能複製', async (context) => {
  const { git, write, workspace, prepare, assertDiscarded } = createRepo(context);
  write('.env', 'fake-secret');
  git('add', '-f', '.env');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'tracked');
  const baseCommit = git('rev-parse', 'HEAD');
  git('rm', '--cached', '.env');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'ignored');

  await assert.rejects(
    prepare({ workspace: { ...workspace, baseCommit }, copy: ['.env'] }),
    /沒有被 gitignore 忽略/,
  );
  assertDiscarded();
});

test('setup 失敗回報步驟與最後幾行，收尾後可以直接重跑', async (context) => {
  const { repo, git, write, commit, workspace, prepare, assertDiscarded } = createRepo(context);
  // 基準沒有合併進目前分支時，分支一樣要能收掉。
  git('checkout', '-qb', 'unmerged');
  write('extra.txt', 'extra');
  const baseCommit = commit('unmerged');
  git('checkout', '-q', 'main');
  const unmerged = { ...workspace, baseCommit };

  await assert.rejects(
    prepare({
      workspace: unmerged,
      setup: ['mkdir local; touch local/a', 'seq 1 100; echo broken >&2; exit 7'],
    }),
    (error: Error) => {
      assert.match(error.message, /第 2 步/);
      assert.match(error.message, /結束代碼 7/);
      assert.match(error.message, /broken/);
      assert.doesNotMatch(error.message, /^50$/m);
      assert.doesNotMatch(error.message, /未能完全收尾/);
      return true;
    },
  );
  assertDiscarded();
  await prepare({ workspace: unmerged });
  await assertWorkspaceReady(repo, unmerged);
});

test('setup 失敗收尾不影響主 repo 的 staged、unstaged、ignored 檔案與外部 symlink 目標', async (context) => {
  const { root, repo, git, write, workspace, prepare, assertDiscarded } = createRepo(context);
  write('app.txt', 'staged\n');
  git('add', 'app.txt');
  write('app.txt', 'unstaged\n');
  write('draft.txt', 'draft');
  write('.env', 'ignored');
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'external');
  symlinkSync(outside, join(repo, '.env.link'));
  const status = git('status', '--porcelain', '--ignored');
  const staged = git('diff', '--cached');
  const unstaged = git('diff');

  await assert.rejects(
    prepare({
      copy: ['.env', '.env.link'],
      setup: ['mkdir local; touch local/a; exit 1'],
    }),
    /第 1 步/,
  );
  assertDiscarded();
  assert.equal(git('status', '--porcelain', '--ignored'), status);
  assert.equal(git('diff', '--cached'), staged);
  assert.equal(git('diff'), unstaged);
  assert.equal(readFileSync(join(repo, 'draft.txt'), 'utf8'), 'draft');
  assert.equal(readFileSync(join(repo, '.env'), 'utf8'), 'ignored');
  assert.equal(readlinkSync(join(repo, '.env.link')), outside);
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'external');
  await prepare({ copy: ['.env', '.env.link'] });
  assert.equal(readlinkSync(join(workspace.path, '.env.link')), outside);
});

test('setup 將 worktree 路徑替換為指向另一個 repo 的 symlink 後失敗，不清理該 repo', async (context) => {
  const { root, workspace, prepare } = createRepo(context);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', outside, ...args], { encoding: 'utf8', stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(outside, 'tracked.txt'), 'original');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial');
  writeFileSync(join(outside, 'tracked.txt'), 'modified');
  writeFileSync(join(outside, 'draft.txt'), 'keep');
  const status = git('status', '--porcelain');

  await assert.rejects(
    prepare({
      setup: [
        `mv "$PWD" '${workspace.path}-moved'; ln -s '${outside}' '${workspace.path}'; exit 1`,
      ],
    }),
    /第 1 步/,
  );
  assert.equal(git('status', '--porcelain'), status);
  assert.equal(readFileSync(join(outside, 'tracked.txt'), 'utf8'), 'modified');
  assert.equal(readFileSync(join(outside, 'draft.txt'), 'utf8'), 'keep');
});

for (const [name, replace] of [
  ['symlink 指向', (path: string, other: string) => `ln -s '${other}' '${path}'`],
  ['直接換成', (path: string, other: string) => `mv '${other}' '${path}'`],
  [
    '.git 改指向',
    (path: string, other: string) => `mkdir '${path}'; cp '${other}/.git' '${path}/.git'`,
  ],
] as const) {
  test(`setup 將 worktree 路徑${name}同 repo 的另一個 worktree，該 worktree 與分支完整保留`, async (context) => {
    const { root, git, head, workspace, prepare } = createRepo(context);
    const other = join(root, 'other');
    git('worktree', 'add', '-q', '-b', 'other', other);
    const gitDirectory = join(root, 'app', '.git', 'worktrees', 'other');
    writeFileSync(join(other, 'app.txt'), 'staged\n');
    git('-C', other, 'add', 'app.txt');
    writeFileSync(join(other, 'app.txt'), 'modified\n');
    writeFileSync(join(other, '.env'), 'ignored');
    const staged = git('-C', other, 'diff', '--cached');

    await assert.rejects(
      prepare({
        setup: [
          `mv "$PWD" '${workspace.path}-moved'; ${replace(workspace.path, other)}; touch '${workspace.path}/draft'; exit 1`,
        ],
      }),
      (error: Error) => {
        assert.match(error.message, /第 1 步/);
        assert.match(error.message, /已保留/);
        assert.ok(error.message.includes(workspace.path));
        return true;
      },
    );
    const kept = existsSync(other) ? other : workspace.path;
    assert.equal(readFileSync(join(kept, 'app.txt'), 'utf8'), 'modified\n');
    assert.equal(readFileSync(join(kept, '.env'), 'utf8'), 'ignored');
    assert.equal(git('-C', kept, 'diff', '--cached'), staged);
    assert.ok(existsSync(join(workspace.path, 'draft')));
    assert.ok(existsSync(gitDirectory));
    assert.equal(git('rev-parse', 'other'), head);
    assert.notEqual(git('branch', '--list', workspace.branch), '');
  });
}

test('setup 將 worktree 換成乾淨 worktree 的 symlink，不強制移除也不會刪到它', async (context) => {
  const { root, git, head, workspace, prepare } = createRepo(context);
  const other = join(root, 'other');
  git('worktree', 'add', '-q', '-b', 'other', other);
  await assert.rejects(
    prepare({
      setup: [`mv "$PWD" '${workspace.path}-moved'; ln -s '${other}' '${workspace.path}'; exit 1`],
    }),
    /已保留/,
  );
  assert.equal(readFileSync(join(other, 'app.txt'), 'utf8'), 'original\n');
  assert.equal(git('-C', other, 'status', '--porcelain'), '');
  assert.equal(git('-C', other, 'symbolic-ref', '--short', 'HEAD'), 'other');
  assert.equal(git('rev-parse', 'other'), head);
});

test('setup 刪掉整個 worktree 目錄後失敗，仍能收尾並重跑', async (context) => {
  const { workspace, prepare, assertDiscarded } = createRepo(context);
  await assert.rejects(prepare({ setup: [`rm -rf '${workspace.path}'; exit 1`] }), /第 1 步/);
  assertDiscarded();
  await prepare();
});

test('setup 搬走 worktree 後失敗，搬走的目錄與檔案仍完整保留', async (context) => {
  const { workspace, prepare } = createRepo(context);
  const moved = `${workspace.path}-moved`;
  await assert.rejects(
    prepare({
      setup: [
        `printf modified > app.txt && printf draft > draft.txt && printf ignored > .env && mv "$PWD" '${moved}' && exit 7`,
      ],
    }),
    /結束代碼 7/,
  );
  assert.ok(!existsSync(workspace.path));
  for (const [file, contents] of [
    ['app.txt', 'modified'],
    ['draft.txt', 'draft'],
    ['.env', 'ignored'],
  ] as const) {
    assert.equal(readFileSync(join(moved, file), 'utf8'), contents);
  }
});

test('setup 逾時會連同子程序一起結束並收尾', async (context) => {
  const { root, prepare, assertDiscarded } = createRepo(context);
  const late = join(root, 'late');
  await assert.rejects(
    prepare({ setup: [`(sleep 1; touch '${late}') & wait`], setupTimeoutMs: 200 }),
    /逾時/,
  );
  assertDiscarded();
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.ok(!existsSync(late));
});

test('setup 切到別的分支後失敗，收尾不會移動那個分支', async (context) => {
  const { git, write, commit, workspace, prepare, assertDiscarded } = createRepo(context);
  git('checkout', '-qb', 'other');
  write('other.txt', 'other');
  const other = commit('other');
  git('checkout', '-q', 'main');

  await assert.rejects(prepare({ setup: ['git checkout -q other; exit 1'] }), /第 1 步/);
  assertDiscarded();
  assert.equal(git('rev-parse', 'other'), other);

  await assert.rejects(
    prepare({ setup: ['git checkout -q other; touch junk; exit 1'] }),
    /已保留 worktree 與分支/,
  );
  assert.ok(existsSync(join(workspace.path, 'junk')));
  assert.equal(git('rev-parse', 'other'), other);
});

test('setup 產生 commit 後失敗，保留分支並說明', async (context) => {
  const { git, workspace, prepare } = createRepo(context);
  const commit = 'git -c user.name=T -c user.email=t@example.com commit -q --allow-empty -m work';
  await assert.rejects(prepare({ setup: [`${commit}; exit 1`] }), /未能完全收尾/);
  assert.ok(!existsSync(workspace.path));
  assert.notEqual(git('branch', '--list', workspace.branch), '');
});

test('setup 在 detached HEAD 產生 commit 後失敗，完整保留 worktree 與分支', async (context) => {
  const { git, head, workspace, prepare } = createRepo(context);
  const commit = 'git -c user.name=T -c user.email=t@example.com commit -qm generated';
  let message = '';
  await assert.rejects(
    prepare({
      setup: [
        `git switch -q --detach && echo content > file && git add file && ${commit} && exit 4`,
      ],
    }),
    (error: Error) => {
      message = error.message;
      return true;
    },
  );
  const generated = git('-C', workspace.path, 'rev-parse', 'HEAD');
  assert.notEqual(generated, head);
  assert.match(message, /結束代碼 4/);
  assert.match(message, /detached HEAD[^]*已保留 worktree 與分支/);
  assert.ok(message.includes(generated));
  assert.ok(message.includes(workspace.path));
  assert.doesNotMatch(message, /--force|branch -D/);
  assert.equal(readFileSync(join(workspace.path, 'file'), 'utf8'), 'content\n');
  assert.equal(git('rev-parse', workspace.branch), head);
});

test('分支有新 commit 且 worktree 有改動時，清理指令只移除 worktree', async (context) => {
  const { repo, git, head, workspace, prepare } = createRepo(context);
  const commit = 'git -c user.name=T -c user.email=t@example.com commit -qm generated';
  let message = '';
  await assert.rejects(
    prepare({
      setup: [`echo content > file && git add file && ${commit} && touch draft && exit 4`],
    }),
    (error: Error) => {
      message = error.message;
      return true;
    },
  );
  assert.match(message, /已保留 worktree 與分支/);
  assert.match(message, /分支有新的 commit/);
  assert.ok(message.includes(workspace.branch));
  assert.doesNotMatch(message, /branch -D/);
  assert.ok(existsSync(join(workspace.path, 'draft')));
  const generated = git('rev-parse', workspace.branch);
  assert.notEqual(generated, head);

  execFileSync('/bin/sh', ['-c', message.split('\n').at(-1)!], { cwd: repo, stdio: 'pipe' });
  assert.ok(!existsSync(workspace.path));
  assert.equal(git('rev-parse', workspace.branch), generated);
});

test('setup 刪掉 worktree 的 .git 時不清理，主 repo 的修改完整保留', async (context) => {
  const { repo, git, write, workspace, prepare } = createRepo(context);
  write('app.txt', 'uncommitted\n');
  write('untracked.txt', 'keep');
  write('.env', 'keep');
  const status = git('status', '--porcelain', '--ignored');
  const inner = { ...workspace, path: join(repo, 'inner', 'app-demo') };

  await assert.rejects(
    prepare({ workspace: inner, setup: ['rm .git; touch made-by-setup; exit 1'] }),
    (error: Error) => {
      assert.match(error.message, /第 1 步/);
      assert.match(error.message, /已保留/);
      assert.ok(error.message.includes(inner.path));
      return true;
    },
  );
  assert.ok(existsSync(join(inner.path, 'made-by-setup')));
  assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'uncommitted\n');
  assert.equal(readFileSync(join(repo, 'untracked.txt'), 'utf8'), 'keep');
  assert.equal(git('status', '--porcelain', '--ignored'), `${status}\n!! inner/`);
});

test('worktree add 建好之後才失敗（post-checkout hook）也會收尾', async (context) => {
  const { repo, prepare, assertDiscarded } = createRepo(context);
  const hook = join(repo, '.git', 'hooks', 'post-checkout');
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  await assert.rejects(prepare(), /git worktree 失敗/);
  assertDiscarded();
});

test('worktree add 沒建成時收掉分支，不碰既有的 worktree 登記', async (context) => {
  const { git, workspace, prepare } = createRepo(context);
  git('worktree', 'add', '-q', '-b', 'mine', workspace.path);
  rmSync(workspace.path, { recursive: true });
  const registered = git('worktree', 'list', '--porcelain');
  await assert.rejects(prepare(), /git worktree 失敗/);
  assert.equal(git('branch', '--list', workspace.branch), '');
  assert.equal(git('worktree', 'list', '--porcelain'), registered);
});

test('既有的目錄或分支在建立前就拒絕，內容不變', async (context) => {
  const { git, head, workspace, prepare } = createRepo(context);
  git('branch', workspace.branch);
  await assert.rejects(prepare(), /分支已存在/);
  assert.equal(git('rev-parse', workspace.branch), head);
  assert.ok(!existsSync(workspace.path));
  git('branch', '-d', workspace.branch);

  mkdirSync(workspace.path, { recursive: true });
  await assert.rejects(prepare(), /目錄已存在/);
  assert.ok(lstatSync(workspace.path).isDirectory());
  assert.equal(git('branch', '--list', workspace.branch), '');
});

test('派工前檢查目錄與分支', async (context) => {
  const { repo, workspace, prepare } = createRepo(context);
  await assert.rejects(assertWorkspaceReady(repo, workspace), /不存在/);
  await prepare();
  await assertWorkspaceReady(repo, workspace);
  execFileSync('git', ['-C', workspace.path, 'checkout', '-q', '--detach']);
  await assert.rejects(assertWorkspaceReady(repo, workspace), /分支不符/);
});

test('名稱像 pathspec 語法的已追蹤檔案不能繞過忽略檢查', async (context) => {
  const { write, commit, workspace, prepare, assertDiscarded } = createRepo(context);
  write('.gitignore', 'ignored\n');
  write(':ignored', 'SECRET');
  const baseCommit = commit('tracked');
  await assert.rejects(
    prepare({ workspace: { ...workspace, baseCommit }, copy: [':ignored'] }),
    /沒有被 gitignore 忽略/,
  );
  assertDiscarded();
});

test('worktree 裡的上層目錄是 symlink 時拒絕複製，不會寫到外面', async (context) => {
  const { root, repo, git, write, commit, workspace, prepare, assertDiscarded } =
    createRepo(context);
  const outside = join(root, 'worktrees', 'outside');
  mkdirSync(outside, { recursive: true });
  for (const name of [':ignored', 'linked']) symlinkSync('../outside', join(repo, name));
  const baseCommit = commit('symlinks');
  git('rm', '-q', '--', './:ignored', 'linked');
  write('.gitignore', '*\n');
  write(':ignored/key', 'SECRET');
  write('linked/deep/key', 'SECRET');

  for (const file of [':ignored/key', 'linked/deep/key']) {
    await assert.rejects(
      prepare({ workspace: { ...workspace, baseCommit }, copy: [file] }),
      (error: Error) => {
        assert.match(error.message, /上層目錄是 symlink/);
        assert.doesNotMatch(error.message, /SECRET/);
        return true;
      },
    );
    assert.deepEqual(readdirSync(outside), []);
    assertDiscarded();
  }
});

test('有改動時保留 worktree 與分支，列出的清理指令可以直接執行', async (context) => {
  const { root, repo, workspace, prepare, assertDiscarded } = createRepo(context);
  const quoted = { ...workspace, path: join(root, "it's a worktree") };
  for (const change of ['echo changed > app.txt', 'touch draft.txt']) {
    let message = '';
    await assert.rejects(
      prepare({ workspace: quoted, setup: [`${change}; exit 1`] }),
      (error: Error) => {
        message = error.message;
        return true;
      },
    );
    assert.match(message, /已保留 worktree 與分支。請先檢查內容/);
    await assertWorkspaceReady(repo, quoted);
    const status = execFileSync('git', ['-C', quoted.path, 'status', '--porcelain'], {
      encoding: 'utf8',
    });
    assert.match(status, /app\.txt|draft\.txt/);

    execFileSync('/bin/sh', ['-c', message.split('\n').at(-1)!], { cwd: repo, stdio: 'pipe' });
    assert.ok(!existsSync(quoted.path));
    assertDiscarded();
  }
});

test('setup 換成帶有相同 .git 的其他目錄後失敗，完全不動也不給強制指令', async (context) => {
  const { root, git, workspace, prepare } = createRepo(context);
  const other = join(root, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'app.txt'), 'original\n');
  writeFileSync(join(other, '.gitignore'), '.env*\nlocal/\n/inner\n');
  writeFileSync(join(other, '.env'), 'keep');
  await assert.rejects(
    prepare({
      setup: [
        `cp .git '${other}/.git'; mv "$PWD" '${workspace.path}-moved'; mv '${other}' '${workspace.path}'; exit 1`,
      ],
    }),
    (error: Error) => {
      assert.match(error.message, /已保留/);
      assert.ok(error.message.includes(workspace.path));
      assert.doesNotMatch(error.message, /--force/);
      return true;
    },
  );
  assert.equal(readFileSync(join(workspace.path, '.env'), 'utf8'), 'keep');
  assert.notEqual(git('branch', '--list', workspace.branch), '');
});

test('setup 把其他 worktree 搬進來後失敗，搬進來的 worktree 完整保留', async (context) => {
  const { root, git, workspace, prepare } = createRepo(context);
  const other = join(root, 'other');
  const nested = join(workspace.path, 'nested');
  git('worktree', 'add', '-q', '-b', 'other', other);
  writeFileSync(join(other, 'draft.txt'), 'keep');
  await assert.rejects(
    prepare({ setup: [`git worktree move '${other}' '${nested}'; exit 1`] }),
    /已保留 worktree 與分支/,
  );
  assert.equal(readFileSync(join(nested, 'draft.txt'), 'utf8'), 'keep');
  assert.equal(git('-C', nested, 'symbolic-ref', '--short', 'HEAD'), 'other');
  assert.doesNotMatch(git('worktree', 'list', '--porcelain'), /prunable/);
});

test('git 設定不顯示未追蹤的檔案時，收尾仍保留 worktree、檔案與分支', async (context) => {
  const { repo, git, workspace, prepare } = createRepo(context);
  git('config', 'status.showUntrackedFiles', 'no');
  await assert.rejects(
    prepare({ setup: ['echo draft > draft.txt; exit 4'] }),
    /git worktree 失敗[^]*已保留 worktree 與分支/,
  );
  assert.equal(readFileSync(join(workspace.path, 'draft.txt'), 'utf8'), 'draft\n');
  await assertWorkspaceReady(repo, workspace);
});

test('全域 git 設定不顯示未追蹤的檔案時，搬進來的其他 worktree 仍完整保留', async (context) => {
  const { root, repo, git, workspace, prepare } = createRepo(context);
  const home = join(root, 'home');
  mkdirSync(home);
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  process.env.GIT_CONFIG_GLOBAL = join(home, '.gitconfig');
  context.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  });
  git('config', '--global', 'status.showUntrackedFiles', 'no');
  assert.equal(git('config', '--show-scope', '--get', 'status.showUntrackedFiles'), 'global\tno');
  const other = join(root, 'other');
  const nested = join(workspace.path, 'nested');
  git('worktree', 'add', '-q', '-b', 'other', other);
  writeFileSync(join(other, 'keep.txt'), 'keep');
  await assert.rejects(
    prepare({ setup: [`git worktree move '${other}' '${nested}'; exit 1`] }),
    /已保留 worktree 與分支/,
  );
  assert.equal(readFileSync(join(nested, 'keep.txt'), 'utf8'), 'keep');
  assert.equal(git('-C', nested, 'symbolic-ref', '--short', 'HEAD'), 'other');
  assert.doesNotMatch(git('worktree', 'list', '--porcelain'), /prunable/);
  await assertWorkspaceReady(repo, workspace);
});

test('setup 把任務分支改成指向其他分支的 symbolic ref，其他分支保留', async (context) => {
  const { git, head, workspace, prepare, assertDiscarded } = createRepo(context);
  git('branch', 'other');
  await assert.rejects(
    prepare({
      setup: [`git symbolic-ref 'refs/heads/${workspace.branch}' refs/heads/other; exit 1`],
    }),
    /第 1 步/,
  );
  assertDiscarded();
  assert.equal(git('rev-parse', 'refs/heads/other'), head);
});

test('任務分支正被其他 worktree 使用時不刪除', async (context) => {
  const { root, git, head, workspace, prepare } = createRepo(context);
  const other = join(root, 'other');
  await assert.rejects(
    prepare({
      setup: [
        `git checkout -q --detach; git worktree add -q '${other}' '${workspace.branch}'; exit 1`,
      ],
    }),
    /未能完全收尾/,
  );
  assert.ok(!existsSync(workspace.path));
  assert.equal(git('-C', other, 'rev-parse', 'HEAD'), head);
  assert.equal(git('-C', other, 'symbolic-ref', '--short', 'HEAD'), workspace.branch);
});

test('前一步 setup 換掉 worktree 時，下一步不會執行', async (context) => {
  const { repo, workspace, prepare } = createRepo(context);
  await assert.rejects(
    prepare({
      setup: [
        `mv "$PWD" '${workspace.path}-moved'; ln -s '${repo}' '${workspace.path}'`,
        'echo overwritten > app.txt',
      ],
    }),
    (error: Error) => {
      assert.match(error.message, /已保留/);
      assert.doesNotMatch(error.message, /第 2 步|--force/);
      return true;
    },
  );
  assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'original\n');
});

test('最後一步 setup 成功但切走分支時仍視為失敗並收尾', async (context) => {
  const { prepare, assertDiscarded } = createRepo(context);
  await assert.rejects(prepare({ setup: ['git checkout -q --detach'] }), /分支不符/);
  assertDiscarded();
});
