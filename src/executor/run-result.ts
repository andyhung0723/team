import { z } from 'zod';

import { runIdSchema } from './run-spec.ts';

const permissionDenialSchema = z.object({ tool: z.string(), summary: z.string() });

const runUsageSchema = z.object({
  cost_usd: z.number().nullable(),
  turns: z.number().int().nullable(),
  duration_ms: z.number().nullable(),
  input_tokens: z.number().int().nullable(),
  output_tokens: z.number().int().nullable(),
});

const quotaExhaustedSchema = z.object({
  /** CLI 說額度什麼時候重置；它沒說是 null。 */
  resets_at: z.iso.datetime().nullable(),
});

/** CLI 輸出裡和判定有關的部分，由各家的解析器整理成同一種形狀。 */
export const providerOutcomeSchema = z.object({
  /** 之後要接續同一段脈絡（resume）時用。 */
  session_id: z.string().nullable(),
  /** agent 的結構化回報原文。這裡不驗證內容，判定時才驗。 */
  report: z.unknown(),
  /** CLI 自己回報的錯誤，例如模型不存在、預算用盡。 */
  provider_error: z.string().nullable(),
  /** 使用額度用完才停下來的；不是這個原因是 null。 */
  quota_exhausted: quotaExhaustedSchema.nullable().default(null),
  /** 因為沒有人能核准而被自動拒絕的動作。 */
  permission_denials: z.array(permissionDenialSchema),
  usage: runUsageSchema.nullable(),
});

/** 包裝程式在 CLI 結束後寫下的 result.json。沒有這份檔案代表包裝程式自己沒能收尾。 */
export const runResultSchema = providerOutcomeSchema.extend({
  run_id: runIdSchema,
  exit_code: z.number().int().nullable(),
  signal: z.string().nullable(),
  timed_out: z.boolean(),
  /** 使用者在交付前接手了互動終端機。 */
  taken_over: z.boolean().optional(),
  started_at: z.iso.datetime(),
  finished_at: z.iso.datetime(),
});

export type PermissionDenial = z.infer<typeof permissionDenialSchema>;
export type QuotaExhausted = z.infer<typeof quotaExhaustedSchema>;
export type RunUsage = z.infer<typeof runUsageSchema>;
export type ProviderOutcome = z.infer<typeof providerOutcomeSchema>;
export type RunResult = z.infer<typeof runResultSchema>;
