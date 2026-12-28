import { z } from 'zod';

import { effortSchema, providerNameSchema, runIdSchema } from './run-spec.ts';

/**
 * 各家 CLI 的工具名稱不同，這裡統一成幾種動作。
 * 工作台的動畫狀態與「他現在在做什麼」都只看這個，不看原始工具名稱。
 */
export const toolKindSchema = z.enum([
  'read',
  'edit',
  'draw',
  'command',
  'search',
  'web',
  'delegate',
  'report',
  'other',
]);

const quotaWindowSchema = z.object({
  window: z.string(),
  utilization: z.number(),
  resets_at: z.iso.datetime(),
});

const eventBodySchemas = [
  z.object({
    type: z.literal('run_started'),
    run_id: runIdSchema,
    provider: providerNameSchema,
    model: z.string(),
    effort: effortSchema,
    cwd: z.string(),
  }),
  z.object({ type: z.literal('session_started'), session_id: z.string(), model: z.string() }),
  z.object({ type: z.literal('thinking') }),
  z.object({ type: z.literal('message'), text: z.string() }),
  z.object({
    type: z.literal('tool_started'),
    tool_use_id: z.string(),
    tool: z.string(),
    kind: toolKindSchema,
    summary: z.string(),
  }),
  z.object({ type: z.literal('tool_finished'), tool_use_id: z.string(), ok: z.boolean() }),
  z.object({ type: z.literal('quota'), windows: z.array(quotaWindowSchema) }),
  z.object({
    type: z.literal('run_finished'),
    exit_code: z.number().int().nullable(),
    signal: z.string().nullable(),
    timed_out: z.boolean(),
  }),
] as const;

const eventStampSchema = z.object({
  seq: z.number().int().nonnegative(),
  at: z.iso.datetime(),
});

export const agentEventBodySchema = z.discriminatedUnion('type', eventBodySchemas);
export const agentEventSchema = z.intersection(eventStampSchema, agentEventBodySchema);

export type ToolKind = z.infer<typeof toolKindSchema>;
export type QuotaWindow = z.infer<typeof quotaWindowSchema>;
/** 事件內容。序號與時間由包裝程式在寫入時蓋上，各家 CLI 的解析器只產生內容。 */
export type AgentEventBody = z.infer<typeof agentEventBodySchema>;
export type AgentEvent = z.infer<typeof agentEventSchema>;
