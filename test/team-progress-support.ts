import assert from 'node:assert/strict';
import { globSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createSandbox, valueAfter } from './team-cli-support.ts';

export const HEADLESS = ['--runtime', 'headless', '--model', 'sonnet', '--session', 'commander'];

export function setup(t: TestContext, native = false) {
  const sandbox = createSandbox(t, native);
  const records = join(sandbox.home, '.local/share/claude-team');
  function folder(name: string) {
    const path = join(dirname(sandbox.work), name);
    mkdirSync(path, { recursive: true });
    return realpathSync(path);
  }
  function ok(args: string[], input = '', environment = {}, cwd?: string) {
    const { status, stdout, stderr } = sandbox.call(args, input, environment, cwd);
    assert.equal(status, 0, stderr);
    return JSON.parse(stdout);
  }
  const team = {
    ...sandbox,
    records,
    folder,
    project: realpathSync(sandbox.work),
    ok,
    dispatch: (role: string, task: string, input: string, cwd?: string) =>
      ok([role, '--task', task, ...HEADLESS], input, {}, cwd),
    /** 最後一次退回，流程停下來等使用者決定。 */
    reject(task: string) {
      const args = ['review', '--task', task, ...HEADLESS];
      assert.equal(sandbox.call(args, 'reject-fixture').status, 2);
    },
    begin: (task: string, ...flags: string[]) =>
      ok(['begin', '--task', task, '--session', 'commander', ...flags]),
    list: (...args: string[]) => ok(['list', ...args]),
    /** 清單裡的一件任務。 */
    find(task: string, environment = {}) {
      const { tasks } = ok(['list'], '', environment);
      return tasks.find((entry: { task: string }) => entry.task === task);
    },
    show: (id: string, ...flags: string[]) => ok(['show', id, ...flags]),
    stateFile: (task: string) => globSync(join(records, '*/projects/*', task, 'state.json'))[0]!,
  };
  return team;
}
export type Team = ReturnType<typeof setup>;

export async function until(condition: () => boolean, message: string) {
  for (let tries = 0; tries < 200; tries += 1) {
    if (condition()) return;
    await delay(50);
  }
  assert.fail('等不到：' + message);
}

/** 派一個不會馬上做完的 Worker。 */
export async function dispatchSlowly(team: Team, task: string, role = 'review') {
  const launches = () => team.hcCalls().filter(([command]) => command === 'run');
  const [received, launched] = [team.received().length, launches().length];
  const dispatcher = team.start([role, '--task', task, ...HEADLESS], 'slow-fixture');
  await until(() => team.received().length > received, 'Worker 收到簡報');
  const launch = launches()[launched]!;
  return { dispatcher, terminal: valueAfter(launch, '--name')! };
}
