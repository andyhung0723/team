import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { AgentRunner } from '../../../src/executor/agent-runner.ts';
import { RunDirectory } from '../../../src/executor/run-directory.ts';
import { runIdSchema } from '../../../src/executor/run-spec.ts';
import { roles, save } from './config.ts';
import { receive, settle, undelivered } from './delivery.ts';
import { assertOwner, decide, isDecision, readGate, type Gate } from './gate.ts';
import { isHeld, lockTask } from './lock.ts';

const jobSchema = z
  .object({
    task: z.string(),
    profile: z.string(),
    role: z.enum(roles),
    /** 改版前單獨派的沒有記，就是角色本身。 */
    phase: z.string().optional(),
    runId: runIdSchema,
    provider: z.string(),
    model: z.string(),
    alias: z.string(),
    effort: z.string(),
    runtime: z.enum(['interactive', 'headless']).default('headless'),
    approval: z.string().optional(),
    access: z.string().optional(),
    scope: z.string().optional(),
  })
  .transform((job) => ({ ...job, phase: job.phase ?? job.role }));

export interface StoppedTask {
  dir: string;
  task: string;
  owner?: string;
  dryRun: boolean;
}

function load({ dir, task }: StoppedTask) {
  const file = join(dir, 'state.json');
  if (!existsSync(file)) throw Error(`沒有 ${task} 這件任務`);
  const text = readFileSync(file, 'utf8');
  return { file, text, saved: JSON.parse(text), gate: readGate(file) };
}

/** 接手任務再做事。別的指令可能在我們讀完之後才動過紀錄，拿到鎖要再比對一次。 */
async function holding<T>(
  { dir, task }: StoppedTask,
  { file, text }: ReturnType<typeof load>,
  work: () => T | Promise<T>,
) {
  const release = lockTask(join(dir, 'active'), task, { takeOver: true });
  try {
    if (readFileSync(file, 'utf8') !== text) throw Error('任務已變更，請重新確認 status');
    return await work();
  } finally {
    release();
  }
}

/** 記下使用者的決定：核准規格、再修一次，或接受沒解決的意見。 */
export async function recordDecision(
  stopped: StoppedTask,
  action: string,
  readReason: () => string,
) {
  if (!isDecision(action))
    throw Error('continue 後面可以接 approve、fix 或 accept。不接就是接回斷掉的派工');
  const loaded = load(stopped);
  const { saved, gate } = loaded;
  if (!gate) throw Error('這件是單獨派的，沒有流程要決定。只有 begin 建立的任務能這樣接續');
  assertOwner(gate, stopped.owner);
  const workflow = decide(gate, action, action === 'approve' ? undefined : readReason());
  const final = { ...saved, workflow, accepted: workflow.status === 'approved' };
  if (!stopped.dryRun) await holding(stopped, loaded, () => save(stopped.dir, 'state.json', final));
  return final;
}

function nextStep(gate: Gate | undefined) {
  switch (gate?.status) {
    case 'awaiting_approval':
      return '規劃做完了，等使用者決定。用 continue approve 核准，或用 continue fix 再改規劃';
    case 'blocked':
      return '停下來等使用者決定。用 continue fix 再修一次，或用 continue accept 接受差異';
    case 'paused':
      return `停在 ${gate.next?.phase}（${gate.reason}）。處理好原因，再派一次 ${gate.next?.role} 並加 --retry`;
    case 'ready':
      return `沒有停住，下一步派 ${gate.next?.role}`;
    default:
      return '沒有停住，這件任務已經做完了';
  }
}

/** 派工的程式斷掉之後，接回原本那一次。Worker 已經交付就直接採用，不會另外派一個。 */
export async function reattach(stopped: StoppedTask, runner: AgentRunner, runsDir: string) {
  const loaded = load(stopped);
  const { saved, gate } = loaded;
  if (gate) assertOwner(gate, stopped.owner);
  if (saved.outcome !== 'running') throw Error(nextStep(gate));
  if (isHeld(join(stopped.dir, 'active'), stopped.task))
    throw Error('任務還在執行中，不用接續，請用 status 查看進度');
  const jobs = z.array(jobSchema).parse(saved.parallel ?? [saved]);
  const specs = jobs.map(({ runId }) => new RunDirectory(join(runsDir, runId)).findSpec());
  for (const spec of specs)
    if (!gate && spec) assertOwner({ owner: spec.team?.commander?.sessionId }, stopped.owner);
  if (stopped.dryRun) return { final: { ...saved, interrupted: true }, exitCode: 0 };
  return holding(stopped, loaded, async () => {
    const deliveries = await Promise.all(
      jobs.map(async (job, index) => {
        try {
          const run = runner.attach(job.runId, () => {}, { restartClock: true });
          if (!run) throw Error('Worker 還沒啟動，派工的程式就中斷了');
          return await receive(stopped.dir, job, run, Boolean(specs[index]?.team?.resume));
        } catch (error) {
          return undelivered(job, error);
        }
      }),
    );
    return settle(stopped.dir, gate, deliveries);
  });
}
