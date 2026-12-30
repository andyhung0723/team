import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { AgentRunner } from '../../../src/executor/agent-runner.ts';
import {
  findExecutable,
  findInstalled,
  pathForProjects,
} from '../../../src/executor/executable.ts';
import { HcTerminalHost } from '../../../src/executor/terminal-host.ts';
import { accountOf } from '../../../src/executor/accounts.ts';
import { approvalSchema, newRunId } from '../../../src/executor/run-spec.ts';
import * as reports from '../../../src/executor/run-report.ts';
import { resolveProfile, roleOf, save, type Role } from './config.ts';
import {
  configureModels,
  configureRole,
  configureSkills,
  configureTools,
  showRoles,
  suggestFix,
} from './configure.ts';
import { providers } from './models.ts';
import { loadSettings, projectRoot, sharedConfigFile } from './settings.ts';

import {
  assertTeamAllowed,
  commanderInfo,
  locations,
  readHookState,
  resolveMode,
} from '../../../src/executor/team-mode.ts';
import { assertWorkspaceReady, prepareWorkspace } from '../../../src/workspace/prepare.ts';
import { setMode } from './mode.ts';
import { approvalPolicy, configureApproval } from './approval.ts';
import { configureLanguage, languagePolicy, reportIn } from './language.ts';
import { configureRuntime, runtimePolicy } from './runtime.ts';
import { codexTerminal } from './commander-terminal.ts';
import { reattach, recordDecision } from './continue.ts';
import { receive, settle, undelivered } from './delivery.ts';
import { checkStage, handoff, readGate, startGate, type Gate } from './gate.ts';
import { isHeld, lockTask } from './lock.ts';
import { fullGuide, instructionsFor, skillsDir, stageNamed, stageOf, type Stage } from './guide.ts';
import { locateSkills, missingNames, pluginNames, skillSection, workerSkills } from './skills.ts';
import { workflow } from './workflow.ts';
import { isStep } from './own-stages.ts';
import { listTasks, showTask } from './progress.ts';
import { noteStage, rememberProject } from './records.ts';
import { createRouter } from './router.ts';
import { configureWorkspace, planWorkspace, prependPath, workspacePolicy } from './workspace.ts';

const schemas: Partial<Record<Role, Record<string, unknown>>> = {
  plan: reports.planReportJsonSchema,
  'plan-review': reports.planReviewReportJsonSchema,
  review: reports.reviewReportJsonSchema,
  security: reports.securityReviewReportJsonSchema,
  test: reports.testReportJsonSchema,
  e2e: reports.finalCheckReportJsonSchema,
};
const sessionSchema = z.object({
  id: z.string().min(1),
  model: z.string(),
  runtime: z.enum(['interactive', 'headless']).default('headless'),
  terminalName: z.string().optional(),
});
function print(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}
const taskSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
const isRunning = ({ outcome }: { outcome?: string }) => outcome === 'running';

