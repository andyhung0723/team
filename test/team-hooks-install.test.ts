import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));

test('print 依安裝位置產生 hook 設定，路徑有空白也能執行', (context) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'team-hooks-')));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'my tools', 'team');
  for (const folder of ['scripts', 'skills', 'src', 'package.json']) {
    cpSync(join(REPO, folder), join(repo, folder), { recursive: true });
  }
  symlinkSync(join(REPO, 'node_modules'), join(repo, 'node_modules'));

  const env = { HOME: home, PATH: process.env.PATH };
  const script = join(repo, 'scripts/team-hooks.sh');
  const { hooks } = JSON.parse(execFileSync('sh', [script, 'print'], { env, encoding: 'utf8' }));
  assert.deepEqual(Object.keys(hooks), ['UserPromptSubmit', 'Stop', 'PreToolUse']);
  const { command } = hooks.PreToolUse[0].hooks[0];
  assert.equal(command, 'node "$HOME/my tools/team/skills/team/scripts/claude-hook.ts"');

  const result = spawnSync('sh', ['-c', command], {
    env,
    encoding: 'utf8',
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'install-check',
      cwd: home,
      tool_name: 'Agent',
    }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'deny');
});
