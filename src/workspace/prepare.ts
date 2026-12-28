import { spawn } from 'node:child_process';
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';

import {
  branchCommit,
  currentBranch,
  git,
  inspectWorktree,
  isIgnored,
  withoutGitLocation,
  type WorkspaceInfo,
} from './git.ts';

const SETUP_TIMEOUT_MS = 10 * 60_000;
const TAIL_LINES = 20;
const TAIL_CHARACTERS = 8_000;

export interface Preparation {
  /** 主 repo 根目錄，要先解開 symlink。 */
  repoRoot: string;
  workspace: WorkspaceInfo;
  copy: string[];
  setup: string[];
  /** setup 執行時的 PATH。 */
  path: string;
  setupTimeoutMs?: number;
}

/** 建立 worktree、複製檔案並執行 setup。任一步失敗就收尾再拋出原因，不能安全收掉的會保留。 */
export async function prepareWorkspace(preparation: Preparation): Promise<void> {
  const { repoRoot, workspace, copy, setup, path, setupTimeoutMs = SETUP_TIMEOUT_MS } = preparation;
  if (lstatSync(workspace.path, { throwIfNoEntry: false })) {
    throw new Error(`worktree 目錄已存在：${workspace.path}`);
  }
  if (await branchCommit(repoRoot, workspace.branch)) {
    throw new Error(`分支已存在：${workspace.branch}`);
  }

  // 分開建立而不用 worktree add -b：add 失敗時才能確定分支是這次建立的，可以安全刪除。
  await git(repoRoot, 'branch', workspace.branch, workspace.baseCommit);
  let identity: string | undefined;
  try {
    try {
      await git(repoRoot, 'worktree', 'add', '--quiet', workspace.path, workspace.branch);
    } finally {
      // post-checkout hook 失敗時 worktree add 會回報失敗，但 worktree 已經建好。
      identity = (await assertWorkspaceReady(repoRoot, workspace).catch(() => undefined))?.identity;
    }
    if (!identity) throw new Error(`建立後無法確認 worktree：${workspace.path}`);
    for (const file of copy) await copyIgnoredFile(repoRoot, workspace.path, file);
    await assertWorkspaceReady(repoRoot, workspace, identity);
    for (const [index, command] of setup.entries()) {
      await runSetup(command, workspace.path, path, setupTimeoutMs).catch((error: Error) => {
        throw new Error(`setup 第 ${index + 1} 步「${command}」${error.message}`);
      });
      await assertWorkspaceReady(repoRoot, workspace, identity);
    }
  } catch (error) {
    const reason = (error as Error).message;
    const leftover = await discard(repoRoot, workspace, identity).then(
      () => '',
      (failure: Error) => `\n未能完全收尾：${failure.message}`,
    );
    throw new Error(`準備 worktree 失敗，未建立任務。${reason}${leftover}`);
  }
}

export async function assertWorkspaceReady(
  repoRoot: string,
  { path, branch }: WorkspaceInfo,
  expectedIdentity?: string,
): Promise<{ identity: string }> {
  const worktree = await inspectWorktree(path);
  if (!worktree || (expectedIdentity && worktree.identity !== expectedIdentity)) {
    throw new Error(`任務的 worktree 不存在、已損壞或被換掉，未派工：${path}`);
  }
  if (worktree.commonDirectory !== (await inspectWorktree(repoRoot))?.commonDirectory) {
    throw new Error(`任務的 worktree 不屬於主專案，未派工：${path}`);
  }
  const current = await currentBranch(path);
  if (current !== branch) {
    throw new Error(
      `worktree 的分支不符，未派工。預期 ${branch}，目前是 ${current ?? 'detached HEAD'}：${path}`,
    );
  }
  return worktree;
}

