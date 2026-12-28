import { rmSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { z } from 'zod';
import { save } from './config.ts';

export function setMode(file: string | undefined, value: string | undefined, dryRun: boolean) {
  if (!file)
    throw Error('缺少 Session ID，請傳 --session 或設定 TEAM_SESSION_ID，不會修改專案或 Profile。');
  const mode = z.enum(['solo', 'auto', 'reset']).parse(value);
  if (!dryRun) {
    if (mode === 'reset') rmSync(file, { force: true });
    else save(dirname(file), basename(file), mode);
  }
  return { file, requested: mode, dryRun };
}
