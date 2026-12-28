import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import type { locations } from '../../../src/executor/team-mode.ts';
import { mainRepoRoot, resolveBase } from '../../../src/workspace/git.ts';
import { save } from './config.ts';

type Paths = ReturnType<typeof locations>;

const configSchema = z.strictObject({
  root: z.string().min(1).default('../.worktrees'),
  branch: z
    .string()
    .refine(
      (name) => name.includes('{task}') && !name.startsWith('-'),
      '要包含 {task}，不能以 - 開頭',
    )
    .default('team/{task}'),
  copy: z
    .array(
      z
        .string()
        .refine(
          (path) => !path.split('/').some((part) => ['', '.', '..'].includes(part)),
          '只接受專案內的相對路徑，不能有 . 或 ..',
        ),
    )
    .default([]),
  setup: z.array(z.string().trim().min(1)).default([]),
  path: z
    .array(
      z
        .string()
        .refine(
          (path) => isAbsolute(path) && !path.includes(delimiter),
          '每一項都要是單一絕對路徑',
        ),
    )
    .default([]),
});

/** setup 會執行指令，所以設定只放在紀錄目錄，不從 repo 裡讀。 */
const fileOf = (paths: Paths) => join(paths.project, 'workspace.json');

export function workspacePolicy(paths: Paths) {
  const file = fileOf(paths);
  return existsSync(file)
    ? { ...configSchema.parse(JSON.parse(readFileSync(file, 'utf8'))), source: 'project' }
    : { ...configSchema.parse({}), source: 'default' };
}

/** 不給 input 就是恢復預設。 */
export function configureWorkspace(paths: Paths, input: string | undefined, dryRun: boolean) {
  const file = fileOf(paths);
  const requested = input === undefined ? 'reset' : configSchema.parse(JSON.parse(input));
  if (!dryRun) {
    if (requested === 'reset') rmSync(file, { force: true });
    else save(paths.project, 'workspace.json', requested);
  }
  return { file, requested, dryRun, effective: workspacePolicy(paths) };
}

export async function planWorkspace(
  config: ReturnType<typeof workspacePolicy>,
  task: string,
  base?: string,
) {
  const repoRoot = await mainRepoRoot(process.cwd());
  return {
    repoRoot,
    workspace: {
      path: resolve(repoRoot, config.root, `${basename(repoRoot)}-${task}`),
      branch: config.branch.replaceAll('{task}', task),
      ...(await resolveBase(repoRoot, base)),
    },
  };
}

export function prependPath(directories: string[], path: string): string {
  return [...directories, path].filter(Boolean).join(delimiter);
}
