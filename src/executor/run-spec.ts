import { z } from 'zod';

import { profileNameSchema } from './accounts.ts';

const RUN_ID_PATTERN = /^run-\d{8}-\d{6}-[0-9a-f]{4}$/;

export const runIdSchema = z.string().regex(RUN_ID_PATTERN);
export const providerNameSchema = z.enum(['claude', 'agy', 'codex']);
export const effortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export const approvalSchema = z.enum(['auto', 'manual']);
export const teamRunSchema = z.object({
  profile: profileNameSchema,
  runtime: z.enum(['headless', 'interactive']).optional(),
  /** 需要核准的動作由誰決定，只有互動模式會看。沒有這個欄位時，行為和它加入之前相同。 */
  approval: approvalSchema.optional(),
  commander: z
    .object({
      sessionId: z.string().min(1),
      provider: z.enum(['claude', 'codex', 'unknown']),
      profile: profileNameSchema,
    })
    .optional(),
  worker: z
    .object({
      task: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/),
      model: z.string().regex(/^[a-z][a-z0-9]{0,5}$/),
      phase: z
        .string()
        .regex(/^[a-z][a-z0-9-]{0,19}$/)
        .optional(),
      role: z.string().regex(/^[a-z][a-z0-9-]{0,10}$/),
    })
    .optional(),
  /** 交付後不要自動關閉終端機。 */
  keepTerminal: z.boolean().optional(),
  /**
   * 工作目錄以外，agent 還要讀得到的資料夾，要用絕對路徑。只開放讀，不能改。
   * 只有 Claude 看這個欄位。Codex 的沙盒本來就能讀，agy 讀不到時由使用者核准。
   */
  readableDirs: z.array(z.string().startsWith('/')).optional(),
  terminalPrefix: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,17}$/)
    .optional(),
  resume: z.string().trim().min(1).optional(),
});
/**
 * write      可以改工作目錄裡的檔案（實作、測試）
 * read_only  只能讀檔與執行放行的指令，不能改檔案（規劃、審核規劃、審查）
 */
export const accessSchema = z.enum(['write', 'read_only']);
/** 指令開頭會被放進各家 CLI 的權限規則，括號與換行會破壞規則語法，所以不收。 */
export const allowedCommandSchema = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^()\n]+$/, '不能包含括號或換行');

/**
 * 這次執行另外給 agent 的工具：一個以 MCP stdio 方式啟動的本機程式。
 * 它由 CLI 啟動、不在 agent 的沙盒裡，所以只用來替 agent 做一件寫死的事，不要收會被執行的參數。
 */
export const toolServerSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  argv: z.tuple([z.string().min(1)], z.string()),
  /** 不需要核准就能用的工具。 */
  tools: z.array(z.string().min(1)),
  /** 一次呼叫最多等多久。 */
  call_timeout_seconds: z.number().int().positive(),
});

/**
 * 一次執行的完整指示，寫成 run 目錄裡的 spec.json。
 * 控制面與終端機裡的包裝程式只靠這份檔案溝通，包裝程式不讀控制面的任何其他狀態。
 */
export const runSpecSchema = z
  .object({
    run_id: runIdSchema,
    provider: providerNameSchema,
    /** CLI 的絕對路徑。hc 終端機的 PATH 和控制面不同，不能靠名稱去找。 */
    executable: z.string().min(1),
    model: z.string().min(1),
    effort: effortSchema,
    cwd: z.string().min(1),
    /** 這個欄位加入之前寫下的 spec.json 沒有它，那時候只有實作一種。 */
    access: accessSchema.default('write'),
    prompt: z.string().min(1),
    /** 最終回報要符合的 JSON Schema，由 CLI 自己強制。 */
    report_schema: z.record(z.string(), z.unknown()),
    /**
     * 不需要核准就能執行的指令開頭，例如「node --test」「pnpm test」。
     * 沒列在這裡、CLI 本身也不認為安全的指令，一律自動拒絕。
     * 靠沙盒而不是逐條放行的 CLI（Codex）不看這個欄位。
     */
    allowed_commands: z.array(allowedCommandSchema),
    tool_server: toolServerSchema.nullable().default(null),
    /** 能不能用模型自己的能力產生圖片。只有畫圖的角色用得到，而且要算額度，所以平常關著。 */
    can_draw: z.boolean().default(false),
    timeout_seconds: z.number().int().positive(),
    max_budget_usd: z.number().positive().nullable(),
    /** CLI 執行時的 PATH，讓 agent 找得到 node、pnpm、git 等工具。 */
    path: z.string().min(1),
    team: teamRunSchema.optional(),
  })
  .superRefine((spec, context) => {
    if (spec.team?.resume && spec.provider === 'codex') {
      context.addIssue({
        code: 'custom',
        path: ['team', 'resume'],
        message: 'team 目前只支援接續 Claude 與 AGY 的對話',
      });
    }
  });

export type RunId = z.infer<typeof runIdSchema>;
export type ProviderName = z.infer<typeof providerNameSchema>;
export type Effort = z.infer<typeof effortSchema>;
export type Approval = z.infer<typeof approvalSchema>;
export type Access = z.infer<typeof accessSchema>;
export type ToolServer = z.infer<typeof toolServerSchema>;
export type TeamRun = z.infer<typeof teamRunSchema>;
export type RunSpec = z.infer<typeof runSpecSchema>;

export function newRunId(now: Date = new Date(), suffix: string = randomSuffix()): RunId {
  const [date = '', time = ''] = now.toISOString().split('T');
  return `run-${date.replaceAll('-', '')}-${time.slice(0, 8).replaceAll(':', '')}-${suffix}`;
}

function randomSuffix(): string {
  return Math.floor(Math.random() * 0x10000)
    .toString(16)
    .padStart(4, '0');
}
