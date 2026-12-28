import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';

export const profileNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/, 'profile 只能用小寫英數與連字號，開頭是字母')
  .refine((name) => name !== 'auto', 'auto 是自動偵測，不能當 profile 名稱');

const directorySchema = z
  .string()
  .refine((path) => path.startsWith('~/') || isAbsolute(path), '目錄要用絕對路徑或 ~/ 開頭');

const accountsSchema = z
  .record(
    profileNameSchema,
    z.strictObject({
      claude: directorySchema,
      codex: directorySchema,
      /** 只給畫面顯示，流程認的是 profile 名稱。 */
      label: z.string().trim().min(1).max(20).optional(),
    }),
  )
  .refine((accounts) => Object.keys(accounts).length > 0, '至少要有一個 profile');

export interface Account {
  /** CLAUDE_CONFIG_DIR */
  claude: string;
  /** CODEX_HOME */
  codex: string;
}

const DEFAULT_ACCOUNTS: Record<string, Account> = {
  default: { claude: '~/.claude', codex: '~/.codex' },
};

export function accountsFile(home: string = homedir()): string {
  return join(home, '.config', 'claude-team', 'accounts.json');
}

/** 設定檔存在時整份取代預設值，不和預設的 default 合併。 */
export function loadAccounts(home: string = homedir()): Record<string, Account> {
  const file = accountsFile(home);
  const configured = existsSync(file) ? readAccounts(file) : DEFAULT_ACCOUNTS;
  const expand = (path: string) => resolve(path.replace(/^~(?=\/)/, home));

  return Object.fromEntries(
    Object.entries(configured).map(([profile, { claude, codex }]) => [
      profile,
      { claude: expand(claude), codex: expand(codex) },
    ]),
  );
}

export function accountOf(profile: string, home?: string): Account {
  const accounts = loadAccounts(home);
  const account = Object.hasOwn(accounts, profile) ? accounts[profile] : undefined;
  if (!account) {
    throw new Error(`沒有 ${profile} 這個 profile，可用的有 ${Object.keys(accounts).join('、')}`);
  }
  return account;
}

export function profileUsing(cli: keyof Account, directory: string): string | undefined {
  const target = resolve(directory);
  return Object.entries(loadAccounts()).find(([, account]) => account[cli] === target)?.[0];
}

function readAccounts(file: string): Record<string, Account> {
  try {
    return accountsSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    const reason = error instanceof z.ZodError ? z.prettifyError(error) : (error as Error).message;
    throw new Error(`帳號設定 ${file} 有問題：${reason}`);
  }
}
