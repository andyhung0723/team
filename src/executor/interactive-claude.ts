import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { ASK_RULES, authorizationScope } from './ask-rules.ts';
import { RunDirectory } from './run-directory.ts';
import { type RunResult, runResultSchema } from './run-result.ts';
import type { RunSpec } from './run-spec.ts';
import { sessionSettings } from './providers/agy.ts';
import { addDirectories, denyEdits, readableDirs } from './providers/claude.ts';
import { environmentForRun } from './team-environment.ts';

const turnSchema = z.object({ session: z.uuid(), token: z.uuid(), startedAt: z.iso.datetime() });
const acceptance = z
  .strictObject({
    status: z.enum(['done', 'needs_decision']),
    summary: z.string().trim().min(1),
    completed: z.array(z.string()),
    files_changed: z.array(z.string()),
    evidence: z.array(z.string()),
    unfinished_and_risks: z.array(z.string()),
    decision_needed: z.string().trim().min(1),
  })
  .refine((report) => report.status !== 'needs_decision' || report.decision_needed !== '無');
/** Claude Code 會把超過這個長度的 hook 內容換成檔案路徑和前 2,000 字，而且不會要求模型去讀。 */
const HOOK_CONTEXT_LIMIT = 10_000;
const hookPath = fileURLToPath(new URL('./interactive-hook.ts', import.meta.url));
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export function readTurn(dir: RunDirectory) {
  return turnSchema.parse(JSON.parse(readFileSync(join(dir.path, 'turn.json'), 'utf8')));
}

export function hasSubmitted(dir: RunDirectory) {
  return existsSync(join(dir.path, 'submitted'));
}

/** 首輪進行中的回合數。agy 啟動時就會先算掉一輪，不能假設都從 0 開始。 */
export function recordTurnsBefore(dir: RunDirectory, turns: number) {
  writeFileSync(join(dir.path, 'turns-before'), String(turns), { mode: 0o600 });
}

export function turnsBefore(dir: RunDirectory) {
  const file = join(dir.path, 'turns-before');
  return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
}

export function waitingForPermission(dir: RunDirectory) {
  return existsSync(join(dir.path, 'waiting-permission'));
}

