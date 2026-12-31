import { View, div } from 'gpui-kit';
import { h_flex, v_flex } from 'gpui-base';
import {
  props,
  checking,
  appHome,
  exec,
  layout,
  focused,
  openOverlay,
  closeOverlay,
  setShared,
  shared,
  window as appWindow,
} from 'herdr';
import {
  agentLabel,
  brief,
  dot,
  exact,
  fixed,
  gaugeColor,
  modelLabel,
  note,
  palette,
  pillButton,
  pressable,
  providerMeta,
  row,
  short,
  text,
} from './ui.js';
import { Alerts } from './alerts.js';
import { detailPage, environmentPage } from './environment.js';
import { flowBadge, flowPage, flowStrip, isActive } from './flow.js';
import { quotaPage, quotaStrip } from './quota.js';

function findLayoutNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const hit = findLayoutNode(child, id);
    if (hit) return hit;
  }
  return null;
}

const nodeWidth = (id, fallback) => findLayoutNode(layout(), id)?.size?.px ?? fallback;

/** 版面裡沒有這個節點時回傳 null。 */
function shownInLayout(node, id, shown = true) {
  if (!node) return null;
  if (node.hidden) shown = false;
  if (node.id === id) return shown;
  for (const child of node.children ?? []) {
    const found = shownInLayout(child, id, shown && (!node.active || node.active === child.id));
    if (found !== null) return found;
  }
  return null;
}

const notices = { inactive: '尚未偵測到本機 Agent', error: '讀取失敗，稍後重試' };
const signal = 'team-monitor.binding';
const scopes = { turn: '本輪', session: '對話', team: '含 Team' };
const pages = { flow: '流程', usage: '用量', environment: '環境', quota: '額度' };
/** 這兩頁的內容要多讀幾個檔案，打開時才要。 */
const extras = { environment: 'environment', quota: 'quotas' };
const WINDOW = { width: 648, height: 560 };
/** 安裝程式放在 panel-body 裡的節點。 */
const PANEL_NODE = 'context';
const PADDING = 12;
/** exec 自己 10 秒會逾時，但有時不會回來，不能一直等。 */
const GIVE_UP_MS = 15_000;

const sum = (s) => s.input + s.output;
const isPartial = (data, scope) => data.partial || (scope === 'team' && data.teamPartial);
function providerColor(provider, t) {
  return providerMeta[provider]?.color || t.accent || '#89b4fa';
}

function cachePct(s) {
  if (!s?.cacheKnown || !s?.input) return '—';
  return Math.round((s.cache / s.input) * 100) + '%';
}

function address() {
  const f = focused();
  return f?.shown || f?.agent || f?.terminal || '';
}

async function request(terminal, args = {}) {
  const res = await exec(
    'python3',
    ['-B', appHome() + '/mods/team-monitor/collector.py', JSON.stringify({ terminal, ...args })],
    { timeout: 10000 },
  );
  if (res.code !== 0) throw Error('collector');
  return JSON.parse(res.stdout);
}

function contextInfo(d) {
  const ratio = d.window && d.context != null ? Math.round((100 * d.context) / d.window) : null;
  return {
    ratio,
    used: short(d.context),
    window: d.window ? short(d.window) : null,
    brief: brief(d.context) + (d.window ? ' / ' + brief(d.window) : ''),
    pct: ratio == null ? null : ratio + '%',
  };
}

export default class TeamMonitor extends View {
  init(initial, cx) {
    const p = initial ?? props() ?? {};
    this.overlay = p.overlay;
    this.panel = p.place === 'panel';
    this.scope = p.scope || 'team';
    this.view = p.view || 'environment';
    this.terminal = p.terminal || (p.overlay ? address() : '');
    this.data = p.data;
    this.picking = Boolean(p.pick);
    this.unfolded = new Set();
    this.revision = shared(signal);
    this.page = 0;
    this.next = 0;
    this.handle = typeof cx?.focus_handle === 'function' ? cx.focus_handle() : null;
    if (checking()) return;
    if (this.picking) {
      this.handle?.focus?.();
      this.choose(cx);
      return;
    }
    if (!this.overlay && !this.panel) this.watch(cx);
    this.tick(cx);
    cx.timer.every(500, (c) => this.tick(c));
  }

