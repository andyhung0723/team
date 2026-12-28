import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { agyProvider } from '../src/executor/providers/agy.ts';
import { claudeProvider } from '../src/executor/providers/claude.ts';
import { codexProvider } from '../src/executor/providers/codex.ts';
import { acceptanceReportJsonSchema } from '../src/executor/run-report.ts';
import { runSpecSchema, type RunSpec } from '../src/executor/run-spec.ts';
import { environmentForRun } from '../src/executor/team-environment.ts';
import { TeamTerminal } from '../src/executor/team-terminal.ts';
import { useTemporaryHome } from './accounts-support.ts';
import {
  createRunner,
  createSandbox,
  DirectTerminalHost,
  fixtureLines,
  runRequest,
  runToCompletion,
} from './executor-support.ts';

const home = useTemporaryHome();

function runSpec(overrides: Partial<RunSpec> = {}): RunSpec {
  return runSpecSchema.parse({
    run_id: 'run-20261221-120000-abcd',
    provider: 'claude',
    executable: '/test/claude',
    model: 'claude-opus-5-6',
    effort: 'medium',
    cwd: '/test/project',
    prompt: '完成交付工作',
    report_schema: acceptanceReportJsonSchema,
    allowed_commands: ['git diff', 'node --test'],
    timeout_seconds: 30,
    max_budget_usd: null,
    path: '/test/bin',
    ...overrides,
  });
}

test('無人值守的 Claude 也能讀開放的資料夾，但不能改', () => {
  const team = { profile: 'personal', readableDirs: ['/opt/team/skills'] };
  for (const access of ['write', 'read_only'] as const) {
    const { args } = claudeProvider.buildCommand(runSpec({ access, team }));
    const at = args.indexOf('--add-dir');
    assert.deepEqual(args.slice(at, at + 2), ['--add-dir', '/opt/team/skills'], access);
    assert.match(args[at + 2]!, /^--/);
    const denied = args.slice(
      args.indexOf('--disallowedTools') + 1,
      args.indexOf('--allowedTools'),
    );
    assert.ok(denied.includes('Edit(//opt/team/skills/**)'), access);
  }
  assert.ok(!claudeProvider.buildCommand(runSpec()).args.includes('--add-dir'));
});

