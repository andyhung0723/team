import type { AgentEventBody } from '../agent-event.ts';
import type { ProviderOutcome } from '../run-result.ts';
import type { Access, ProviderName, RunSpec } from '../run-spec.ts';
import type { StepExcerpt } from '../step-transcript.ts';
import { agyProvider } from './agy.ts';
import { claudeProvider } from './claude.ts';
import { codexProvider } from './codex.ts';

export interface ProviderCommand {
  args: string[];
  /** 從標準輸入送進去的內容。任務內容走這裡，不放在參數列。 */
  stdin: string;
}

/** run 目錄裡 CLI 可能要用到的檔案，啟動前就寫好了。 */
export interface RunFiles {
  /** 內容是 spec 的 report_schema。有的 CLI 只收檔案路徑，不收參數列上的 JSON。 */
  reportSchemaPath: string;
}

export interface ProviderOutputParser {
  /** 吃一行 CLI 輸出，回傳對應的事件，可能零到多筆。看不懂的行回傳空陣列。 */
  parseLine(line: string): AgentEventBody[];
  /** CLI 結束後呼叫，整理出和判定有關的結果。 */
  outcome(): ProviderOutcome;
}

/** 一家 CLI 的轉接層：怎麼下指令、怎麼讀它的輸出。換模型供應商只需要多一個實作。 */
export interface Provider {
  /** 這家 CLI 接了哪幾種執行方式。沒列在這裡的不會啟動。 */
  supports: readonly Access[];
  /** 這家 CLI 的模型能自己產生圖片，而且無人值守時也用得了。 */
  canDraw?: boolean;
  buildCommand(spec: RunSpec, files: RunFiles): ProviderCommand;
  createOutputParser(): ProviderOutputParser;
  /** 這一行輸出裡，某個動作（事件的 tool_use_id）的輸入與輸出全文；沒提到它就是空的。 */
  readStep(line: string, toolUseId: string): StepExcerpt;
}

const providers: Record<ProviderName, Provider> = {
  claude: claudeProvider,
  agy: agyProvider,
  codex: codexProvider,
};

export function providerFor(name: ProviderName): Provider {
  return providers[name];
}
