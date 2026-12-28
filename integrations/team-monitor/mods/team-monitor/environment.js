import { div } from 'gpui-kit';
import { TextView, h_flex, v_flex } from 'gpui-base';
import { home } from 'herdr';
import { fixed, note, palette, pillButton, pressable, row, text } from './ui.js';

const ruleScopes = { user: '全域', project: '專案', folder: '子目錄', memory: '記憶' };
const skillGroups = { own: '自己的', plugin: '外掛', claudeai: 'claude.ai', builtin: '內建' };
const serverSources = {
  settings: '設定檔',
  plugin: '外掛',
  claudeai: 'claude.ai',
  chatgpt: 'ChatGPT',
  builtin: '內建',
};
const serverStatuses = {
  ready: { label: '可用', color: 'foreground' },
  signin: { label: '要登入', color: 'blocked' },
  failed: { label: '連線失敗', color: 'ansi1' },
  pending: { label: '連線中', color: 'muted' },
  unloaded: { label: '沒載入', color: 'dim' },
};
const conversationFields = {
  id: 'Session ID',
  folder: '資料夾',
  file: '紀錄檔',
  resume: '接回指令',
};
const changeKinds = { plugin: '外掛', mcp: 'MCP' };
const changeStates = {
  removed: '設定已移除，這段還載著',
  added: '設定已啟用，這段沒載入',
};
const explanations = {
  settings: 'AGY 不會記錄載入了什麼。下面是設定檔的內容，不代表這段對話已經載入。',
  missing: '這段對話沒有留下載入紀錄，可能是舊版 CLI 開的。流程、用量和額度不受影響。',
  failed: '讀不到載入紀錄或設定檔，可能是 CLI 改版了。流程、用量和額度不受影響。',
};
const FOLDED = 6;

const tilde = (value) => value.replaceAll(home() + '/', '~/');
const isOutdated = (rule) => ['changed', 'missing'].includes(rule.state);

const frame = (color) => {
  const t = palette();
  return v_flex()
    .w_full()
    .px(10)
    .py(6)
    .gap(2)
    .rounded(8)
    .bg(t.background)
    .border_1()
    .border_color(color ?? t.border);
};

const heading = (label, summary) => {
  const t = palette();
  const line = row().child(fixed(label, t.foreground, 11).font_bold());
  return summary ? line.child(text(summary, t.muted, 10.5)) : line;
};

function badge(label) {
  const t = palette();
  return div()
    .flex_none()
    .px(5)
    .py(1)
    .rounded(4)
    .bg(t.selected)
    .text_size(9.5)
    .text_color(t.muted)
    .child(label);
}

const line = (tag, name) => {
  const left = h_flex().flex_1().min_w(0).items_center().gap(6);
  if (tag) left.child(badge(tag));
  return row()
    .min_h(22)
    .child(left.child(text(name, palette().foreground, 11)));
};

const link = (id, element, open) =>
  pressable(element.id(id), open)
    .rounded(4)
    .hover((s) => s.bg(palette().hover || palette().raised));

/** 沒有紀錄和真的沒有是兩回事。 */
function section(label, items, summary, render) {
  const t = palette();
  const box = v_flex().w_full().gap(5);
  const known = items?.length;
  box.child(heading(label, known ? summary : null));
  const list = frame();
  if (!known) return box.child(list.child(text(items ? '沒有載入' : '沒有紀錄', t.dim, 10.5)));
  items.forEach((item, index) => list.child(render(item, index)));
  return box.child(list);
}

