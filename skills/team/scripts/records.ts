import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { profileNameSchema } from '../../../src/executor/accounts.ts';
import { RunDirectory } from '../../../src/executor/run-directory.ts';
import type { RunResult } from '../../../src/executor/run-result.ts';
import { runIdSchema, type RunSpec } from '../../../src/executor/run-spec.ts';
import { projectKey, recordsRoot } from '../../../src/executor/team-mode.ts';
import { save } from './config.ts';
import { readGate, type Gate } from './gate.ts';

const KEY_LENGTH = 12;

const jobSchema = z.looseObject({
  role: z.string().optional(),
  phase: z.string().optional(),
  runId: runIdSchema.optional(),
  outcome: z.string().optional(),
  reason: z.string().optional(),
  report: z.unknown().optional(),
});
const stateSchema = jobSchema.extend({
  task: z.string(),
  profile: z.string(),
  parallel: z.array(jobSchema).optional(),
});
export type Job = z.infer<typeof jobSchema>;

export interface TaskRecord {
  id: string;
  dir: string;
  project: string | null;
  updatedAt: Date;
  state: z.infer<typeof stateSchema>;
  gate?: Gate;
}

export interface Run {
  spec: RunSpec;
  directory: RunDirectory;
  result: RunResult | null;
}

const subfolders = (path: string) =>
  existsSync(path)
    ? readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map(({ name }) => name)
    : [];

const projectsOf = (profile: string) => join(recordsRoot(), profile, 'projects');

/** 紀錄的資料夾名稱是專案路徑的雜湊，看不出是哪裡，所以另外記下來。 */
export function rememberProject(projectRecords: string, path: string) {
  if (!existsSync(join(projectRecords, 'project.json')))
    save(projectRecords, 'project.json', { path });
}

/** 改版前沒有記的，從派工紀錄找。在 worktree 裡跑的路徑對不上雜湊，不能當成專案。 */
function projectPath(projectRecords: string): string | null {
  const key = basename(projectRecords);
  const belongs = (path: unknown): path is string =>
    typeof path === 'string' && projectKey(path) === key;
  try {
    const { path } = JSON.parse(readFileSync(join(projectRecords, 'project.json'), 'utf8'));
    if (belongs(path)) return path;
  } catch {
    // 沒有記或壞掉了，都改從派工紀錄找。
  }
  for (const task of subfolders(projectRecords)) {
    const { runs } = readRuns(join(projectRecords, task));
    const run = runs.find(({ spec }) => belongs(spec.cwd));
    if (run) return run.spec.cwd;
  }
  return null;
}

const isRunId = (name: string) => runIdSchema.safeParse(name).success;

export function readRun(path: string): Run | undefined {
  try {
    const directory = new RunDirectory(path);
    return { spec: directory.readSpec(), directory, result: directory.readResult() };
  } catch {
    return undefined;
  }
}

/** 照派工的順序。 */
export const runIdsOf = (dir: string) => subfolders(join(dir, 'runs')).filter(isRunId).sort();

export function readRuns(dir: string) {
  const paths = runIdsOf(dir).map((runId) => join(dir, 'runs', runId));
  const runs = paths.map(readRun);
  return {
    runs: runs.filter((run) => run !== undefined),
    unreadable: paths.filter((_, index) => !runs[index]),
  };
}

function readTask(profile: string, key: string, task: string): TaskRecord {
  const projectRecords = join(projectsOf(profile), key);
  const dir = join(projectRecords, task);
  const file = join(dir, 'state.json');
  return {
    id: [profile, key.slice(0, KEY_LENGTH), task].join('/'),
    dir,
    project: projectPath(projectRecords),
    updatedAt: statSync(file).mtime,
    state: stateSchema.parse(JSON.parse(readFileSync(file, 'utf8'))),
    gate: readGate(file),
  };
}

/** 走過所有紀錄。讀不到的只回傳檔案位置，不附內容。 */
export function readTasks(since: number, profile?: string) {
  const tasks: TaskRecord[] = [];
  const unreadable: string[] = [];
  for (const name of profile ? [profile] : subfolders(recordsRoot()))
    for (const key of subfolders(projectsOf(name)))
      for (const task of subfolders(join(projectsOf(name), key))) {
        const file = join(projectsOf(name), key, task, 'state.json');
        if (!existsSync(file) || statSync(file).mtimeMs < since) continue;
        try {
          tasks.push(readTask(name, key, task));
        } catch {
          unreadable.push(file);
        }
      }
  return { tasks, unreadable };
}

/** ID 是帳號、專案雜湊的開頭和任務名稱。 */
export function findTask(id: string): TaskRecord {
  const [profile = '', prefix = '', task = '', ...rest] = id.split('/');
  const known = profileNameSchema.safeParse(profile).success && !rest.length;
  const key = known
    ? subfolders(projectsOf(profile)).find((name) => name.slice(0, KEY_LENGTH) === prefix)
    : undefined;
  if (!key || !subfolders(join(projectsOf(profile), key)).includes(task))
    throw Error(`沒有 ${id} 這件任務，用 list 查 id`);
  try {
    return readTask(profile, key, task);
  } catch {
    // 不附上原始錯誤，JSON 的解析錯誤會帶出檔案內容。
    throw Error(`紀錄讀不到或格式不對：${join(projectsOf(profile), key, task, 'state.json')}`);
  }
}

/** run-20260102-030405-abcd 裡的時間是 UTC。 */
export function dispatchedAt(runId: string): string {
  const [, date = '', time = ''] = runId.split('-');
  const pairs = (digits: string) => digits.match(/../g)!.join(':');
  return new Date(
    `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T${pairs(time)}Z`,
  ).toISOString();
}
