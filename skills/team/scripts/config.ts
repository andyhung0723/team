import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { z } from 'zod';
import {
  accountOf,
  accountsFile,
  loadAccounts,
  profileUsing,
} from '../../../src/executor/accounts.ts';
import { effortSchema, type BuiltinAlias, type Effort, type Provider } from './models.ts';
import type { Settings } from './settings.ts';

export interface Route {
  model: string;
  effort: Effort;
}
const at = (effort: Effort, ...aliases: BuiltinAlias[]) =>
  aliases.map((model): Route => ({ model, effort }));

const reading = at('high', 'neon', 'opus', 'astra');
const thinking = at('xhigh', 'fable', 'astra', 'neon');
const checking = at('medium', 'sol', 'sonnet');

/**
 * 每個角色的候選，用第一個你有的工具。complex 沒寫就是和 normal 一樣。
 * 兩份 README 的「預設模型」是給人看的同一份，兩邊不一樣時測試會失敗。
 */
export const candidates = {
  explore: { normal: [...at('high', 'neon'), ...checking] },
  search: { normal: [...checking, ...at('high', 'neon')] },
  research: { normal: reading, complex: thinking },
  debug: { normal: reading, complex: thinking },
  discuss: { normal: reading, complex: thinking },
  plan: { normal: reading, complex: thinking },
  'plan-review': {
    normal: at('high', 'neon', 'astra', 'fable', 'sol', 'opus'),
    complex: at('xhigh', 'neon', 'astra', 'opus', 'sol', 'fable'),
  },
  design: { normal: at('high', 'opus', 'astra') },
  draw: { normal: at('medium', 'astra') },
  implement: { normal: at('medium', 'opus', 'astra') },
  test: { normal: checking },
  e2e: { normal: [...checking, ...at('medium', 'astra', 'opus')] },
  review: {
    normal: at('high', 'astra', 'neon', 'fable', 'sol', 'opus'),
    complex: at('xhigh', 'astra', 'neon', 'fable', 'sol', 'opus'),
  },
  security: {
    normal: at('high', 'carbon', 'astra', 'fable', 'sol', 'opus'),
    complex: at('xhigh', 'carbon', 'astra', 'fable', 'sol', 'opus'),
  },
} satisfies Record<string, { normal: Route[]; complex?: Route[] }>;
export type Role = keyof typeof candidates;

/** 挑錯的角色不能和被檢查的那一步同一個模型。 */
const checks: Partial<Record<Role, Role>> = {
  'plan-review': 'plan',
  review: 'implement',
  security: 'implement',
  e2e: 'implement',
};
const writers = new Set<Role>(['implement', 'test', 'e2e', 'design', 'draw']);

export const roles = Object.keys(candidates) as Role[];
export const isRole = (value: string): value is Role => Object.hasOwn(candidates, value);
export function roleOf(value: string | undefined): Role {
  if (!value || !isRole(value)) throw Error('角色請選 ' + roles.join(', '));
  return value;
}
export function resolveProfile(input = 'auto') {
  if (input !== 'auto') {
    accountOf(input);
    return input;
  }
  const { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex } = process.env;
  const [variable, profile] =
    !claude && codex
      ? ['CODEX_HOME', profileUsing('codex', codex)]
      : ['CLAUDE_CONFIG_DIR', profileUsing('claude', claude || join(homedir(), '.claude'))];
  if (profile) return profile;
  const available = Object.keys(loadAccounts()).join('、');
  throw Error(
    `${variable} 對不到任何 profile，可用的有 ${available}。用 --profile 指定，或把這個目錄加進 ${accountsFile()}`,
  );
}

/** 使用者打錯設定時，只給看得懂的那句話。 */
export function check<T>(schema: z.ZodType<T>, value: unknown): T {
  const { success, data, error } = schema.safeParse(value);
  if (success) return data;
  throw Error(error.issues.map(({ message }) => message).join('；'));
}

export function save(dir: string, name: string, value: unknown) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, name + '.' + process.pid + '.tmp');
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temp, join(dir, name));
}

