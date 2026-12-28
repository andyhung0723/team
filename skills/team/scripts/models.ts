import { z } from 'zod';

export const providers = ['claude', 'codex', 'agy'] as const;
export type Provider = (typeof providers)[number];
export const effortSchema = z.enum(['low', 'medium', 'high', 'xhigh']);
export type Effort = z.infer<typeof effortSchema>;

/** 別名會用在終端機名稱，執行層最多收 6 個字。all 留給 config models reset all。 */
export const aliasSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]{0,5}$/, '別名用小寫英數，開頭是字母，最多 6 個字')
  .refine((alias) => alias !== 'all', 'all 不能當別名');
export const modelSchema = z.strictObject({
  provider: z.enum(providers, '工具請選 ' + providers.join('、')),
  id: z.string().regex(/^[a-zA-Z0-9][\w.:/@[\]-]*$/, '模型 ID 不能有空白，也不能用 - 開頭'),
});
export type Model = z.infer<typeof modelSchema>;

export const builtinModels = {
  opus: { provider: 'claude', id: 'claude-opus-5-6' },
  fable: { provider: 'claude', id: 'claude-fable-5-2' },
  sonnet: { provider: 'claude', id: 'claude-sonnet-5-6' },
  haiku: { provider: 'claude', id: 'claude-haiku-5-5' },
  neon: { provider: 'agy', id: 'gemini-4-neon' },
  carbon: { provider: 'agy', id: 'gemini-4-carbon' },
  astra: { provider: 'codex', id: 'gpt-6.3-astra' },
  sol: { provider: 'codex', id: 'gpt-6.2-sol' },
} satisfies Record<string, Model>;
export type BuiltinAlias = keyof typeof builtinModels;
