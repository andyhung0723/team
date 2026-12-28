import { approvalSchema, type Approval } from '../../../src/executor/run-spec.ts';
import { layeredSetting, type Paths } from './layered-setting.ts';

const setting = layeredSetting('approval', approvalSchema, 'auto');

export function configureApproval(paths: Paths, value: string, project: boolean, dryRun: boolean) {
  const { effective, ...change } = setting.configure(paths, value, project, dryRun);
  return { ...change, effective: { approval: effective.value, source: effective.source } };
}

export function approvalPolicy(
  paths: Paths,
  override?: string,
): { approval: Approval; source: string } {
  const { value, source } = setting.read(paths, override);
  return { approval: value, source };
}

/**
 * 互動模式的可寫 Claude 與可寫 Codex 依設定。唯讀的 Codex 固定由使用者核准，因為離開沙盒等於離開唯讀。
 * 其餘 Worker 不帶這兩個欄位。只有依設定的 Worker 才讀設定。
 */
export function selectApproval(
  policy: () => ReturnType<typeof approvalPolicy>,
  worker: { runtime: string; provider: string; access: string },
): { approval?: Approval; approvalSource?: string } {
  if (worker.runtime !== 'interactive' || !['claude', 'codex'].includes(worker.provider)) return {};
  if (worker.access !== 'write')
    return worker.provider === 'codex' ? { approval: 'manual', approvalSource: 'role' } : {};
  const { approval, source } = policy();
  return { approval, approvalSource: source };
}
