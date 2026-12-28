import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { locations, readHookState, resolveMode } from '../../../src/executor/team-mode.ts';
import { resolveProfile, save } from './config.ts';
import { setMode } from './mode.ts';
import { classifyPrompt } from './prompt.ts';
import { readGate } from './gate.ts';
import { createRouter } from './router.ts';
import { loadSettings } from './settings.ts';

const input = z.object({
  hook_event_name: z.enum(['UserPromptSubmit', 'PreToolUse', 'Stop']),
  cwd: z.string().min(1),
  session_id: z.string().regex(/^[\w.-]+$/),
  prompt: z.string().optional(),
  tool_name: z.string().optional(),
  stop_hook_active: z.boolean().optional(),
});

function handle(event: z.infer<typeof input>) {
  const { hook_event_name: hookEventName, session_id: session } = event;
  if (hookEventName === 'PreToolUse') {
    if (!['Agent', 'Task'].includes(event.tool_name ?? '')) return;
    return {
      hookSpecificOutput: {
        hookEventName,
        permissionDecision: 'deny',
        permissionDecisionReason: '禁止原生派工。solo 自行完成，auto 只用 Team CLI。',
      },
    };
  }
  if (process.env.TEAM_WORKER) return;
  const profile = resolveProfile();
  const paths = locations(profile, event.cwd, session);
  const file = paths.hookState!;
  const record = (state: unknown) => save(dirname(file), basename(file), state);
  if (hookEventName === 'Stop') {
    if (event.stop_hook_active) return;
    const current = readHookState(file);
    if (
      current &&
      !current.reminded &&
      typeof current.workflowTask === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(current.workflowTask) &&
      resolveMode(paths).mode !== 'solo'
    ) {
      const gate = readGate(join(paths.project, current.workflowTask, 'state.json'));
      if (gate?.owner === session && gate.status === 'ready' && gate.next) {
        record({ ...current, reminded: true });
        return {
          decision: 'block',
          reason:
            'Team ' +
            current.workflowTask +
            ' 尚未驗收。下一階段 ' +
            gate.next.phase +
            '，依簡報與授權呼叫 ' +
            gate.next.role +
            '，若受阻就回報。',
        };
      }
    }
    if (!current?.pending) return;
    record({ ...current, pending: false, reminded: true });
    if (resolveMode(paths).mode === 'solo') return;
    return {
      decision: 'block',
      reason:
        '本輪 Team 已選擇唯讀調查，未記錄派工。請先依 Team Skill 執行；若已完成、使用者只問操作方式、明確不派工或無法執行，直接說明原因，不重複派工。',
    };
  }
  const prompt = z.string().parse(event.prompt);
  const message = prompt.trim();
  if (message.startsWith('<task-notification>') && message.endsWith('</task-notification>')) return;
  const { intent, signals, change, solo, control } = classifyPrompt(prompt);
  if (change) setMode(paths.sessionMode, change, false);
  const policy = resolveMode(
    { ...paths, hookState: undefined },
    { mode: solo ? 'solo' : undefined },
  );
  const idle = { ...policy, executor: 'commander', stages: [], complex: false };
  let plan: typeof idle | ReturnType<ReturnType<typeof createRouter>['route']> = idle;
  let problem: string | undefined;
  if (intent) {
    try {
      const settings = loadSettings(paths, event.cwd);
      plan = createRouter(paths, settings, policy).route(intent, signals);
    } catch (error) {
      problem = (error as Error).message;
    }
  }
  const pending = plan.executor === 'team' && intent === 'explore';
  const result = {
    profile,
    intent: intent ?? (control ? 'control' : 'unclassified'),
    signals,
    ...plan,
  };
  if (/^\/team\s+last-route\s*$/i.test(prompt.trim())) {
    const previous = readHookState(file);
    record({ ...previous, solo: false, pending: false });
  } else record({ ...result, solo, pending, at: new Date().toISOString() });
  const summary = JSON.stringify(result);
  const context = [
    '[Team Router] ' + summary,
    '本輪 Team CLI 一律帶 --session ' + session + '。保留使用者授權範圍。不得呼叫原生子代理。',
    problem
      ? `Team 的設定有問題，這一輪不派工，由目前模型自己做。先告訴使用者原因和修法：${problem}`
      : control
        ? '這是 Team 控制指令，請依 Skill 操作並回報生效設定，不派工。'
        : policy.mode === 'solo'
          ? '本輪只由目前模型完成。不要啟動 hc、其他模型或任何派工。'
          : intent
            ? '立即使用 team Skill。' +
              (pending
                ? '這是唯讀調查，照 stages 派工，不能以自行讀檔取代 Team。'
                : '照 stages/README.md 定等級、挑階段，報一行再動手。規劃和實作自己做，審查、資安審查和最後驗證單獨派工。使用者要 Team 從頭跑到尾時才用 begin --task ID 帶相同 signals 建立流程，再按 workflow.next 派工。') +
              'complex=true 時傳 --complex。若分類與原意不符，先以正確意圖重新 route。路由不授權寫入。'
            : '一般問答自行回答。若屬開發或延續前一件開發任務，先使用 team Skill 並以正確意圖 route。',
  ].join('\n');
  return { hookSpecificOutput: { hookEventName, additionalContext: context } };
}

/** 設定讀不到時不能擋住使用者說話，不然連請主對話幫忙修都沒辦法。看不出模式，所以不派工。 */
function withoutSettings({ hook_event_name: hookEventName }: z.infer<typeof input>) {
  if (hookEventName !== 'UserPromptSubmit') return;
  const additionalContext =
    '[Team Router] Team 讀不到設定，這一輪不派工，由目前模型自己做，也不得呼叫原生子代理。用 team.ts config show 看是哪個檔案，先告訴使用者原因和修法。';
  return { hookSpecificOutput: { hookEventName, additionalContext } };
}

function respond(event: z.infer<typeof input>) {
  try {
    return handle(event);
  } catch {
    return withoutSettings(event);
  }
}

try {
  const output = respond(input.parse(JSON.parse(readFileSync(0, 'utf8'))));
  if (output) console.log(JSON.stringify(output));
} catch {
  console.error('Team hook 無法解析事件，請檢查 Team 的路徑和版本。');
  process.exitCode = 2;
}