  /** 只由側欄這一份通知，視窗被蓋住時也要繼續。 */
  watch(cx) {
    const alerts = (this.alerts = new Alerts());
    const poll = (c) =>
      c.spawn(async () => {
        const { flows = null } = await request('', { action: 'stalled' }).catch(() => ({}));
        alerts.flows = flows;
      });
    poll(cx);
    cx.timer.every(15_000, poll);
    cx.timer.every(500, () => alerts.check());
  }

  /** 規則全文和 skill 說明點開才讀。 */
  openDetail(detail, cx) {
    this.detail = detail;
    const args =
      detail.kind === 'rule'
        ? { action: 'rule', path: detail.rule.path, scope: detail.rule.scope }
        : { action: 'skills' };
    cx.spawn(async (c) => {
      detail.reply = await request(this.terminal, args).catch(() => ({ status: 'error' }));
      c.notify();
    });
    cx.notify();
  }

  /** 面板從版面移除後就沒有人能收掉通知了。 */
  async close() {
    this.alerts?.clear();
  }

  onScreen() {
    if (appWindow()?.visible === false) return false;
    return !this.panel || shownInLayout(layout(), PANEL_NODE) !== false;
  }

  /** 頁面內容可用的寬度。 */
  width() {
    const outer = this.panel ? nodeWidth('panel', 440) : WINDOW.width;
    return outer - 2 * PADDING - 2;
  }

  tick(cx) {
    if (!this.onScreen()) return;
    if (this.copied && Date.now() > this.copied.until) {
      this.copied = null;
      cx.notify();
    }
    if (this.panel && this.drawnWidth !== this.width()) {
      this.drawnWidth = this.width();
      cx.notify();
    }
    const current = this.overlay ? this.terminal : address(),
      revision = shared(signal);
    if (current !== this.terminal || revision !== this.revision) {
      this.terminal = current;
      this.revision = revision;
      this.reload();
      cx.notify();
    }
    const choosing = () => this.choosing || this.data?.status === 'choose';
    const reading = this.reading && Date.now() - this.reading.since < GIVE_UP_MS;
    if (!current || reading || choosing() || Date.now() < this.next) return;
    const attempt = (this.reading = { since: Date.now() });
    const refresh = Boolean(this.refresh);
    this.refresh = false;
    this.refreshing = refresh;
    cx.spawn(async (c) => {
      const extra = extras[this.overlay || this.panel ? this.view : null];
      const args = extra ? { [extra]: true } : {};
      if (extra === 'quotas') args.refresh = refresh;
      const data = await request(current, args).catch(() => ({ status: 'error' }));
      if (this.reading !== attempt) return;
      this.reading = null;
      this.refreshing = false;
      if (this.terminal !== current || this.revision !== revision || choosing()) return;
      const changed = JSON.stringify(data) !== JSON.stringify(this.data);
      const live = Boolean(data.flows?.some(isActive));
      const quota = this.view === 'quota';
      const waiting = data.status === 'ready' && this.waitingFor(data);
      this.data = data;
      this.next = waiting || this.refresh ? 0 : Date.now() + (changed || live ? 2000 : 8000);
      if (changed || live || quota) c.notify();
    });
  }

  /** 換頁時上一頁的請求可能才剛回來。 */
  waitingFor(data) {
    const extra = extras[this.view];
    return Boolean((this.overlay || this.panel) && extra && !data[extra]);
  }

  reload() {
    this.data = null;
    this.detail = null;
    this.next = 0;
  }

  pick() {
    const props = { terminal: this.terminal, pick: true };
    this.open({ kind: 'dialog', width: 520, height: 464, props });
  }

  show(view, scope = this.scope) {
    this.open({
      kind: 'window',
      key: 'team-monitor',
      ...WINDOW,
      props: { terminal: this.terminal, scope, view, data: this.data },
    });
  }

  open(spec) {
    openOverlay({ mod: 'team-monitor', frame: 'none', ...spec });
  }

