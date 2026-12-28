#!/usr/bin/env node
// 假的 agent CLI：照工作目錄裡的 fake-cli-scenario.json 演出，不花任何額度。
// 被叫來做哪個角色看指示開頭那句「你是…」：規劃演劇本的 plan、審核計畫演 plan_review、
// 設計演 design、繪圖演 illustrate、測試演 test、E2E 測試演 e2e_test、審查演 review、
// 資安審查演 security_review，實作演劇本本身。指示裡沒有那句話時（直接測執行器）看旗標：
// Claude 唯讀時 --disallowedTools 裡有 Edit；agy 只接了唯讀，認 --input-format；兩者都算審查。
// 同一個角色在同一個工作目錄被叫第二次以上，就是被退回之後的下一輪：
// 實作演 fixes 裡對應的那一段；其他角色的那一段是陣列時逐輪往下演，演完的沿用最後一段。
// 劇本裡沒有那一段就什麼都不輸出。
// 收到的參數與標準輸入會寫到 fake-cli-received.json（其他角色在檔名後面加 -plan、-plan-review、
// -design、-illustrate、-test、-e2e-test、-review、-security-review，第 2 輪起再加 -2、-3…），讓測試核對指令是怎麼下的。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const MAX_HANG_MS = 20_000;
const ROLE_OPENERS = {
  plan: '你是規劃工程師',
  plan_review: '你是計畫審核員',
  design: '你是前端設計師',
  illustrate: '你是繪圖員',
  test: '你是測試工程師',
  e2e_test: '你是 E2E 測試工程師',
  review: '你是程式審查員',
  security_review: '你是資安審查員',
  implement: '你是實作工程師',
};
const RECEIVED_SUFFIXES = {
  plan: '-plan',
  plan_review: '-plan-review',
  design: '-design',
  illustrate: '-illustrate',
  test: '-test',
  e2e_test: '-e2e-test',
  review: '-review',
  security_review: '-security-review',
};

const args = process.argv.slice(2);
const script = JSON.parse(readFileSync('fake-cli-scenario.json', 'utf8'));

let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;

const isReadOnly =
  args.some((arg) => arg.split(',').includes('Edit')) || args.includes('--input-format');
const role =
  Object.keys(ROLE_OPENERS).find((each) => stdin.includes(ROLE_OPENERS[each])) ??
  (isReadOnly ? 'review' : 'implement');

const receivedFile = (round) =>
  `fake-cli-received${RECEIVED_SUFFIXES[role] ?? ''}${round > 1 ? `-${round}` : ''}.json`;
let round = 1;
while (existsSync(receivedFile(round))) round += 1;
writeFileSync(receivedFile(round), JSON.stringify({ args, stdin }));

const actOfRound = (acts) => {
  const list = [acts ?? {}].flat();
  return list[Math.min(round, list.length) - 1];
};
const scenario =
  role === 'implement'
    ? round === 1
      ? script
      : (script.fixes?.[round - 2] ?? {})
    : actOfRound(script[role]);

for (const [path, content] of Object.entries(scenario.writes ?? {})) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    typeof content === 'string' ? content : Buffer.from(content.base64, 'base64'),
  );
}

const lines = scenario.output_file
  ? readFileSync(scenario.output_file, 'utf8').split('\n').filter(Boolean)
  : [];
for (const line of lines) {
  console.log(line);
  await delay(scenario.line_delay_ms ?? 0);
}

if (scenario.stderr) console.error(scenario.stderr);

if (scenario.hang) {
  // 包裝程式被強制結束時這個行程會變成孤兒（ppid 換掉），自己收掉，不留在機器上
  const parent = process.ppid;
  const startedAt = Date.now();
  while (process.ppid === parent && Date.now() - startedAt < MAX_HANG_MS) await delay(100);
}

process.exit(scenario.exit_code ?? 0);
