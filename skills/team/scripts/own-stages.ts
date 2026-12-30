import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { runIdSchema } from '../../../src/executor/run-spec.ts';
import { stages } from './guide.ts';

/** 主對話自己做的階段。只附加不改寫，和派工的 state.json 分開，兩邊同時寫也不會互相蓋掉。 */
export const ownStagesFile = (dir: string) => join(dir, 'stages.ndjson');

const ownStageSchema = z.object({
  stage: z.enum(stages),
  at: z.iso.datetime(),
  /** 讀說明時最後一次派工的 ID，平行派工有好幾個。派工的時間只到秒，用時間排先後會錯。 */
  after: z.array(runIdSchema),
  session: z.string().optional(),
  provider: z.enum(['claude', 'codex', 'unknown']).optional(),
});
export type OwnStage = z.infer<typeof ownStageSchema>;

/** 前兩份是做事的方法，不是流程裡的一步。test 只有派出去時才用，自己寫測試算在實作。 */
export const isStep = (name: string) => !['parallel', 'report', 'test'].includes(name);

export function appendOwnStage(dir: string, entry: OwnStage) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(ownStagesFile(dir), JSON.stringify(entry) + '\n', { mode: 0o600 });
}

/** 讀不懂的那幾行略過，由呼叫端回報檔案位置。 */
export function readOwnStages(dir: string): { own: OwnStage[]; isDamaged: boolean } {
  const file = ownStagesFile(dir);
  if (!existsSync(file)) return { own: [], isDamaged: false };
  let lines: string[];
  try {
    lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return { own: [], isDamaged: true };
  }
  const own = lines.flatMap((line) => {
    try {
      return ownStageSchema.parse(JSON.parse(line));
    } catch {
      return [];
    }
  });
  return { own, isDamaged: own.length < lines.length };
}

export interface OwnStep {
  /** 第一次讀說明，當成開始。 */
  first: OwnStage;
  /** 最後一次讀說明。Worker 還在跑時就先讀過的，看這個才知道後來有沒有接著做。 */
  last: OwnStage;
  /** 排在幾次派工之後。 */
  position: number;
}

/** 沒開成的派工會被下一次蓋掉，找不到就排在比它晚的前面。 */
function positionOf(after: string[], runIds: string[]) {
  const latest = Math.max(-1, ...after.map((runId) => runIds.indexOf(runId)));
  const [missing] = after;
  if (latest >= 0 || !missing) return latest + 1;
  const second = (runId: string) => runId.slice(0, 'run-20260102-030405'.length);
  return runIds.filter((runId) => second(runId) < second(missing)).length;
}

/**
 * 主對話真的自己做的階段。連著讀同一份說明只算一次。
 * 前後緊接著派出去的同一階段，代表是為了派工或看退回才讀，不算自己做。
 */
export function ownSteps(
  own: OwnStage[],
  runIds: string[],
  stageOfDispatch: (index: number) => string | undefined,
): OwnStep[] {
  const steps: OwnStep[] = [];
  for (const entry of own) {
    const position = positionOf(entry.after, runIds);
    const previous = steps.at(-1);
    if (previous?.last.stage === entry.stage && previous.position === position)
      previous.last = entry;
    else steps.push({ first: entry, last: entry, position });
  }
  return steps.filter(({ first: { stage }, position }, index) => {
    const isLastBefore = steps[index + 1]?.position !== position;
    const isFirstAfter = steps[index - 1]?.position !== position;
    return !(
      (isLastBefore && stageOfDispatch(position) === stage) ||
      (isFirstAfter && stageOfDispatch(position - 1) === stage)
    );
  });
}