  choose(cx, choice) {
    if (this.choosing) return;
    this.choosing = true;
    this.page = 0;
    cx.spawn(async (c) => {
      try {
        const d = await request(
          this.terminal,
          choice
            ? {
                action: choice.key ? 'bind' : 'reset',
                identity: this.data.identity,
                key: choice.key,
              }
            : { action: 'list' },
        );
        if (d.status === 'saved') {
          setShared(signal, Date.now());
          if (this.picking) closeOverlay(this.overlay);
          else this.reload();
          return;
        }
        this.data = d;
      } catch {
        this.data = { status: 'error' };
      } finally {
        this.choosing = false;
        c.notify();
      }
    });
  }

  tabs(options, selected, prefix, select) {
    const t = palette();
    const track = h_flex()
      .w_full()
      .p(2)
      .gap(2)
      .rounded(6)
      .bg(t.surface)
      .border_1()
      .border_color(t.border);
    for (const [key, label] of Object.entries(options)) {
      const active = selected === key;
      const tabLabel = div()
        .text_size(10.5)
        .text_color(active ? t.foreground : t.muted)
        .truncate()
        .child(label);
      if (active) tabLabel.font_medium();
      track.child(
        pressable(div().id(prefix + key), (cx) => {
          select(key);
          this.page = 0;
          cx.notify();
        })
          .flex_1()
          .min_w(0)
          .flex()
          .items_center()
          .justify_center()
          .py(2)
          .px(4)
          .rounded(4)
          .bg(active ? t.raised : '#00000000')
          .hover((s) => s.bg(active ? t.raised : t.hover || t.surface))
          .child(tabLabel),
      );
    }
    return track;
  }

  scopeTabs(prefix) {
    return this.tabs(scopes, this.scope, prefix, (key) => (this.scope = key));
  }

  pager(items, render, pageSize = 7) {
    const t = palette();
    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    const page = Math.min(this.page, totalPages - 1);
    const box = v_flex().gap(5).w_full();
    items
      .slice(page * pageSize, page * pageSize + pageSize)
      .forEach((x, i) => box.child(render(x, i)));
    if (items.length > pageSize) {
      const move = (n) => (cx) => {
        this.page = n;
        cx.notify();
      };
      box.child(
        row()
          .pt(4)
          .child(pillButton('prev', '← 上一頁', move(Math.max(0, page - 1)), { size: 10.5 }))
          .child(text(page + 1 + ' / ' + totalPages, t.dim || t.muted, 10.5))
          .child(
            pillButton('next', '下一頁 →', move(Math.min(totalPages - 1, page + 1)), {
              size: 10.5,
            }),
          ),
      );
    }
    return box;
  }

  /** 三張卡片並排會切到數字時改成直排。 */
  stacked() {
    return this.width() < 480;
  }

  metricCard(label, value, sub, accentColor) {
    const t = palette();
    const card = (this.stacked() ? v_flex().w_full() : v_flex().flex_1())
      .min_w(0)
      .p(10)
      .gap(4)
      .rounded(8)
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .child(
        div()
          .text_size(10)
          .font_bold()
          .text_color(t.dim || t.muted)
          .child(label),
      )
      .child(
        div()
          .text_size(14)
          .font_bold()
          .text_color(accentColor || t.foreground)
          .truncate()
          .child(value),
      );
    if (sub) card.child(text(sub, t.muted, 10));
    return card;
  }

  /** 帳號、模型和 effort，左下角和頁首共用。 */
  identity(line, d, size) {
    const t = palette();
    line
      .child(dot(providerColor(d.provider, t), size > 11 ? 8 : 6))
      .child(fixed(agentLabel(d), t.foreground, size).font_bold());
    const model = h_flex().flex_1().min_w(0);
    if (d.model) model.child(text(modelLabel(d.model, d.effort), t.muted, size - 0.5));
    if (d.effort) model.child(fixed(' · ' + d.effort, t.muted, size - 0.5));
    return line.child(model);
  }

