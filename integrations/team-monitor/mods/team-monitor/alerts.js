import {
  agents,
  closeOverlay,
  focused,
  notify,
  playSound,
  terminals,
  window as appWindow,
} from 'herdr';
import { phaseLabel, stallLabel } from './flow.js';

// 後面是改名前的標籤，更新時還在跑的 Worker 仍然用它
const WORKER_OWNERS = ['team', 'control-plane'];
const APPROVAL_MS = 1500;
const STALL_MS = 60_000;
// 預設幾秒就消失，人不在座位會錯過。狀況解除時會主動收掉
const TOAST_MS = 60 * 60_000;

/** 狀況持續一段時間才通知，解除後收掉還開著的通知。once 表示同一個 key 只通知一次。 */
class Reminder {
  constructor(items, delay, { once = false } = {}) {
    this.delay = delay;
    this.once = once;
    this.items = items;
  }

  update(current, now) {
    const keys = new Set(current.map((c) => c.key));
    for (const [key, item] of this.items) {
      if (keys.has(key)) continue;
      this.dismiss(item);
      if (!this.once || !item.sent) this.items.delete(key);
    }
    for (const { key, seen, toast } of current) {
      const item = this.items.get(key) ?? { since: now };
      this.items.set(key, item);
      if (seen) {
        this.dismiss(item);
        item.sent = true;
      }
      if (item.sent || now - item.since < this.delay) continue;
      item.sent = true;
      item.toast = notify({ level: 'warning', timeout: TOAST_MS, ...toast });
      playSound('blocked');
    }
  }

  /** 不知道現在怎樣，還沒通知的之後重新計時，通知過的留著。 */
  pause() {
    for (const [key, item] of this.items) if (!item.sent) this.items.delete(key);
  }

  clear() {
    for (const item of this.items.values()) this.dismiss(item);
    this.items.clear();
  }

  dismiss(item) {
    if (item.toast) closeOverlay(item.toast);
    item.toast = null;
  }
}

function isLookingAt(address) {
  const f = focused();
  return appWindow()?.visible !== false && [f?.terminal, f?.shown].includes(address);
}

/** Herdr 只替主對話通知，子終端機等待核准時不會出聲。 */
function approvals() {
  return terminals()
    .filter((t) => t.state === 'live' && t.status === 'blocked')
    .filter((t) => WORKER_OWNERS.includes(t.labels?.owner))
    .map((t) => ({
      key: t.address,
      seen: isLookingAt(t.address),
      toast: {
        title: phaseLabel(t.labels.role) + ' Worker 等你核准',
        body: [t.labels.model, t.labels.where].filter(Boolean).join(' · '),
        action: { name: 'terminal.peek', args: { terminal: t.address } },
      },
    }));
}

function stalls(flows) {
  const statuses = new Map(agents().map((a) => [a.address, a.status]));
  return flows
    .filter((flow) => ['done', 'idle'].includes(statuses.get(flow.terminal)))
    .map((flow) => ({
      key: [flow.key, flow.status, flow.updatedAt].join(':'),
      // idle 是使用者看過主對話了，但 Worker 中斷不會寫在主對話裡
      seen: statuses.get(flow.terminal) === 'idle' && flow.status !== 'lost',
      toast: {
        title: '流程停在' + phaseLabel(flow.phase),
        body: flow.task + ' · ' + stallLabel(flow),
        action: { name: 'pane.focus', args: { terminal: flow.terminal } },
      },
    }));
}

export class Alerts {
  constructor() {
    /** null 是問不到 Team，不知道流程現在怎樣。 */
    this.flows = null;
    // 面板重新載入時沿用，才不會重複通知或留下收不掉的通知
    const sent = (globalThis.teamMonitorAlerts ??= { approvals: new Map(), stalls: new Map() });
    this.approvals = new Reminder(sent.approvals, APPROVAL_MS);
    this.stalls = new Reminder(sent.stalls, STALL_MS, { once: true });
  }

  clear() {
    this.approvals.clear();
    this.stalls.clear();
  }

  check(now = Date.now()) {
    this.approvals.update(approvals(), now);
    if (this.flows) this.stalls.update(stalls(this.flows), now);
    else this.stalls.pause();
  }
}