function conversationSection(conversation, view) {
  const t = palette();
  const fields = Object.entries(conversationFields);
  const everything = fields.map(([key, label]) => label + '：' + conversation[key]);
  const copyAll = (cx) => view.copy('all', [view.identity, ...everything].join('\n'), cx);
  const title = row()
    .child(fixed('對話', t.foreground, 11).font_bold())
    .child(
      pillButton('copy-all', view.copied === 'all' ? '已複製' : '全部複製', copyAll, { size: 10 }),
    );
  const list = frame();
  for (const [key, label] of fields) {
    const value = conversation[key];
    const copied = view.copied === key;
    list.child(
      link('copy-' + key, row().min_h(22), (cx) => view.copy(key, value, cx))
        .tooltip(value)
        .child(fixed(label, t.muted, 10.5).w(60))
        .child(text(tilde(value), t.foreground, 10.5).flex_1())
        .child(fixed(copied ? '已複製' : '複製', copied ? t.accent : t.dim, 10.5)),
    );
  }
  return v_flex().w_full().gap(5).child(title).child(list);
}

function changeBox(changes) {
  const t = palette();
  const box = frame(t.blocked).child(
    note('和現在的設定不一樣，重開這段對話才會更新', t.blocked, 11).font_bold(),
  );
  for (const { name, kind, state } of changes) {
    box.child(
      row()
        .flex_wrap()
        .min_h(20)
        .child(text(name + ' ' + changeKinds[kind], t.foreground, 10.5))
        .child(fixed(changeStates[state], t.muted, 10.5)),
    );
  }
  return box;
}

function outdatedBox(rules, provider) {
  const t = palette();
  const when = provider === 'claude' ? '壓縮或重開後' : '重開後';
  const box = frame(t.blocked).child(note('這段對話還在用舊版規則', t.blocked, 11).font_bold());
  for (const { scope, name, state } of rules) {
    const reason =
      state === 'missing' ? ` 已經刪除，${when}才會消失。` : ` 在載入後改過，${when}才會用新的。`;
    box.child(note(ruleScopes[scope] + ' ' + name + reason, t.muted, 10.5));
  }
  return box;
}

function ruleRow(rule, index, open) {
  const t = palette();
  const color = isOutdated(rule) ? t.blocked : t.muted;
  return link('rule-' + index, line(ruleScopes[rule.scope], rule.name), (cx) =>
    open({ kind: 'rule', rule }, cx),
  ).child(fixed(rule.lines + ' 行 ›', color, 10.5));
}

function serverRow({ source, name, status, tools }) {
  const element = line(serverSources[source], name);
  if (!status) return element;
  const { label, color } = serverStatuses[status];
  const value = tools == null ? label : tools + ' 個工具';
  return element.child(fixed(value, palette()[color], 10.5));
}

function serverSummary(servers) {
  const counts = Object.entries(serverStatuses)
    .map(([key, { label }]) => [servers.filter(({ status }) => status === key).length, label])
    .filter(([count]) => count)
    .map(([count, label]) => count + ' ' + label);
  return counts.join(' · ') || servers.length + ' 台';
}

function pluginRow({ name, skills, servers }) {
  const parts = [skills && skills + ' 個 skill', servers && servers + ' 台 MCP'].filter(Boolean);
  const element = line(null, name);
  return parts.length ? element.child(fixed(parts.join(' · '), palette().muted, 10.5)) : element;
}

function foldedSection(id, label, unit, items, summary, render, view) {
  const open = view.unfolded.has(id);
  const box = section(label, items && (open ? items : items.slice(0, FOLDED)), summary, render);
  const rest = (items?.length ?? 0) - FOLDED;
  if (open || rest <= 0) return box;
  return box.child(
    link('more-' + id, row().px(10), (cx) => view.unfold(id, cx)).child(
      text(`還有 ${rest} ${unit} ›`, palette().muted, 10.5),
    ),
  );
}

