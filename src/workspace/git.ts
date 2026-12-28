import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { z } from 'zod';

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;

export const workspaceInfoSchema = z.object({
  path: z.string().min(1),
  branch: z.string().min(1),
  /** detached HEAD，或基準不是本機分支時是 null。 */
  baseBranch: z.string().nullable(),
  baseCommit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
});
export type WorkspaceInfo = z.infer<typeof workspaceInfoSchema>;

/** 從 git hook 裡啟動時會繼承 GIT_DIR 等變數，留著會讓指令操作到別的 repo。 */
export function withoutGitLocation(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_COMMON_DIR, ...rest } = environment;
  return { ...rest, GIT_TERMINAL_PROMPT: '0' };
}

export async function git(directory: string, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await run('git', ['-C', directory, ...args], {
      timeout: GIT_TIMEOUT_MS,
      env: withoutGitLocation(process.env),
    });
    return stdout.trim();
  } catch (error) {
    const { code, killed, stderr } = error as { code?: unknown; killed?: boolean; stderr?: string };
    const reason = killed
      ? '逾時'
      : stderr?.trim().split('\n').slice(-5).join('\n') || `結束代碼 ${code}`;
    const command = args[0] === '-c' ? args[2] : args[0];
    throw Object.assign(new Error(`git ${command} 失敗：${reason}`), { code });
  }
}

/** 這些查詢用結束代碼 1 表示「沒有」，其他代碼才是真的出錯。 */
async function query(directory: string, ...args: string[]): Promise<string | undefined> {
  try {
    return await git(directory, ...args);
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return undefined;
    throw error;
  }
}

/** 回傳解開 symlink 的主 repo 根目錄。 */
export async function mainRepoRoot(directory: string): Promise<string> {
  const paths = await git(
    directory,
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-dir',
    '--git-common-dir',
  ).catch((error: Error) => {
    throw new Error(`--worktree 必須在 git repo 的根目錄執行。${error.message}`);
  });
  const [topLevel = '', gitDirectory, commonDirectory] = paths.split('\n');
  const root = realpathSync(topLevel);
  if (root !== realpathSync(directory)) {
    throw new Error(`--worktree 必須在 repo 的根目錄執行，請切換到 ${root}`);
  }
  if (gitDirectory !== commonDirectory) {
    throw new Error('目前目錄已經是 worktree，請回到主專案目錄再執行 --worktree');
  }
  return root;
}

export async function resolveBase(
  repoRoot: string,
  ref = 'HEAD',
): Promise<Pick<WorkspaceInfo, 'baseBranch' | 'baseCommit'>> {
  const baseCommit = ref.startsWith('-')
    ? undefined
    : await query(repoRoot, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  if (!baseCommit) throw new Error(`本機找不到基準「${ref}」，不會自動 fetch`);

  // 由 git 說明實際解析到哪個 ref：main~1 與同名的 tag 都不會得到 refs/heads/。
  const fullName = await query(
    repoRoot,
    'rev-parse',
    '--symbolic-full-name',
    '--verify',
    '--quiet',
    ref,
  );
  const baseBranch = fullName?.startsWith('refs/heads/')
    ? fullName.slice('refs/heads/'.length)
    : null;
  return { baseBranch, baseCommit };
}

/** 分支不存在時是 undefined。 */
export function branchCommit(repoRoot: string, branch: string): Promise<string | undefined> {
  return query(repoRoot, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
}

/** detached HEAD 時是 null。 */
export async function currentBranch(directory: string): Promise<string | null> {
  const ref = await query(directory, 'symbolic-ref', '--quiet', 'HEAD');
  return ref?.replace(/^refs\/heads\//, '') ?? null;
}

/** 已被追蹤的檔案即使符合 .gitignore 也不算忽略。 */
export async function isIgnored(directory: string, path: string): Promise<boolean> {
  // check-ignore 不支援 literal pathspec，加上 ./ 才不會把 :ignored 這種檔名當成 pathspec 語法。
  return (await query(directory, 'check-ignore', '--quiet', '--', `./${path}`)) !== undefined;
}

/**
 * 目錄的 dev 與 ino，加上這個 worktree 專屬的 git 目錄，一起當成身分。
 * 路徑是 symlink，或目錄缺少自己的 .git 讓 git 往上找到別的 repo 時，回傳 undefined。
 */
export async function inspectWorktree(
  path: string,
): Promise<{ identity: string; commonDirectory: string } | undefined> {
  try {
    const stats = lstatSync(path, { bigint: true });
    if (!stats.isDirectory()) return undefined;
    const paths = await git(
      path,
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
    );
    const [topLevel = '', gitDirectory = '', commonDirectory = ''] = paths
      .split('\n')
      .map((line) => realpathSync(line));
    if (topLevel !== realpathSync(path)) return undefined;
    return { identity: `${stats.dev}:${stats.ino}\n${gitDirectory}`, commonDirectory };
  } catch {
    return undefined;
  }
}
