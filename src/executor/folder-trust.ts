import { isAgyTrusted } from '../workspace/agy-trust.ts';
import { claudeTrustFolders, untrustedByClaude } from '../workspace/claude-trust.ts';
import { codexTrustFolders, isCodexTrusted } from '../workspace/codex-trust.ts';
import { accountOf } from './accounts.ts';
import { openedFolders } from './interactive-claude.ts';
import type { RunDirectory } from './run-directory.ts';
import type { RunSpec } from './run-spec.ts';

/**
 * 回傳的函式每次都重讀信任清單，列出還沒信任的資料夾，使用者按下信任之後就會變成空的。
 * Claude 除了工作目錄，另外開放給它讀的資料夾也要信任，不然會停在同樣的畫面。
 */
export async function untrustedFolders(
  spec: RunSpec,
  directory: RunDirectory,
): Promise<() => string[]> {
  const { provider, team, cwd } = spec;
  if (team?.runtime !== 'interactive') return () => [];
  if (provider === 'agy') return () => (isAgyTrusted(cwd) ? [] : [cwd]);
  const { claude, codex } = accountOf(team.profile);
  if (provider === 'codex') {
    const folders = await codexTrustFolders(cwd);
    return () => (isCodexTrusted(codex, folders) ? [] : [cwd]);
  }
  const places = await Promise.all(
    [cwd, ...openedFolders(spec, directory)].map(claudeTrustFolders),
  );
  return () => untrustedByClaude(claude, places);
}
