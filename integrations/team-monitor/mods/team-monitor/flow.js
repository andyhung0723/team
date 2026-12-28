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
};
const states = {
  done: { mark: '✓', label: '', color: 'done' },
  rejected: { mark: '✗', label: '退回', color: 'ansi1' },
  accepted: { mark: '✓', label: '已接受', color: 'done' },
  failed: { mark: '✗', label: '失敗', color: 'ansi1' },
  awaiting: { mark: '!', label: '等你', color: 'blocked' },
  paused: { mark: '‖', label: '暫停', color: 'blocked' },
  running: { mark: '●', label: '執行中', color: 'working' },
  waiting: { mark: '!', label: '等你核准', color: 'blocked' },
  lost: { mark: '?', label: '中斷', color: 'unknown' },
  next: { mark: '○', label: '下一步', color: 'accent' },
  todo: { mark: '○', label: '', color: 'dim' },
};
const statuses = {
  ready: { label: '等待派工', color: 'accent' },
  running: { label: '執行中', color: 'working' },
  waiting: { label: '等你核准', color: 'blocked' },
  paused: { label: '暫停', color: 'blocked' },
  awaiting_approval: { label: '等你核准規格', color: 'blocked' },
  blocked: { label: '等你決定', color: 'blocked' },
  approved: { label: '全部通過', color: 'done' },
  done: { label: '完成', color: 'done' },
  rejected: { label: '退回', color: 'ansi1' },
  failed: { label: '失敗', color: 'ansi1' },
  lost: { label: '紀錄中斷', color: 'unknown' },
};
const tiers = { light: '輕量流程', standard: '標準流程', complex: '完整流程' };
const reasons = {
  needs_decision: 'Worker 需要你決定',
  failed: 'Worker 執行失敗',
};
const hints = {
  waiting: 'Worker 在等你核准，點節點開啟終端機',
  lost: '找不到執行中的 Worker，紀錄停在這個階段，可以請主對話接回',
};

const approvalNotes = {
  todo: '規劃完由你決定',
  awaiting: '看過規格再決定',
  done: '你已經核准',
};

const COLUMNS = 4;
const STRIP_LENGTH = 4;
const NODE = { width: 132, height: 78, gapX: 26, gapY: 30 };

export const phaseLabel = (phase) => phases[phase] ?? phase;
const isTest = (phase) => /test|e2e/.test(phase);
const stateLabel = (node) =>
  node.state === 'rejected' && isTest(node.phase) ? '未通過' : states[node.state].label;

export const stallLabel = (flow) =>
  flow.status === 'lost'
    ? hints.lost
    : (reasons[flow.reason] ?? flow.reason ?? statuses[flow.status].label);

const isLive = (state) => ['running', 'waiting'].includes(state);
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
    const repair = previous?.state === 'rejected' && !node.end;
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
export function currentRound(nodes, length = STRIP_LENGTH) {
  const started = nodes.findLastIndex((node) => node.state !== 'todo');
  const rejected = nodes.slice(0, started).findLastIndex((node) => node.state === 'rejected');
  const round = nodes.slice(rejected + 1);
  const current = started - rejected - 1;
  const offset = Math.min(Math.max(current - 1, 0), Math.max(round.length - length, 0));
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
  const { mark, color } = states[node.state];
  const planned = node.attempts === 0;
  const highlighted = !['done', 'todo'].includes(node.state);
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
        .text_color(node.state === 'todo' ? t.dim : t.foreground)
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
        .child([stateLabel(node), mark].filter(Boolean).join(' ')),
      node.state === 'running',
    ),
  );
  box.child(title);

  if (planned)
    return box.child(
      text(node.phase === 'approval' ? approvalNotes[node.state] : '尚未派工', t.dim, 10),
    );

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

function endBox(item, status) {
  const t = palette();
  const { label, color } = statuses[status];
  return place(h_flex(), item)
    .items_center()
    .gap(6)
    .px(6)
    .child(dot(t[color], 8))
    .child(div().text_size(12).font_bold().text_color(t[color]).child(label));
}

function chart(flow, columns) {
  const t = palette();
  const finished = ['approved', 'blocked'].includes(flow.status);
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
    board.child(item.node.end ? endBox(item, flow.status) : stageBox(item, index)),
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

export function flowPage(flows, selected, select, width) {
  const t = palette();
  if (!flows.length) {
    return v_flex()
      .size_full()
      .items_center()
      .justify_center()
      .child(text('這個對話還沒有 Team 派工', t.muted, 12));
  }
  const index = Math.max(
    flows.findIndex((flow) => flow.task === selected),
    0,
  );
  const flow = flows[index];
  const { label, color } = statuses[flow.status];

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
      select(flows[(index + step + flows.length) % flows.length].task, cx);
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

  const summary = [
    tiers[flow.tier] ?? (flow.nodes.some((node) => node.parallel) ? '平行派工' : '單次派工'),
    usage(flow) + (flow.tokens ? ' tokens' : ''),
    'Worker 合計 ' + duration(flow.nodes.reduce((sum, node) => sum + elapsed(node), 0)),
  ].join(' · ');
  const reason = hints[flow.status] ?? reasons[flow.reason] ?? flow.reason;
  const page = v_flex()
    .w_full()
    .gap(12)
    .child(
      v_flex()
        .w_full()
        .gap(4)
        .child(heading)
        .child(text(summary, t.muted, 11)),
    );
  if (reason) page.child(note(reason, t[color], 11));
  if (flow.budget) page.child(budgetBar(flow));
  return page.child(chart(flow, columnsFor(width)));
}

export function flowStrip(flow, open) {
  const t = palette();
  // 等你核准規格時多了「等你」兩個字，少放一個階段才不會被切掉
  const asking = flow.status === 'awaiting_approval';
  const { nodes, current } = currentRound(flow.nodes, asking ? STRIP_LENGTH - 1 : STRIP_LENGTH);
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
    .border_color(statuses[flow.status].color === 'blocked' ? t.blocked : t.border)
    .hover((s) => s.bg(t.hover))
    .tooltip(flow.task + ' · ' + statuses[flow.status].label);
  nodes.forEach((node, index) => {
    const { mark, color } = states[node.state];
    if (index) strip.child(text(node.parallel ? '∥' : '─', t.dim, 9));
    const running = node.state === 'running';
    const name = phaseLabel(node.phase);
    strip.child(
      h_flex()
        .flex_none()
        .gap(3)
        .text_size(10)
        .text_color(index === current ? t.foreground : t.muted)
        .child(node.state === 'awaiting' ? name + ' ' + states.awaiting.label : name)
        .child(pulse(div().text_color(t[color]).child(mark), running)),
    );
  });
  return strip;
}

export function flowBadge(flow) {
  const { nodes, current } = currentRound(flow.nodes);
  const { phase, state } = nodes[current];
  return phaseLabel(phase) + states[state].mark;
}
