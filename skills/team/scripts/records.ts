import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { profileNameSchema } from '../../../src/executor/accounts.ts';
import { RunDirectory } from '../../../src/executor/run-directory.ts';
import type { RunResult } from '../../../src/executor/run-result.ts';
import { runIdSchema, type RunSpec } from '../../../src/executor/run-spec.ts';
import { projectKey, recordsRoot, type commanderInfo } from '../../../src/executor/team-mode.ts';
import { judgeRun } from '../../../src/executor/verdict.ts';
import { save } from './config.ts';
import { gateOf, type Gate } from './gate.ts';
import type { Stage } from './guide.ts';
import { appendOwnStage, ownStagesFile, readOwnStages, type OwnStage } from './own-stages.ts';

const KEY_LENGTH = 12;

/** 一次派工留在 state.json 的樣子，流程的 history 也是這幾欄。改版前的紀錄可能缺欄位。 */
const jobSchema = z.looseObject({
  role: z.string().optional(),
  phase: z.string().optional(),
  runId: runIdSchema.optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  alias: z.string().optional(),
  effort: z.string().optional(),
  terminalName: z.string().optional(),
  outcome: z.string().optional(),
  verdict: z.string().optional(),
  reason: z.string().optional(),
  report: z.unknown().optional(),
});
const stateSchema = jobSchema.extend({
  task: z.string(),
  profile: z.string(),
  parallel: z.array(jobSchema).min(1).optional(),
  workflow: z.unknown().optional(),
});
export type Job = z.infer<typeof jobSchema>;

interface Dispatches {
  state: z.infer<typeof stateSchema>;
  gate?: Gate;
}

export interface TaskRecord extends Dispatches {
  id: string;
  dir: string;
  project: string | null;
  updatedAt: Date;
  /** state.json 最後一次寫下的時間，還沒派過工就沒有。 */
  dispatchUpdatedAt?: Date;
  /** state.json 的原文，用來看讀完之後有沒有又變了。 */
  text: string;
  own: OwnStage[];
  /** 主對話的紀錄有幾行讀不懂。 */
  isOwnDamaged: boolean;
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
const stateFile = (dir: string) => join(dir, 'state.json');

/** 整件任務讀不到時要看哪個檔案。還沒派過工的只有主對話自己的紀錄。 */
export const recordFile = (dir: string) =>
  existsSync(stateFile(dir)) || !existsSync(ownStagesFile(dir))
    ? stateFile(dir)
    : ownStagesFile(dir);

/** 紀錄的資料夾名稱是專案路徑的雜湊，看不出是哪裡，所以另外記下來。 */
export function rememberProject(projectRecords: string, path: string) {
  if (!existsSync(join(projectRecords, 'project.json')))
    save(projectRecords, 'project.json', { path });
}

function readField(file: string, field: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))[field];
  } catch {
    return undefined;
  }
}

/** 找路徑時略過讀不到的資料夾，那件任務自己會回報。 */
function readableSubfolders(path: string) {
  try {
    return subfolders(path);
  } catch {
    return [];
  }
}

/** 改版前沒有記的，從派工紀錄找。在 worktree 裡跑的路徑對不上雜湊，不能當成專案。 */
function projectPath(projectRecords: string): string | null {
  const key = basename(projectRecords);
  const belongs = (path: unknown): path is string =>
    typeof path === 'string' && projectKey(path) === key;
  const remembered = readField(join(projectRecords, 'project.json'), 'path');
  if (belongs(remembered)) return remembered;
  for (const task of readableSubfolders(projectRecords))
    for (const run of readableSubfolders(join(projectRecords, task, 'runs'))) {
      const cwd = readField(join(projectRecords, task, 'runs', run, 'spec.json'), 'cwd');
      if (belongs(cwd)) return cwd;
    }
  return null;
}

export const runFolder = (dir: string, runId: string) => join(dir, 'runs', runId);
const specFile = (dir: string, runId: string) => join(runFolder(dir, runId), 'spec.json');

/** 指示還沒寫好時沒有東西可以讀，寫壞的才算讀不到。 */
export function readRun(dir: string, runId: string): { run?: Run; unreadable: boolean } {
  if (!existsSync(specFile(dir, runId))) return { unreadable: false };
  try {
    const directory = new RunDirectory(runFolder(dir, runId));
    const run = { spec: directory.readSpec(), directory, result: directory.readResult() };
    return { run, unreadable: false };
  } catch {
    return { unreadable: true };
  }
}