/** view：provider、identity、open(detail, cx)、unfolded、unfold(id, cx)、copied、copy(id, value, cx) */
export function environmentPage(env, view) {
  const t = palette();
  const page = v_flex().w_full().gap(12);
  if (!env) return page.child(text('讀取中…', t.muted, 12));
  const explanation = explanations[env.status];
  if (explanation) page.child(frame().child(note(explanation, t.muted, 11)));
  const details = conversationSection(env.conversation, view);
  if (['missing', 'failed'].includes(env.status)) return page.child(details);

  if (env.changes.length) page.child(changeBox(env.changes));
  const outdated = (env.rules ?? []).filter(isOutdated);
  if (outdated.length) page.child(outdatedBox(outdated, view.provider));
  if (env.unreadable) page.child(note('部分載入紀錄讀不懂，內容可能不完整。', t.blocked, 10.5));
  if (env.isolated) {
    page.child(note('這段對話啟動時指定了自己的設定，不和帳號的設定比對。', t.muted, 10.5));
  }

  page.child(details);

  const groups = env.skills && Object.entries(env.skills).filter(([, names]) => names.length);
  const total = groups?.reduce((sum, [, names]) => sum + names.length, 0);
  page
    .child(
      section('規則', env.rules, env.rules?.length + ' 份', (rule, index) =>
        ruleRow(rule, index, view.open),
      ),
    )
    .child(
      section('Skill', groups, total + ' 個', ([group, names]) =>
        link('skills-' + group, line(null, skillGroups[group]), (cx) =>
          view.open({ kind: 'skills', group, names }, cx),
        ).child(fixed(names.length + ' ›', t.muted, 10.5)),
      ),
    )
    .child(
      foldedSection(
        'servers',
        'MCP',
        '台',
        env.servers,
        env.servers && serverSummary(env.servers),
        serverRow,
        view,
      ),
    );
  if (!env.plugins.length) return page;
  const count = env.plugins.length + ' 個';
  return page.child(foldedSection('plugins', '外掛', '個', env.plugins, count, pluginRow, view));
}

/** view：back(cx)、toggle(name, cx)、copied、copy(id, value, cx) */
export function detailPage(detail, view) {
  const t = palette();
  const title = h_flex()
    .flex_1()
    .min_w(0)
    .items_center()
    .gap(8)
    .child(pillButton('back', '‹ 環境', view.back, { size: 10.5 }));
  const page = v_flex().w_full().gap(10);
  return detail.kind === 'rule'
    ? ruleDetail(page, title, detail, view)
    : skillDetail(page, title, detail, view);
}

function ruleDetail(page, title, { rule, reply }, view) {
  const t = palette();
  const top = row().child(title.child(text(rule.name, t.foreground, 12.5).font_bold()));
  if (rule.path) {
    const label = view.copied === 'path' ? '已複製' : '複製路徑';
    const copy = (cx) => view.copy('path', rule.path, cx);
    top.child(pillButton('copy', label, copy, { size: 10.5 }));
  }
  page.child(top);
  if (rule.path) page.child(note(tilde(rule.path), t.dim, 10.5));
  if (isOutdated(rule)) {
    const what = rule.state === 'missing' ? '檔案已經刪除' : '檔案已經改過';
    page.child(note(what + '，這裡是這段對話載入的版本。', t.blocked, 10.5));
  }
  if (!reply) return page.child(text('讀取中…', t.muted, 11));
  if (reply.text == null) return page.child(text('讀不到內容', t.muted, 11));
  return page.child(frame().child(TextView.markdown('rule-text', reply.text).selectable(true)));
}

function skillDetail(page, title, { group, names, reply, shown }, view) {
  const t = palette();
  page.child(
    row()
      .child(title.child(text(skillGroups[group], t.foreground, 12.5).font_bold()))
      .child(fixed(names.length + ' 個', t.muted, 10.5)),
  );
  const list = frame();
  names.forEach((name, index) => {
    const open = shown === name;
    list.child(
      link('skill-' + index, line(null, name), (cx) => view.toggle(name, cx)).child(
        fixed(open ? '⌄' : '›', t.muted, 10.5),
      ),
    );
    if (open) {
      const description = reply ? reply.notes?.[name] || '沒有說明' : '讀取中…';
      list.child(note(description, t.muted, 10.5).pb(6));
    }
  });
  return page.child(list);
}
