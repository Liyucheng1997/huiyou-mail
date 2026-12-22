// 全局状态与常用操作。界面各部分通过 bus 事件刷新。
import { bus, msgKey, parseKey } from './util.js';
import { toast, actionToast } from './ui.js';
import { playDone } from './sound.js';

export const state = {
  accounts: [],
  folders: {}, // accountId -> [folder]
  status: {}, // accountId -> { state, message, lastSync, path }
  unread: {}, // accountId -> 收件箱未读数
  view: { type: 'unified', kind: 'inbox' },
  filter: 'all', // all | unread
  query: '',
  serverResults: null, // 服务器搜索结果（数组）
  messages: [],
  meta: { complete: true, total: 0, unread: 0 },
  selected: new Set(), // 选中的邮件 key
  anchor: null, // shift 多选的起点
  current: null, // 正在阅读的邮件 key
  settings: {},
  collapsed: {}, // 侧栏折叠
  // AI 整理：triaged = “邮件总览”里的邮件（带整理结果），pending = 还没整理的封数，status = 进度
  triage: { triaged: [], pending: 0, waiting: [], status: { state: 'idle', ready: false, days: 3 } },
  sending: new Set(), // 回复已经点了发送、还在等撤回的那几秒的邮件 key
  briefList: false, // 总览页手动展开分组列表
  aiOpen: { promo: false, done: false }, // “邮件总览”里默认收起的两组
};

export const api = window.api;

// 账户颜色：可选的一共 PALETTE_SIZE 种（app.css 的 .acc-c0 … .acc-c7）。
// 没自己选过的，按排列顺序轮流用前 ACCOUNT_COLORS 种，和以前一样。
export const ACCOUNT_COLORS = 4;
export const PALETTE_SIZE = 8;
export function accountColorIndex(accountId) {
  const i = state.accounts.findIndex((a) => a.id === accountId);
  if (i < 0) return 0;
  const chosen = state.accounts[i].color;
  return Number.isInteger(chosen) && chosen >= 0 && chosen < PALETTE_SIZE ? chosen : i % ACCOUNT_COLORS;
}
export function accountById(id) {
  return state.accounts.find((a) => a.id === id) || null;
}

export function folderOf(accountId, path) {
  return (state.folders[accountId] || []).find((f) => f.path === path) || null;
}
export function specialFolder(accountId, use) {
  return (state.folders[accountId] || []).find((f) => f.specialUse === use) || null;
}
export function inboxOf(accountId) {
  const f = specialFolder(accountId, '\\Inbox');
  return f ? f.path : 'INBOX';
}

// ---------- AI 整理的分类 ----------
export const CATS = [
  { id: 'reply', label: '需要回复', short: '待回复', icon: 'reply' },
  { id: 'todo', label: '需要处理', short: '待处理', icon: 'todo' },
  { id: 'info', label: '知道就行', short: '通知', icon: 'info' },
  { id: 'promo', label: '广告推广', short: '广告', icon: 'megaphone' },
];
export const catOf = (id) => CATS.find((c) => c.id === id) || CATS[2];
// 已处理：自己点了“已处理”，或者要回复的那封已经回了
export const aiDone = (m) => !!m.ai && (m.ai.done || (m.ai.category === 'reply' && (m.answered || state.sending.has(msgKey(m)))));
const PRI = { high: 0, normal: 1, low: 2 };
// 把“邮件总览”的邮件按 需要回复 / 需要处理 / 知道就行 / 广告 / 已处理 分组；组内先急后缓，再看哪个先到期，最后先新后旧
export function aiGroups(list = state.triage.triaged) {
  const groups = { reply: [], todo: [], info: [], promo: [], done: [] };
  for (const m of list) if (m.ai) groups[aiDone(m) ? 'done' : m.ai.category in groups ? m.ai.category : 'info'].push(m);
  for (const [id, g] of Object.entries(groups)) {
    g.sort((a, b) => (id === 'reply' || id === 'todo' ? (PRI[a.ai.priority] ?? 1) - (PRI[b.ai.priority] ?? 1) || (a.ai.dueAt || 9e15) - (b.ai.dueAt || 9e15) : 0) || b.date - a.date);
  }
  return groups;
}
export const AI_ORDER = ['reply', 'todo', 'info', 'promo', 'done'];