/** 照派工的時間。名稱裡的時間只到秒，同一秒的再看指示是什麼時候寫的。 */
export function runIdsOf(dir: string): string[] {
  const writtenAt = (runId: string) =>
    statSync(specFile(dir, runId), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return subfolders(join(dir, 'runs'))
    .filter((name) => runIdSchema.safeParse(name).success)
    .map((runId) => ({ runId, second: dispatchedAt(runId), written: writtenAt(runId) }))
    .sort((a, b) => a.second.localeCompare(b.second) || a.written - b.written)
    .map(({ runId }) => runId);
}

export const jobsOf = ({ state }: Dispatches): Job[] => state.parallel ?? [state];

/** 每一次派工，流程走過的在前面。剛派出去、指示還沒寫好的只有 state.json 裡有。 */
export function dispatchesOf(dir: string, { state, gate }: Dispatches): string[] {
  const jobs = jobsOf({ state });
  const recorded = (gate?.history ?? []).map(({ runId }) => runId as string);
  return [...new Set([...recorded, ...runIdsOf(dir), ...jobs.flatMap(({ runId }) => runId ?? [])])];
}

function parseState(text: string): Dispatches {
  const state = stateSchema.parse(JSON.parse(text));
  return { state, gate: gateOf(state) };
}

/** 主對話進到一個階段。begin 的任務每一步都派出去，流程自己有紀錄，不用記。 */
export function noteStage(dir: string, stage: Stage, commander: ReturnType<typeof commanderInfo>) {
  const file = stateFile(dir);
  const dispatched = existsSync(file) ? parseState(readFileSync(file, 'utf8')) : undefined;
  if (dispatched?.gate) return;
  appendOwnStage(dir, {
    stage,
    at: new Date().toISOString(),
    after: dispatched ? dispatchesOf(dir, dispatched) : runIdsOf(dir),
    session: commander?.sessionId,
    provider: commander?.provider,
  });
}

/** 只有主對話的紀錄時沒有 state.json。之前派過工、後來被刪掉的，從最後一次派工還原。 */
function restoreState(dir: string, profile: string, task: string): Dispatches['state'] {
  const runId = runIdsOf(dir).at(-1);
  const run = runId ? readRun(dir, runId).run : undefined;
  if (!run) return { profile, task };
  const { role, phase } = run.spec.team?.worker ?? {};
  const judged = judgeRun(run.result, { state: 'missing' }, role);
  return { profile, task, runId, role, phase, ...judged };
}

const modifiedAt = (file: string) => statSync(file, { throwIfNoEntry: false })?.mtime;

function parseTask(id: string, dir: string, project: string | null): TaskRecord {
  const { own, isDamaged: isOwnDamaged } = readOwnStages(dir);
  const ownUpdatedAt = modifiedAt(ownStagesFile(dir));
  const dispatchUpdatedAt = modifiedAt(stateFile(dir));
  const updatedAt = new Date(Math.max(+(dispatchUpdatedAt ?? 0), +(ownUpdatedAt ?? 0)));
  const common = { id, dir, project, updatedAt, own, isOwnDamaged };
  if (!dispatchUpdatedAt && own.length) {
    const [profile = '', , task = ''] = id.split('/');
    return { ...common, text: '', state: restoreState(dir, profile, task) };
  }
  const text = readFileSync(stateFile(dir), 'utf8');
  return { ...common, dispatchUpdatedAt, text, ...parseState(text) };
}

/** 重讀同一件任務。 */
export const refresh = ({ id, dir, project }: TaskRecord) => parseTask(id, dir, project);

const readTask = (profile: string, key: string, task: string, project: string | null) =>
  parseTask(
    [profile, key.slice(0, KEY_LENGTH), task].join('/'),
    join(projectsOf(profile), key, task),
    project,
  );

interface Filter {
  since: number;
  profile?: string;
  includes: (project: string | null) => boolean;
}

/** 走過所有紀錄。讀不到的只回傳檔案位置，不附內容。 */
export function readTasks({ since, profile, includes }: Filter) {
  const tasks: TaskRecord[] = [];
  const unreadable: string[] = [];
  function attempt(path: string, read: () => void) {
    try {
      read();
    } catch {
      unreadable.push(path);
    }
  }
  /** 查不到時間的也留著，讀的時候會列進 unreadable。 */
  function isRecent(dir: string) {
    try {
      return [stateFile(dir), ownStagesFile(dir)].some(
        (file) => +(modifiedAt(file) ?? -1) >= since,
      );
    } catch {
      return true;
    }
  }
  function readProject(name: string, key: string) {
    const projectRecords = join(projectsOf(name), key);
    const project = projectPath(projectRecords);
    if (project !== null && !includes(project)) return;
    attempt(projectRecords, () => {
      const recent = subfolders(projectRecords).filter((task) =>
        isRecent(join(projectRecords, task)),
      );
      if (!includes(project)) return;
      for (const task of recent) {
        const dir = join(projectRecords, task);
        attempt(recordFile(dir), () => tasks.push(readTask(name, key, task, project)));
      }
    });
  }
  for (const name of profile ? [profile] : subfolders(recordsRoot()))
    attempt(projectsOf(name), () => {
      for (const key of subfolders(projectsOf(name))) readProject(name, key);
    });
  return { tasks, unreadable };
}

/** 不附上原始錯誤，JSON 的解析錯誤會帶出檔案內容。 */
export const unreadableTask = (dir: string) => Error(`紀錄讀不到或格式不對：${recordFile(dir)}`);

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
    return readTask(profile, key, task, projectPath(join(projectsOf(profile), key)));
  } catch {
    throw unreadableTask(join(projectsOf(profile), key, task));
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
