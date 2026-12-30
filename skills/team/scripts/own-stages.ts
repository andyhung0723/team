import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { commanderInfo } from '../../../src/executor/team-mode.ts';
import { stages, type Stage } from './guide.ts';

/** 主對話自己做的階段。只附加不改寫，和派工的 state.json 分開，兩邊同時寫也不會互相蓋掉。 */
export const ownStagesFile = (dir: string) => join(dir, 'stages.ndjson');

const ownStageSchema = z.object({
  stage: z.enum(stages),
  at: z.iso.datetime(),
  session: z.string().optional(),
  provider: z.enum(['claude', 'codex', 'unknown']).optional(),
});
export type OwnStage = z.infer<typeof ownStageSchema>;

/** 這兩份是做事的方法，不是流程裡的一步。 */
const references: Stage[] = ['parallel', 'report'];
export const isStep = (stage: Stage) => !references.includes(stage);

export function noteStage(dir: string, stage: Stage, commander: ReturnType<typeof commanderInfo>) {
  const { sessionId: session, provider } = commander ?? {};
  const entry: OwnStage = { stage, at: new Date().toISOString(), session, provider };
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
