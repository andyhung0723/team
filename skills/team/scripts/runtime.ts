import { z } from 'zod';
import { layeredSetting, type Paths } from './layered-setting.ts';

const runtime = z.enum(['headless', 'interactive', 'auto']);
const setting = layeredSetting('runtime', runtime, 'auto');

export function configureRuntime(paths: Paths, value: string, project: boolean, dryRun: boolean) {
  const { effective, ...change } = setting.configure(paths, value, project, dryRun);
  return { ...change, effective: { runtime: effective.value, source: effective.source } };
}

export function runtimePolicy(paths: Paths, override?: string) {
  const { value, source } = setting.read(paths, override);
  return { runtime: value, source };
}

export function selectRuntime(
  requested: z.infer<typeof runtime>,
  worker: { role: string; provider: string; access: string },
) {
  if (requested === 'headless') return 'headless' as const;
  if (worker.provider === 'agy' && worker.access !== 'read_only') throw Error('AGY 僅支援唯讀角色');
  return 'interactive' as const;
}