export function viewTitle(view = state.view) {
  if (view.type === 'ai') return '邮件总览';
  if (view.type === 'unified') return { inbox: '全部收件箱', unread: '未读', flagged: '星标邮件' }[view.kind];
  const f = folderOf(view.accountId, view.path);
  return f ? f.name : view.path;
}

export function viewSubtitle(view = state.view) {
  if (view.type === 'ai') return `最近 ${state.triage.status.days || 3} 天 · AI 已读 ${state.triage.triaged.length} 封`;
  if (view.type === 'unified') return state.accounts.length > 1 ? `${state.accounts.length} 个邮箱` : state.accounts[0]?.email || '';
  return accountById(view.accountId)?.email || '';
}

export const sameView = (a, b) => a.type === b.type && a.kind === b.kind && a.accountId === b.accountId && a.path === b.path;

// 当前列表里能看到的邮件（应用了未读筛选和本地搜索）
export function visibleMessages() {
  if (state.view.type === 'ai' && !state.serverResults) {
    // 和列表里画的顺序一致；收起的组不算
    const g = aiViewGroups();
    return AI_ORDER.filter(aiGroupOpen).flatMap((id) => g[id]);
  }
  let list = state.serverResults || state.messages;
  // 正在看的那封留在“未读”里，不然一点开它就从列表里消失了
  if (state.filter === 'unread') list = list.filter((m) => !m.seen || msgKey(m) === state.current);
  const q = state.query.trim().toLowerCase();
  if (q && !state.serverResults) {
    list = list.filter((m) =>
      [m.subject, m.snippet, m.from.name, m.from.address, ...(m.to || []).map((t) => t.name + ' ' + t.address)].join(' ').toLowerCase().includes(q)
    );
  }
  return list;
}

// “邮件总览”列表里的分组（应用了搜索）
export function aiViewGroups() {
  let list = state.messages.filter((m) => m.ai);
  const q = state.query.trim().toLowerCase();
  if (q) list = list.filter((m) => [m.subject, m.snippet, m.ai.summary, m.from.name, m.from.address].join(' ').toLowerCase().includes(q));
  return aiGroups(list);
}
// 广告和已处理默认收起；搜索时全部展开
export const aiGroupOpen = (id) => !!state.query.trim() || !(id in state.aiOpen) || state.aiOpen[id];

export function findMessage(key) {
  return (state.serverResults || []).find((m) => msgKey(m) === key) || state.messages.find((m) => msgKey(m) === key) || null;
}

// ---------- 加载 ----------
export async function loadAccounts() {
  state.accounts = await api.accounts.list();
  await Promise.all(state.accounts.map(async (a) => (state.folders[a.id] = await api.mail.folders(a.id))));
  bus.emit('accounts');
}

export async function loadFolders(accountId) {
  state.folders[accountId] = await api.mail.folders(accountId);
  bus.emit('folders', accountId);
}

// “邮件总览”的数据：侧栏的数字、阅读区的概览、列表都用它
let triageSeq = 0;
export async function refreshTriage() {
  const seq = ++triageSeq;
  let res;
  try {
    res = await api.triage.list();
  } catch {
    return state.triage;
  }
  if (seq !== triageSeq) return state.triage;
  state.triage = { triaged: res.messages, pending: res.pending, waiting: res.waiting || [], status: res.status };
  bus.emit('triage');
  return state.triage;
}

let loadSeq = 0;
export async function loadMessages({ keepSelection = true } = {}) {
  const seq = ++loadSeq;
  const view = state.view;
  let res;
  if (view.type === 'ai') {
    const t = await refreshTriage();
    res = { messages: t.triaged, complete: true, total: t.triaged.length, unread: t.triaged.filter((m) => !m.seen).length };
  } else {
    res = await api.mail.messages(view);
  }
  if (seq !== loadSeq) return;
  // “未读”视图：正在看的那封刚被标成已读，留在原位，等离开它再消失
  if (view.type === 'unified' && view.kind === 'unread' && state.current && !res.messages.some((m) => msgKey(m) === state.current)) {
    const cur = state.messages.find((m) => msgKey(m) === state.current);
    if (cur) res.messages = [...res.messages, cur].sort((a, b) => b.date - a.date);
  }
  state.messages = res.messages;
  state.meta = { complete: res.complete, total: res.total, unread: res.unread };
  if (!keepSelection) state.selected.clear();
  else {
    const keys = new Set(state.messages.map(msgKey));
    if (state.serverResults) state.serverResults.forEach((m) => keys.add(msgKey(m)));
    for (const k of [...state.selected]) if (!keys.has(k)) state.selected.delete(k);
  }
  bus.emit('messages');
}

