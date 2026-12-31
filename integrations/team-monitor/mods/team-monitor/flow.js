import { div, PathBuilder } from 'gpui-kit';
import { h_flex, v_flex } from 'gpui-base';
import { run } from 'herdr';
import { dot, duration, note, palette, pillButton, pressable, row, short, text } from './ui.js';

const phases = {
  plan: '規劃',
  design: '設計',
  draw: '繪圖',
  'plan-review': '審查規劃',
  revise: '修訂規劃',
  redesign: '修訂設計',
  redraw: '重新繪圖',
  'plan-recheck': '複審規劃',
  approval: '核准規格',
  implement: '實作',
  test: '測試',
  e2e: '最後驗證',
  review: '審查',
  security: '資安審查',
  fix: '修正',
  retest: '重測',
  'e2e-retest': '重新驗證',
  're-review': '複審',
  'security-recheck': '資安複審',
  explore: '探索',
  search: '搜尋',
  research: '研究',
  debug: '除錯',
  discuss: '討論',
  deliver: '交付',
  parallel: '同時進行',
  report: '核對回報',
};
/** 狀態由 Team 決定，名稱和意思見 docs/progress.md。next 是面板自己標的下一步。 */
const states = {
  done: { mark: '✓', label: '', color: 'done' },
  changes_requested: { mark: '✗', label: '退回', color: 'ansi1' },
  accepted: { mark: '✓', label: '已接受', color: 'done' },
  failed: { mark: '✗', label: '失敗', color: 'ansi1' },
  awaiting_approval: { mark: '!', label: '等你', color: 'blocked' },
  needs_decision: { mark: '‖', label: '等你決定', color: 'blocked' },
  paused: { mark: '‖', label: '暫停', color: 'blocked' },
  started: { mark: '●', label: '已開始', color: 'working' },
  running: { mark: '●', label: '執行中', color: 'working' },
  waiting_permission: { mark: '!', label: '等你核准', color: 'blocked' },
  lost: { mark: '?', label: '中斷', color: 'unknown' },
  unknown: { mark: '?', label: '無法確認', color: 'unknown' },
  next: { mark: '○', label: '下一步', color: 'accent' },
  pending: { mark: '○', label: '', color: 'dim' },
};
const statuses = {
  ready: { label: '等待派工', color: 'accent' },
  started: { label: '已開始', color: 'working' },
  running: { label: '執行中', color: 'working' },
  waiting_permission: { label: '等你核准', color: 'blocked' },
  paused: { label: '暫停', color: 'blocked' },
  awaiting_approval: { label: '等你核准規格', color: 'blocked' },
  needs_decision: { label: '等你決定', color: 'blocked' },
  done: { label: '完成', color: 'done' },
  changes_requested: { label: '退回', color: 'ansi1' },
  failed: { label: '失敗', color: 'ansi1' },
  lost: { label: '紀錄中斷', color: 'unknown' },
  unknown: { label: '無法確認', color: 'unknown' },
};
const passed = { label: '全部通過', color: 'done' };
const tiers = { light: '輕量流程', standard: '標準流程', complex: '完整流程' };
const reasons = {
  needs_decision: 'Worker 需要你決定',
  failed: 'Worker 執行失敗',
  launch_failed: 'Worker 沒有啟動',
  install_failed: '相依套件裝不起來，Worker 沒有啟動',
  timed_out: '超過時限，Worker 被中止',
  terminated: 'Worker 的終端機或程式被關掉了',
  cli_error: 'Worker 的 CLI 回報錯誤',
  quota_exhausted: '額度用完了',
  invalid_report: 'Worker 做完了，但沒有交出格式正確的回報',
  commit_failed: 'Worker 做完了，但改動沒有 commit 成功',
  out_of_bounds: 'Worker 動了不該動的檔案，已經還原',
};
const hints = {
  started: '主對話開始做這一步了，做完了沒有要看對話',
  waiting_permission: 'Worker 在等你核准，點節點開啟終端機',
  lost: '找不到執行中的 Worker，紀錄停在這個階段，可以請主對話接回',
  unknown: '連不上 Herdr，無法確認 Worker 現在的狀況',
};

const approvalNotes = {
  pending: '規劃完由你決定',
  awaiting_approval: '看過規格再決定',
  done: '你已經核准',
};

