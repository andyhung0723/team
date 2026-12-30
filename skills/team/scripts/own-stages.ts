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
  /** 讀說明時已經有的派工。派工的時間只到秒，用時間排先後會錯。 */
  after: z.array(runIdSchema),
  session: z.string().optional(),
  provider: z.enum(['claude', 'codex', 'unknown']).optional(),
});
export type OwnStage = z.infer<typeof ownStageSchema>;

/** 前兩份是做事的方法，不是流程裡的一步。test 只有派出去時才用，自己寫測試算在實作。 */
export const isStep = (name: string) => !['parallel', 'report', 'test'].includes(name);

export function appendOwnStage(dir: string, entry: OwnStage) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 換行放前面，上一筆寫到一半斷掉時才不會接在它後面。
  appendFileSync(ownStagesFile(dir), '\n' + JSON.stringify(entry), { mode: 0o600 });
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

/**
 * 主對話真的自己做的階段。stageOfRuns 是每一次派工屬於哪個階段，順序和 runIds 相同。
 * 前一次或下一次派出去的就是這個階段，代表是為了派工或看結果才讀，不算自己做。
 */
export function ownSteps(
  own: OwnStage[],
  runIds: string[],
  stageOfRuns: (string | undefined)[],
): OwnStep[] {
  const steps: OwnStep[] = [];
  for (const entry of own) {
    // 沒開成的派工會被下一次蓋掉，查不到就看更早的。
    const position = 1 + Math.max(-1, ...entry.after.map((runId) => runIds.indexOf(runId)));
    if ([stageOfRuns[position - 1], stageOfRuns[position]].includes(entry.stage)) continue;
    const previous = steps.at(-1);
    if (previous?.position === position && previous.last.stage === entry.stage)
      previous.last = entry;
    else steps.push({ first: entry, last: entry, position });
  }
  return steps;
}
