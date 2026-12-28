import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { writeAccounts } from './accounts-support.ts';
import { CLI_PATH } from './team-cli-support.ts';

/** 每次呼叫都換 cwd 很常見，所以自己包一層，不用 createSandbox 固定的專案目錄。 */
export function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'team-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const project = join(root, 'project');
  for (const directory of [home, project]) mkdirSync(directory);
  writeAccounts(home);
  function run(args: string[], cwd = project) {
    const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env: { HOME: home, PATH: '' },
      input: '',
      encoding: 'utf8',
    });
    const { stdout } = result;
    // guide 印的是給人和模型讀的文字，其他指令都是 JSON。
    return { ...result, output: /^[{[]/.test(stdout) ? JSON.parse(stdout) : stdout };
  }
  function ok(args: string[], cwd?: string) {
    const { status, stderr, output } = run(args, cwd);
    assert.equal(status, 0, stderr);
    return output;
  }
  function fail(args: string[], message: RegExp, cwd?: string) {
    const { status, stderr } = run(args, cwd);
    assert.notEqual(status, 0, args.join(' '));
    assert.match(stderr, message);
    return stderr;
  }
  const profileFile = (name: string) => join(home, '.local/share/claude-team/personal', name);
  function write(file: string, content: unknown) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  const shared = (content: unknown, directory = project) =>
    write(join(directory, '.team/config.json'), content);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
      { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } },
    );
  return { home, project, run, ok, fail, profileFile, write, shared, git };
}