  header() {
    const d = this.data,
      t = palette();
    const line = h_flex().w_full().items_center().gap(6);
    if (d?.status === 'ready') {
      this.identity(line, d, 12);
      if (this.width() >= 320) {
        line.child(fixed(d.key.split('/')[1].slice(0, 8), t.dim || t.muted, 10.5));
      }
      const label = this.panel ? '切換' : '切換 Session';
      line.child(pillButton('pick', label, (c) => this.choose(c), { size: 10.5 }));
    } else {
      line.child(text('Team Monitor', t.foreground, 12).flex_1().font_bold());
    }
    if (d?.status === 'choose' && !this.picking) {
      const back = (c) => {
        this.reload();
        c.notify();
      };
      line.child(pillButton('back', '返回', back, { size: 10.5 }));
    }
    if (this.overlay) {
      line.child(pillButton('close', '關閉', () => closeOverlay(this.overlay), { size: 10.5 }));
    }

    const header = v_flex()
      .w_full()
      .flex_none()
      .px(PADDING)
      .py(10)
      .gap(8)
      .border_b(1)
      .border_color(t.border)
      .child(line);
    if (d?.status !== 'ready') return header;
    return header.child(
      this.tabs(pages, this.view, 'page-', (key) => {
        this.view = key;
        this.detail = null;
        this.next = 0;
      }),
    );
  }

  shell() {
    const t = palette();
    const shell = v_flex().size_full().overflow_hidden();
    if (this.panel) return shell;
    if (this.handle) {
      shell.track_focus(this.handle).on_key_down((e) => {
        if (e?.keystroke === 'escape') closeOverlay(this.overlay);
      });
    }
    return shell
      .bg(t.popover || t.surface)
      .rounded(12)
      .border_1()
      .border_color(t.border)
      .shadow_lg();
  }

  /** 浮動視窗和右側面板是同一套頁面。 */
  pages() {
    const d = this.data,
      t = palette();
    const shell = this.shell().child(this.header());
    const body = v_flex()
      .id(['body', this.view, this.detail?.kind].join('-'))
      .flex_1()
      .min_h(0)
      .w_full()
      .p(PADDING)
      .gap(12)
      .overflow_y_scrollbar();

    const message = (content) => shell.child(body.items_center().justify_center().child(content));
    if (!d) return message(text(this.terminal ? '讀取中…' : '請選取 Agent', t.muted, 12));

    if (d.status === 'choose') {
      body.child(
        row()
          .child(text((d.provider || 'Agent') + ' · 最近 60 筆，同目錄優先', t.muted, 11))
          .child(pillButton('auto', '恢復自動', (c) => this.choose(c, {}), { size: 10.5 })),
      );
      if (!d.choices.length) {
        return shell.child(body.child(text('未找到本機紀錄', t.muted, 12)));
      }
      return shell.child(
        body.child(
          this.pager(
            d.choices,
            (item, i) => {
              const shortId = item.key.split('/')[1].slice(0, 12);
              return pressable(h_flex().id('pick' + i), (cx) => this.choose(cx, item))
                .w_full()
                .px(10)
                .py(7)
                .gap(8)
                .items_center()
                .justify_between()
                .rounded(7)
                .bg(item.match ? t.selected : t.background)
                .border_1()
                .border_color(item.match ? t.accent || t.border : t.border)
                .hover((s) => s.bg(t.hover || t.raised))
                .child(
                  h_flex()
                    .flex_1()
                    .min_w(0)
                    .items_center()
                    .gap(8)
                    .child(dot(item.match ? t.ansi2 || t.accent : t.dim || t.muted, 6))
                    .child(
                      div()
                        .text_size(11.5)
                        .font_medium()
                        .text_color(t.foreground)
                        .truncate()
                        .child(item.folder || 'session'),
                    )
                    .child(
                      text(
                        [item.accountLabel, shortId].filter(Boolean).join(' · '),
                        t.dim || t.muted,
                        10.5,
                      ),
                    ),
                )
                .child(
                  div()
                    .flex_none()
                    .text_size(10.5)
                    .text_color(item.match ? t.accent : t.muted)
                    .child(item.label),
                );
            },
            8,
          ),
        ),
      );
    }

    if (d.status === 'unbound') {
      const label = '選擇 ' + providerMeta[d.provider].label + ' Session';
      return message(pillButton('pick', label, (c) => this.choose(c), { accent: true }));
    }
    if (d.status !== 'ready') {
      const gone = this.panel ? notices[d.status] : '終端機已變更或無法讀取，請重新開啟';
      return message(text(gone ?? notices.error, t.muted, 12));
    }

    if (this.view === 'environment') return shell.child(body.child(this.environment(d)));
    if (this.view === 'flow') {
      const select = (id, cx) => {
        this.selected = id;
        cx.notify();
      };
      return shell.child(body.child(flowPage(d, this.selected, select, this.width())));
    }
    if (this.view === 'quota') {
      const refresh = (cx) => {
        this.refresh = true;
        this.next = 0;
        this.tick(cx);
        cx.notify();
      };
      return shell.child(
        body.child(
          quotaPage(d.quotas, d.quota, this.refresh || this.refreshing, refresh, this.width()),
        ),
      );
    }
    return shell.child(this.usagePage(body));
  }