export async function refreshUnread() {
  state.unread = await api.mail.unread();
  bus.emit('unread');
}

export async function setView(view) {
  if (sameView(view, state.view)) return;
  state.view = view;
  state.briefList = false;
  state.serverResults = null;
  state.selected.clear();
  state.current = null;
  if (view.type === 'ai') state.messages = state.triage.triaged; // 先用手头的画出来，下面再刷新
  bus.emit('view');
  bus.emit('reader');
  api.state.set({ view });
  await loadMessages();
  if (view.type === 'folder') syncView();
}

// 同步当前视图（文件夹或所有收件箱）
export async function syncView() {
  try {
    if (state.view.type === 'folder') await api.mail.sync({ accountId: state.view.accountId, path: state.view.path });
    else await api.mail.syncAll();
  } catch (err) {
    toast(err.message, 'error', 4000);
  }
}

// ---------- 选择 ----------
export function select(key, { additive = false, range = false } = {}) {
  const list = visibleMessages().map(msgKey);
  if (range && state.anchor && list.includes(state.anchor)) {
    const a = list.indexOf(state.anchor);
    const b = list.indexOf(key);
    if (!additive) state.selected.clear();
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) state.selected.add(list[i]);
  } else if (additive) {
    if (state.selected.has(key)) state.selected.delete(key);
    else state.selected.add(key);
    state.anchor = key;
  } else {
    state.selected = new Set([key]);
    state.anchor = key;
  }
  const single = state.selected.size === 1 ? [...state.selected][0] : null;
  state.current = single;
  bus.emit('selection');
  bus.emit('reader');
}

export function selectedMessages() {
  return [...state.selected].map(findMessage).filter(Boolean);
}

// 按 账户+文件夹 分组，批量调用
function groups(msgs) {
  const map = new Map();
  for (const m of msgs) {
    const k = m.accountId + '\n' + m.path;
    if (!map.has(k)) map.set(k, { accountId: m.accountId, path: m.path, uids: [] });
    map.get(k).uids.push(m.uid);
  }
  return [...map.values()];
}

// 本地先改，界面立刻响应
function patchLocal(msgs, patch) {
  loadSeq++; // 正在路上的旧列表作废，免得它回来把刚改的盖掉
  const keys = new Set(msgs.map(msgKey));
  const apply = (m) => (keys.has(msgKey(m)) ? Object.assign(m, patch) : m);
  state.messages.forEach(apply);
  (state.serverResults || []).forEach(apply);
  bus.emit('messages');
}

function removeLocal(msgs) {
  loadSeq++;
  const keys = new Set(msgs.map(msgKey));
  const list = visibleMessages().map(msgKey);
  // 删除后自动选中下一封
  let next = null;
  if (state.current && keys.has(state.current)) {
    const i = list.indexOf(state.current);
    for (let j = i + 1; j < list.length && !next; j++) if (!keys.has(list[j])) next = list[j];
    for (let j = i - 1; j >= 0 && !next; j--) if (!keys.has(list[j])) next = list[j];
  }
  state.messages = state.messages.filter((m) => !keys.has(msgKey(m)));
  if (state.serverResults) state.serverResults = state.serverResults.filter((m) => !keys.has(msgKey(m)));
  if (state.triage.triaged.some((m) => keys.has(msgKey(m)))) {
    state.triage.triaged = state.triage.triaged.filter((m) => !keys.has(msgKey(m)));
    bus.emit('triage');
  }
  for (const k of keys) state.selected.delete(k);
  bus.emit('messages');
  if (next) select(next);
  else {
    state.current = null;
    bus.emit('reader');
  }
}

async function run(msgs, fn, okText) {
  try {
    const res = await Promise.all(groups(msgs).map(fn));
    // 移动类的操作会带回撤销凭据
    const undo = res.map((r) => r && r.undo).filter(Boolean);
    if (undo.length) actionToast({ text: okText, action: '撤销', type: 'success', undo: true, onAction: () => undoMoves(undo) });
    else if (okText) toast(okText, 'success');
  } catch (err) {
    toast(err.message, 'error', 4000);
  }
  // 主进程那边已经是最终结果（成功了就是改好的，失败了已经改回去），以它为准再对一次
  loadMessages();
  refreshUnread();
}

