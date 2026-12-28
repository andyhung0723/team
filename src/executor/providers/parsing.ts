/** 各家 CLI 的輸出都是一行一個 JSON 物件，欄位隨版本變動。這裡的函式都不假設欄位存在。 */
export type JsonObject = Record<string, unknown>;

const SUMMARY_MAX_LENGTH = 200;

export function parseObject(line: string): JsonObject | null {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function objectOrEmpty(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

export function objectList(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

export function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

export function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Unix 秒數轉成 ISO 時間。 */
export function timeOrNull(seconds: unknown): string | null {
  const value = numberOrNull(seconds);
  return value === null ? null : new Date(value * 1000).toISOString();
}

export function truncate(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/** 工具輸入裡要給人看的那一段：只留第一行，太長就截掉。 */
export function toSummary(value: string): string {
  const [firstLine = ''] = value.trim().split('\n');
  return truncate(firstLine, SUMMARY_MAX_LENGTH);
}
