import { div } from 'gpui-kit';
import { h_flex, v_flex } from 'gpui-base';
import {
  dot,
  duration,
  gaugeColor,
  note,
  palette,
  pillButton,
  pressable,
  providerMeta,
  row,
  text,
} from './ui.js';

const HOUR = 60;
const DAY = 24 * HOUR;

const windowLabel = ({ minutes }) => {
  if (minutes == null) return '額外';
  return minutes < DAY ? minutes / HOUR + 'h' : minutes / DAY + 'd';
};

const updated = ({ at }) => {
  const age = Date.now() - at;
  return age < 60_000 ? '剛剛更新' : duration(age) + '前更新';
};

const money = (value, currency) =>
  (currency === 'USD' ? '$' : (currency ?? '') + ' ') + value.toFixed(value % 1 ? 2 : 0);

function remaining(item) {
  if (item.expired) return '已過重置時間';
  if (item.limit)
    return money(item.spent, item.currency) + ' / ' + money(item.limit, item.currency);
  return item.resetsAt ? duration(item.resetsAt - Date.now()) + '後重置' : '';
}

/** 過了重置時間，舊的百分比就不能當成目前用量。 */
const percent = (item) => (item.expired ? '—' : item.used + '%');

function bar(item, height) {
  const t = palette();
  const track = div().flex_1().min_w(0).h(height).rounded(height).bg(t.raised).overflow_hidden();
  if (item.expired || !item.used) return track;
  return track.child(
    div()
      .h(height)
      .rounded(height)
      .w(`${Math.min(item.used, 100)}%`)
      .bg(gaugeColor(item.used, t)),
  );
}

function card(entry, isCurrent, width) {
  const t = palette();
  const { label, color } = providerMeta[entry.provider];
  const title = h_flex()
    .min_w(0)
    .items_center()
    .gap(6)
    .child(dot(color, 7))
    .child(div().flex_none().text_size(12).font_bold().text_color(t.foreground).child(label));
  if (entry.label) title.child(text(entry.label, t.muted, 11));
  if (isCurrent) title.child(text('目前', t.accent, 10));

  const status = entry.failed ? '讀取失敗' : entry.at ? updated(entry) : '';
  const box = v_flex()
    .w(width)
    .min_h(92)
    .p(12)
    .gap(9)
    .rounded(8)
    .bg(t.background)
    .border_1()
    .border_color(isCurrent ? t.accent : t.border)
    .child(
      row()
        .child(title)
        .child(text(status, entry.failed ? t.blocked : t.dim, 10)),
    );
  if (!entry.windows.length) return box.child(text('尚無紀錄', t.dim, 11));
  for (const item of entry.windows) {
    box.child(
      h_flex()
        .w_full()
        .items_center()
        .gap(8)
        .child(div().w(26).flex_none().text_size(10.5).text_color(t.muted).child(windowLabel(item)))
        .child(bar(item, 5))
        .child(
          div()
            .w(32)
            .flex_none()
            .text_size(11)
            .font_bold()
            .text_color(item.expired ? t.dim : gaugeColor(item.used, t))
            .child(percent(item)),
        )
        .child(
          div()
            .w(108)
            .flex_none()
            .truncate()
            .text_size(10)
            .text_color(t.muted)
            .child(remaining(item)),
        ),
    );
  }
  return box;
}

const CARD = { width: 290, gap: 10 };

function cardWidth(width) {
  const columns = Math.max(Math.floor((width + CARD.gap) / (CARD.width + CARD.gap)), 1);
  return Math.floor((width - CARD.gap * (columns - 1)) / columns);
}

export function quotaPage(entries, current, refreshing, refresh, width) {
  const t = palette();
  if (!entries) {
    return v_flex()
      .size_full()
      .items_center()
      .justify_center()
      .child(text('讀取中…', t.muted, 12));
  }
  const isCurrent = (entry) =>
    entry.provider === current?.provider && entry.account === current?.account;
  const grid = h_flex().w_full().flex_wrap().items_start().gap(CARD.gap);
  for (const entry of entries) grid.child(card(entry, isCurrent(entry), cardWidth(width)));
  const heading = row().child(
    note('已用比例。Claude 和 Codex 取自本機紀錄，該帳號有使用時才會更新。', t.muted, 11),
  );
  if (entries.some((entry) => entry.provider === 'agy')) {
    heading.child(
      refreshing
        ? text('更新中…', t.muted, 10.5)
        : pillButton('refresh', '更新 AGY', refresh, { size: 10.5 }),
    );
  }
  return v_flex().w_full().gap(12).child(heading).child(grid);
}

export function quotaStrip(entry, open) {
  const t = palette();
  const strip = pressable(h_flex().id('quota'), open)
    .w_full()
    .items_center()
    .gap(12)
    .rounded(4)
    .hover((s) => s.bg(t.hover))
    .tooltip(
      [providerMeta[entry.provider].label, entry.label, updated(entry)].filter(Boolean).join(' · '),
    );
  for (const item of entry.windows.filter(({ minutes }) => minutes != null)) {
    strip.child(
      h_flex()
        .flex_1()
        .min_w(0)
        .items_center()
        .gap(5)
        .child(text(windowLabel(item), t.dim, 9.5))
        .child(bar(item, 4))
        .child(
          div()
            .flex_none()
            .text_size(10)
            .font_medium()
            .text_color(item.expired ? t.dim : gaugeColor(item.used, t))
            .child(percent(item)),
        ),
    );
  }
  return strip;
}