export function interactiveCommand(spec: RunSpec, dir: RunDirectory) {
  if (
    spec.team?.runtime !== 'interactive' ||
    !spec.team.worker ||
    (spec.provider === 'agy' && spec.access !== 'read_only') ||
    (spec.provider === 'codex' && spec.team.resume) ||
    spec.tool_server ||
    (spec.can_draw && spec.provider !== 'codex') ||
    spec.max_budget_usd !== null
  )
    throw Error('不支援此互動式角色、工具或預算設定');
  const turn = turnSchema.parse({
    session: spec.team.resume ?? randomUUID(),
    token: randomUUID(),
    startedAt: new Date().toISOString(),
  });
  const marker = 'Team ' + spec.team.worker.role + ' ' + turn.token;
  const settings = join(dir.path, 'interactive-settings.json');
  const command = [process.execPath, hookPath, dir.path].map(quote).join(' ');
  const hooks = Object.fromEntries(
    [
      'UserPromptSubmit',
      'PermissionRequest',
      'PostToolUse',
      'PostToolUseFailure',
      'Stop',
      'StopFailure',
      'SessionEnd',
    ].map((event) => [event, [{ hooks: [{ type: 'command', command, timeout: 10 }] }]]),
  );
  const { approval } = spec.team;
  const guarded = approval !== undefined && spec.access === 'write';
  const options = { mode: 0o600, flag: 'wx' };
  writeFileSync(join(dir.path, 'turn.json'), JSON.stringify(turn), options);
  if (spec.provider === 'claude') {
    const deny = denyEdits(readableDirs(spec));
    const permissions = {
      ...(guarded && { ask: ASK_RULES }),
      ...(deny.length && { deny }),
    };
    writeFileSync(
      settings,
      JSON.stringify(Object.keys(permissions).length ? { hooks, permissions } : { hooks }),
      options,
    );
    if (interactiveBrief(spec).length > HOOK_CONTEXT_LIMIT) {
      // Claude 只讀得到開放的資料夾。簡報自己放一個，設定和結果檔才不會一起開放。
      mkdirSync(longBriefDir(dir), { mode: 0o700 });
      writeFileSync(longBriefPath(dir), spec.prompt, options);
    }
  }
  writeFileSync(
    dir.eventsPath,
    JSON.stringify({
      seq: 0,
      at: turn.startedAt,
      type: 'run_started',
      run_id: spec.run_id,
      provider: spec.provider,
      model: spec.model,
      effort: spec.effort,
      cwd: spec.cwd,
    }) + '\n',
    options,
  );
  // macOS Keychain 以系統帳號查找登入資料，Profile 另由 CLAUDE_CONFIG_DIR 區分。
  const { username } = userInfo();
  const env = environmentForRun(spec, {
    HOME: homedir(),
    USER: username,
    LOGNAME: username,
    LANG: 'en_US.UTF-8',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'ghostty',
  });
  const launcher = [
    '/usr/bin/env',
    '-i',
    ...Object.entries(env).map(([key, value]) => key + '=' + value),
    spec.executable,
  ];
  if (spec.provider !== 'claude') {
    const file = join(dir.path, 'brief.md');
    writeFileSync(file, interactiveBrief(spec), options);
    const prompt =
      marker +
      '\n請先讀取 ' +
      JSON.stringify(file) +
      ' 的 Team 簡報並完成此階段，最後只回報要求的 JSON。不得再派工。';
    if (spec.provider === 'codex')
      return [
        ...launcher,
        '--model',
        spec.model,
        '-c',
        'model_reasoning_effort="' + spec.effort + '"',
        '-c',
        'agents.enabled=false',
        '--disable',
        'multi_agent_v2',
        // 唯讀一律由使用者核准。要明確傳 user，使用者自己的 Codex 設定可能是 auto_review。
        ...(approval
          ? [
              '-c',
              `approvals_reviewer="${guarded && approval === 'auto' ? 'auto_review' : 'user'}"`,
            ]
          : []),
        '--ask-for-approval',
        'on-request',
        '--sandbox',
        spec.access === 'write' ? 'workspace-write' : 'read-only',
        approval ? prompt + '\n' + authorizationScope(spec.access) : prompt,
      ];
    return [
      ...launcher,
      '--model',
      spec.model,
      '--effort',
      spec.effort,
      '--disable-slash-commands',
      '--settings',
      JSON.stringify(sessionSettings(spec)),
      ...(spec.team.resume ? ['--conversation', turn.session] : []),
      '--prompt-interactive',
      prompt,
    ];
  }
  return [
    ...launcher,
    '--restricted',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--tools',
    spec.access === 'write' ? 'Read,Glob,Grep,Edit,Write,Bash' : 'Read,Glob,Grep',
    '--permission-mode',
    guarded && approval === 'auto' ? 'auto' : 'default',
    ...addDirectories(openedFolders(spec, dir)),
    '--settings',
    settings,
    '--model',
    spec.model,
    '--effort',
    spec.effort,
    spec.team.resume ? '--resume' : '--session-id',
    turn.session,
    marker,
  ];
}

/** 工作目錄以外，另外開放給 Claude 讀的資料夾。 */
export function openedFolders(spec: RunSpec, dir: RunDirectory) {
  return [...readableDirs(spec), ...(existsSync(longBriefPath(dir)) ? [longBriefDir(dir)] : [])];
}

const longBriefDir = (dir: RunDirectory) => join(dir.path, 'brief');
const longBriefPath = (dir: RunDirectory) => join(longBriefDir(dir), 'brief.md');

/** 任務內容放不進 hook 時改給檔案，回報格式和限制仍直接給，確保一定看得到。 */
function claudeBrief(spec: RunSpec, dir: RunDirectory) {
  const file = longBriefPath(dir);
  if (!existsSync(file)) return interactiveBrief(spec);
  const instruction = `這次的說明和簡報比較長，放在 ${JSON.stringify(file)}，共 ${spec.prompt.length} 字。動手前先用 Read 讀完整份，一次讀不完就用 offset 接著讀到最後。讀不到就回報 needs_decision，不要用猜的。`;
  return interactiveBrief({ ...spec, prompt: instruction });
}

