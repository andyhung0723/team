import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { canonical } from './canonical.ts';
import { git } from './git.ts';

const settingsSchema = z.object({
  projects: z.record(z.string(), z.object({ hasTrustDialogAccepted: z.boolean().optional() })),
});

/**
 * Claude 會查信任的資料夾，有一個受信任就算，第一個是該請使用者信任的。
 * 在 git 專案裡只認主專案的根目錄，worktree 也一樣。不在的話，上層信任過也算。
 */
export async function claudeTrustFolders(directory: string): Promise<string[]> {
  const folder = canonical(directory);
  const root = await repositoryRoot(folder);
  return root ? [root] : withParents(folder);
}

async function repositoryRoot(folder: string): Promise<string | undefined> {
  try {
    const paths = await git(
      folder,
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
    );
    const [topLevel = '', gitDirectory, commonDirectory = ''] = paths.split('\n');
    return canonical(gitDirectory === commonDirectory ? topLevel : dirname(commonDirectory));
  } catch {
    return undefined;
  }
}

function withParents(folder: string): string[] {
  const parent = dirname(folder);
  return parent === folder ? [folder] : [folder, ...withParents(parent)];
}

/** 清單讀不到就當成都信任，Claude 自己會在終端機問。 */
export function untrustedByClaude(claudeHome: string, places: string[][]): string[] {
  const trusted = trustedFolders(join(claudeHome, '.claude.json'));
  if (!trusted) return [];
  const untrusted = places.filter((folders) => !folders.some((folder) => trusted.has(folder)));
  return [...new Set(untrusted.flatMap(([folder]) => folder ?? []))];
}

function trustedFolders(file: string): Set<string> | undefined {
  try {
    const { projects } = settingsSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    const accepted = Object.keys(projects).filter((key) => projects[key]?.hasTrustDialogAccepted);
    return new Set(accepted.map(canonical));
  } catch {
    return undefined;
  }
}
