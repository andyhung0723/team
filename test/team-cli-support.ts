import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeAccounts } from './accounts-support.ts';

export const CLI_PATH = fileURLToPath(new URL('../skills/team/scripts/team.ts', import.meta.url));
const WRAPPER_PATH = fileURLToPath(new URL('../src/executor/run-wrapper.ts', import.meta.url));
export const SESSION_ID = '00000000-0000-4000-8000-00000000000b';
export const SUMMARY = '已確認需求與驗收條件。';

interface ReceivedCall {
  args: string[];
  stdin: string;
  env: Record<string, string>;
}

export function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

export function createSandbox(context: TestContext, native = false) {
  const root = mkdtempSync(join(tmpdir(), 'team-cli-test-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const work = join(root, 'project');
  const bin = join(root, 'bin');
  for (const directory of [home, work, bin]) mkdirSync(directory, { recursive: true });
  writeAccounts(home);
  const receivedPath = join(root, 'received.ndjson');
  const hcPath = join(root, 'hc.ndjson');
  const releasePath = join(root, 'release');

  writeExecutable(
    join(bin, 'claude'),
    `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args.includes('--restricted')) {
  if (process.env.ANTHROPIC_API_KEY || process.env.TEAM_WORKER !== '1') throw Error('未隔離');
  const hooks=JSON.parse(readFileSync(args[args.indexOf('--settings')+1],'utf8')).hooks;
  const session_id=args[args.indexOf(args.includes('--resume')?'--resume':'--session-id')+1];
  function hook(hook_event_name,fields) {
    return execFileSync('/bin/sh',['-c',hooks[hook_event_name][0].hooks[0].command],{
      input:JSON.stringify({hook_event_name,session_id,...fields}),encoding:'utf8'
    });
  }
  const context=JSON.parse(hook('UserPromptSubmit',{prompt:args.at(-1)}));
  if(!context.hookSpecificOutput.additionalContext.includes('PRIVATE_BRIEF')) throw Error('未取得首輪簡報');
  if(context.hookSpecificOutput.additionalContext.includes('SIMULATE_AUTH_FAILURE')){
    hook('StopFailure',{error:'authentication_failed',error_details:'private-details',last_assistant_message:'private-output'});
    process.exit(0);
  }
  if(context.hookSpecificOutput.additionalContext.includes('SIMULATE_BAD_REPORT')){
    hook('Stop',{last_assistant_message:'not JSON'});
    process.exit(0);
  }
  const report={status:'done', summary:'ok',completed:[],files_changed:[],evidence:[],unfinished_and_risks:[],decision_needed:'無'};
  hook('Stop',{last_assistant_message:JSON.stringify(report)});
  process.exit(0);
}
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
appendFileSync(${JSON.stringify(receivedPath)}, JSON.stringify({
  args: process.argv.slice(2), stdin,
  env: {
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CODEX_HOME: process.env.CODEX_HOME,
    TEAM_WORKER: process.env.TEAM_WORKER,
  },
}) + '\\n');
if (process.env.TEST_FAIL_DEFINITION && stdin.includes('定義、宣告')) process.exit(2);
const giveUpAt = Date.now() + 15_000;
while (stdin.includes('slow-fixture') && Date.now() < giveUpAt && !existsSync(${JSON.stringify(releasePath)})) await new Promise((r) => setTimeout(r, 50));
const report = { status: 'done', summary: ${JSON.stringify(SUMMARY)} };
if (stdin.endsWith('reject-fixture')) Object.assign(report,{verdict:'request_changes',findings:[{severity:'must_fix',location:'a.ts',issue:'lost contrast'}]});
if (stdin.endsWith('pass-fixture')) Object.assign(report,{verdict:'pass',evidence:['unit tests passed']});
if (stdin.endsWith('evidence-fixture')) Object.assign(report,{evidence:['pnpm test：12 過']});
if (stdin.endsWith('plan-fixture')) Object.assign(report,{approach:'先做匯出',steps:[{title:'匯出',details:'a.ts'}],acceptance_criteria:['下載得到檔案']});
if (stdin.endsWith('long-plan')) Object.assign(report,{approach:'先做匯出',steps:Array.from({length:40},(_,i)=>({title:'第 '+(i+1)+' 步',files:['a.ts'],details:'細節'.repeat(100)})),acceptance_criteria:['下載得到檔案'],risks:['舊資料沒有日期']});
if (stdin.endsWith('checked-fixture')) Object.assign(report,{checks:[{item:'對比',result:'pass',evidence:'a.png'}],observations:[{issue:'按鈕太小',steps:'寬度 375'}],not_tried:[]});
if (stdin.endsWith('approve-fixture')) Object.assign(report,{verdict:'approve',evidence:['contrast checked']});
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(SESSION_ID)}, model: 'claude-fable-5-2' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: report,
  session_id: ${JSON.stringify(SESSION_ID)}, permission_denials: [], num_turns: 1, duration_ms: 1,
  total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }));
`,
  );
  if (native)
    for (const provider of ['codex', 'agy']) {
      writeExecutable(
        join(bin, provider),
        `import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
const codex=process.argv[1].endsWith('/codex');
const prompt=process.argv.at(-1);
if(!codex&&process.argv.at(-2)!=='--prompt-interactive'){console.error('Error: unexpected argument');process.exit(1);}
const brief=readFileSync(JSON.parse(prompt.split('"')[1] ? '"'+prompt.split('"')[1]+'"' : 'null'),'utf8');
if(!brief.includes('PRIVATE_BRIEF')||prompt.includes('PRIVATE_BRIEF'))throw Error('brief');
const trusted=()=>JSON.parse(readFileSync(join(process.env.HOME,'.gemini/antigravity-cli/settings.json'),'utf8')).trustedWorkspaces.includes(process.cwd());
for(const giveUpAt=Date.now()+15_000;brief.includes('wait-for-trust-fixture')&&!trusted();){if(Date.now()>giveUpAt)process.exit(1);await new Promise((r)=>setTimeout(r,50));}
const id=${JSON.stringify(SESSION_ID)};
const file=codex?join(process.env.CODEX_HOME,'sessions',new Date().toISOString().slice(0,10).replaceAll('-','/'),'rollout-date-'+id+'.jsonl'):join(process.env.HOME,'.gemini/antigravity-cli/brain',id,'.system_generated/logs/transcript_full.jsonl');
mkdirSync(dirname(file),{recursive:true});
const plan=prompt.startsWith('Team plan ')?{approach:'fixture',steps:[{title:'step',details:'fixture'}],acceptance_criteria:['checked']}:{};
const checked=prompt.startsWith('Team e2e ')?{checks:[{item:'fixture',result:'pass',evidence:'a.png'}],observations:[],not_tried:[]}:{};
const done={status:'done',summary:'ok',completed:[],files_changed:[],evidence:[],unfinished_and_risks:[],decision_needed:'無'};
const answer=JSON.stringify(prompt.startsWith('Team implement ')?done:{status:'done',summary:'ok',verdict:brief.includes('BAD_REPORT')?undefined:prompt.startsWith('Team test ')?'pass':'approve',evidence:['read diff'],...plan,...checked});
const lines=codex?[
{type:'event_msg',payload:{type:'task_started',turn_id:'one'}},
{type:'response_item',payload:{role:'user',content:[{type:'input_text',text:prompt}]}},
{type:'event_msg',payload:{type:'task_complete',turn_id:'other',last_agent_message:'wrong'}},
{type:'token_usage_record',payload:{turn_id:'one',response_id:'r1',usage:{input_tokens:5,output_tokens:3}}},
{type:'event_msg',payload:{type:'task_complete',turn_id:'one',last_agent_message:answer}}
]:[
{type:'USER_INPUT',content:'<USER_REQUEST>\\n'+prompt},
{type:'PLANNER_RESPONSE',status:'DONE',step_index:1,input_tokens:3,cache_read_tokens:2,output_tokens:3,content:answer}
];
const save=(path,rows)=>writeFileSync(path,rows.map(x=>JSON.stringify(x)).join('\\n')+'\\n');
save(file,lines);
if(!codex)save(file.replace('_full',''),lines.map(x=>x.type==='PLANNER_RESPONSE'?{...x,content:x.content.slice(0,20),truncated_fields:['content']}:x));
`,
      );
    }
  writeExecutable(
    join(bin, 'hc'),
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
appendFileSync(${JSON.stringify(hcPath)}, JSON.stringify(args) + '\\n');
// 查詢途中剛好發生別的事，例如 Worker 交付。
if (args[0] === 'get' && process.env.TEST_DURING_GET) execFileSync('/bin/sh', ['-c', process.env.TEST_DURING_GET]);
const open = JSON.parse(process.env.TEST_TERMINALS ?? '[]');
const shown = open.find(({ address }) => address === args.at(-1));
if (args[0] === 'ls') {
  // 和真的 hc 一樣，清單裡沒有標題，要逐一用 get 查。
  console.log(JSON.stringify({ terminals: open.map(({ title, ...terminal }) => terminal) }));
} else if (args[0] === 'get' && shown) {
  console.log(JSON.stringify({ ...shown, state: 'live' }));
} else if (args[0] === 'run') {
  const argv = args.slice(args.indexOf('--') + 1);
  const wrapper=argv[0]===${JSON.stringify(process.execPath)} && argv[1]===${JSON.stringify(WRAPPER_PATH)};
  const interactive=argv[0]==='/usr/bin/env' && argv[1]==='-i' &&
    ${JSON.stringify(['claude', 'codex', 'agy'].map((name) => join(bin, name)))}.includes(argv.slice(2).find(arg=>!arg.includes('=')));
  if (!wrapper && !interactive) throw new Error('只允許測試用 CLI 和 Wrapper');
  const name = args[args.indexOf('--name') + 1];
  if (process.env.TEST_BACKGROUND) {
    const child = spawn(argv[0], argv.slice(1), { cwd: args[args.indexOf('--cwd') + 1], detached: true, stdio: 'ignore' });
    writeFileSync(${JSON.stringify(hcPath)} + name + '.pid', String(child.pid));
    child.unref();
    console.log(JSON.stringify({ name }));
    process.exit(0);
  }
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd: args[args.indexOf('--cwd') + 1],
    env: { ...process.env, CLAUDE_CONFIG_DIR: '/stale/claude', CODEX_HOME: '/stale/codex' },
    encoding: 'utf8', timeout: 10000,
  });
  if (result.error || result.status === null) throw new Error(result.stderr || String(result.error));
  writeFileSync(${JSON.stringify(hcPath)} + args[args.indexOf('--name') + 1] + '.screen', result.stdout);
  writeFileSync(${JSON.stringify(hcPath)} + args[args.indexOf('--name') + 1], String(result.status));
  console.log(JSON.stringify({ name: args[args.indexOf('--name') + 1] }));
} else if (args[0] === 'get' && !existsSync(${JSON.stringify(hcPath)} + args.at(-1) + (process.env.TEST_BACKGROUND ? '.pid' : ''))) {
  console.log(JSON.stringify({ error: { kind: 'not_found', message: 'no terminal' } }));
  process.exit(3);
} else if (args[0] === 'get' && process.env.TEST_BACKGROUND) {
  const live = alive(Number(readFileSync(${JSON.stringify(hcPath)} + args.at(-1) + '.pid', 'utf8')));
  console.log(JSON.stringify(live ? { state: 'live' } : { state: 'finished', exit_code: 0, signal: null }));
} else if (args[0] === 'get') {
  const code = Number(readFileSync(${JSON.stringify(hcPath)} + args.at(-1), 'utf8'));
  console.log(JSON.stringify({ state: process.env.TEST_LIVE ? 'live' : 'finished', turn: 1, exit_code: code, signal: null }));
} else if (args[0] === 'rm' || args[0] === 'kill') {
  console.log('{}');
} else {
  throw new Error('未預期的 hc 操作：' + args[0]);
}
`,
  );

  function readLines<T>(path: string): T[] {
    return existsSync(path)
      ? readFileSync(path, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  }

  const environmentWith = (extra: NodeJS.ProcessEnv) => ({
    HOME: home,
    PATH: bin,
    CLAUDE_CONFIG_DIR: join(home, '.claude-work'),
    CODEX_HOME: join(home, '.codex'),
    ...extra,
  });

  return {
    home,
    work,
    /** 在背景派工，可以中途砍掉。簡報有 slow-fixture 的 Worker 會等到 release 才交付，有 wait-for-trust-fixture 的 agy 會等到資料夾被信任。 */
    start(args: string[], input: string) {
      const child = spawn(process.execPath, [CLI_PATH, ...args], {
        cwd: work,
        env: environmentWith({ TEST_BACKGROUND: '1' }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdin.end(input);
      context.after(() => child.kill('SIGKILL'));
      return child;
    },
    release: () => writeFileSync(releasePath, ''),
    releasePath,
    workerPid: (name: string) => Number(readFileSync(hcPath + name + '.pid', 'utf8')),
    call(args: string[], input: string, environment: NodeJS.ProcessEnv = {}, cwd = work) {
      return spawnSync(process.execPath, [CLI_PATH, ...args], {
        cwd,
        env: environmentWith(environment),
        input,
        encoding: 'utf8',
        timeout: 20000,
      });
    },
    received: () => readLines<ReceivedCall>(receivedPath),
    screen: (name: string) => readFileSync(hcPath + name + '.screen', 'utf8'),
    hcCalls: () => readLines<string[]>(hcPath),
  };
}

export function writeExecutable(path: string, content: string): void {
  writeFileSync(path, `#!${process.execPath}\n${content}`, { mode: 0o755 });
}