async function main() {
  if (process.env.TEAM_WORKER) throw Error('TEAM_WORKER 禁止遞迴派工');
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      mode: { type: 'string' },
      runtime: { type: 'string' },
      approval: { type: 'string' },
      session: { type: 'string' },
      task: { type: 'string' },
      signal: { type: 'string', multiple: true },
      profile: { type: 'string' },
      complex: { type: 'boolean', default: false },
      project: { type: 'boolean' },
      shared: { type: 'boolean' },
      model: { type: 'string' },
      effort: { type: 'string' },
      'dry-run': { type: 'boolean' },
      'token-budget': { type: 'string' },
      requires: { type: 'string', multiple: true },
      retry: { type: 'boolean' },
      fresh: { type: 'boolean' },
      keep: { type: 'boolean' },
      allow: { type: 'string', multiple: true },
      worktree: { type: 'boolean', default: false },
      base: { type: 'string' },
      with: { type: 'string', multiple: true },
      without: { type: 'string', multiple: true },
      days: { type: 'string' },
      conversation: { type: 'string' },
      stages: { type: 'boolean', default: false },
      full: { type: 'boolean', default: false },
    },
  });
  if (values.approval !== undefined) approvalSchema.parse(values.approval);
  const [command = 'config', action = 'show', target, model, effort] = positionals;
  if (command === 'list') {
    if (positionals.length > 2)
      throw Error('list [資料夾] [--profile 名稱] [--days N] [--conversation ID] [--stages]');
    const { profile, days, conversation, stages } = values;
    return print(await listTasks({ profile, days, conversation, stages, folder: positionals[1] }));
  }
  if (command === 'show') {
    if (positionals.length !== 2) throw Error('show ID [--full]，ID 用 list 查');
    return print(await showTask(action, values.full));
  }
  const cwd = process.cwd();
  const profile = resolveProfile(values.profile);
  const paths = locations(profile, cwd, values.session);
  const { project, globalConfig, projectConfig } = paths;
  const hook = readHookState(paths.hookState);
  if (command === 'last-route') return print(hook ?? { status: 'unknown' });
  const dryRun = values['dry-run'] ?? false;
  if (command === 'mode' || (command === 'config' && action === 'mode')) {
    const session = command === 'mode';
    const value = session ? positionals[1] : target;
    if (value === undefined || value === 'show')
      return print({
        profile,
        ...resolveMode(paths, values),
        sessionAvailable: !!paths.sessionMode,
      });
    if (positionals.length !== (session ? 2 : 3) || values.mode || (session && values.project))
      throw Error('mode auto|solo|reset 或 config mode auto|solo|reset [--project]');
    const file = session
      ? paths.sessionMode
      : values.project
        ? paths.projectMode
        : paths.profileMode;
    const change = setMode(file, value, dryRun);
    return print({ profile, ...change, effective: resolveMode(paths) });
  }
  if (command === 'config' && action === 'runtime') {
    if (positionals.length === 2) return print(runtimePolicy(paths));
    if (!target || positionals.length !== 3 || values.runtime)
      throw Error('config runtime headless|interactive|auto|reset [--project]');
    return print(configureRuntime(paths, target, values.project ?? false, dryRun));
  }
  if (command === 'config' && action === 'approval') {
    if (values.approval !== undefined || positionals.length > 3)
      throw Error('config approval auto|manual|reset [--project]，不接受 --approval');
    if (target === undefined) return print(approvalPolicy(paths));
    return print(configureApproval(paths, target, values.project ?? false, dryRun));
  }
  if (command === 'config' && action === 'language') {
    if (values.shared || positionals.length > 3)
      throw Error('config language LANGUAGE|auto|reset [--project]，不接受 --shared');
    if (target === undefined) return print(languagePolicy(paths));
    return print(configureLanguage(paths, target, values.project ?? false, dryRun));
  }
  if (command === 'config' && action === 'workspace') {
    if (positionals.length === 2) return print(workspacePolicy(paths));
    if (!['set', 'reset'].includes(target ?? '') || positionals.length !== 3)
      throw Error('config workspace [set|reset] [--dry-run]，set 從 stdin 讀 JSON');
    if (target === 'set' && process.stdin.isTTY) throw Error('請從 stdin 傳入 workspace 設定 JSON');
    const input = target === 'set' ? readFileSync(0, 'utf8') : undefined;
    return print(configureWorkspace(paths, input, dryRun));
  }
  const { complex } = values;
  if (command === 'config' && ['tools', 'models'].includes(action)) {
    if (values.project || values.shared)
      throw Error(`config ${action} 只能設在 profile，不接受 --project 和 --shared`);
    const configure = action === 'tools' ? configureTools : configureModels;
    return print(configure(paths, cwd, positionals.slice(2), dryRun));
  }
  if (values.project && values.shared) throw Error('--project 和 --shared 不能同時用');
  const scope = values.shared ? 'shared' : values.project ? 'project' : 'profile';
  if (command === 'config' && action === 'skills')
    return print(
      configureSkills(paths, cwd, accountOf(profile), positionals.slice(2), { scope, dryRun }),
    );
  if (command === 'config' && ['set', 'reset'].includes(action)) {
    if (positionals.length !== (action === 'set' ? 5 : 3))
      throw Error(
        'config set ROLE MODEL EFFORT 或 config reset ROLE|all，可加 --complex、--project、--shared',
      );
    return print(
      configureRole(paths, cwd, { action, target, model, effort, complex, scope, dryRun }),
    );
  }
  if (values.shared) throw Error('--shared 僅適用於 config set、config reset 和 config skills');
  const settings = loadSettings(paths, cwd);
  const skillsOf = (stage: Stage) =>
    locateSkills(settings.skillsFor(stage), accountOf(profile), projectRoot(cwd));
  if (command === 'guide') {
    if (positionals.length > 2) throw Error('guide [STAGE] [--task ID]');
    const task = taskSchema.optional().parse(values.task);
    const stage = positionals[1] === undefined ? undefined : stageNamed(positionals[1]);
    const problems = settings.problems.join('；');
    const parts = [
      fullGuide(stage),
      stage && skillSection(skillsOf(stage)),
      problems && `設定有問題，skill 可能不完整，先告訴使用者：${problems}`,
    ];
    console.log(parts.filter(Boolean).join('\n\n'));
    if (!task || !stage || !isStep(positionals[1]!) || dryRun) return;
    const dir = join(project, task);
    try {
      noteStage(dir, stage, commanderInfo(profile, values.session));
      rememberProject(project, cwd);
    } catch {
      // 不附上原始錯誤，JSON 的解析錯誤會帶出檔案內容。
      console.error(
        `這個階段沒有記到 ${task} 的進度，不影響說明。看 ${dir} 能不能寫入、內容有沒有壞掉`,
      );
    }
    return;
  }
  const policy = resolveMode(paths, values);
  if (values['token-budget'] !== undefined && command !== 'begin')
    throw Error('--token-budget 僅適用於 begin');
  if ((values.worktree || values.base !== undefined) && command !== 'begin')
    throw Error('--worktree 與 --base 僅適用於 begin');
  if (values.base !== undefined && !values.worktree) throw Error('--base 需要搭配 --worktree');
  if ((values.with || values.without) && command !== 'begin')
    throw Error('--with 與 --without 僅適用於 begin');
  if (values.signal && !['begin', 'route'].includes(command))
    throw Error('--signal 僅適用於 route 或 begin');
  if (command === 'profile') return print({ profile, cwd: process.cwd() });
  if (command === 'doctor' || (command === 'config' && action === 'doctor')) {
    const tools = findInstalled(['hc', ...providers] as const, pathForProjects());
    const missing = ['hc', ...settings.tools].filter((name) => !Object.hasOwn(tools, name));
    if (missing.length || settings.problems.length) process.exitCode = 1;
    return print({
      profile,
      ...policy,
      node: process.version,
      tools,
      missing,
      fix: suggestFix(import.meta.filename, tools, missing, values.profile),
      problems: settings.problems,
      project,
      globalConfig,
      sharedConfig: sharedConfigFile(cwd),
      projectConfig,
    });
  }
  if (command === 'config') {
    if (action !== 'show')
      throw Error(
        'config show | set | reset | tools | models | skills | mode | runtime | approval | language | workspace | doctor',
      );
    return print({
      profile,
      ...policy,
      runtime: runtimePolicy(paths, values.runtime),
      approval: approvalPolicy(paths, values.approval),
      language: languagePolicy(paths),
      tools: { tools: settings.tools, source: settings.toolsSource },
      roles: showRoles(settings),
      skipped: settings.skipped,
      problems: settings.problems,
      sharedConfig: sharedConfigFile(cwd),
    });
  }
  const { workersFor, route } = createRouter(paths, settings, policy, values);
  if (command === 'route') {
    if (positionals.length !== 2) throw Error('route INTENT [--signal SIGNAL] [--complex]');
    return print({ profile, ...route(action, values.signal ?? [], complex) });
  }
  const task = taskSchema.parse(values.task);
  const dir = join(project, task);
  const state = join(dir, 'state.json');
  const lock = join(dir, 'active');
  if (command === 'status') {
    if (!existsSync(state)) return print({ task, profile, status: 'unknown' });
    const saved = JSON.parse(readFileSync(state, 'utf8'));
    const interrupted = isRunning(saved) && !isHeld(lock, task);
    return print(interrupted ? { ...saved, interrupted } : saved);
  }
  const commander = commanderInfo(profile, values.session);
  const owner = commander?.sessionId;
  if (command === 'begin') {
    if (positionals.length !== 1 || values.model || values.effort)
      throw Error('begin --task ID [--signal SIGNAL]，模型覆寫留給個別階段');
    if (values.approval !== undefined)
      throw Error('begin 不會記住 --approval，請在每次派工指定，或用 config approval 設定');
    const { with: added, without } = values;
    const facts = ['auto', values.signal ?? [], complex] as const;
    const plan = workflow(...facts, policy.mode, { with: added, without });
    // 先算出每一步的模型，做不了的步驟在建立任務之前就停下來。
    const preview = { profile, task, ...route(...facts, { with: added, without }) };
    if (!plan.stages.length) return print(preview);
    const config = values.worktree ? workspacePolicy(paths) : undefined;
    const isolated = config && (await planWorkspace(config, task, values.base));
    if (dryRun) return print({ ...preview, workspace: isolated?.workspace });
    const gate = startGate(plan.stages, plan.tier, plan.complex, owner, plan.approval);
    if (values['token-budget'] !== undefined)
      gate.tokenBudget = z.coerce.number().int().positive().parse(values['token-budget']);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // 建到一半斷掉的任務還沒有紀錄可以接，重跑同一個 begin 就好。
    const release = lockTask(lock, task, { takeOver: !existsSync(state) });
    try {
      if (existsSync(state)) throw Error('任務已存在，請用 status 查看進度');
      if (isolated) {
        const { copy, setup, path } = config;
        await prepareWorkspace({
          ...isolated,
          copy,
          setup,
          path: prependPath(path, pathForProjects()),
        });
        gate.workspace = isolated.workspace;
      }
      const initial = { profile, task, outcome: 'pending', workflow: gate };
      rememberProject(project, cwd);
      save(dir, 'state.json', initial);
      return print(initial);
    } finally {
      release();
    }
  }
  const gate = readGate(state);
  /** 讓 Stop hook 知道這一輪在處理哪件任務，還有下一步沒派就提醒。 */
  const rememberTask = (current: Gate | undefined, attempted?: Role) => {
    if (!hook || !paths.hookState) return;
    save(dirname(paths.hookState), basename(paths.hookState), {
      ...hook,
      pending: false,
      ...(attempted && { attempted }),
      workflowTask: current ? task : undefined,
    });
  };
  if (command === 'continue') {
    if (positionals.length > 2) throw Error('continue [approve|fix|accept] --task ID');
    const stopped = { dir, task, owner, dryRun };
    const decision = positionals[1];
    if (decision !== undefined) {
      const readReason = () => (process.stdin.isTTY ? '' : readFileSync(0, 'utf8'));
      const decided = await recordDecision(stopped, decision, readReason);
      if (!dryRun) rememberTask(decided.workflow);
      return print(decided);
    }
    const path = pathForProjects();
    const terminals = new HcTerminalHost(findExecutable('hc', path), 'inherit');
    const runsDir = join(dir, 'runs');
    const runner = new AgentRunner({ runsDir, terminals, executables: {}, path });
    const { final, exitCode } = await reattach(stopped, runner, runsDir);
    if (!dryRun) rememberTask(gate);
    process.exitCode = exitCode;
    return print(final);
  }
  if (command === 'verify') {
    if (!gate)
      throw Error(
        `${task} 沒有用 begin，沒有流程紀錄可以核對。改看每個階段的回報、測試證據和實際差異`,
      );
    if (gate.owner !== owner) throw Error('請用原 Commander Session 驗收');
    if (gate.status !== 'approved')
      throw Error('尚未通過完整流程：' + (gate.next?.phase ?? gate.status));
    return print({ profile, task, workflow: gate });
  }
  const role = roleOf(command);
  if (policy.mode === 'solo' && dryRun)
    return print({ profile, task, ...policy, executor: 'commander', stages: [] });
  assertTeamAllowed(policy);
  if (gate) checkStage(gate, role, owner, values.retry ?? false);
  const previous = gate?.history.findLast((r) => r.role === role && r.outcome === 'done');
  if (
    previous &&
    ((values.model && values.model !== previous.alias) ||
      (values.effort && values.effort !== previous.effort))
  )
    throw Error('修訂、重測和複審沿用原角色模型與 effort');
  const router = previous
    ? createRouter(paths, settings, policy, {
        model: previous.alias,
        effort: previous.effort,
        runtime: values.runtime,
        approval: values.approval,
      })
    : undefined;
  const ranBy = (author: Role) => gate?.history.findLast((r) => r.role === author)?.alias;
  const workers = (router?.workersFor ?? workersFor)(role, gate?.complex ?? complex, {
    plan: ranBy('plan'),
    implement: ranBy('implement'),
  });
  // 比模型本身，不比別名，兩個別名可能指到同一個模型。
  const planner = ranBy('plan');
  if (role === 'plan-review' && planner && settings.models[planner]?.id === workers[0]?.model)
    throw Error('不得由原規劃模型審查計畫');
  const skipped = settings.skippedFor(workers.map((worker) => worker.role));
  const phase = gate?.next?.phase ?? role;
  const needs = z.array(z.enum(['port', 'network'])).parse(values.requires ?? []);
  if (needs.length && workers.some((w) => w.provider === 'codex' && w.runtime === 'headless'))
    throw Error(
      'Codex Worker 沙箱無法保證 ' + needs.join(',') + '，請選擇可執行的測試環境，未派工',
    );
  if (values.allow?.length && workers.some((w) => w.provider !== 'claude'))
    throw Error('--allow 僅適用 Claude 寫入角色');
  if (values.allow?.length && workers.some((worker) => worker.runtime === 'interactive'))
    throw Error('互動模式不支援 --allow，需要核准的指令會在原生 CLI 處理，請移除 --allow');
  if (values.allow?.length && workers.some((worker) => worker.access === 'read_only'))
    throw Error('唯讀角色不接受額外指令');
  if (values.keep && workers.some((worker) => worker.runtime === 'headless'))
    throw Error('--keep 只適用互動模式');
  if (dryRun)
    return print({
      task,
      profile,
      ...policy,
      phase,
      ...(workers.length === 1 ? workers[0] : { role, parallel: workers }),
      ...(skipped.length > 0 && { skipped }),
      workspace: gate?.workspace,
    });
  if (positionals.length !== 1 || process.stdin.isTTY) throw Error('請從 stdin 傳入任務簡報');
  const brief = readFileSync(0, 'utf8').trim();
  if (!brief) throw Error('缺少任務簡報');
  const path = pathForProjects();
  const executables = findInstalled(providers, path);
  for (const { provider } of workers) {
    if (executables[provider]) continue;
    const fix = suggestFix(import.meta.filename, executables, [provider], values.profile);
    const hint = settings.tools.includes(provider) ? `。裝好再派，或設定成不用它：\n${fix}` : '';
    throw Error(`缺少 ${provider}，未啟動任何階段${hint}`);
  }
  const hcPath = findExecutable('hc', path);
  const terminals = new HcTerminalHost(hcPath, codexTerminal(hcPath, commander) ?? 'inherit');
  const workspace = gate?.workspace;
  const runner = new AgentRunner({
    runsDir: join(dir, 'runs'),
    terminals,
    executables,
    path: workspace ? prependPath(workspacePolicy(paths).path, path) : path,
  });
  for (const { file, key, reason } of skipped) console.error(`略過 ${file} 的 ${key}：${reason}`);
  const configured = [...new Set(workers.map(({ role }) => stageOf(role)))].flatMap(skillsOf);
  const missing = new Set(missingNames(configured));
  const plugged = new Set(pluginNames(configured));
  if (missing.size) console.error(`這個 profile 沒有裝 ${[...missing].join('、')}，不帶給 Worker`);
  if (plugged.size)
    console.error(`外掛裡的 ${[...plugged].join('、')} Worker 讀不到，用得到的內容寫進簡報`);
  const reportLanguage = reportIn(languagePolicy(paths));
  const sessionFile = join(dir, 'discussion.json');
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // 結果已經存好才斷掉的，只是鎖忘了解開，沒有東西要接回。
  const interrupted = existsSync(state) && isRunning(JSON.parse(readFileSync(state, 'utf8')));
  const release = lockTask(lock, task, { takeOver: !interrupted });
  try {
    const current = readGate(state);
    if (current && JSON.stringify(current) !== JSON.stringify(gate))
      throw Error('任務已變更，請重新確認 status');
    if (workspace) await assertWorkspaceReady(process.cwd(), workspace);
    const transfer = gate
      ? handoff(dir, gate, workers[0]!.provider, values.fresh ?? false)
      : undefined;
    const running = gate ? { workflow: { ...gate, status: 'running' } } : {};
    const jobs = workers.map((worker) => ({ task, profile, ...worker, phase, runId: newRunId() }));
    const initial = jobs.length === 1 ? jobs[0] : { task, profile, role, parallel: jobs };
    rememberProject(project, cwd);
    save(dir, 'state.json', { ...initial, ...running, outcome: 'running' });
    rememberTask(gate, role);
    await runner.closeDelivered();
    const results = await Promise.all(
      jobs.map(async (job) => {
        const { role, provider, effort, model, access, runId, scope } = job;
        const skills = workerSkills(skillsOf(stageOf(role)));
        try {
          let resume = transfer?.resume;
          if (resume && previous && job.runtime === 'interactive') {
            const old = gate?.history.findLast((r) => r.role === role && r.outcome === 'done');
            if (old?.terminalName && (await terminals.status(old.terminalName)).state === 'live')
              resume = undefined;
          }
          if (role === 'discuss' && !values.fresh && existsSync(sessionFile)) {
            const session = sessionSchema.parse(JSON.parse(readFileSync(sessionFile, 'utf8')));
            if (session.model !== model)
              throw Error('討論模型已變更，請帶上摘要並用 --fresh 開新對話');
            if (session.runtime !== job.runtime)
              throw Error('討論 runtime 已變更，請帶上摘要並用 --fresh 開新對話');
            if (
              session.terminalName &&
              (await terminals.status(session.terminalName)).state === 'live'
            )
              throw Error('討論仍開啟，請在 Herdr 接手或結束原對話後再接續。新討論可使用 --fresh');
            resume = session.id;
          }
          const run = await runner.start(
            {
              runId,
              provider,
              model,
              effort,
              access,
              cwd: workspace?.path ?? process.cwd(),
              team: {
                profile,
                resume,
                runtime: job.runtime,
                approval: job.approval,
                commander,
                keepTerminal: values.keep,
                readableDirs: [skillsDir, ...skills.folders],
                worker: { task, model: job.alias, role, phase },
              },
              modeOptions: {
                session: values.session,
                mode: values.mode,
                projectDir: process.cwd(),
              },
              timeoutSeconds: 1800,
              canDraw: role === 'draw',
              reportSchema: schemas[role] ?? reports.acceptanceReportJsonSchema,
              allowedCommands: [
                'git diff',
                'git status',
                'git log',
                'git show',
                ...(values.allow ?? []),
              ],
              prompt: [
                instructionsFor(role, skills.section),
                ...(scope ? [scope] : []),
                '你是單一執行者，禁止再派工、執行 team、提交、推送、部署、修改遠端資料庫或覆蓋使用者變更。未授權或無法驗證請回報 needs_decision。' +
                  reportLanguage,
                ...(transfer?.context ?? []),
                '任務簡報',
                brief,
              ].join('\n'),
            },
            () => {},
          );
          if (job.runtime === 'interactive' && jobs.length === 1)
            save(dir, 'state.json', {
              ...job,
              ...running,
              terminalName: run.terminalName,
              outcome: 'running',
            });
          return await receive(dir, job, run, Boolean(resume));
        } catch (error) {
          return undelivered(job, error);
        }
      }),
    );
    const { final, exitCode } = settle(dir, gate, results);
    print(final);
    process.exitCode = exitCode;
  } finally {
    release();
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
