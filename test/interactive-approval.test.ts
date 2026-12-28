import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ASK_RULES } from '../src/executor/ask-rules.ts';
import { interactiveCommand, readTurn } from '../src/executor/interactive-claude.ts';
import { RunDirectory } from '../src/executor/run-directory.ts';
import { acceptanceReportJsonSchema } from '../src/executor/run-report.ts';
import {
  runSpecSchema,
  type Access,
  type Approval,
  type ProviderName,
} from '../src/executor/run-spec.ts';
import { useTemporaryHome } from './accounts-support.ts';

useTemporaryHome();

const EXECUTABLE = '/test/cli';
const RESUMED = '00000000-0000-4000-8000-00000000000c';
const HOOK_EVENTS = [
  'UserPromptSubmit',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
  'StopFailure',
  'SessionEnd',
];

function launch(
  context: TestContext,
  provider: ProviderName,
  access: Access,
  approval?: Approval,
  resume?: string,
  prompt = '完成交付工作',
) {
  const root = mkdtempSync(join(tmpdir(), 'team-approval-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = new RunDirectory(join(root, 'run'));
  mkdirSync(dir.path);
  const spec = runSpecSchema.parse({
    run_id: 'run-20261221-120000-abcd',
    provider,
    executable: EXECUTABLE,
    model: 'test-model',
    effort: 'medium',
    cwd: root,
    access,
    prompt,
    report_schema: acceptanceReportJsonSchema,
    allowed_commands: ['git diff'],
    timeout_seconds: 30,
    max_budget_usd: null,
    path: '/test/bin',
    team: {
      profile: 'work',
      runtime: 'interactive',
      approval,
      resume,
      worker: { task: 'demo', model: 'test', role: 'implement' },
    },
  });
  dir.writeSpec(spec);
  const stored = JSON.parse(readFileSync(join(dir.path, 'spec.json'), 'utf8'));
  if (approval === undefined) assert.ok(!('approval' in stored.team));
  const argv = interactiveCommand(dir.readSpec(), dir);
  const args = argv.slice(argv.indexOf(EXECUTABLE) + 1);
  assert.doesNotMatch(args.join(' '), /bypassPermissions|--dangerously|danger-full-access|--yolo/);
  const turn = readTurn(dir);
  const read = (name: string) => readFileSync(join(dir.path, name), 'utf8');
  return {
    args,
    turn,
    marker: 'Team implement ' + turn.token,
    path: (name: string) => join(dir.path, name),
    brief: () => read('brief.md'),
    settings: () => JSON.parse(read('interactive-settings.json')),
  };
}

function valueAfter(args: string[], flag: string) {
  return args[args.indexOf(flag) + 1];
}

test('沒有 approval 的 Claude spec，啟動參數與 settings 和加入前相同', (context) => {
  const { args, turn, marker, path, settings } = launch(context, 'claude', 'write');
  assert.deepEqual(args, [
    '--restricted',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--tools',
    'Read,Glob,Grep,Edit,Write,Bash',
    '--permission-mode',
    'default',
    '--settings',
    path('interactive-settings.json'),
    '--model',
    'test-model',
    '--effort',
    'medium',
    '--session-id',
    turn.session,
    marker,
  ]);
  assert.deepEqual(Object.keys(settings()), ['hooks']);
});

test('沒有 approval 的 Codex spec，啟動參數與簡報和加入前相同', (context) => {
  const { args, marker, path, brief } = launch(context, 'codex', 'write');
  assert.deepEqual(args, [
    '--model',
    'test-model',
    '-c',
    'model_reasoning_effort="medium"',
    '-c',
    'agents.enabled=false',
    '--disable',
    'multi_agent_v2',
    '--ask-for-approval',
    'on-request',
    '--sandbox',
    'workspace-write',
    `${marker}\n請先讀取 ${JSON.stringify(path('brief.md'))} 的 Team 簡報並完成此階段，最後只回報要求的 JSON。不得再派工。`,
  ]);
  assert.doesNotMatch(brief(), /使用者授權的上限|沒有授權/);
});

for (const [approval, mode] of [
  ['auto', 'auto'],
  ['manual', 'default'],
] as const)
  for (const resume of [undefined, RESUMED])
    test(`可寫 Claude approval ${approval}${resume ? ' 續接' : ''} 帶入核准模式與 ask 規則`, (context) => {
      const { args, settings, path } = launch(context, 'claude', 'write', approval, resume);
      assert.equal(valueAfter(args, '--permission-mode'), mode);
      assert.equal(args.includes('--resume'), resume !== undefined);
      if (resume) assert.equal(valueAfter(args, '--resume'), resume);
      assert.deepEqual(settings().permissions, { ask: ASK_RULES });
      const command = [
        process.execPath,
        fileURLToPath(new URL('../src/executor/interactive-hook.ts', import.meta.url)),
        path('.'),
      ]
        .map((value) => "'" + value.replaceAll("'", "'\\''") + "'")
        .join(' ');
      const expectedHooks = Object.fromEntries(
        HOOK_EVENTS.map((event) => [
          event,
          [{ hooks: [{ type: 'command', command, timeout: 10 }] }],
        ]),
      );
      assert.deepEqual(settings().hooks, expectedHooks);
    });

test('唯讀 Claude 不受 approval 影響', (context) => {
  const { args, settings } = launch(context, 'claude', 'read_only', 'auto');
  assert.equal(valueAfter(args, '--permission-mode'), 'default');
  assert.deepEqual(Object.keys(settings()), ['hooks']);
});

// 獨立列出必要條款，不拿正式程式的輸出當預期值，條款被刪掉才測得出來。
const SHARED_CLAUSES = [
  '以下是使用者授權的上限，不是額外授權。',
  '只能做角色與本輪簡報允許、而且這次工作必要的事',
  '其他動作都沒有授權',
  '在上述範圍以外新增、修改或刪除檔案',
  '直接修改工作目錄的 .git',
  '修改簡報沒有明確要求的 CLI 設定與 hook',
  'git commit',
  'git push',
  '建立或合併 PR',
  '在 PR 或 issue 留言',
  '發佈套件或映像',
  '部署',
  '讀取或變更雲端資源與機密',
  '連線到不是本機的資料庫',
  '簡報沒有明確要求的外部網路連線',
  'git reset --hard',
  '不要為這些動作要求提高權限',
  '審核時不得代為同意',
  '回報 needs_decision',
];
const WRITE_CLAUSES = [
  '簡報限定檔案時以簡報為準',
  '在工作目錄與系統暫存目錄內新增、修改或刪除檔案',
];
const READ_ONLY_CLAUSES = [
  '這是唯讀角色。',
  '角色與簡報允許執行測試',
  '由使用者核准',
  '提高權限後的指令同樣不得改動工作目錄',
];
for (const [access, reviewers, clauses, otherClauses] of [
  ['write', { auto: 'auto_review', manual: 'user' }, WRITE_CLAUSES, READ_ONLY_CLAUSES],
  ['read_only', { auto: 'user', manual: 'user' }, READ_ONLY_CLAUSES, WRITE_CLAUSES],
] as const)
  for (const approval of ['auto', 'manual'] as const)
    test(`Codex ${access} approval ${approval} 指定審核者並寫明授權範圍`, (context) => {
      const reviewer = reviewers[approval];
      const { args, marker, path, brief } = launch(context, 'codex', access, approval);
      const index = args.indexOf(`approvals_reviewer="${reviewer}"`);
      assert.equal(args[index - 1], '-c');
      assert.equal(args[index + 1], '--ask-for-approval');
      assert.equal(valueAfter(args, '--ask-for-approval'), 'on-request');
      assert.equal(
        valueAfter(args, '--sandbox'),
        access === 'write' ? 'workspace-write' : 'read-only',
      );
      const prompt = args.at(-1)!;
      assert.ok(prompt.startsWith(marker + '\n'));
      // 說明是啟動訊息的最後一行，簡報裡要有完全相同的一行。
      const note = prompt.split('\n').at(-1)!;
      for (const clause of [...SHARED_CLAUSES, ...clauses])
        assert.ok(note.includes(clause), clause);
      for (const clause of otherClauses) assert.ok(!note.includes(clause), clause);
      assert.equal(prompt.split('"')[1], path('brief.md'));
      const lines = brief().split('\n');
      assert.ok(lines.includes(note));
      assert.match(
        lines[lines.indexOf(note) - 1]!,
        access === 'write' ? /只改授權範圍/ : /唯讀，禁止改檔/,
      );
      assert.deepEqual(JSON.parse(lines.at(-1)!), acceptanceReportJsonSchema);
    });

test('可寫 Codex 的簡報限定檔案時，保留限制並寫明以簡報為準', (context) => {
  const limit = '只能修改 test/example.ts，其他檔案都不要動。';
  const { args, brief } = launch(context, 'codex', 'write', 'auto', undefined, limit);
  assert.ok(brief().split('\n').includes(limit));
  for (const text of [brief(), args.at(-1)!]) assert.match(text, /簡報限定檔案時以簡報為準/);
});

test('AGY 的啟動參數與簡報不受 approval 影響', (context) => {
  // 識別碼與暫存目錄每次不同，換成固定值再比。
  const normalize = ({ args, turn, path }: ReturnType<typeof launch>) =>
    args.map((arg) => arg.replaceAll(turn.token, 'TOKEN').replaceAll(path('..'), 'ROOT'));
  const before = launch(context, 'agy', 'read_only');
  const after = launch(context, 'agy', 'read_only', 'auto');
  assert.deepEqual(normalize(after), normalize(before));
  assert.equal(after.brief(), before.brief());
});

/** 依官方文件的語意簡化：* 比對任意文字，整串比對。不代表 Claude Code 的實際實作。 */
const patterns = ASK_RULES.map((rule) => {
  const body = rule.slice('Bash('.length, -1);
  return new RegExp(
    '^' + body.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*') + '$',
    's',
  );
});
const asks = (command: string) => patterns.some((pattern) => pattern.test(command));

test('ask 規則格式正確且沒有重複', () => {
  for (const rule of ASK_RULES) assert.match(rule, /^Bash\([^()]*[^ :]\*\)$/);
  assert.equal(new Set(ASK_RULES).size, ASK_RULES.length);
});

test('影響遠端或不可逆的指令會問', () => {
  for (const command of [
    'git push',
    'git -C a push',
    'git --no-pager push',
    'git clean',
    'git clean -fdx',
    'git reset --hard',
    'git -C x reset --hard HEAD~1',
    'git restore .',
    'git -C a restore src/x.ts',
    'git checkout -- .',
    'git checkout HEAD -- src/x.ts',
    'git checkout .',
    'git checkout -f main',
    'git checkout --force main',
    'git -C a checkout -- .',
    'git switch --discard-changes main',
    'git switch -f main',
    'git -C a switch --force main',
    'git stash drop',
    'git stash clear',
    'git -C a stash clear',
    'git worktree remove --force ../a',
    'git -C a worktree remove ../x',
    'git branch -D old',
    'git branch -d old',
    'git branch --delete --force old',
    'git -C . branch -D old',
    'git tag -d v1',
    'git tag --delete v1',
    'git -C . tag -d v1',
    'gh pr merge 1',
    'gh pr merge 1 -R example/project',
    'gh -R example/project pr merge 42',
    'gh --repo example/project pr create',
    'gh pr -R example/project merge 42',
    'gh -R example/project release create v1',
    'gh workflow -R example/project run ci.yml',
    'gh api -X POST x',
    'gh api x --field a=b',
    'gh api x --raw-field a=b',
    'gh api --method DELETE x',
    'gh api x --input f.json',
    'gh -R example/project api -X POST repos/{owner}/{repo}/pulls',
    'npm publish',
    'npm unpublish a',
    'pnpm -r publish',
    'yarn workspace a npm publish',
    'docker compose push',
    'docker buildx build --push .',
    'npm run deploy',
    'npm run web:deploy',
    'npm run-script deploy:prod',
    'npm --prefix a run deploy',
    'pnpm web:deploy',
    'pnpm deploy',
    'pnpm --filter web run deploy',
    'yarn web:deploy',
    'yarn deploy',
    'npx wrangler@latest deploy',
    'npx -y firebase-tools deploy',
    'pnpm dlx vercel --prod',
    'pnpm exec wrangler deploy',
    'terraform -chdir=x apply',
    'gcloud compute instances delete a',
    'gcloud run deploy a',
    'gsutil rm gs://a',
    'bq rm -t dataset.table',
    'aws s3 rm s3://a',
    'kubectl delete pod a',
    'psql',
    'npm run --workspace web deploy',
    'npm run -w web deploy:prod',
    'npm run --workspaces deploy',
    'npm --prefix a run web:deploy',
    'pnpm run -r deploy:prod',
    'pnpm -r deploy',
    'pnpm --filter web deploy',
    'yarn workspace web run deploy',
    'yarn workspace web deploy:prod',
    'yarn workspaces foreach run deploy',
    'bun run deploy',
    'bun run --cwd web deploy',
    'npm --registry=https://example.org unpublish foo@1.0.0',
    'bun publish',
    'docker --context remote push foo',
    'docker --context remote compose push',
    'npx --no-install wrangler deploy',
    'npx --package wrangler wrangler deploy',
    'npm exec vercel -- --prod',
    'npm exec -- wrangler deploy',
    'pnpm --filter web exec wrangler deploy',
    'yarn workspace web wrangler deploy',
    'npm --workspace web exec -- vercel --prod',
    'pnpm dlx --package=wrangler wrangler deploy',
    'yarn dlx -p firebase-tools firebase deploy',
    'npm x wrangler deploy',
    'bun x vercel',
    'pnpm recursive publish',
    'pnpm recursive run deploy',
    'pnpm recursive exec wrangler deploy',
    'helm push chart-1.0.0.tgz oci://registry.example.org/charts',
  ])
    assert.ok(asks(command), command);
});

test('日常開發指令不會被 ask 規則打斷', () => {
  for (const command of [
    'git status',
    'git pull',
    'git stash',
    'git stash push',
    'git stash pop',
    'git grep push',
    'git grep restore src/',
    'git log --grep "git push"',
    'git diff -- push.ts',
    'git diff -- checkout.ts',
    'git commit -m "fix push"',
    'git commit -m "clean up"',
    'git commit -m "restore checkout -f"',
    'git checkout main',
    'git checkout -b feature',
    'git checkout push-branch',
    'git checkout -b fix/-force',
    'git switch main',
    'git switch -c feature',
    'git reset --soft HEAD~1',
    'git reset HEAD a.ts',
    'git worktree list',
    'git branch',
    'git branch --show-current',
    'git branch -a',
    'git branch feature/my-dev',
    'git tag',
    'git tag -l',
    'git tag v1-draft',
    'git -C a status',
    'git -C a checkout main',
    'git --no-pager log -3',
    'gh pr view 1',
    'gh -R example/project pr view 42',
    'gh pr list',
    'gh pr -R example/project view 1',
    'gh run list',
    'gh api repos/o/r/pulls',
    'gh api repos/foo-front/x',
    'gh -R example/project api repos/{owner}/{repo}/pulls',
    'npm install',
    'npm test -- deployment',
    'npm run test -- deployment',
    'npm run lint -- src/deploy.ts',
    'npm run build',
    'pnpm test test/deploy.test.ts',
    'pnpm run test test/deploy.test.ts',
    'pnpm test test/publish.test.ts',
    'yarn test deploy',
    'npx prettier --check vercel.json',
    'npx --no-install prettier --check .',
    'npx eslint src/deploy.ts',
    'npx vitest run deploy.test.ts',
    'docker build -t push-service .',
    'docker ps',
    'terraform plan',
    'helm template x',
    'node --test',
    'pnpm install --frozen-lockfile',
    'npm run -w web build',
    'pnpm --filter web test',
    'pnpm -r build',
    'yarn workspace web test',
    'bun test deploy.test.ts',
    'bun run build',
    'docker --context remote ps',
    'docker compose up -d',
    'npm exec -- eslint src/deploy.ts',
    'npm --prefix web test',
    'pnpm recursive run build',
    'pnpm recursive test',
    'helm list',
  ])
    assert.ok(!asks(command), command);
});

test('已知限制：換個寫法就不符合 ask 規則，只能靠 auto mode 的分類器', () => {
  for (const command of [
    '/usr/bin/git push',
    'bash -c "git push"',
    'env A=1 git push',
    'make deploy',
    'npm run web-deploy',
    'git checkout src/x.ts',
    'gh pr comment 1 -b x',
    'rm -rf src',
  ])
    assert.ok(!asks(command), command);
});

test('已知限制：萬用字元分不出腳本名稱、參數與選項的值，所以會多問', () => {
  for (const command of [
    'npm run test -- --grep=web:deploy',
    'pnpm --filter deploy-service build',
    'npm run -w deploy-service test',
  ])
    assert.ok(asks(command), command);
});
