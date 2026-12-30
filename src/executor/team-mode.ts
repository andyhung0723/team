import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { profileUsing } from './accounts.ts';
import type { TeamRun } from './run-spec.ts';

const modeSchema = z.enum(['auto', 'solo']);
export type TeamMode = z.infer<typeof modeSchema>;
export interface ModeOptions {
  session?: string;
  mode?: string;
  /** 專案層模式要看的目錄。工作目錄是 worktree 時給主專案的絕對路徑，不給就看工作目錄。 */
  projectDir?: string;
}

function key(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

/** 專案的紀錄放在用路徑算出來的資料夾裡。 */
export const projectKey = (path: string) => key(path);

export function commanderSession(session?: string) {
  const id =
    session ??
    process.env.TEAM_SESSION_ID ??
    process.env.CLAUDE_SESSION_ID ??
    process.env.CLAUDE_CODE_SESSION_ID ??
    process.env.CODEX_THREAD_ID ??
    process.env.CODEX_SESSION_ID;
  if (id === undefined) return;
  const provider =
    id === process.env.CODEX_THREAD_ID || id === process.env.CODEX_SESSION_ID
      ? 'codex'
      : id === process.env.CLAUDE_SESSION_ID ||
          id === process.env.CLAUDE_CODE_SESSION_ID ||
          (session && process.env.CLAUDE_CONFIG_DIR)
        ? 'claude'
        : 'unknown';
  return { sessionId: id, provider } as const;
}

export function commanderInfo(profile: TeamRun['profile'], session?: string) {
  const source = commanderSession(session);
  if (!source) return;
  const home = source.provider === 'codex' ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
  const account =
    home && source.provider !== 'unknown' ? profileUsing(source.provider, home) : undefined;
  return { ...source, profile: account ?? profile };
}

/** 所有帳號的設定和派工紀錄。 */
export const recordsRoot = () => join(homedir(), '.local', 'share', 'claude-team');

export function locations(profile: TeamRun['profile'], cwd = process.cwd(), session?: string) {
  const base = join(recordsRoot(), profile);
  const project = join(base, 'projects', projectKey(cwd));
  const id = commanderSession(session)?.sessionId;
  if (id !== undefined && (!id.trim() || id.includes('${'))) throw Error('無效的 Session ID');
  return {
    project,
    globalConfig: join(base, 'config.json'),
    projectConfig: join(project, 'config.json'),
    profileMode: join(base, 'mode.json'),
    projectMode: join(project, 'mode.json'),
    hookState: id ? join(base, 'hooks', key(id) + '.json') : undefined,
    sessionMode: id ? join(base, 'sessions', key(id) + '.json') : undefined,
  };
}

function readMode(file: string | undefined, reset: string) {
  if (!file || !existsSync(file)) return undefined;
  try {
    return modeSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    // 不附上原始錯誤，JSON 的解析錯誤會帶出檔案內容。
    throw new Error(
      `模式設定讀不到或內容不對：${file}。用 ${reset} 還原，有指定 --profile 時要一併加上`,
    );
  }
}

export function readHookState(file?: string) {
  if (!file || !existsSync(file)) return undefined;
  return z
    .looseObject({ solo: z.boolean(), pending: z.boolean() })
    .parse(JSON.parse(readFileSync(file, 'utf8')));
}

export function resolveMode(paths: ReturnType<typeof locations>, options: ModeOptions = {}) {
  const environment = modeSchema.optional().parse(process.env.TEAM_MODE);
  const task = modeSchema.optional().parse(options.mode);
  const modes = {
    environment: environment === 'solo' ? environment : undefined,
    prompt: readHookState(paths.hookState)?.solo ? ('solo' as const) : undefined,
    task,
    session: readMode(paths.sessionMode, 'mode reset'),
    project: readMode(paths.projectMode, 'config mode reset --project'),
    profile: readMode(paths.profileMode, 'config mode reset'),
  };
  for (const [source, mode] of Object.entries(modes)) {
    if (mode) return { mode, source };
  }
  return { mode: 'auto' as const, source: 'default' };
}

export function assertTeamAllowed(policy: ReturnType<typeof resolveMode>) {
  if (policy.mode === 'solo')
    throw Error('solo 模式禁止派工（' + policy.source + '），請由目前 Agent 直接完成。');
}