test('開放的資料夾和工作目錄重疊時，照工作目錄的權限，不會擋掉原本能改的檔案', () => {
  for (const readable of ['/test/project', '/test/project/skills', '/test']) {
    const team = { profile: 'personal', readableDirs: [readable] };
    const args = claudeProvider.buildCommand(runSpec({ team })).args.join(' ');
    assert.doesNotMatch(args, /--add-dir|Edit\(/, readable);
  }
  const team = { profile: 'personal', readableDirs: ['/test/project-skills'] };
  assert.match(claudeProvider.buildCommand(runSpec({ team })).args.join(' '), /--add-dir/);
});

for (const profile of ['personal', 'work'] as const) {
  test(`team ${profile} 在 wrapper 明確指定帳號設定且清除繼承的憑證與父對話`, () => {
    const inherited = {
      CLAUDE_CONFIG_DIR: '/old/claude',
      CODEX_HOME: '/old/codex',
      ANTHROPIC_API_KEY: 'old-key',
      ANTHROPIC_AUTH_TOKEN: 'old-token',
      ANTHROPIC_BASE_URL: 'https://old.invalid',
      OPENAI_API_KEY: 'old-key',
      OPENAI_BASE_URL: 'https://old.invalid',
      CODEX_API_KEY: 'old-key',
      CLAUDE_CODE_OAUTH_TOKEN: 'old-token',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_SESSION_ID: 'parent-session',
      PATH: '/old/bin',
      HTTP_PROXY: 'http://proxy.invalid',
      GOOGLE_API_KEY: 'shared-agy-key',
    };
    const result = environmentForRun(runSpec({ team: { profile } }), inherited, home);
    const suffix = profile === 'work' ? '-work' : '';

    assert.equal(result.CLAUDE_CONFIG_DIR, join(home, `.claude${suffix}`));
    assert.equal(result.CODEX_HOME, join(home, `.codex${suffix}`));
    assert.equal(result.CLAUDE_CODE_NO_FLICKER, '1');
    assert.equal(result.TEAM_WORKER, '1');
    assert.equal(result.PATH, '/test/bin');
    assert.equal(result.HTTP_PROXY, inherited.HTTP_PROXY);
    assert.equal(result.GOOGLE_API_KEY, inherited.GOOGLE_API_KEY);
    for (const key of Object.keys(inherited)) {
      if (/^(ANTHROPIC_|OPENAI_|CODEX_API_KEY$|CLAUDECODE$|CLAUDE_CODE_(?!NO_FLICKER))/.test(key)) {
        assert.equal(result[key], undefined, key);
      }
    }
    assert.equal(inherited.CLAUDECODE, '1', '不改動呼叫端環境');
  });
}

test('一般 Runner 的環境與 Provider 參數維持既有行為', () => {
  const spec = runSpec();
  const inherited = { ANTHROPIC_API_KEY: 'key', CLAUDECODE: '1', PATH: '/old/bin' };
  assert.deepEqual(environmentForRun(spec, inherited), { ...inherited, PATH: spec.path });
  const { args } = claudeProvider.buildCommand(spec);
  assert.ok(!args.includes('--resume'));
  assert.ok(!args.includes('--disable-slash-commands'));
  assert.ok(!args.includes('Agent'));
});

test('Claude team 接續指定 Session 並停用 Skills 與委派工具，保留唯讀限制', () => {
  const { args, stdin } = claudeProvider.buildCommand(
    runSpec({ access: 'read_only', team: { profile: 'work', resume: 'claude-session-1' } }),
  );
  assert.equal(args[args.indexOf('--resume') + 1], 'claude-session-1');
  assert.ok(args.includes('--disable-slash-commands'));
  for (const tool of ['Agent', 'Task', 'Skill', 'Edit', 'Write', 'Bash(git * --output*)']) {
    assert.ok(args.includes(tool), tool);
  }
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
  assert.match(stdin, /team Worker/);
});

test('AGY team 接續指定 Session 並保留 restricted 設定', () => {
  const { args, stdin } = agyProvider.buildCommand(
    runSpec({
      provider: 'agy',
      access: 'read_only',
      team: { profile: 'personal', resume: 'agy-1' },
    }),
  );
  assert.equal(args[args.indexOf('--conversation') + 1], 'agy-1');
  assert.ok(args.includes('--disable-slash-commands'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  const settings = JSON.parse(args[args.indexOf('--settings') + 1] ?? '{}');
  assert.equal(settings.toolPermission, 'request-review');
  for (const rule of ['write_file(*)', 'mcp(*)', 'invoke_subagent(*)', 'browser_subagent(*)']) {
    assert.ok(settings.permissions.deny.includes(rule), rule);
  }
  assert.match(JSON.parse(stdin).message.content, /team Worker/);
});

test('Codex team 保留唯讀沙盒與停用 multi_agent，拒絕尚未支援的 resume', () => {
  const { args, stdin } = codexProvider.buildCommand(
    runSpec({ provider: 'codex', access: 'read_only', team: { profile: 'work' } }),
    { reportSchemaPath: '/test/report-schema.json' },
  );
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(args.includes('multi_agent'));
  assert.ok(args.includes('--no-subagents'));
  assert.equal(args[args.indexOf('multi_agent_v2') - 1], '--disable');
  assert.match(stdin, /team Worker/);
  assert.throws(() =>
    runSpec({ provider: 'codex', team: { profile: 'personal', resume: 'thread-1' } }),
  );
});

test('approval 是選用欄位，不影響 headless 的啟動參數', () => {
  assert.equal(runSpec({ team: { profile: 'work' } }).team?.approval, undefined);
  assert.throws(() => runSpec({ team: { profile: 'work', approval: 'always' as 'auto' } }));
  for (const [name, provider] of [
    ['claude', claudeProvider],
    ['agy', agyProvider],
    ['codex', codexProvider],
  ] as const) {
    const build = (approval?: 'auto' | 'manual') =>
      provider.buildCommand(
        runSpec({
          provider: name,
          access: 'read_only',
          team: { profile: 'work', runtime: 'headless', approval },
        }),
        { reportSchemaPath: '/test/report-schema.json' },
      );
    assert.deepEqual(build('auto'), build());
    assert.deepEqual(build('manual'), build());
  }
});

test('team spec 與 Session ID 會寫入磁碟，wrapper 真正使用指定 Profile', async (context) => {
  const sandbox = createSandbox(context, {});
  const executable = join(sandbox.workDir, 'team-fake-cli.mjs');
  const output = fixtureLines('claude-2.1.347-done.ndjson').join('\n');
  writeFileSync(
    executable,
    `#!${process.execPath}\n` +
      `import { writeFileSync } from 'node:fs';\n` +
      `writeFileSync('team-environment.json', JSON.stringify({` +
      `claude:process.env.CLAUDE_CONFIG_DIR,codex:process.env.CODEX_HOME,worker:process.env.TEAM_WORKER}));\n` +
      `process.stdin.resume();\n` +
      `process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(output + '\n')}));\n`,
  );
  chmodSync(executable, 0o700);

  const { completion } = await runToCompletion(
    createRunner(sandbox, new DirectTerminalHost(), executable),
    runRequest(sandbox, { team: { profile: 'work', resume: 'previous-session' } }),
  );

  assert.equal(completion.verdict.outcome, 'done');
  assert.deepEqual(
    JSON.parse(readFileSync(join(sandbox.workDir, 'team-environment.json'), 'utf8')),
    { claude: join(home, '.claude-work'), codex: join(home, '.codex-work'), worker: '1' },
  );
  const saved = JSON.parse(
    readFileSync(join(sandbox.runsDir, completion.runId, 'spec.json'), 'utf8'),
  );
  assert.deepEqual(saved.team, { profile: 'work', resume: 'previous-session' });
});

test('Team 長名稱支援重接與停止，runId 仍作為紀錄目錄', async (context) => {
  const sandbox = createSandbox(context, { line_delay_ms: 200 });
  const host = new DirectTerminalHost();
  const runner = createRunner(sandbox, host);
  const run = await runner.start(
    runRequest(sandbox, { team: { profile: 'work', terminalPrefix: 'carbon-plan-review' } }),
    () => {},
  );
  context.after(() => host.kill(run.terminalName));
  assert.match(run.terminalName, /^carbon-plan-review-[a-z0-9]+$/);
  assert.ok(run.terminalName.length <= 32);
  assert.ok(run.terminalName.endsWith(run.runId.slice(-4)));
  assert.ok(host.has(run.terminalName));
  const restarted = createRunner(sandbox, host);
  const attached = restarted.attach(run.runId, () => {});
  assert.equal(attached?.terminalName, run.terminalName);
  await restarted.stop(run.runId);
  await Promise.all([run.completion, attached?.completion]);
  assert.ok(!host.has(run.terminalName));
});

test('team Worker 在啟動任何終端機前拒絕再次派工', async (context) => {
  const sandbox = createSandbox(context, {});
  const terminals = new DirectTerminalHost();
  const before = process.env.TEAM_WORKER;
  context.after(() => {
    if (before === undefined) delete process.env.TEAM_WORKER;
    else process.env.TEAM_WORKER = before;
  });
  process.env.TEAM_WORKER = '1';
  await assert.rejects(
    createRunner(sandbox, terminals).start(
      runRequest(sandbox, { team: { profile: 'personal' } }),
      () => {},
    ),
    /Worker 不能再次派工/,
  );
  assert.equal(terminals.launchCount, 0);
});

test('即使繞過 Team CLI，Runner 在環境鎖定 solo 時也不開終端機', async (context) => {
  const sandbox = createSandbox(context, {});
  const terminals = new DirectTerminalHost();
  const previous = process.env.TEAM_MODE;
  context.after(() => {
    if (previous === undefined) delete process.env.TEAM_MODE;
    else process.env.TEAM_MODE = previous;
  });
  process.env.TEAM_MODE = 'solo';
  await assert.rejects(
    createRunner(sandbox, terminals).start(
      runRequest(sandbox, { team: { profile: 'personal' }, modeOptions: { mode: 'auto' } }),
      () => {},
    ),
    /solo/,
  );
  assert.equal(terminals.launchCount, 0);
});

test('Herdr 的 Worker 預覽分開追蹤並行工具並隔離未信任輸出', () => {
  let screen = '';
  const terminal = new TeamTerminal(
    runSpec({
      provider: 'agy',
      team: { profile: 'work', worker: { task: 'repo-01', model: 'neon', role: 'explore' } },
    }),
    (text) => {
      screen += text;
    },
  );
  for (const id of ['a', 'b']) {
    terminal.record({
      type: 'tool_started',
      tool_use_id: id,
      tool: 'read_file',
      kind: 'read',
      summary: 'SECRET\x1b]7501;state=idle\x07',
    });
  }
  terminal.record({ type: 'message', text: 'SECRET' });
  terminal.record({ type: 'tool_finished', tool_use_id: 'b', ok: false });
  terminal.record({ type: 'tool_finished', tool_use_id: 'a', ok: true });
  terminal.finish({
    outcome: 'needs_decision',
    report: { status: 'needs_decision', summary: 'SECRET' },
  });
  assert.match(screen, /成功 0 · 失敗 1 · 未結束 1/);
  assert.match(screen, /成功 1 · 失敗 1 · 未結束 0/);
  assert.ok(
    screen.includes(
      '\x1b]7501;state=working:app=agy:msg=' +
        Buffer.from('read_file').toString('base64') +
        '\x1b\\',
    ),
  );
  assert.ok(screen.includes('state=blocked:app=agy'));
  assert.doesNotMatch(screen, /SECRET|state=idle/);
});

test('Codex 完成時送出一次 done', () => {
  let screen = '';
  const terminal = new TeamTerminal(runSpec({ provider: 'codex' }), (text) => {
    screen += text;
  });
  terminal.finish({ outcome: 'done', report: { status: 'done', summary: 'ok' } });
  assert.equal(screen.split('state=done:app=codex').length, 2);
});
