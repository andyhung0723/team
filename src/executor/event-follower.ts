import { open } from 'node:fs/promises';

import { agentEventSchema, type AgentEvent } from './agent-event.ts';

const POLL_INTERVAL_MS = 250;

/**
 * 追著 events.ndjson 往後讀，每多一行就交出一筆事件。
 * 只記檔案位移，所以從頭讀就是重播；控制面重啟後也能從任何位移接回去。
 */
export class EventFollower {
  readonly #path: string;
  readonly #onEvent: (event: AgentEvent) => void;
  #offset = 0;
  #incompleteLine: Buffer = Buffer.alloc(0);
  #timer: NodeJS.Timeout | null = null;
  #reading: Promise<void> = Promise.resolve();

  constructor(path: string, onEvent: (event: AgentEvent) => void) {
    this.#path = path;
    this.#onEvent = onEvent;
  }

  start(): void {
    // 這一輪讀失敗就等下一輪；最後一次讀取的錯誤由 finish() 回報
    this.#timer = setInterval(() => void this.#readNewLines().catch(() => {}), POLL_INTERVAL_MS);
  }

  /** 停止追蹤，並把檔案裡還沒讀到的事件交完。 */
  async finish(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#readNewLines();
  }

  #readNewLines(): Promise<void> {
    this.#reading = this.#reading.catch(() => {}).then(() => this.#readFromOffset());
    return this.#reading;
  }

  async #readFromOffset(): Promise<void> {
    const unread = Buffer.concat([this.#incompleteLine, await this.#readAppendedBytes()]);

    // 只解碼到最後一個換行為止，寫到一半的那一行（可能斷在多位元組字元中間）留到下次
    const completeLength = unread.lastIndexOf('\n') + 1;
    this.#incompleteLine = unread.subarray(completeLength);

    for (const line of unread.toString('utf8', 0, completeLength).split('\n')) {
      const event = parseEvent(line);
      if (event) this.#onEvent(event);
    }
  }

  async #readAppendedBytes(): Promise<Buffer> {
    let file;
    try {
      file = await open(this.#path, 'r');
    } catch (error) {
      // 包裝程式還沒寫下第一筆事件
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Buffer.alloc(0);
      throw error;
    }

    try {
      const { size } = await file.stat();
      if (size <= this.#offset) return Buffer.alloc(0);

      const buffer = Buffer.alloc(size - this.#offset);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, this.#offset);
      this.#offset += bytesRead;
      return buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  }
}

function parseEvent(line: string): AgentEvent | null {
  if (line.trim() === '') return null;

  try {
    const parsed = agentEventSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