/** 檔案內容可能有憑證，錯誤訊息只寫檔名。 */
async function copyIgnoredFile(repoRoot: string, worktree: string, file: string): Promise<void> {
  const source = join(repoRoot, file);
  const target = join(worktree, file);
  const stats = lstatSync(source, { throwIfNoEntry: false });
  if (!stats) throw new Error(`要複製的檔案不存在：${file}`);
  if (!stats.isFile() && !stats.isSymbolicLink()) {
    throw new Error(`只能複製檔案或 symlink：${file}`);
  }
  if (!(realpathSync(dirname(source)) + sep).startsWith(repoRoot + sep)) {
    throw new Error(`要複製的檔案不在專案內：${file}`);
  }
  let parent = worktree;
  for (const part of dirname(file).split('/')) {
    parent = join(parent, part);
    if (lstatSync(parent, { throwIfNoEntry: false })?.isDirectory() === false) {
      throw new Error(`worktree 裡的上層目錄是 symlink 或檔案，不能複製：${file}`);
    }
  }
  // 基準和目前分支的追蹤狀態可能不同，兩邊都要確認。
  if (!(await isIgnored(repoRoot, file)) || !(await isIgnored(worktree, file))) {
    throw new Error(`要複製的檔案沒有被 gitignore 忽略，可能會被 commit：${file}`);
  }

  mkdirSync(dirname(target), { recursive: true });
  if (stats.isSymbolicLink()) symlinkSync(readlinkSync(source), target);
  else copyFileSync(source, target, constants.COPYFILE_EXCL);
}

function runSetup(command: string, cwd: string, path: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd,
      env: { ...withoutGitLocation(process.env), PATH: path },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let output = '';
    let timedOut = false;
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (chunk: string) => {
        output = (output + chunk).slice(-TAIL_CHARACTERS);
      });
    }
    const timeout = setTimeout(() => {
      timedOut = true;
      try {
        // 負的 pid 代表整個程序群組，否則 shell 開的子程序會留下來繼續寫檔。
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // 程序群組已經結束，只剩脫離群組的程序還接著輸出。
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(new Error(`無法啟動：${error.message}`));
    });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timeout);
      if (exitCode === 0 && !timedOut) return resolve();
      const reason = timedOut ? '逾時' : `失敗，結束代碼 ${exitCode ?? signal}`;
      const tail = output.trimEnd().split('\n').slice(-TAIL_LINES).join('\n');
      reject(new Error(`${reason}${tail && `，最後的輸出：\n${tail}`}`));
    });
  });
}

const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** 只用不強制的移除，git 拒絕或無法確認時就保留。 */
async function discard(
  repoRoot: string,
  { path, branch, baseCommit }: WorkspaceInfo,
  identity: string | undefined,
): Promise<void> {
  if (lstatSync(path, { throwIfNoEntry: false })) {
    // git 會跟著 symlink 走，不強制的移除也可能刪到別的 worktree，所以要先核對。
    if (!identity || (await inspectWorktree(path))?.identity !== identity) {
      throw new Error(`無法確認這個目錄仍是剛建立的 worktree，已保留，請自行檢查：${path}`);
    }
    // detached HEAD 上的 commit 只有這個 worktree 參照，移除後就找不回來。
    if ((await currentBranch(path)) === null) {
      const head = await git(path, 'rev-parse', 'HEAD');
      if (head !== baseCommit) {
        throw new Error(
          `worktree 是 detached HEAD，而且不在原本的基準，移除可能會遺失 commit ${head}。` +
            `已保留 worktree 與分支，請自行檢查：${path}`,
        );
      }
    }
    // 使用者若設定不顯示未追蹤的檔案，git 會當成乾淨而一起刪掉，所以要明確指定。
    const showUntracked = 'status.showUntrackedFiles=all';
    await git(repoRoot, '-c', showUntracked, 'worktree', 'remove', path).catch(
      async (error: Error) => {
        const commit = await branchCommit(repoRoot, branch);
        const moved = commit && commit !== baseCommit;
        throw new Error(
          `${error.message}\n已保留 worktree 與分支。` +
            (moved ? `分支有新的 commit，下面的指令不會刪除分支：${branch}\n` : '') +
            `請先檢查內容，確定不需要再執行：\ngit worktree remove --force ${shellQuote(path)}` +
            (moved ? '' : ` && git branch -D -- ${shellQuote(branch)}`),
        );
      },
    );
  }
  // setup 刪掉了整個目錄，只剩 git 裡的登記。
  else if (identity) await git(repoRoot, 'worktree', 'remove', path);

  const commit = await branchCommit(repoRoot, branch);
  if (!commit) return;
  if (commit !== baseCommit) {
    throw new Error(`分支已不在原本的基準，可能有新的 commit，已保留，請自行檢查：${branch}`);
  }
  // 分支正被其他 worktree 使用時 git 會拒絕，也不會跟著 symbolic ref 刪到別的分支。
  await git(repoRoot, 'branch', '-D', '--', branch);
}