  environment(d) {
    const set = (change) => (value, cx) => {
      change(value);
      cx.notify();
    };
    const clipboard = {
      copied: this.copied?.id,
      copy: (id, value, cx) => {
        cx.write_to_clipboard(value);
        this.copied = { id, until: Date.now() + 2000 };
        cx.notify();
      },
    };
    const detail = this.detail;
    if (!detail) {
      const model = d.model && modelLabel(d.model, d.effort);
      return environmentPage(d.environment, {
        ...clipboard,
        provider: d.provider,
        identity: [agentLabel(d), model, d.effort].filter(Boolean).join(' · '),
        unfolded: this.unfolded,
        unfold: set((id) => this.unfolded.add(id)),
        open: (chosen, cx) => this.openDetail(chosen, cx),
      });
    }
    return detailPage(detail, {
      ...clipboard,
      back: (cx) => {
        this.detail = null;
        cx.notify();
      },
      toggle: set((name) => (detail.shown = detail.shown === name ? null : name)),
    });
  }

  usagePage(body) {
    const d = this.data,
      t = palette();
    const s = d[this.scope];
    const ctx = contextInfo(d);
    const pctColor = gaugeColor(ctx.ratio, t);
    const partial = isPartial(d, this.scope);
    const totalTokens = sum(s);
    const workerTokens = sum(d.team) - sum(d.session);

    const origin = [this.terminal, d.key].filter(Boolean).join(' · ');
    body.child(
      v_flex()
        .w_full()
        .gap(8)
        .child(text(origin, t.dim || t.muted, 10.5))
        .child(this.scopeTabs('dlg-')),
    );

    // 3 KPI Cards
    body.child(
      (this.stacked() ? v_flex() : h_flex())
        .w_full()
        .gap(8)
        .child(
          this.metricCard(
            scopes[this.scope].toUpperCase(),
            (partial ? '≥' : '') + exact(totalTokens) + ' tokens',
            short(totalTokens) + (partial ? ' (部分)' : ''),
            t.foreground,
          ),
        )
        .child(
          this.metricCard(
            'CONTEXT ≈',
            ctx.pct || ctx.used,
            ctx.window ? ctx.used + ' / ' + ctx.window : '容量未知',
            pctColor,
          ),
        )
        .child(
          this.metricCard(
            'CACHE HIT',
            cachePct(s),
            s.cacheKnown ? exact(s.cache) + ' read' : 'source incomplete',
            t.ansi2 || t.accent,
          ),
        ),
    );

    body.child(
      note(
        'Context 依主對話最近一次請求的輸入量估算，不含 Worker。上限是 CLI 回報的可用量，可能小於模型容量。',
        t.muted,
        10.5,
      ),
    );

    // Token Breakdown Row
    body.child(
      h_flex()
        .w_full()
        .px(12)
        .py(8)
        .gap(12)
        .rounded(8)
        .bg(t.background)
        .border_1()
        .border_color(t.border)
        .justify_between()
        .flex_wrap()
        .child(
          h_flex()
            .gap(5)
            .items_center()
            .child(text('Input', t.dim || t.muted, 10.5))
            .child(
              div().text_size(11).font_medium().text_color(t.foreground).child(exact(s.input)),
            ),
        )
        .child(
          h_flex()
            .gap(5)
            .items_center()
            .child(text('Output', t.dim || t.muted, 10.5))
            .child(
              div().text_size(11).font_medium().text_color(t.foreground).child(exact(s.output)),
            ),
        )
        .child(
          h_flex()
            .gap(5)
            .items_center()
            .child(text('Cache', t.dim || t.muted, 10.5))
            .child(
              div()
                .text_size(11)
                .font_medium()
                .text_color(t.foreground)
                .child(s.cacheKnown ? exact(s.cache) : '—'),
            ),
        ),
    );

    // Tools Breakdown Chips
    const kindEntries = Object.entries(s.kinds || {}).sort((a, b) => b[1] - a[1]);
    const toolSection = v_flex()
      .w_full()
      .gap(6)
      .child(
        row()
          .child(
            div()
              .text_size(10.5)
              .font_bold()
              .text_color(t.dim || t.muted)
              .child('TOOLS'),
          )
          .child(text(s.tools + ' calls', t.muted, 10.5)),
      );
    if (kindEntries.length) {
      const chips = h_flex().w_full().flex_wrap().gap(5);
      for (const [k, n] of kindEntries) {
        chips.child(
          div()
            .px(7)
            .py(2)
            .rounded(5)
            .bg(t.background)
            .border_1()
            .border_color(t.border)
            .text_size(10.5)
            .text_color(t.foreground)
            .child(k + ' ' + n),
        );
      }
      toolSection.child(chips);
    }
    body.child(toolSection);

    // Team Workers Section
    if (this.scope === 'team') {
      const workerBox = v_flex()
        .w_full()
        .gap(6)
        .child(
          row()
            .child(
              div()
                .text_size(10.5)
                .font_bold()
                .text_color(t.accent)
                .child('TEAM WORKERS · ' + (d.teamPartial ? '≥' : '') + short(workerTokens)),
            )
            .child(
              text(
                d.workers.length + ' runs' + (d.teamPartial ? ' (部分未回報)' : ''),
                t.muted,
                10.5,
              ),
            ),
        );

      if (d.workers.length) {
        workerBox.child(
          this.pager(
            d.workers,
            (r) => {
              const left = h_flex()
                .flex_1()
                .min_w(0)
                .items_center()
                .gap(6)
                .child(text((r.model || 'worker') + ' · ' + (r.role || ''), t.foreground, 11));
              const status = {
                done: '完成',
                approve: '通過',
                pass: '通過',
                request_changes: '退回',
                fail: '未通過',
                failed: '失敗',
                needs_decision: '待決策',
                running: '未結算',
              }[r.status];
              const passed = ['done', 'approve', 'pass'].includes(r.status);
              if (status || r.pending) {
                left.child(
                  div()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .bg(t.selected)
                    .text_size(9.5)
                    .text_color(passed ? t.ansi2 || t.accent : t.blocked || t.accent)
                    .child(status || '未結算'),
                );
              }
              if (r.task) left.child(text(r.task, t.muted, 10));
              return h_flex()
                .w_full()
                .px(10)
                .py(6)
                .gap(8)
                .items_center()
                .justify_between()
                .rounded(6)
                .bg(t.background)
                .border_1()
                .border_color(t.border)
                .child(left)
                .child(
                  h_flex()
                    .flex_none()
                    .gap(8)
                    .items_center()
                    .child(
                      div()
                        .text_size(11)
                        .font_medium()
                        .text_color(t.foreground)
                        .child((r.partial ? '≥ ' : '') + short(sum(r.stats))),
                    )
                    .child(text(r.stats.tools + ' tools', t.dim || t.muted, 10)),
                );
            },
            5,
          ),
        );
      }
      body.child(workerBox);
    }

    return body;
  }

