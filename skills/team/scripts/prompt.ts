import { roles, type Role } from './config.ts';

type Intent = Role | 'auto';

/** 每一列是同一個意圖的中文和英文說法，由上往下比對。 */
const keywords: [Intent, ...RegExp[]][] = [
  [
    'explore',
    /(?:理解|了解|熟悉|認識|盤點|導覽|看懂|介紹).{0,18}(?:專案|项目|倉庫|程式庫|代碼庫|repo|codebase)|(?:understand|explore|overview of|walk me through).{0,20}(?:project|repo|codebase)/i,
    /\b(?:explain|(?:what|how) (?:does|is)) (?:this|the) (?:project|repo|codebase)|\bget (?:to know|familiar with).{0,20}(?:project|repo|codebase)/i,
  ],
  [
    'debug',
    /除錯|排查|追查|查.{0,10}(?:錯誤|為什麼|原因)|\bdebug\b|root cause/i,
    /\b(?:find|figure) out why\b|\blook into why\b|\bwhat(?:'s| is) causing\b|\b(?:isn't|is not|doesn't|does not|won't|stopped) (?:work|respond|load|render|start)/i,
  ],
  [
    'search',
    /(?:搜尋|查找|找一下|找出|哪裡.{0,6}(?:使用|用到|呼叫))|\b(?:search|find usages)\b/i,
    /\bwhere (?:is|are|do|does)\b.{0,40}\b(?:used|called|defined|declared|imported)\b|\bfind (?:all|every)\b/i,
  ],
  [
    'research',
    /調研|研究|比較.{0,25}(?:方案|技術|框架|差異)|\bresearch\b/i,
    /\bcompare\b.{0,40}\b(?:approaches|options|libraries|frameworks|tools)\b|\bcompare [\w.@/-]+ (?:and|with|to|vs\.?) [\w.@/-]+|\bpros and cons\b/i,
  ],
  ['security', /資安審查|安全審查|security review/i, /\bsecurity audit\b/i],
  [
    'review',
    /\breview\b|審查(?:程式|代碼|改動|變更)|檢查.{0,8}(?:diff|改動)/i,
    /\blook over (?:the|this|my) (?:changes|diff|pr|pull request)\b/i,
  ],
  ['discuss', /討論|釐清需求|\bdiscuss\b/i, /\btalk (?:through|about)\b|\bbrainstorm\b/i],
  ['plan', /規劃|擬定計畫|\bplan\b/i],
  ['test', /補測試|跑測試|執行測試|\brun tests\b/i],
  [
    'auto',
    /^(?:好[，, ]*)?(?:幫我|請)?(?:開始實作|實作|小改|局部修改|重構|修正|修復|新增|implement\b|refactor\b)/i,
  ],
];

const politely =
  /^(?:(?:please|can you|could you|help me|let's|i (?:want|need)(?: you)? to|i'd like(?: you)? to)\s+)+/i;

/** 英文看開頭的動詞，要比關鍵字先看，不然「implement a search box」會變成搜尋。 */
const requests: [Intent, RegExp][] = [
  ['test', /^(?:add|write|run)\s+(?:[\w-]+\s+){0,2}tests?\b/i],
  ['auto', /^(?:implement|refactor|fix|add|build an?|make an? (?:small|minor|quick|tiny))\s/i],
];

const symptom =
  /(?:\bnot|n't)\b.{0,25}\b(?:work|respond|load|show|appear|render|start|run|build|compile|pass|connect|save)|\b(?:fail|crash|break|broke|hang|freez|error|throw|slow|stuck|wrong|blank)/i;

function asksWhyItBroke(text: string) {
  const [, rest] = text.match(/\bwhy\b(?! not\b)(?!.{0,12}\byou\b)(.*)/i) ?? [];
  return rest !== undefined && symptom.test(rest);
}

function intentOf(text: string): Intent | undefined {
  const request = text.replace(politely, '');
  const [requested] = requests.find(([, pattern]) => pattern.test(request)) ?? [];
  if (requested) return requested;
  if (asksWhyItBroke(text)) return 'debug';
  return keywords.find(([, ...patterns]) => patterns.some((pattern) => pattern.test(text)))?.[0];
}

export function classifyPrompt(raw: string) {
  const prompt = raw.trim().replaceAll('’', "'");
  const team = /^\/team(?:\s+|$)/i.test(prompt);
  const body = team ? prompt.replace(/^\/team\s*/i, '') : prompt;
  const change = team && /^(solo|auto)$/i.test(body) ? body.toLowerCase() : undefined;
  const control =
    team &&
    (!body || !!change || /^(mode|config|profile|status|doctor|last-route)(\s|$)/i.test(body));
  const solo =
    /^(?:solo\s+|(?:這次|這一輪|本次)?(?:你)?(?:自己(?:做|處理)|不要派工|不派工|不要拆工|單一?\s*agent\s*模式))/i.test(
      body,
    ) ||
    /[，,。\s](?:這次)?(?:不要派工|不要拆工|你自己處理|不派工)(?:[，,。\s]|$)/.test(body) ||
    /\bdo (?:it|this) yourself\b|\b(?:don't|do not) delegate\b|\bno delegation\b/i.test(body);
  const text = body.replace(/^solo\s+/i, '');
  const word = text.split(/\s+/, 1)[0]?.toLowerCase();
  const explicit =
    team && (word === 'auto' || roles.some((role) => role === word)) ? word : undefined;
  const intent =
    control || (!team && prompt.startsWith('/')) ? undefined : (explicit ?? intentOf(text));
  const signals: string[] = [];
  if (
    intent === 'auto' &&
    /小幅修改|小改|小功能|局部修改|\b(?:small|minor|quick|tiny) (?:change|fix|tweak|edit)\b/i.test(
      text,
    )
  )
    signals.push('light');
  if (
    /跨模組|跨服務|多個專案|多個 repo|monorepo|cross-module|\b(?:across|multiple) .{0,12}\b(?:modules|services|projects|repos)\b/i.test(
      text,
    )
  )
    signals.push('cross-module');
  if (/架構決策|架構重構|跨系統|\barchitecture (?:change|decision)/i.test(text))
    signals.push('architecture');
  if (
    /金流|授權|權限|認證|敏感資料|資安|authentication|authorization|\b(?:auth|payments?|billing|permissions?|credentials?)\b/i.test(
      text,
    )
  )
    signals.push('sensitive');
  return { intent, signals, change, solo: solo && !control, control };
}
