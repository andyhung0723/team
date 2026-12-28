import { classify } from './complexity.ts';
import { isInvestigation } from './intent.ts';
import { roleOf, type Role } from './config.ts';
import { stepsFor, stopsForApproval, type Adjustment, type Level } from './flow.ts';
import type { TeamMode } from '../../../src/executor/team-mode.ts';

/** tier 決定走哪幾步，complex 決定用多強的模型。方向不確定的工作只多一步審查規劃，模型照樣用強的。 */
export function workflow(
  intent: string,
  signals: string[],
  forceComplex: boolean,
  mode: TeamMode = 'auto',
  adjustment: Adjustment = {},
) {
  const { flags, security, complex: strong, trivial } = classify(signals, forceComplex);
  const crossModule = flags.has('cross-module');
  const complex = strong || (intent !== 'auto' && crossModule);
  if (intent !== 'auto') roleOf(intent);
  if (mode === 'solo' || (trivial && (intent === 'auto' || isInvestigation(intent)))) {
    return { tier: 'solo', complex, stages: [] as Role[], executor: 'commander' };
  }
  if (intent === 'auto') {
    const small = flags.has('light') && !strong && !crossModule;
    const tier: Level = security ? 'complex' : small ? 'light' : 'standard';
    const facts = new Set<string>(forceComplex ? [...flags, 'complex'] : flags);
    const stages = stepsFor(tier, facts, adjustment);
    const approval = stopsForApproval(tier, stages);
    return { tier, complex, stages, approval, executor: 'team' };
  }
  const stages = [roleOf(intent)];
  if (intent === 'plan' && complex) stages.push('plan-review');
  if (intent === 'review' && security) stages.push('security');
  return { tier: complex ? 'complex' : 'standard', complex, stages, executor: 'team' };
}