  render() {
    if (this.overlay || this.panel) return this.pages();
    const d = this.data,
      t = palette();
    const sidebarWidth = nodeWidth('sidebar', 276);
    const narrow = sidebarWidth < 200;

    // Outer wrapper with subtle top divider
    const outer = v_flex()
      .size_full()
      .p(narrow ? 4 : 6)
      .bg(t.surface)
      .border_t(1)
      .border_color(t.border);

    const card = v_flex()
      .size_full()
      .rounded(8)
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .px(narrow ? 2 : 8)
      .py(narrow ? 4 : 5)
      .justify_between();

    if (d?.status !== 'ready') {
      const msg = {
        ...notices,
        unbound: '選擇 ' + providerMeta[d?.provider]?.label + ' Session',
      }[d?.status];

      if (narrow) {
        return outer.child(
          card
            .items_center()
            .justify_center()
            .gap(4)
            .child(text('用量', t.dim || t.muted, 9.5))
            .child(
              d?.status === 'unbound'
                ? pillButton('pick', '綁定', () => this.pick(), { accent: true, size: 9.5 })
                : text('—', t.muted, 10),
            ),
        );
      }

      return outer.child(
        card
          .justify_center()
          .gap(6)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(dot(d?.status === 'error' ? t.ansi1 || t.blocked : t.dim || t.muted, 6))
              .child(
                div()
                  .text_size(10.5)
                  .font_bold()
                  .text_color(t.dim || t.muted)
                  .child(d?.status === 'unbound' ? '對話' : 'TEAM MONITOR'),
              ),
          )
          .child(
            d?.status === 'unbound'
              ? pillButton('pick', msg, () => this.pick(), { accent: true, size: 11 })
              : text(msg || (this.terminal ? '讀取中…' : '請選取 Agent'), t.muted, 11),
          ),
      );
    }

