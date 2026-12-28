import { div } from 'gpui-kit';
import { h_flex } from 'gpui-base';
import { theme } from 'herdr';

export const palette = () => /** @type {Record<string, `#${string}`>} */ (theme());

export const providerMeta = {
  claude: { label: 'Claude', color: '#d97757' },
  codex: { label: 'Codex', color: '#10a37f' },
  agy: { label: 'AGY', color: '#5b8def' },
};

export const agentLabel = ({ provider, accountLabel }) =>
  [providerMeta[provider].label, accountLabel].filter(Boolean).join(' ');

export function modelLabel(model, effort) {
  const [, family, major, minor] = model.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2})(?!\d))?/) ?? [];
  if (family) return capitalize(family) + ' ' + [major, minor].filter(Boolean).join('.');
  if (!model.startsWith('gemini-')) return model;
  const name = effort && model.endsWith('-' + effort) ? model.slice(0, -effort.length - 1) : model;
  return name.split('-').map(capitalize).join(' ');
}

const capitalize = (word) => word.charAt(0).toUpperCase() + word.slice(1);

export function gaugeColor(ratio, t) {
  if (ratio == null) return t.accent || '#89b4fa';
  if (ratio >= 85) return t.ansi1 || t.blocked || '#f38ba8';
  if (ratio >= 70) return t.blocked || '#fab387';
  return t.accent || '#89b4fa';
}

export const short = (n) =>
  n == null
    ? '—'
    : n >= 1e6
      ? (n / 1e6).toFixed(2) + 'M'
      : n >= 1000
        ? (n / 1000).toFixed(1) + 'k'
        : String(n);
/** 側欄只求一眼看懂，不留小數。 */
export const brief = (n) =>
  n == null
    ? '—'
    : n >= 999_500
      ? (n / 1e6).toFixed(1) + 'M'
      : n >= 1000
        ? Math.round(n / 1000) + 'k'
        : String(n);
// Herdr 的 JS 引擎沒有 Intl，toLocaleString 不會加千分位
export const exact = (n) => (n == null ? '—' : String(n).replace(/\B(?=(\d{3})+$)/g, ','));

export const duration = (ms) => {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return Math.floor(ms / 1000) + ' 秒';
  if (minutes < 60) return minutes + ' 分';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + ' 時 ' + (minutes % 60) + ' 分';
  return Math.floor(hours / 24) + ' 天 ' + (hours % 24) + ' 時';
};

export const text = (value, color, size = 11) =>
  div().min_w(0).truncate().text_size(size).text_color(color).child(value);
/** 空間不夠時保持完整，讓旁邊的 text 先縮短。 */
export const fixed = (value, color, size = 11) =>
  div().flex_none().text_size(size).text_color(color).child(value);
/** 說明文字要看得完整，讓它換行。 */
export const note = (value, color, size = 11) =>
  div().w_full().min_w(0).text_size(size).text_color(color).child(value);
export const row = () => h_flex().w_full().items_center().justify_between().gap(6);
export const dot = (color, size = 6) => div().size(size).rounded(size).flex_none().bg(color);

/** 視窗可以從任何空白處拖曳，控制項要攔下按壓才不會變成拖視窗。 */
export const pressable = (element, click) =>
  element
    .cursor_pointer()
    .on_mouse_down('left', (_, cx) => cx.stop_propagation())
    .on_click((_, cx) => click(cx));

export const pillButton = (
  id,
  label,
  click,
  { active = false, accent = false, size = 11 } = {},
) => {
  const t = palette();
  const bg = accent ? t.selected : active ? t.raised : t.surface;
  const fg = accent ? t.accent : active ? t.foreground : t.muted;
  return pressable(div().id(id), click)
    .flex_none()
    .rounded(5)
    .px(size < 10 ? 3 : 7)
    .py(3)
    .bg(bg)
    .border_1()
    .border_color(accent || active ? t.border : '#00000000')
    .hover((s) => s.bg(t.hover || t.raised).text_color(t.foreground))
    .child(text(label, fg, size));
};
