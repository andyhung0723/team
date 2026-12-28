import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runResultSchema, type RunResult } from './run-result.ts';
import { runSpecSchema, type RunSpec } from './run-spec.ts';

export const PRIVATE_FILE = { mode: 0o600 };

/**
 * 一次執行的所有檔案。這個目錄就是控制面與包裝程式之間的介面：
 * 控制面寫 spec.json，包裝程式寫其餘的檔案。
 *
 *   spec.json           這次執行的指示
 *   report-schema.json  回報要符合的格式，給只收檔案路徑的 CLI 用
 *   events.ndjson  正規化後的事件，一行一筆，只會往後加
 *   output.ndjson  CLI 的原始輸出，一行一筆，除錯與重新解析用
 *   stderr.log     CLI 的錯誤輸出
 *   result.json    CLI 結束後的結果，寫完整份才會出現
 *
 * 裡面有任務簡報和對話內容，所以只有自己讀得到。
 */
export class RunDirectory {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  get eventsPath(): string {
    return join(this.path, 'events.ndjson');
  }

  get outputPath(): string {
    return join(this.path, 'output.ndjson');
  }

  get stderrPath(): string {
    return join(this.path, 'stderr.log');
  }

  get reportSchemaPath(): string {
    return join(this.path, 'report-schema.json');
  }

  get #specPath(): string {
    return join(this.path, 'spec.json');
  }

  get #resultPath(): string {
    return join(this.path, 'result.json');
  }

  writeSpec(spec: RunSpec): void {
    mkdirSync(this.path, { recursive: true, mode: 0o700 });
    writeFileSync(this.#specPath, toJsonFile(spec), PRIVATE_FILE);
  }

  readSpec(): RunSpec {
    return runSpecSchema.parse(JSON.parse(readFileSync(this.#specPath, 'utf8')));
  }

  findSpec(): RunSpec | null {
    return existsSync(this.#specPath) ? this.readSpec() : null;
  }

  writeReportSchema(schema: RunSpec['report_schema']): void {
    writeFileSync(this.reportSchemaPath, toJsonFile(schema), PRIVATE_FILE);
  }

  writeResult(result: RunResult): void {
    const temporaryPath = `${this.#resultPath}.tmp`;
    writeFileSync(temporaryPath, toJsonFile(result), PRIVATE_FILE);
    renameSync(temporaryPath, this.#resultPath);
  }

  readResult(): RunResult | null {
    if (!existsSync(this.#resultPath)) return null;
    return runResultSchema.parse(JSON.parse(readFileSync(this.#resultPath, 'utf8')));
  }
}

function toJsonFile(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