async function undoMoves(ids) {
  try {
    await Promise.all(ids.map((id) => api.mail.undo(id)));
    toast('已放回原处', 'success');
  } catch (err) {
    toast('撤销失败：' + err.message, 'error', 5000);
  }
  loadMessages();
  refreshUnread();
}

export function setFlags(msgs, patch) {
  if (!msgs.length) return;
  patchLocal(msgs, patch);
  return run(msgs, (g) => api.mail.flags({ ...g, patch }));
}

// 全部标为已读：文件夹视图标这个文件夹，“全部收件箱 / 未读”标每个邮箱的收件箱（包括还没加载的更早的邮件）；
// 星标这类混着多个文件夹的视图，只标列表里能看到的
export function unreadScope(view = state.view) {
  if (view.type === 'folder') return [{ accountId: view.accountId, path: view.path }];
  if (view.type === 'unified' && view.kind !== 'flagged') return state.accounts.map((a) => ({ accountId: a.id, path: inboxOf(a.id) }));
  return null;
}
export async function markAllRead(view = state.view) {
  const scope = unreadScope(view);
  const visible = state.messages.filter((m) => !m.seen);
  if (!scope) {
    await setFlags(visible, { seen: true });
    return true;
  }
  if (visible.length && sameView(view, state.view)) patchLocal(visible, { seen: true });
  let ok = true;
  try {
    await Promise.all(scope.map((s) => api.mail.markAllRead(s)));
  } catch (err) {
    ok = false;
    toast(err.message, 'error', 4000);
  }
  loadMessages();
  refreshUnread();
  return ok;
}

export function toggleSeen(msgs) {
  const seen = msgs.some((m) => !m.seen);
  return setFlags(msgs, { seen });
}

export function toggleFlag(msgs) {
  const flagged = msgs.some((m) => !m.flagged);
  return setFlags(msgs, { flagged });
}

export function trash(msgs) {
  if (!msgs.length) return;
  const inTrash = msgs.every((m) => folderOf(m.accountId, m.path)?.specialUse === '\\Trash');
  removeLocal(msgs);
  return run(msgs, (g) => api.mail.remove({ ...g, permanent: inTrash }), inTrash ? `已彻底删除 ${msgs.length} 封邮件` : `已移到“已删除”`);
}

export function archive(msgs) {
  if (!msgs.length) return;
  removeLocal(msgs);
  return run(msgs, (g) => api.mail.archive(g), '已归档');
}

export function spam(msgs) {
  if (!msgs.length) return;
  removeLocal(msgs);
  return run(msgs, (g) => api.mail.spam(g), '已移到垃圾邮件');
}

export function move(msgs, dest) {
  if (!msgs.length) return;
  removeLocal(msgs);
  return run(msgs, (g) => api.mail.move({ ...g, dest }), '已移动');
}

// ---------- AI 整理 ----------
// 改整理结果（已处理 / 换分类）：界面先变，再告诉主进程
function patchAi(msgs, patch) {
  const keys = new Set(msgs.filter((m) => m.ai).map((m) => m.ai.key));
  const apply = (m) => {
    if (m.ai && keys.has(m.ai.key)) m.ai = { ...m.ai, ...patch };
  };
  state.messages.forEach(apply);
  state.triage.triaged.forEach(apply);
  bus.emit('messages');
  bus.emit('triage');
  return [...keys];
}

// 勾掉时响一声的统一入口（总览、列表、邮件卡片都走这里）
export function doneSound() {
  if (state.settings.doneSound !== false) playDone();
}

export function markDone(msgs, done = true) {
  const keys = patchAi(msgs, { done });
  if (!keys.length) return;
  if (done) doneSound();
  api.triage.done({ keys, done });
}

export function setCategory(m, category) {
  if (!m.ai) return;
  if (m.ai.category === category) return;
  const [key] = patchAi([m], { category, done: false });
  api.triage.setCategory({ key, category, hint: { from: m.from.address, subject: m.subject } });
  toast('记住了，以后这类邮件会照你的来分', 'success', 2600);
}

export function runTriage() {
  state.triage.status = { ...state.triage.status, state: 'running', error: '' };
  bus.emit('triage');
  return api.triage.run().catch((err) => toast(err.message, 'error', 4000));
}

export { parseKey };
