import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { accountOf, accountsFile, loadAccounts } from '../src/executor/accounts.ts';

const CLI_PATH = fileURLToPath(new URL('../skills/team/scripts/team.ts', import.meta.url));

function createHome(context: TestContext, accounts?: unknown): string {
  const home = mkdtempSync(join(tmpdir(), 'team-accounts-'));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  if (accounts !== undefined) {
    mkdirSync(dirname(accountsFile(home)), { recursive: true });
    writeFileSync(accountsFile(home), JSON.stringify(accounts));
  }
  return home;
}

function detectProfile(home: string, environment: NodeJS.ProcessEnv, ...args: string[]) {
  const result = spawnSync(process.execPath, [CLI_PATH, 'profile', ...args], {
    cwd: home,
    env: { HOME: home, PATH: '', ...environment },
    encoding: 'utf8',
  });
  return { profile: result.stdout && JSON.parse(result.stdout).profile, stderr: result.stderr };
}

test('沒有設定檔時只有一個帳號，用兩家 CLI 的預設目錄', (context) => {
  const home = createHome(context);
  assert.deepEqual(loadAccounts(home), {
    default: { claude: join(home, '.claude'), codex: join(home, '.codex') },
  });
  assert.equal(detectProfile(home, {}).profile, 'default');
  assert.equal(detectProfile(home, { CODEX_HOME: join(home, '.codex') }).profile, 'default');
});

test('用了沒登記的帳號目錄，說要寫進哪個檔案', (context) => {
  const home = createHome(context);
  const { stderr } = detectProfile(home, { CLAUDE_CONFIG_DIR: join(home, 'elsewhere') });
  assert.match(stderr, /CLAUDE_CONFIG_DIR 對不到任何 profile/);
  assert.ok(stderr.includes(accountsFile(home)), stderr);
});

test('帳號可以取顯示用的名稱，不影響目錄', (context) => {
  const directories = { claude: '~/.claude', codex: '~/.codex' };
  const home = createHome(context, { main: { ...directories, label: '自己的' } });
  assert.deepEqual(accountOf('main', home), {
    claude: join(home, '.claude'),
    codex: join(home, '.codex'),
  });
});

test('自訂帳號取代預設值，CLI 依環境變數或 --profile 認出它', (context) => {
  const home = createHome(context, {
    main: { claude: '~/.claude', codex: '~/.codex' },
    'client-a': { claude: '~/accounts/a/claude', codex: '/opt/a/codex' },
  });
  assert.deepEqual(accountOf('client-a', home), {
    claude: join(home, 'accounts/a/claude'),
    codex: '/opt/a/codex',
  });
  assert.equal(detectProfile(home, {}).profile, 'main');
  const claude = { CLAUDE_CONFIG_DIR: join(home, 'accounts/a/claude') };
  assert.equal(detectProfile(home, claude).profile, 'client-a');
  assert.equal(detectProfile(home, { CODEX_HOME: '/opt/a/codex' }).profile, 'client-a');
  assert.equal(detectProfile(home, {}, '--profile', 'client-a').profile, 'client-a');

  assert.match(detectProfile(home, {}, '--profile', 'work').stderr, /可用的有 main、client-a/);
  assert.match(
    detectProfile(home, { CLAUDE_CONFIG_DIR: join(home, '.claude-work') }).stderr,
    /CLAUDE_CONFIG_DIR 對不到任何 profile/,
  );
});

test('設定檔有錯時指出檔案，不退回預設帳號', (context) => {
  for (const accounts of [
    {},
    { auto: { claude: '~/.claude', codex: '~/.codex' } },
    { '../x': { claude: '~/.claude', codex: '~/.codex' } },
    { main: { claude: 'relative', codex: '~/.codex' } },
    { main: { claude: '~/.claude' } },
    { main: { claude: '~/.claude', codex: '~/.codex', label: '' } },
    { main: { claude: '~/.claude', codex: '~/.codex', name: '多的欄位' } },
  ]) {
    const home = createHome(context, accounts);
    assert.throws(() => loadAccounts(home), /accounts\.json 有問題/, JSON.stringify(accounts));
  }
});