function interactiveBrief(spec: RunSpec) {
  return [
    spec.prompt,
    spec.access === 'read_only'
      ? '唯讀，禁止改檔。若有 files_changed 必須為空。'
      : '只改授權範圍。需要核准請透過原生 CLI 詢問使用者。',
    ...(spec.provider === 'codex' && spec.team?.approval ? [authorizationScope(spec.access)] : []),
    '禁止再派工。最後一則訊息只輸出符合下列格式的 JSON 物件，不要使用 Markdown。',
    JSON.stringify(spec.report_schema),
  ].join('\n');
}
export function parseReport(spec: RunSpec, raw: string) {
  try {
    const report = JSON.parse(
      raw
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, ''),
    );
    if (spec.access === 'read_only' && report?.files_changed?.length) return null;
    if (
      ['plan', 'plan-review', 'test', 'e2e', 'review', 'security'].includes(
        spec.team?.worker?.role ?? '',
      )
    )
      return report;
    const checked = acceptance.safeParse(report);
    return checked.success ? checked.data : null;
  } catch {
    return null;
  }
}
type Conclusion = ({ report: unknown } | { error: string; timedOut?: boolean }) & {
  sessionId?: string;
  usage?: RunResult['usage'];
  takenOver?: boolean;
};
export function conclude(dir: RunDirectory, conclusion: Conclusion) {
  const turn = readTurn(dir);
  const spec = dir.readSpec();
  const result: RunResult = runResultSchema.parse({
    session_id: conclusion.sessionId ?? (spec.provider === 'claude' ? turn.session : null),
    report: 'report' in conclusion ? conclusion.report : null,
    provider_error: 'error' in conclusion ? conclusion.error : null,
    permission_denials: [],
    usage: conclusion.usage ?? null,
    run_id: spec.run_id,
    exit_code: 'error' in conclusion ? 1 : 0,
    signal: null,
    timed_out: 'error' in conclusion && conclusion.timedOut === true,
    taken_over: conclusion.takenOver,
    started_at: turn.startedAt,
    finished_at: new Date().toISOString(),
  });
  // Stop、人工介入和逾時可能同時發生。完整寫入後才發布，第一份結果不可被後續回合覆寫。
  const temp = join(dir.path, randomUUID() + '.tmp');
  writeFileSync(temp, JSON.stringify(result), { mode: 0o600, flag: 'wx' });
  try {
    linkSync(temp, join(dir.path, 'result.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    unlinkSync(temp);
  }
  appendFileSync(
    dir.eventsPath,
    JSON.stringify({
      type: 'run_finished',
      seq: 2,
      at: result.finished_at,
      exit_code: result.exit_code,
      signal: null,
      timed_out: result.timed_out,
    }) + '\n',
  );
  return true;
}

const input = z.object({
  hook_event_name: z.enum([
    'UserPromptSubmit',
    'PermissionRequest',
    'PostToolUse',
    'PostToolUseFailure',
    'Stop',
    'StopFailure',
    'SessionEnd',
  ]),
  session_id: z.string(),
  error: z.string().nullish(),
  prompt: z.string().optional(),
  last_assistant_message: z.string().nullable().optional(),
});
export function handleInteractiveHook(dir: RunDirectory, raw: unknown) {
  const event = input.parse(raw);
  const turn = readTurn(dir);
  if (event.session_id !== turn.session || dir.readResult()) return;
  const waiting = join(dir.path, 'waiting-permission');
  if (event.hook_event_name === 'PermissionRequest') {
    writeFileSync(waiting, '', { mode: 0o600 });
    return;
  }
  rmSync(waiting, { force: true });
  if (event.hook_event_name === 'PostToolUse' || event.hook_event_name === 'PostToolUseFailure')
    return;
  const spec = dir.readSpec();
  const marker = join(dir.path, 'submitted');
  if (event.hook_event_name === 'UserPromptSubmit') {
    const prompt = event.prompt?.trim();
    if (prompt?.startsWith('<task-notification>') && prompt.endsWith('</task-notification>'))
      return;
    if (hasSubmitted(dir) || prompt !== 'Team ' + spec.team?.worker?.role + ' ' + turn.token) {
      conclude(dir, {
        takenOver: true,
        report: {
          status: 'needs_decision',
          summary: '使用者已接手互動終端機。',
          completed: [],
          files_changed: [],
          evidence: [],
          unfinished_and_risks: ['原任務範圍可能已變更'],
          decision_needed: '請確認接手後的任務範圍。',
        },
      });
      return;
    }
    writeFileSync(marker, turn.token, { flag: 'wx', mode: 0o600 });
    appendFileSync(
      dir.eventsPath,
      JSON.stringify({
        type: 'session_started',
        session_id: turn.session,
        model: spec.model,
        seq: 1,
        at: new Date().toISOString(),
      }) + '\n',
    );
    return {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: claudeBrief(spec, dir),
      },
    };
  }
  if (event.hook_event_name === 'StopFailure') {
    const error =
      event.error === 'authentication_failed'
        ? `Claude 登入失敗（authentication_failed），請檢查 ${spec.team?.profile} 的登入狀態與 Keychain 存取權限`
        : 'Claude 回合失敗';
    conclude(dir, { error });
    return;
  }
  if (event.hook_event_name === 'SessionEnd') {
    conclude(dir, { error: 'Claude 在交付前已關閉' });
    return;
  }
  if (!hasSubmitted(dir)) return;
  conclude(dir, { report: parseReport(spec, event.last_assistant_message ?? '') });
}
