import { approvalPolicy, selectApproval } from './approval.ts';
import { runtimePolicy, selectRuntime } from './runtime.ts';
import { assignments } from './intent.ts';
import { NoToolForRole, parseOverride, select, type Authors, type Role } from './config.ts';
import { workflow } from './workflow.ts';
import type { Adjustment } from './flow.ts';
import type { Settings } from './settings.ts';
import type { locations, resolveMode } from '../../../src/executor/team-mode.ts';

export function createRouter(
  paths: ReturnType<typeof locations>,
  settings: Settings,
  policy: ReturnType<typeof resolveMode>,
  options: { model?: string; effort?: string; runtime?: string; approval?: string } = {},
) {
  const override = parseOverride(options.model, options.effort);
  const runtime = runtimePolicy(paths, options.runtime);
  const approval = () => approvalPolicy(paths, options.approval);
  function workersFor(role: Role, complex: boolean, authors?: Authors) {
    settings.assertUsable();
    return assignments(role, complex).map((job) => {
      const selected = {
        ...job,
        ...select(job.role, complex, settings, {
          override: job.role === role ? override : {},
          authors,
        }),
      };
      const worker = { ...selected, runtime: selectRuntime(runtime.runtime, selected) };
      return { ...worker, ...selectApproval(approval, worker) };
    });
  }
  function route(
    intent: string,
    signals: string[],
    forceComplex = false,
    adjustment: Adjustment = {},
  ) {
    const plan = workflow(intent, signals, forceComplex, policy.mode, adjustment);
    try {
      const workers = plan.stages.map((role) => workersFor(role, plan.complex));
      const skipped = settings.skippedFor(workers.flat().map(({ role }) => role));
      return {
        ...policy,
        ...plan,
        stages: workers.map((group, index) =>
          group.length === 1 ? group[0]! : { role: plan.stages[index]!, parallel: group },
        ),
        ...(skipped.length && { skipped }),
      };
    } catch (error) {
      const commanderCanDo = error instanceof NoToolForRole && error.commanderCanDo;
      if (intent === 'auto' || !commanderCanDo) throw error;
      return { ...policy, ...plan, stages: [], executor: 'commander', reason: error.message };
    }
  }
  return { workersFor, route };
}