const COLUMNS = 4;
const STRIP_LENGTH = 4;
/** 側欄的邊到階段文字之間的內距，兩邊合計，再加一點餘裕。 */
const STRIP_MARGIN = 58;
const NODE = { width: 132, height: 78, gapX: 26, gapY: 30 };

export const phaseLabel = (phase) => phases[phase] ?? phase;
const isTest = (phase) => /test|e2e/.test(phase);
/** Team 之後可能多出新的狀態。 */
const lookOf = (node) => states[node.state] ?? states.unknown;
const statusOf = (flow) =>
  flow.tier && flow.status === 'done' ? passed : (statuses[flow.status] ?? statuses.unknown);
export const stageLabel = (node) =>
  node.state === 'changes_requested' && isTest(node.phase) ? '未通過' : lookOf(node).label;
export const flowLabel = (flow) => statusOf(flow).label;

export const stallLabel = (flow) =>
  flow.status === 'lost' ? hints.lost : (reasons[flow.reason] ?? flow.reason ?? flowLabel(flow));

const isLive = (state) => ['running', 'waiting_permission'].includes(state);
export const isActive = (flow) => isLive(flow.status);

/** 右側面板可以拉得很窄，放得下幾欄就排幾欄。 */
export const columnsFor = (width) =>
  Math.min(Math.max(Math.floor((width + NODE.gapX) / (NODE.width + NODE.gapX)), 1), COLUMNS);

/** 退回後另起一列，修正迴圈才看得出來。 */
export function arrange(nodes, columns = COLUMNS) {
  let line = 0;
  let column = -1;
  return nodes.map((node, index) => {
    const previous = nodes[index - 1];
    const repair = previous?.state === 'changes_requested' && !node.end;
    column += 1;
    if (repair || column === columns) {
      line += 1;
      column = 0;
    }
    const link = repair ? 'repair' : column ? 'next' : 'wrap';
    return { node, line, column, link: !previous || node.parallel ? null : link };
  });
}

/** 側欄放不下整張圖，只取目前這一輪、目前階段附近的節點。 */
export function currentRound({ nodes, phase }, length = STRIP_LENGTH) {
  const started = nodes.map((node) => node.state !== 'pending');
  // 主對話可能先讀了下一步的說明，最後一個不一定是目前的
  const known = nodes.findLastIndex((node, index) => started[index] && node.phase === phase);
  const position = Math.max(known < 0 ? started.lastIndexOf(true) : known, 0);
  const rejected = nodes
    .slice(0, position)
    .findLastIndex((node) => node.state === 'changes_requested');
  const round = nodes.slice(rejected + 1);
  const current = position - rejected - 1;
  const before = Math.min(current, length - 1, 1);
  const offset = Math.min(current - before, Math.max(round.length - length, 0));
  return { nodes: round.slice(offset, offset + length), current: current - offset };
}

const corner = ({ column, line }) => ({
  x: column * (NODE.width + NODE.gapX),
  y: line * (NODE.height + NODE.gapY),
});

const layer = (path, color) => window.paint_path(path, color).absolute().top(0).left(0).size_full();

function connector(from, to, color) {
  const start = corner(from);
  const end = corner(to);
  const line = PathBuilder.stroke(1.5);
  if (to.link === 'repair') line.dash_array([4, 3]);
  const head = PathBuilder.fill();
  if (to.link === 'next') {
    const y = start.y + NODE.height / 2;
    line.move_to(start.x + NODE.width + 3, y).line_to(end.x - 7, y);
    head
      .move_to(end.x - 2, y)
      .line_to(end.x - 8, y - 4)
      .line_to(end.x - 8, y + 4);
  } else {
    const fromX = start.x + NODE.width / 2;
    const toX = end.x + NODE.width / 2;
    const middle = end.y - NODE.gapY / 2;
    line
      .move_to(fromX, start.y + NODE.height + 3)
      .line_to(fromX, middle)
      .line_to(toX, middle)
      .line_to(toX, end.y - 7);
    head
      .move_to(toX, end.y - 2)
      .line_to(toX - 4, end.y - 8)
      .line_to(toX + 4, end.y - 8);
  }
  return [layer(line.build(), color), layer(head.close().build(), color)];
}

const place = (element, item) => {
  const { x, y } = corner(item);
  return element.absolute().left(x).top(y).w(NODE.width).h(NODE.height);
};

const pulse = (element, active) =>
  active ? element.loop('opacity', { from: 0.35, to: 1, period: 1400 }) : element;

