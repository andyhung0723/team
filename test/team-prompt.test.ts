import { test } from 'node:test';
import assert from 'node:assert/strict';

import { classifyPrompt } from '../skills/team/scripts/prompt.ts';

const intents: Record<string, string[]> = {
  explore: [
    'Help me understand this project',
    'Explain this codebase to me',
    'What does this repo do?',
    'How is this project structured?',
  ],
  debug: [
    'This does not respond, find out why',
    "The export button isn't working",
    'The export button isn’t working',
    'Why is the login button not responding?',
    'why does the build fail on CI',
    'figure out why the page is blank',
    'Find out why search is slow and fix it',
  ],
  search: ['Where is parseDate used?', 'Find all callers of parseDate', 'search for TODO comments'],
  research: [
    'Compare these two approaches',
    'compare zod and valibot',
    'What are the pros and cons of SSR here?',
  ],
  security: ['Do a security audit of the upload endpoint'],
  review: ['Review this PR', 'can you look over my changes'],
  discuss: ["Let's talk through member permissions first", 'brainstorm names for this feature'],
  test: ['Add tests for the CSV export', 'please run the unit tests'],
  auto: [
    'Add a filter here',
    'Fix the date format in the header',
    'Can you fix the login redirect',
    'implement CSV export',
    'Implement a search box',
    'add a review page for orders',
    'Build a settings page',
    'I want you to refactor the date helpers',
    'Make a small change to the footer',
  ],
};

for (const [intent, prompts] of Object.entries(intents))
  test(`英文說法認得出 ${intent}`, () => {
    for (const prompt of prompts) assert.equal(classifyPrompt(prompt).intent, intent, prompt);
  });

test('英文的一般問答和 git 操作不當成開發工作', () => {
  for (const prompt of [
    'What time is it in Tokyo?',
    'why not build this with Astro?',
    "Why didn't you run the build?",
    'commit and push',
    'create a pull request',
    'build the project',
    'compare this branch with main',
    'thanks, looks good',
    'add-csv-export 的變更收了嗎',
  ])
    assert.equal(classifyPrompt(prompt).intent, undefined, prompt);
});

test('中文說症狀、要加東西、照需求做，都認得出來', () => {
  const chinese: Record<string, string[]> = {
    debug: ['這個沒反應，幫我看為什麼', '為什麼匯出會失敗', '登入頁打不開，幫我看一下'],
    research: ['比較一下這兩種做法', '比較這幾個套件'],
    auto: [
      '這裡加一個篩選',
      '幫我在訂單頁加上匯出按鈕',
      '照這份需求做出來',
      '實作搜尋功能',
      '新增審查程式的頁面',
    ],
  };
  for (const [intent, prompts] of Object.entries(chinese))
    for (const prompt of prompts) assert.equal(classifyPrompt(prompt).intent, intent, prompt);
});

test('中文的問句和同意，不當成開發工作', () => {
  for (const prompt of [
    '你覺得要在上面加個聊天功能嗎？',
    '這裡加一個篩選會不會太慢？',
    '為什麼會有兩套？',
    '都照你建議',
    '有沒有比較好的做法',
    '這樣比較快',
    '接著上次做',
  ])
    assert.equal(classifyPrompt(prompt).intent, undefined, prompt);
});

test('開頭是實作但其實要先討論或規劃，照後面說的', () => {
  assert.equal(classifyPrompt('實作之前先討論一下').intent, 'discuss');
  assert.equal(classifyPrompt('重構先規劃就好').intent, 'plan');
});

test('英文說法認得出規模和風險', () => {
  const signals = (prompt: string) => classifyPrompt(prompt).signals;
  assert.deepEqual(signals('Make a small change to the footer'), ['light']);
  assert.deepEqual(signals('Fix the member permissions check'), ['sensitive']);
  assert.deepEqual(signals('Add a payment page'), ['sensitive']);
  assert.deepEqual(signals('Add retries across multiple services'), ['cross-module']);
  assert.deepEqual(signals('Discuss the architecture change'), ['architecture']);
  assert.deepEqual(signals('Add a filter here'), []);
});

test('英文說這次自己做，就不派工', () => {
  for (const prompt of [
    'Do it yourself this time, fix the header',
    'Fix the header, no delegation',
    "Review this PR but don't delegate",
  ])
    assert.equal(classifyPrompt(prompt).solo, true, prompt);
  assert.equal(classifyPrompt('Fix the header').solo, false);
});
