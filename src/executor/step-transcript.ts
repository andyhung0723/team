/**
 * 一個動作的全文：下了什麼指令、改了什麼、得到什麼輸出。
 * 事件只留一行摘要，全文還在 CLI 的原始輸出裡，要看的時候才去撈（見 run-log.ts）。
 * 內容都是 agent 或它跑的指令寫的，只能當文字顯示。
 */

export type StepSectionKind =
  | 'command'
  | 'parameters'
  | 'removed'
  | 'added'
  | 'files'
  | 'report'
  | 'message'
  | 'output'
  | 'error';

export interface StepSection {
  kind: StepSectionKind;
  /** 這一段屬於哪個檔案；和檔案無關是 null。 */
  path: string | null;
  text: string;
}

/** 從一行原始輸出讀到的輸入與輸出。這一行沒有提到的那一半不會出現。 */
export interface StepExcerpt {
  input?: StepSection[];
  output?: StepSection[];
}

export function section(
  kind: StepSectionKind,
  text: string,
  path: string | null = null,
): StepSection {
  return { kind, path, text };
}

export function jsonSection(kind: StepSectionKind, value: unknown): StepSection {
  return section(kind, JSON.stringify(value, null, 2));
}
