import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { canonical } from './canonical.ts';

const settingsSchema = z.object({ trustedWorkspaces: z.array(z.string()) });

/** agy 只認一模一樣的資料夾，上層受信任不算。清單讀不到就當成信任，agy 自己會在終端機問。 */
export function isAgyTrusted(directory: string, home = homedir()): boolean {
  const trusted = trustedFolders(join(home, '.gemini/antigravity-cli/settings.json'));
  return !trusted || trusted.includes(canonical(directory));
}

function trustedFolders(file: string): string[] | undefined {
  try {
    return settingsSchema
      .parse(JSON.parse(readFileSync(file, 'utf8')))
      .trustedWorkspaces.map(canonical);
  } catch {
    return undefined;
  }
}
