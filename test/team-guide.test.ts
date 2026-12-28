import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { roles } from '../skills/team/scripts/config.ts';
import { guideFile, guideFor, skillsDir } from '../skills/team/scripts/guide.ts';

const links = (text: string) =>
  [...text.matchAll(/\]\((?!https?:|#)([^)#]+)[^)]*\)/g)].map(([, target]) => target!);

test('每個角色都拿得到說明，連結是存在的完整路徑，而且都在 skill 資料夾裡', () => {
  for (const role of roles) {
    const guide = guideFor(role);
    assert.match(guide, /^# \S/, role);
    for (const target of links(guide)) {
      assert.ok(isAbsolute(target) && existsSync(target), `${role} → ${target}`);
      assert.ok(target.startsWith(skillsDir + '/'), `${role} → ${target}`);
    }
  }
  assert.ok(links(guideFor('discuss')).includes(join(skillsDir, 'team/stages/plan.md')));
  assert.equal(dirname(guideFile('review')), join(skillsDir, 'team/stages'));
});

test('只給主對話看的段落不帶，其他段落都在', () => {
  for (const role of roles) assert.doesNotMatch(guideFor(role), /^##.*主對話/m, role);
  assert.doesNotMatch(guideFor('review'), /第三次審查還有必修/);
  assert.match(guideFor('review'), /^## 每個發現怎麼寫$[\s\S]*^## 回報$/m);
  assert.doesNotMatch(guideFor('plan'), /openspec new change|approval-page/);
  assert.match(guideFor('plan'), /^## 情境怎麼寫$/m);
  assert.doesNotMatch(guideFor('explore'), /最近的 commit/);
  assert.doesNotMatch(guideFor('e2e'), /起預覽|查用字|幫我探索測試/);
});

test('最後驗證的說明寫明只操作和回報，不改檔案，兩輪和瀏覽器的做法都在', () => {
  const guide = guideFor('e2e');
  assert.match(guide, /只操作和回報，不改檔案/);
  for (const heading of ['第一輪：照核准頁', '第二輪：探索', '用瀏覽器時'])
    assert.ok(guide.includes(`## ${heading}`), heading);
});

test('測試角色讀實作的說明', () => {
  assert.equal(guideFor('test'), guideFor('implement'));
});
