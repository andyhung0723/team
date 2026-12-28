import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { writeAccounts } from './accounts-support.ts';

const hookFile = fileURLToPath(new URL('../skills/team/scripts/claude-hook.ts', import.meta.url));
const cli = fileURLToPath(new URL('../skills/team/scripts/team.ts', import.meta.url));

function setup(context: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'team-hook-'));
  writeAccounts(home);
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude-work'), PATH: '' };
  const session = 'test-session-1';
  function invoke(
    event: string,
    fields: Record<string, unknown> = {},
    options: NodeJS.ProcessEnv = {},
  ) {
    const result = spawnSync(process.execPath, [hookFile], {
      cwd: home,
      env: { ...env, ...options },
      encoding: 'utf8',
      input: JSON.stringify({ session_id: session, cwd: home, hook_event_name: event, ...fields }),
    });
    assert.equal(result.status, 0, result.stderr);
    if (!result.stdout) return;
    return JSON.parse(result.stdout);
  }
  function command(...args: string[]) {
    return spawnSync(process.execPath, [cli, ...args, '--session', session], {
      cwd: home,
      env,
      encoding: 'utf8',
      input: 'test',
    });
  }
  function submit(prompt: string, options?: NodeJS.ProcessEnv) {
    return invoke('UserPromptSubmit', { prompt }, options)?.hookSpecificOutput?.additionalContext;
  }
  function write(path: string, content: string) {
    const file = join(home, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const last = () => JSON.parse(command('last-route').stdout);
  return { invoke, command, submit, last, write };
}

test('自然語言直接觸發 explore，與 CLI 共用路由，遺漏派工只提醒一次', (context) => {
  const { submit, last, invoke, command } = setup(context);
  const output = submit('理解一下這個專案');
  assert.match(output, /--session test-session-1/);
  const decision = last();
  assert.equal(decision.profile, 'work');
  assert.equal(decision.intent, 'explore');
  assert.equal(decision.stages[0].alias, 'neon');
  assert.deepEqual(decision.stages, JSON.parse(command('route', 'explore').stdout).stages);
  assert.equal(invoke('Stop', { stop_hook_active: false }).decision, 'block');
  assert.equal(invoke('Stop'), undefined);
  submit('先理解一下這個專案，跨模組分析');
  assert.equal(last().stages[0].parallel.length, 2);
  assert.equal(invoke('Stop', { stop_hook_active: true }), undefined);
});

test('背景任務通知保留原路由、漏派提醒和單次 solo，下一則使用者要求照常分類', (context) => {
  const { submit, last, invoke, command } = setup(context);
  const notification = `
<task-notification>
<task-id>b01zyfvwt</task-id>
<output-file>/private/tmp/example-research-discuss/tasks/b01zyfvwt.output</output-file>
<status>completed</status>
</task-notification>
`;
  for (const prefix of ['', '/team solo ']) {
    submit(prefix + '理解一下這個專案');
    const before = last();
    assert.equal(submit(notification), undefined);
    assert.deepEqual(last(), before);
    if (prefix) assert.match(command('explore', '--task', 'blocked').stderr, /solo/);
    else assert.equal(invoke('Stop').decision, 'block');
  }
  submit('幫我排查這段通知' + notification);
  assert.equal(last().intent, 'debug');
  assert.equal(last().mode, 'auto');
});

test('solo 阻擋直接派工，下一個提示解除單次覆寫，環境鎖不可被 /team auto 解除', (context) => {
  const { submit, last, invoke, command } = setup(context);
  submit('/team solo 先理解一下這個專案');
  assert.equal(last().mode, 'solo');
  assert.equal(invoke('Stop'), undefined);
  assert.match(command('explore', '--task', 'blocked').stderr, /solo/);
  submit('理解一下這個專案');
  assert.equal(last().executor, 'team');
  submit('/team solo');
  submit('幫我找一下 API');
  assert.equal(last().source, 'session');
  assert.equal(last().mode, 'solo');
  submit('/team auto', { TEAM_MODE: 'solo' });
  assert.equal(last().mode, 'solo');
  submit('幫我查一下為什麼出錯');
  assert.equal(last().intent, 'debug');
  assert.equal(last().mode, 'auto');
});

test('Worker 跳過路由、主對話禁用原生委派，普通工具不受影響', (context) => {
  const { invoke, submit } = setup(context);
  assert.equal(submit('理解一下這個專案', { TEAM_WORKER: '1' }), undefined);
  for (const tool_name of ['Agent', 'Task']) {
    assert.equal(invoke('PreToolUse', { tool_name }).hookSpecificOutput.permissionDecision, 'deny');
  }
  assert.equal(invoke('PreToolUse', { tool_name: 'Bash' }), undefined);
});

test('不記錄原始輸入、一般對話不派工、明確指定的角色能被辨識', (context) => {
  const { submit, last } = setup(context);
  const prompt = '今天天氣如何 SECRET-CONTENT';
  assert.ok(!submit(prompt).includes('SECRET-CONTENT'));
  assert.ok(!JSON.stringify(last()).includes('SECRET-CONTENT'));
  assert.deepEqual(last().stages, []);
  submit('/team research A 與 B 的差異');
  assert.equal(last().intent, 'research');
  submit('/team last-route');
  assert.equal(last().intent, 'research');
});

test('用英文說明症狀，hook 也會走除錯', (context) => {
  const { submit, last } = setup(context);
  submit("This doesn't respond, find out why");
  assert.equal(last().intent, 'debug');
  assert.deepEqual(
    last().stages.map(({ role }: { role: string }) => role),
    ['debug'],
  );
});

test('開發提示照階段說明走，要從頭跑到尾才用 begin，唯讀調查仍要派出去', (context) => {
  const { submit } = setup(context);
  const development = submit('實作匯出 CSV，跨模組');
  assert.match(development, /stages\/README\.md/);
  assert.match(development, /規劃和實作自己做/);
  assert.match(development, /從頭跑到尾時才用 begin/);
  assert.doesNotMatch(development, /先用 begin|不能以自行讀檔取代 Team/);
  assert.match(submit('理解一下這個專案'), /不能以自行讀檔取代 Team/);
});

test('小改路由為 light，預覽不觸發 Stop', (context) => {
  const { submit, command, invoke, last } = setup(context);
  submit('小改頁籤');
  assert.equal(last().tier, 'light');
  assert.equal(command('begin', '--task', 'live', '--signal', 'light').status, 0);
  const preview = command('implement', '--task', 'live', '--dry-run');
  assert.equal(preview.status, 0);
  assert.equal(invoke('Stop', {}), undefined);
});

test('設定檔壞掉時訊息照樣送得出去，這一輪不派工，也不把檔案內容帶進對話', (context) => {
  const settings = '.local/share/claude-team/work/';
  for (const [file, content] of [
    [settings + 'config.json', '{"explore":{"model":"gone","effort":"high"}}'],
    [settings + 'config.json', '{"explore": SECRET-CONTENT'],
    [settings + 'tools.json', 'SECRET-CONTENT'],
    [settings + 'models.json', 'SECRET-CONTENT'],
    [settings + 'skills.json', 'SECRET-CONTENT'],
    [settings + 'mode.json', 'SECRET-CONTENT'],
    [settings + 'runtime.json', 'SECRET-CONTENT'],
    ['.team/config.json', '{"approval":"auto"}'],
    ['.team/config.json', '{"roles": SECRET-CONTENT'],
    ['.config/claude-team/accounts.json', 'SECRET-CONTENT'],
  ] as const) {
    const { submit, invoke, write } = setup(context);
    write(file, content);
    const output = submit('理解一下這個專案');
    assert.match(output, /設定/, file);
    assert.match(output, /不派工/, file);
    assert.match(output, /config/, file);
    assert.doesNotMatch(output, /SECRET-CONTENT/, file);
    assert.doesNotMatch(output, /不能以自行讀檔取代 Team/, file);
    assert.equal(invoke('Stop'), undefined, '不會卡在結束');
    assert.equal(
      invoke('PreToolUse', { tool_name: 'Agent' }).hookSpecificOutput.permissionDecision,
      'deny',
    );
  }
});

test('路由照專案檔和你有的工具挑模型，略過的設定會說', (context) => {
  const { submit, last, write, command } = setup(context);
  write('.team/config.json', '{"roles":{"explore":{"model":"carbon","effort":"high"}}}');
  submit('理解一下這個專案');
  assert.equal(last().stages[0].alias, 'carbon');
  assert.equal(command('config', 'tools', 'claude').status, 0);
  assert.match(submit('理解一下這個專案'), /略過|skipped/);
  assert.equal(last().stages[0].alias, 'sonnet');
});
