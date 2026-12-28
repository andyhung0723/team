import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Role } from './config.ts';

/** Team 的說明和自己帶的 skill 都在這裡，Worker 要讀得到。 */
export const skillsDir = resolve(import.meta.dirname, '../..');

export const stages = [
  'explore',
  'search',
  'research',
  'debug',
  'discuss',
  'plan',
  'design',
  'draw',
  'plan-review',
  'implement',
  'review',
  'security',
  'final-check',
  'deliver',
  'parallel',
  'report',
] as const;
export type Stage = (typeof stages)[number];

export const isStage = (value: string): value is Stage => stages.some((stage) => stage === value);

/** 開發的測試算在實作，最後驗證派給 e2e，其他角色和說明同名。 */
export function stageOf(role: Role): Stage {
  if (role === 'test') return 'implement';
  return role === 'e2e' ? 'final-check' : role;
}

/** 使用者說階段或角色的名稱都可以。 */
export function stageNamed(value: string | undefined): Stage {
  if (value === 'test' || value === 'e2e') return stageOf(value);
  if (value && isStage(value)) return value;
  throw Error('階段請選 ' + stages.join('、'));
}

/** 說明沒寫到、只有派出去時才需要知道的事。 */
const notes: Partial<Record<Role, string>> = {
  explore: '這次只讀，不開服務，不改檔。',
  search: '這次只讀，不改檔。',
  research: '這次只讀，不改檔。無法存取外部資料就說明限制。',
  debug: '這次只找原因，不修正、不啟動服務，也不寫入資料。回報證據和最小的驗證步驟。',
  discuss: '這次只讀。需要使用者回答時回 needs_decision，並提出具體問題。',
  plan: '這次只讀。規劃的內容寫在回報，由主對話寫成規格。',
  test: '這次只補測試並執行，不改產品程式。',
  e2e: '沒有瀏覽器，或有哪一條沒辦法操作，就寫沒驗到和原因，不要用讀程式代替。',
};

export function guideFile(role: Role) {
  return stageFile(stageOf(role));
}

const stageFile = (name: string) => join(skillsDir, 'team/stages', name + '.md');

/** 連結換成完整路徑，因為讀的人在別的專案裡工作。 */
function read(file: string) {
  return readFileSync(file, 'utf8')
    .replace(
      /\]\((?!https?:|#)([^)#]+)/g,
      (_, target: string) => '](' + resolve(dirname(file), target),
    )
    .trim();
}

/** 給主對話看的整份說明。沒指定階段就是等級和階段的索引。 */
export const fullGuide = (stage?: Stage) => read(stageFile(stage ?? 'README'));

/** 標題有「主對話」的段落是派工的人要做的事，不給 Worker。 */
export function guideFor(role: Role) {
  return read(guideFile(role))
    .split(/^(?=## )/m)
    .filter((section) => !/^## .*主對話/.test(section))
    .join('')
    .trim();
}

export function instructionsFor(role: Role, skills?: string) {
  return [
    '你負責下面這個階段。說明和後面的限制或任務簡報不同時，以限制和簡報為準。',
    guideFor(role),
    ...(notes[role] ? [notes[role]] : []),
    ...(skills ? [skills] : []),
  ].join('\n\n');
}