const elapsed = (node) => node.elapsedMs + (isLive(node.state) ? Date.now() - node.startedAt : 0);

/** Headless 派工要到結束才回報 token，執行中只有工具次數是即時的。 */
function usage({ tokens, partial, tools = 0 }) {
  if (tokens || !partial) return (partial ? '≥' : '') + short(tokens);
  return tools ? tools + ' 次工具' : '用量待回報';
}

function stageBox(item, index) {
  const t = palette();
  const { node } = item;
  const { mark, color } = lookOf(node);
  const planned = node.attempts === 0;
  const highlighted = !['done', 'pending'].includes(node.state);
  const box = place(v_flex().id('stage-' + index), item)
    .px(10)
    .py(8)
    .justify_between()
    .rounded(8)
    .bg(t.background)
    .border_1()
    .border_color(highlighted ? t[color] : t.border);

  const name = h_flex()
    .min_w(0)
    .items_center()
    .gap(4)
    .child(
      div()
        .min_w(0)
        .truncate()
        .text_size(12)
        .font_bold()
        .text_color(node.state === 'pending' ? t.dim : t.foreground)
        .child(phaseLabel(node.phase)),
    );
  if (node.attempts > 1) name.child(text('×' + node.attempts, t.muted, 10));
  const title = row().child(name);
  title.child(
    pulse(
      h_flex()
        .flex_none()
        .gap(3)
        .text_size(10.5)
        .text_color(t[color])
        .child([stageLabel(node), mark].filter(Boolean).join(' ')),
      node.state === 'running',
    ),
  );
  box.child(title);

  if (planned)
    return box.child(
      text(node.phase === 'approval' ? approvalNotes[node.state] : '尚未派工', t.dim, 10),
    );
  if (node.own) return box.child(text('主對話', t.muted, 10));

  const footer = row().child(
    text(usage(node) + ' · ' + duration(elapsed(node)), t.foreground, 10.5),
  );
  if (node.terminal) footer.child(text('↗', t.accent, 11));
  box.child(text([node.model, node.effort].filter(Boolean).join(' · '), t.muted, 10)).child(footer);
  if (!node.terminal) return box;
  return pressable(box, () => run('terminal.peek', { terminal: node.terminal }))
    .hover((s) => s.bg(t.hover))
    .tooltip('預覽 Worker 終端機');
}

function endBox(item, flow) {
  const t = palette();
  const { label, color } = statusOf(flow);
  return place(h_flex(), item)
    .items_center()
    .gap(6)
    .px(6)
    .child(dot(t[color], 8))
    .child(div().text_size(12).font_bold().text_color(t[color]).child(label));
}

function chart(flow, columns) {
  const t = palette();
  const finished = flow.tier && ['done', 'needs_decision'].includes(flow.status);
  const items = arrange(finished ? [...flow.nodes, { end: true }] : flow.nodes, columns);
  const height = (items.at(-1).line + 1) * (NODE.height + NODE.gapY) - NODE.gapY;
  const board = div()
    .relative()
    .flex_none()
    .w(columns * (NODE.width + NODE.gapX) - NODE.gapX)
    .h(height);
  items.forEach((item, index) => {
    if (!item.link) return;
    const color = item.link === 'repair' ? t.blocked : t.dim;
    for (const part of connector(items[index - 1], item, color)) board.child(part);
  });
  items.forEach((item, index) =>
    board.child(item.node.end ? endBox(item, flow) : stageBox(item, index)),
  );
  return board;
}

function budgetBar(flow) {
  const t = palette();
  const ratio = Math.round((100 * flow.tokens) / flow.budget);
  const color = ratio >= 100 ? t.ansi1 : ratio >= 80 ? t.blocked : t.accent;
  return v_flex()
    .w_full()
    .gap(4)
    .child(
      row()
        .child(text('Token 預算', t.dim, 10))
        .child(text(short(flow.tokens) + ' / ' + short(flow.budget), t.muted, 10)),
    )
    .child(
      div()
        .w_full()
        .h(4)
        .rounded(2)
        .bg(t.surface)
        .child(
          div()
            .h(4)
            .rounded(2)
            .w(`${Math.min(ratio, 100)}%`)
            .bg(color),
        ),
    );
}

