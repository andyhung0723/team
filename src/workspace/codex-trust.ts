import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonical } from './canonical.ts';
import { git } from './git.ts';

const PROJECT_HEADER = /^\s*\[projects\.(?:("(?:[^"\\]|\\.)*")|'([^']*)')\]\s*(?:#.*)?$/;
const TRUSTED = /^\s*trust_level\s*=\s*(?:"trusted"|'trusted')\s*(?:#.*)?$/;

/**
 * Codex 會查信任的資料夾：工作目錄、worktree 和主專案，有一個受信任就算，上層資料夾不算。
 * 不在 git 專案裡的 Codex 不會問，所以回傳空的。
 */
export async function codexTrustFolders(directory: string): Promise<string[]> {
  try {
    const paths = await git(
      directory,
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-common-dir',
    );
    const [topLevel = '', commonDirectory = ''] = paths.split('\n');
    return [...new Set([directory, topLevel, dirname(commonDirectory)].map(canonical))];
  } catch {
    return [];
  }
}

export function isCodexTrusted(codexHome: string, folders: string[]): boolean {
  if (!folders.length) return true;
  const file = join(codexHome, 'config.toml');
  if (!existsSync(file)) return false;
  const trusted = trustedProjects(readFileSync(file, 'utf8'));
  return folders.some((folder) => trusted.includes(folder));
}

/** 只認 Codex 自己會寫的區段格式，其他寫法當成沒有信任。 */
function trustedProjects(toml: string): string[] {
  const trusted: string[] = [];
  let project: string | undefined;
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) project = projectOf(line);
    else if (project !== undefined && TRUSTED.test(line)) trusted.push(canonical(project));
  }
  return trusted;
}

function projectOf(header: string): string | undefined {
  const [, basic, literal] = PROJECT_HEADER.exec(header) ?? [];
  if (basic === undefined) return literal;
  try {
    return JSON.parse(basic);
  } catch {
    return undefined;
  }
}
