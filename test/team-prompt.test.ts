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
