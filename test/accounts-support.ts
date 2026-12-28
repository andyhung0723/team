import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { accountsFile } from '../src/executor/accounts.ts';

const TWO_ACCOUNTS = {
  personal: { claude: '~/.claude', codex: '~/.codex' },
  work: { claude: '~/.claude-work', codex: '~/.codex-work' },
};

export function writeAccounts(home: string, accounts: unknown = TWO_ACCOUNTS) {
  mkdirSync(dirname(accountsFile(home)), { recursive: true });
  writeFileSync(accountsFile(home), JSON.stringify(accounts));
}

/** 整個測試檔改用暫存的家目錄，結果和這台電腦的帳號設定無關。 */
export function useTemporaryHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'team-home-'));
  writeAccounts(home);
  process.env.HOME = home;
  process.on('exit', () => rmSync(home, { recursive: true, force: true }));
  return home;
}
