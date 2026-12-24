// 通用小工具
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

// ---------- Windows / Mac 的差别 ----------
export const isMac = document.documentElement.dataset.os === 'mac';
// 主修饰键：Windows 用 Ctrl，Mac 用 ⌘（Mac 上 Ctrl + 点击是右键，不能当多选）
export const modKey = (e) => (isMac ? e.metaKey : e.ctrlKey || e.metaKey);
// 快捷键的写法：'Ctrl+J' 在 Mac 上显示成 '⌘J'
export const keyLabel = (s) => (isMac ? s.replace(/Ctrl\s*\+\s*/g, '⌘') : s);

// 极简事件总线
const handlers = new Map();
export const bus = {
  on(ev, fn) {
    if (!handlers.has(ev)) handlers.set(ev, new Set());
    handlers.get(ev).add(fn);
    return () => handlers.get(ev).delete(fn);
  },
  emit(ev, payload) {
    (handlers.get(ev) || []).forEach((fn) => fn(payload));
  },
};

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const pad = (n) => String(n).padStart(2, '0');
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

// 列表里的短日期
export function shortDate(ts) {
  const d = new Date(ts);
  const now = new Date();
  const today = startOfDay(now);
  if (ts >= today) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (ts >= today - 86400000) return '昨天';
  if (ts >= today - 6 * 86400000) return WEEK[d.getDay()];
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

// 阅读区的完整日期
export function longDate(ts) {
  const d = new Date(ts);
  const now = new Date();
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const day = startOfDay(d);
  const today = startOfDay(now);
  if (day === today) return `今天 ${time}`;
  if (day === today - 86400000) return `昨天 ${time}`;
  const year = d.getFullYear() === now.getFullYear() ? '' : `${d.getFullYear()}年`;
  return `${year}${d.getMonth() + 1}月${d.getDate()}日 ${WEEK[d.getDay()]} ${time}`;
}

// 列表分组标题
export function dayGroup(ts) {
  const now = new Date();
  const today = startOfDay(now);
  if (ts >= today) return '今天';
  if (ts >= today - 86400000) return '昨天';
  if (ts >= today - 6 * 86400000) return '本周';
  if (ts >= today - 30 * 86400000) return '最近一个月';
  const d = new Date(ts);
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月`;
  return `${d.getFullYear()}年`;
}

export function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function displayName(a) {
  if (!a) return '';
  // PEC 转来的信，发件人名是“Per conto di: 真正的发件地址”
  const name = (a.name || '').replace(/^Per conto di:\s*/, '');
  return name || (a.address ? a.address.split('@')[0] : '');
}

// 意大利认证邮箱（PEC）的回执和认证邮件：主题有固定的大写前缀（区分大小写，普通邮件几乎不会这样写）
const PEC_KINDS = [
  ['ACCETTAZIONE: ', '已受理', 'ok', 'PEC 受理回执：你的 PEC 服务商已受理并发出这封信。对方邮箱收下后，还会再来一封送达回执。'],
  ['CONSEGNA: ', '已送达', 'ok', 'PEC 送达回执：这封信已送达对方的 PEC 邮箱。回执带数字签名，有法律效力，建议保留。'],
  ['POSTA CERTIFICATA: ', 'PEC', 'pec', 'PEC 认证邮件：发件人和原信由 PEC 服务商认证，原信完整地放在附件 postacert.eml 里。'],
  ['AVVISO DI NON ACCETTAZIONE: ', '未受理', 'bad', 'PEC 不受理通知：你的 PEC 服务商没有发出这封信，原因写在下面的正文里。'],
  ['AVVISO DI MANCATA CONSEGNA: ', '未送达', 'bad', 'PEC 未送达通知：这封信没能送到对方邮箱，原因写在下面的正文里。'],
  ['PREAVVISO DI MANCATA CONSEGNA: ', '送达延迟', 'warn', 'PEC 送达预警：12 小时内还没送到对方邮箱，之后可能会收到未送达通知。'],
  ['PRESA IN CARICO: ', '已接收', 'ok', 'PEC 接收回执：对方的 PEC 服务商已接收这封信。'],
  ['ANOMALIA MESSAGGIO: ', 'PEC 异常', 'warn', 'PEC 异常：这封信没能通过 PEC 认证检查，内容可能不完整或被改动过，原信在附件里。'],
  ['AVVISO DI RILEVAZIONE VIRUS: ', '含病毒', 'bad', 'PEC 病毒通知：服务商在这封信里发现了病毒，没有送出。'],
];
export function pecInfo(subject) {
  const s = String(subject || '');
  for (const [prefix, label, tone, tip] of PEC_KINDS) {
    if (s.startsWith(prefix)) return { label, tone, tip, rest: s.slice(prefix.length) };
  }
  return null;
}

export function pecTag(pec) {
  return pec ? `<span class="pec-tag pec-${pec.tone}" title="${escapeHtml(pec.tip)}">${escapeHtml(pec.label)}</span>` : '';
}

export function initials(a) {
  const n = displayName(a).replace(/^["'\s]+/, '');
  if (!n) return '?';
  const ch = [...n][0];
  return /[a-z]/i.test(ch) ? ch.toUpperCase() : ch;
}

export const msgKey = (m) => `${m.accountId}|${m.path}|${m.uid}`;

export function parseKey(key) {
  const [accountId, ...rest] = key.split('|');
  const uid = Number(rest.pop());
  return { accountId, path: rest.join('|'), uid };
}

// 截止时间离现在多远：给日程条、待办行用。tone：late 过期 | soon 今明两天 | later
export function dueInfo(ai, now = Date.now()) {
  if (!ai || !ai.dueAt) return null;
  const d = new Date(ai.dueAt);
  const days = Math.round((startOfDay(d) - startOfDay(new Date(now))) / 86400000);
  const time = ai.dueTimed ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : '';
  const late = ai.dueAt < now;
  let label;
  if (late) label = days === 0 ? `今天 ${time} 已过` : `过期 ${-days} 天`;
  else if (days === 0) label = `今天 ${time}`.trim();
  else if (days === 1) label = `明天 ${time}`.trim();
  else label = `还有 ${days} 天`;
  return { days, time, late, label, tone: late ? 'late' : days <= 1 ? 'soon' : 'later', date: `${d.getMonth() + 1}月${d.getDate()}日`, week: WEEK[d.getDay()] };
}

export function relTime(ts) {
  if (!ts) return '';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 45) return '刚刚';
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
  return shortDate(ts);
}