function summaryOf(flow) {
  if (flow.nodes.every((node) => node.own)) return '主對話自己做';
  return [
    tiers[flow.tier] ?? (flow.nodes.some((node) => node.parallel) ? '平行派工' : '單次派工'),
    usage(flow) + (flow.tokens ? ' tokens' : ''),
    'Worker 合計 ' + duration(flow.nodes.reduce((sum, node) => sum + elapsed(node), 0)),
  ].join(' · ');
}

export function flowPage({ flows, flowProblem }, selected, select, width) {
  const t = palette();
  if (!flows.length) {
    return v_flex()
      .size_full()
      .items_center()
      .justify_center()
      .child(
        flowProblem
          ? note(flowProblem, t.blocked, 12)
          : text('這個對話最近 7 天沒有 Team 任務', t.muted, 12),
      );
  }
  const index = Math.max(
    flows.findIndex((flow) => flow.id === selected),
    0,
  );
  const flow = flows[index];
  const { label, color } = statusOf(flow);

  const title = h_flex()
    .min_w(0)
    .items_center()
    .gap(8)
    .child(pulse(dot(t[color], 8), flow.status === 'running'))
    .child(
      div().min_w(0).truncate().text_size(13).font_bold().text_color(t.foreground).child(flow.task),
    )
    .child(text(label, t[color], 11));
  const heading = row().child(title);
  if (flows.length > 1) {
    const move = (step) => (cx) =>
      select(flows[(index + step + flows.length) % flows.length].id, cx);
    heading.child(
      h_flex()
        .flex_none()
        .items_center()
        .gap(6)
        .child(pillButton('newer', '‹', move(-1), { size: 10.5 }))
        .child(text(index + 1 + ' / ' + flows.length, t.muted, 10.5))
        .child(pillButton('older', '›', move(1), { size: 10.5 })),
    );
  }

  const reason = hints[flow.status] ?? reasons[flow.reason] ?? flow.reason;
  const page = v_flex()
    .w_full()
    .gap(12)
    .child(
      v_flex()
        .w_full()
        .gap(4)
        .child(heading)
        .child(text(summaryOf(flow), t.muted, 11)),
    );
  if (reason) page.child(note(reason, t[color], 11));
  if (flow.budget) page.child(budgetBar(flow));
  return page.child(chart(flow, columnsFor(width)));
}

function stripLabel(node) {
  const words = [phaseLabel(node.phase)];
  if (node.state === 'awaiting_approval') words.push(stageLabel(node));
  if (node.own) words.push('主對話');
  return words.join(' ');
}

/** 照字數估的，算寬一點，寧可少放一個階段。 */
function stripWidth(nodes) {
  const labels = nodes.map(stripLabel);
  const words = labels.map(
    (label) => 10 * label.replaceAll(' ', '').length + 3 * label.includes(' '),
  );
  return words.reduce((sum, width) => sum + width + 13, 15 * (nodes.length - 1));
}

/** 放得下幾個階段就放幾個，再窄也留著目前的階段。 */
function roundThatFits(flow, width) {
  const rounds = [STRIP_LENGTH, 3, 2, 1].map((length) => currentRound(flow, length));
  return rounds.find(({ nodes }) => stripWidth(nodes) <= width) ?? rounds.at(-1);
}

export function flowStrip(flow, sidebarWidth, open) {
  const t = palette();
  const { nodes, current } = roundThatFits(flow, sidebarWidth - STRIP_MARGIN);
  const strip = pressable(h_flex().id('flow'), open)
    .w_full()
    .h(24)
    .px(7)
    .items_center()
    .justify_between()
    .gap(3)
    .rounded(6)
    .overflow_hidden()
    .bg(t.surface)
    .border_1()
    .border_color(statusOf(flow).color === 'blocked' ? t.blocked : t.border)
    .hover((s) => s.bg(t.hover))
    .tooltip(flow.task + ' · ' + flowLabel(flow));
  nodes.forEach((node, index) => {
    const { mark, color } = lookOf(node);
    if (index) strip.child(text(node.parallel ? '∥' : '─', t.dim, 9));
    const running = node.state === 'running';
    strip.child(
      h_flex()
        .flex_none()
        .gap(3)
        .text_size(10)
        .text_color(index === current ? t.foreground : t.muted)
        .child(stripLabel(node))
        .child(pulse(div().text_color(t[color]).child(mark), running)),
    );
  });
  return strip;
}

export function flowBadge(flow) {
  const { nodes, current } = currentRound(flow);
  const node = nodes[current];
  return phaseLabel(node.phase) + lookOf(node).mark;
}
