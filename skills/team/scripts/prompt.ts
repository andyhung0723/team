import { roles, type Role } from './config.ts';

const patterns: [Role | 'auto', RegExp][] = [
  [
    'explore',
    /(?:理解|了解|熟悉|認識|盤點|導覽|看懂|介紹).{0,18}(?:專案|项目|倉庫|程式庫|代碼庫|repo|codebase)|(?:understand|explore|overview of|walk me through).{0,20}(?:project|repo|codebase)/i,
  ],
  ['debug', /除錯|排查|追查|查.{0,10}(?:錯誤|為什麼|原因)|\bdebug\b|root cause/i],
  ['search', /(?:搜尋|查找|找一下|找出|哪裡.{0,6}(?:使用|用到|呼叫))|\b(?:search|find usages)\b/i],
  ['research', /調研|研究|比較.{0,25}(?:方案|技術|框架|差異)|\bresearch\b/i],
  ['security', /資安審查|安全審查|security review/i],
  ['review', /\breview\b|審查(?:程式|代碼|改動|變更)|檢查.{0,8}(?:diff|改動)/i],
  ['discuss', /討論|釐清需求|\bdiscuss\b/i],
  ['plan', /規劃|擬定計畫|\bplan\b/i],
  ['test', /補測試|跑測試|執行測試|\brun tests\b/i],
  [
    'auto',
    /^(?:好[，, ]*)?(?:幫我|請)?(?:開始實作|實作|小改|局部修改|重構|修正|修復|新增|implement\b|refactor\b)/i,
  ],
];

export function classifyPrompt(raw: string) {
  const prompt = raw.trim();
  const team = /^\/team(?:\s+|$)/i.test(prompt);
  const body = team ? prompt.replace(/^\/team\s*/i, '') : prompt;
  const change = team && /^(solo|auto)$/i.test(body) ? body.toLowerCase() : undefined;
  const control =
    team &&
    (!body || !!change || /^(mode|config|profile|status|doctor|last-route)(\s|$)/i.test(body));
  const solo =
    /^(?:solo\s+|(?:這次|這一輪|本次)?(?:你)?(?:自己(?:做|處理)|不要派工|不派工|不要拆工|單一?\s*agent\s*模式))/i.test(
      body,
    ) || /[，,。\s](?:這次)?(?:不要派工|不要拆工|你自己處理|不派工)(?:[，,。\s]|$)/.test(body);
  const text = body.replace(/^solo\s+/i, '');
  const word = text.split(/\s+/, 1)[0]?.toLowerCase();
  const explicit =
    team && (word === 'auto' || roles.some((role) => role === word)) ? word : undefined;
  const intent =
    control || (!team && prompt.startsWith('/'))
      ? undefined
      : (explicit ?? patterns.find(([, pattern]) => pattern.test(text))?.[0]);
  const signals: string[] = [];
  if (intent === 'auto' && /小幅修改|小改|小功能|局部修改/.test(text)) signals.push('light');
  if (/跨模組|跨服務|多個專案|多個 repo|monorepo|cross-module/i.test(text))
    signals.push('cross-module');
  if (/架構決策|架構重構|跨系統/.test(text)) signals.push('architecture');
  if (/金流|授權|權限|認證|敏感資料|資安|authentication|authorization/i.test(text))
    signals.push('sensitive');
  return { intent, signals, change, solo: solo && !control, control };
}