    const flow = d.flows[0]?.retired ? null : d.flows[0];
    const ctx = contextInfo(d);
    const pctColor = gaugeColor(ctx.ratio, t);
    const track = (height) => {
      const bar = div().w_full().h(height).rounded(3).bg(t.surface).overflow_hidden();
      if (ctx.ratio == null) return bar;
      const width = `${Math.min(ctx.ratio, 100)}%`;
      return bar.child(div().h(height).rounded(3).w(width).bg(pctColor));
    };

    if (narrow) {
      card
        .items_center()
        .gap(3)
        .child(text('CTX', t.dim || t.muted, 9))
        .child(
          div()
            .text_size(11)
            .font_bold()
            .text_color(pctColor)
            .child(ctx.pct || ctx.brief),
        )
        .child(track(3))
        .child(
          pillButton('detail', '詳情', () => this.show(flow ? 'flow' : 'usage'), {
            active: true,
            size: 9.5,
          }),
        );
      if (flow) card.child(text(flowBadge(flow), t.dim || t.muted, 9));
      return outer.child(card);
    }

    card.gap(2).child(this.conversationRow(d));
    if (flow) card.child(flowStrip(flow, sidebarWidth, () => this.show('flow')));
    card.child(this.contextRow(ctx, pctColor, track(5))).child(this.turnRow(d));
    if (d.quota?.windows.length) card.child(quotaStrip(d.quota, () => this.show('quota')));
    return outer.child(card);
  }

  sidebarRow(id, open) {
    const t = palette();
    return pressable(row().id(id), open)
      .rounded(4)
      .hover((s) => s.bg(t.hover || t.raised));
  }

  conversationRow(d) {
    const t = palette();
    const line = this.sidebarRow('conversation', () => this.show('environment'));
    this.identity(line, d, 11);
    if (d.drift) {
      line
        .child(fixed('!', t.blocked, 11).font_bold())
        .tooltip('這段對話載入的內容和現在的設定不一樣');
    }
    return line.child(fixed('↗', t.accent, 11));
  }

  contextRow(ctx, color, bar) {
    const t = palette();
    const line = this.sidebarRow('context', () => this.show('usage'))
      .child(fixed('CTX', t.dim || t.muted, 10).font_bold())
      .child(fixed(ctx.brief, t.foreground, 10.5))
      .child(div().flex_1().min_w(0).child(bar));
    if (ctx.pct) line.child(fixed(ctx.pct, color, 10.5).font_bold());
    return line;
  }

  /** 開用量頁時也停在本輪，點進去看到的才是同一個數字。 */
  turnRow(d) {
    const t = palette();
    const total = (d.partial ? '≥' : '') + brief(sum(d.turn));
    return this.sidebarRow('turn', () => this.show('usage', 'turn'))
      .child(fixed(scopes.turn, t.dim || t.muted, 10).font_bold())
      .child(text(total + ' · ' + d.turn.tools + ' 次工具', t.foreground, 10.5));
  }
}
