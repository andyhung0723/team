import type { Role } from './config.ts';

export const levels = {
  trivial: '小改',
  light: '輕量',
  standard: '標準',
  complex: '完整',
} as const;
export type Level = keyof typeof levels;

interface Step {
  role: Role;
  name: string;
  /** true 是一定走，文字是符合這個情況才走，沒寫就是不走。 */
  needs: Partial<Record<Level, true | string>>;
  /** 有其中一個 signal（或 --complex），就算符合上面寫的情況。沒列的要用 --with 加。 */
  signals?: string[];
}

function whenever(situation: string) {
  return { light: situation, standard: situation, complex: situation };
}

/**
 * 從規劃到最後驗證的步驟和順序，日常開發和 begin 都照這一份。
 * stages/README.md 的表格是給人看的同一份內容，兩邊不一樣時測試會失敗。
 */
export const flow: Step[] = [
  {
    role: 'plan',
    name: '規劃',
    needs: { light: '改到規格', standard: true, complex: true },
  },
  { role: 'design', name: '設計', needs: whenever('有新畫面'), signals: ['design'] },
  { role: 'draw', name: '繪圖', needs: whenever('需要圖檔'), signals: ['images'] },
  {
    role: 'plan-review',
    name: '審查規劃',
    needs: { standard: '方向不定', complex: true },
    signals: ['architecture', 'ambiguous', 'complex'],
  },
  {
    role: 'implement',
    name: '實作',
    needs: { trivial: true, light: true, standard: true, complex: true },
  },
  { role: 'review', name: '審查', needs: { light: true, standard: true, complex: true } },
  { role: 'security', name: '資安審查', needs: { standard: '外部輸入', complex: true } },
  {
    role: 'e2e',
    name: '最後驗證',
    needs: { trivial: true, light: true, standard: true, complex: true },
  },
];

const approvedLevels: Level[] = ['standard', 'complex'];

/** 這些等級規劃完要停下來，使用者核准了才往實作走。沒有規劃就沒有東西可以核准。 */
export function stopsForApproval(level: Level, steps: Role[]) {
  return approvedLevels.includes(level) && steps.includes('plan');
}

export interface Adjustment {
  with?: string[];
  without?: string[];
}

const label = ({ role, name }: Step) => `${role}（${name}）`;
const adjustable = flow.filter(({ role }) => role !== 'implement');

function assertAdjustable(names: string[]) {
  const choices = '可以加減的有 ' + adjustable.map(label).join('、');
  for (const name of names) {
    if (name === 'implement') throw Error('實作一定要做，不用加也不能拿掉。' + choices);
    if (!adjustable.some(({ role }) => role === name))
      throw Error(`沒有 ${name} 這一步。${choices}`);
  }
}

export function stepsFor(
  level: Level,
  facts: ReadonlySet<string>,
  { with: added = [], without: removed = [] }: Adjustment = {},
): Role[] {
  assertAdjustable([...added, ...removed]);
  const both = added.find((name) => removed.includes(name));
  if (both) throw Error(`${both} 不能同時加又拿掉`);
  const steps = flow
    .filter(({ role, needs, signals = [] }) => {
      if (removed.includes(role)) return false;
      if (added.includes(role) || needs[level] === true) return true;
      return needs[level] !== undefined && signals.some((signal) => facts.has(signal));
    })
    .map(({ role }) => role);
  if (steps.includes('plan-review') && !steps.includes('plan'))
    throw Error('審查規劃需要先有規劃。加上 --with plan，或用 --without plan-review 一起拿掉');
  return steps;
}