const hasComplex = (role: Role) => 'complex' in candidates[role];
export function configKey(role: Role, complex: boolean) {
  if (complex && !hasComplex(role)) throw Error('執行類角色不依複雜度調整 effort');
  return role + (complex ? '.complex' : '');
}
export function roleOfKey(key: string): Role | undefined {
  const role = key.replace(/\.complex$/, '');
  return isRole(role) ? role : undefined;
}

export function limitation(role: Role, provider: Provider): string | undefined {
  if (writers.has(role) && provider === 'agy') return 'AGY 僅允許唯讀角色';
  if (role === 'draw' && provider !== 'codex') return '繪圖需要 Codex';
  if (role === 'discuss' && provider === 'codex') return '討論接續僅支援 Claude 或 AGY';
}

/** 不是設定錯，是這個 profile 的工具做不了這個角色。 */
export class NoToolForRole extends Error {
  /** 主對話可以自己做。挑錯的角色不行，那樣就不是換人看了。 */
  readonly commanderCanDo: boolean;

  constructor(role: Role, tools: Provider[]) {
    const remedies: Partial<Record<Role, string>> = {
      draw: '繪圖需要 Codex。從頭跑到尾時用 --without draw 拿掉這一步',
      discuss: '派出去討論需要 Claude 或 agy，改由主對話直接討論',
    };
    const independent = checks[role] ? '。這一步要換模型做，主對話自己看只能算自審' : '';
    const remedy = remedies[role] ?? `用 config set ${role} 指定一個有的模型${independent}`;
    super(`${role} 沒有可用的模型，這個 profile 的工具有 ${tools.join('、')}。${remedy}`);
    this.commanderCanDo = !checks[role];
  }
}

function candidatesFor(role: Role, complex: boolean) {
  const { normal, complex: strong = normal }: { normal: Route[]; complex?: Route[] } =
    candidates[role];
  return complex ? strong : normal;
}

/** 已經派出去的步驟實際用了哪個模型。沒有的話，用設定推算。 */
export type Authors = Partial<Record<Role, string>>;

function authorOf(role: Role, complex: boolean, settings: Settings, authors: Authors) {
  const checked = checks[role];
  if (!checked) return;
  try {
    return settings.modelOf(authors[checked] ?? choose(checked, complex, settings).model);
  } catch {
    // 被檢查的角色設定有問題，由那個角色自己回報。
    return;
  }
}

function choose(
  role: Role,
  complex: boolean,
  settings: Settings,
  authors: Authors = {},
): Route & { source: string } {
  const configured = settings.configured(role, complex);
  if (configured) return configured;
  const author = authorOf(role, complex, settings, authors);
  const picked = candidatesFor(role, complex).find(({ model: alias }) => {
    const { provider, id } = settings.modelOf(alias);
    return settings.tools.includes(provider) && !limitation(role, provider) && id !== author?.id;
  });
  if (!picked) throw new NoToolForRole(role, settings.tools);
  return { ...picked, source: 'default' };
}

/** 只換模型時沿用原本的 effort。原本的設定用不了也沒關係，這次反正不用它的模型。 */
function usualEffort(role: Role, complex: boolean, settings: Settings): Effort {
  try {
    return choose(role, complex, settings).effort;
  } catch {
    return candidatesFor(role, complex)[0]!.effort;
  }
}

export function select(
  role: Role,
  complex: boolean,
  settings: Settings,
  { override = {}, authors }: { override?: Partial<Route>; authors?: Authors } = {},
) {
  const chosen =
    override.model === undefined
      ? choose(role, complex, settings, authors)
      : { model: override.model, effort: usualEffort(role, complex, settings), source: 'task' };
  const { model: alias, effort, source: modelSource } = { ...chosen, ...override };
  const { provider, id } = settings.modelOf(alias);
  const problem = limitation(role, provider);
  if (problem) throw Error(problem);
  const access = writers.has(role) ? 'write' : 'read_only';
  return { provider, model: id, alias, effort, access, modelSource } as const;
}

export function parseOverride(model?: string, level?: string): Partial<Route> {
  return {
    ...(model !== undefined && { model }),
    ...(level !== undefined && { effort: effortSchema.parse(level) }),
  };
}
