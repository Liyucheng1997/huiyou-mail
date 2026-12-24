// 邮件列表：按日期分组，未读蓝点、星标、附件、账户标记；支持多选、右键菜单、拖到文件夹
import { $, h, escapeHtml, bus, shortDate, dayGroup, displayName, initials, msgKey, pecInfo, pecTag, dueInfo, isMac, modKey } from './util.js';
import { attachmentBadge } from './attachments.js';
import { icon } from './icons.js';
import {
  state, api, visibleMessages, viewTitle, viewSubtitle, select, selectedMessages, findMessage, loadMessages,
  setFlags, toggleSeen, toggleFlag, trash, archive, spam, move, accountById, folderOf, syncView,
  CATS, catOf, aiDone, aiViewGroups, aiGroupOpen, AI_ORDER, markDone, setCategory, runTriage, markAllRead, unreadScope,
} from './state.js';
import { showMenu, toast, segmented, choiceDialog, confirmDialog } from './ui.js';
import { openCompose } from './compose.js';

let root, scroller, header;
const ROW_LIMIT_STEP = 300;
let rowLimit = ROW_LIMIT_STEP;

export function initList() {
  root = $('#list');
  root.innerHTML = '';
  header = h('<div class="list-header"></div>');
  scroller = h('<div class="list-scroll" tabindex="-1"></div>');
  root.append(header, scroller);
  bus.on('messages', renderRows);
  bus.on('selection', updateSelection);
  bus.on('view', () => {
    rowLimit = ROW_LIMIT_STEP;
    scroller.scrollTop = 0;
    renderHeader();
    renderRows();
  });
  bus.on('accounts', () => (renderHeader(), renderRows()));
  bus.on('folders', renderHeader);
  bus.on('unread', renderHeader);
  bus.on('triage', () => {
    if (state.view.type === 'ai') renderRows();
  });
  scroller.addEventListener('click', onGroupClick);
  bus.on('drop-to-folder', ({ accountId, path, keys }) => {
    const msgs = keys.map(findMessage).filter((m) => m && m.accountId === accountId && m.path !== path);
    if (msgs.length) move(msgs, path);
    else if (keys.length) toast('只能移动到同一个邮箱的文件夹', 'error');
  });
  scroller.addEventListener('scroll', () => {
    if (scroller.scrollTop + scroller.clientHeight > scroller.scrollHeight - 400 && visibleMessages().length > rowLimit) {
      rowLimit += ROW_LIMIT_STEP;
      renderRows();
    }
  });
  renderHeader();
  renderRows();
}

const isAiView = () => state.view.type === 'ai' && !state.serverResults;

function renderHeader() {
  const title = state.serverResults ? '搜索结果' : viewTitle();
  const sub = state.serverResults ? `“${state.query}”· ${state.serverResults.length} 封` : viewSubtitle();
  header.innerHTML = `<div class="list-title-row">
      <div class="list-titles"><div class="list-title">${escapeHtml(title)}</div><div class="list-sub">${escapeHtml(sub)}</div></div>
      <div class="list-tools"></div>
    </div>`;
  const tools = header.querySelector('.list-tools');
  if (state.serverResults) {
    const clear = h(`<button class="btn btn-sm">清除搜索</button>`);
    clear.onclick = () => bus.emit('clear-search');
    tools.appendChild(clear);
  } else if (isAiView()) {
    const running = state.triage.status.state === 'running';
    const btn = h(`<button class="tb-round sm ${running ? 'spinning' : ''}" title="${running ? '停止' : '让 AI 现在整理新邮件'}">${icon('refresh', 16)}</button>`);
    btn.onclick = () => (running ? api.triage.stop() : runTriage());
    tools.appendChild(btn);
  } else {
    const n = unreadCount();
    if (n) {
      const all = h(`<button class="btn btn-sm list-allread" title="把这里的 ${n} 封未读邮件都标为已读">${icon('checkAll', 14)}全部已读</button>`);
      all.onclick = () => askMarkAllRead(n);
      tools.appendChild(all);
    }
    tools.appendChild(
      segmented(
        [
          { label: '全部', value: 'all' },
          { label: '未读', value: 'unread' },
        ],
        state.filter,
        (v) => {
          state.filter = v;
          renderRows();
        }
      )
    );
  }
}

// 当前视图里有多少封未读（文件夹 / 收件箱按服务器上的数，包括还没加载的更早的邮件）
function unreadCount() {
  const scope = unreadScope();
  if (!scope) return state.messages.filter((m) => !m.seen).length;
  if (state.view.type === 'folder') return folderOf(state.view.accountId, state.view.path)?.unread ?? state.meta.unread ?? 0;
  return Object.values(state.unread).reduce((a, b) => a + b, 0);
}

async function askMarkAllRead(n) {
  const where = state.view.type === 'folder' ? `“${viewTitle()}”里` : state.view.type === 'unified' && state.view.kind !== 'flagged' ? '所有收件箱里' : '这里';
  if (n > 20) {
    const ok = await confirmDialog({ title: `把${where}的 ${n} 封未读邮件都标为已读？`, message: '会同步到邮件服务器，在手机等其他设备上也会变成已读。', okText: '全部标为已读', iconName: 'checkAll' });
    if (!ok) return;
  }
  if (await markAllRead()) toast(`已把 ${n} 封邮件标为已读`, 'success');
}

function emptyState() {
  if (!state.accounts.length)
    return `<div class="empty">${icon('mails', 34)}<div>添加你的第一个邮箱</div><button class="btn btn-primary btn-sm" data-a="add">添加邮箱</button></div>`;
  if (state.query) return `<div class="empty">${icon('search', 34)}<div>没有找到匹配的邮件</div><div class="empty-sub">按回车在服务器上搜索</div></div>`;
  if (state.filter === 'unread') return `<div class="empty">${icon('check', 34)}<div>全部已读</div></div>`;
  return `<div class="empty">${icon('inbox', 34)}<div>这里没有邮件</div></div>`;
}

// 多个邮箱汇在一起看时，用文字标出这封是哪个邮箱的
function accTag(m) {
  if (state.accounts.length < 2 || (state.view.type === 'folder' && !state.serverResults)) return '';
  const acc = accountById(m.accountId);
  return acc ? `<span class="mrow-acc" title="${escapeHtml(acc.email)}">${escapeHtml(acc.label || acc.email.split('@')[1] || '')}</span>` : '';
}

function rowHtml(m) {
  const key = msgKey(m);
  const sentFolder = ['\\Sent', '\\Drafts'].includes(folderOf(m.accountId, m.path)?.specialUse);
  const who = sentFolder ? (m.to || []).map(displayName).join('、') || '(无收件人)' : displayName(m.from) || '(未知发件人)';
  const avatarOf = sentFolder ? (m.to || [])[0] : m.from;
  // AI 认为还等着你的（要回复 / 要处理），在普通列表里也标出来
  const waiting = m.ai && !aiDone(m) && (m.ai.category === 'reply' || m.ai.category === 'todo');
  const pec = pecInfo(m.subject);
  return `<div class="mrow ${m.seen ? '' : 'unread'} ${state.selected.has(key) ? 'selected' : ''}" data-key="${escapeHtml(key)}" draggable="true">
    <span class="mrow-dot"></span>
    <span class="avatar">${escapeHtml(initials(avatarOf))}</span>
    <div class="mrow-main">
      <div class="mrow-line1">
        <span class="mrow-from">${m.draft ? '<span class="tag-draft">草稿</span>' : ''}${escapeHtml(who)}</span>
        ${attachmentBadge(m)}
        ${m.answered ? `<span class="mrow-clip" title="已回复">${icon('reply', 13)}</span>` : ''}
        ${accTag(m)}
        <span class="mrow-date tabular">${shortDate(m.date)}</span>
      </div>
      <div class="mrow-line2">
        ${waiting ? `<span class="ai-tag cat-${m.ai.category}" title="${escapeHtml(m.ai.summary)}">${catOf(m.ai.category).short}</span>` : ''}
        ${pecTag(pec)}
        <span class="mrow-subject">${escapeHtml((pec ? pec.rest : m.subject) || '(无主题)')}</span>
        <button class="mrow-star ${m.flagged ? 'on' : ''}" data-a="star" title="星标">${icon('star', 14)}</button>
      </div>
      <div class="mrow-snippet">${escapeHtml(m.snippet || '')}</div>
    </div>
    <div class="mrow-actions">
      <button class="icon-btn" data-a="archive" title="归档 (E)">${icon('archive', 15)}</button>
      <button class="icon-btn" data-a="trash" title="删除 (Delete)">${icon('trash', 15)}</button>
      <button class="icon-btn" data-a="seen" title="${m.seen ? '标为未读' : '标为已读'} (U)">${icon(m.seen ? 'mail' : 'mailOpen', 15)}</button>
    </div>
  </div>`;
}

// ---------- “邮件总览”：按 AI 的分类分组，每行是 AI 写的一句摘要 ----------
function aiRowHtml(m) {
  const key = msgKey(m);
  const a = m.ai;
  const done = aiDone(m);
  const meta = [];
  const pec = pecInfo(m.subject);
  if (pec) meta.push(pecTag(pec));
  if (a.risk) meta.push(`<span class="ai-meta danger"><span class="state-dot danger"></span>疑似钓鱼</span>`);
  if (!done && a.priority === 'high' && !a.risk) meta.push(`<span class="ai-meta warn"><span class="state-dot warning"></span>尽快</span>`);
  if (a.deadline) meta.push(`<span class="ai-meta due">${icon('clock', 12)}${escapeHtml(a.deadline)}</span>`);
  const due = !done && dueInfo(a);
  if (due && !(due.late && a.category === 'info')) meta.push(`<span class="due-chip ${due.tone}">${due.label}</span>`);
  return `<div class="mrow airow cat-${done ? 'done' : a.category in GROUP_LABEL ? a.category : 'info'} ${m.seen ? '' : 'unread'} ${done ? 'done' : ''} ${state.selected.has(key) ? 'selected' : ''}" data-key="${escapeHtml(key)}" draggable="true">
    <span class="mrow-dot"></span>
    <span class="avatar">${escapeHtml(initials(m.from))}</span>
    <div class="mrow-main">
      <div class="mrow-line1">
        <span class="mrow-from">${escapeHtml(displayName(m.from) || '(未知发件人)')}</span>
        ${attachmentBadge(m)}
        ${accTag(m)}
        <span class="mrow-date tabular">${shortDate(m.date)}</span>
      </div>
      <div class="airow-sum">${escapeHtml(a.summary || m.subject || '')}</div>
      ${meta.length ? `<div class="airow-meta">${meta.join('')}</div>` : ''}
    </div>
    <div class="mrow-actions">
      <button class="icon-btn" data-a="done" title="${done ? '恢复为未处理' : '标为已处理'}">${icon(done ? 'undo' : 'check', 15)}</button>
      <button class="icon-btn" data-a="archive" title="归档 (E)">${icon('archive', 15)}</button>
      <button class="icon-btn" data-a="trash" title="删除 (Delete)">${icon('trash', 15)}</button>
    </div>
  </div>`;
}

const GROUP_LABEL = { ...Object.fromEntries(CATS.map((c) => [c.id, c.label])), done: '已处理' };

// 列表顶上的进度条：AI 正在读（读完一批，下面就多出几封）。出错、没读完这些提示放在概览页上
function aiStrip() {
  const st = state.triage.status;
  if (st.state !== 'running') return '';
  const pct = st.total ? Math.round((st.done / st.total) * 100) : 0;
  return `<div class="ai-strip"><div class="ai-strip-row"><span class="mini-spin"></span><span>AI 正在读新邮件</span><span class="flex"></span><span class="tabular muted">${st.done} / ${st.total}</span></div><div class="ai-bar"><i style="width:${pct}%"></i></div></div>`;
}

function renderAiRows() {
  const g = aiViewGroups();
  const total = AI_ORDER.reduce((n, id) => n + g[id].length, 0);
  const top = scroller.scrollTop;
  const parts = [aiStrip()];
  if (!total) {
    const st = state.triage.status;
    if (!state.accounts.length) parts.push(emptyState());
    else if (state.query) parts.push(`<div class="empty">${icon('search', 34)}<div>没有找到匹配的邮件</div></div>`);
    else if (st.state === 'running') parts.push(`<div class="empty">${icon('sparkle', 34)}<div>AI 正在读你的新邮件</div><div class="empty-sub">读完会按“要回复、要处理、知道就行、广告”分好</div></div>`);
    else if (!state.triage.pending) parts.push(`<div class="empty">${icon('check', 34)}<div>最近 ${st.days || 3} 天没有新邮件</div></div>`);
    else parts.push(`<div class="empty">${icon('sparkle', 34)}<div>${state.triage.pending} 封新邮件还没整理</div></div>`);
  }
  for (const id of AI_ORDER) {
    const list = g[id];
    if (!list.length) continue;
    const foldable = id in state.aiOpen;
    const open = aiGroupOpen(id);
    parts.push(`<div class="list-group ai-group cat-${id} ${foldable ? 'foldable' : ''} ${open ? 'open' : ''}" data-g="${id}">
      ${foldable ? icon('chevron', 13, 'ai-group-chev') : '<span class="cat-dot"></span>'}<span>${GROUP_LABEL[id]}</span><span class="ai-group-n tabular">${list.length}</span><span class="flex"></span>
      ${id === 'promo' ? `<button class="link-btn" data-a="clean">全部移到已删除</button>` : ''}
    </div>`);
    if (open) for (const m of list) parts.push(aiRowHtml(m));
  }
  scroller.innerHTML = parts.join('');
  scroller.scrollTop = top;
  const add = scroller.querySelector('[data-a=add]');
  if (add) add.onclick = () => import('./account-dialog.js').then((m) => m.openAccountDialog());
}

async function onGroupClick(e) {
  const a = e.target.closest('[data-a]')?.dataset.a;
  const head = e.target.closest('.ai-group');
  if (!head) return;
  const id = head.dataset.g;
  if (a === 'clean') {
    const list = aiViewGroups().promo;
    const ok = await confirmDialog({ title: `把 ${list.length} 封广告邮件移到“已删除”？`, message: '之后还能在“已删除”里找回来。', okText: '移到已删除', danger: true });
    if (ok) trash(list);
    return;
  }
  if (id in state.aiOpen) {
    state.aiOpen[id] = !state.aiOpen[id];
    renderRows();
  }
}

function renderRows() {
  if (!scroller) return;
  renderHeader();
  // 搜索和分组浏览时保留列表，读信或多选时仍使用原有三栏。
  root.classList.toggle('show-with-brief', state.briefList || !!state.query.trim());
  if (isAiView()) return renderAiRows();
  const list = visibleMessages();
  const top = scroller.scrollTop;
  if (!list.length) {
    scroller.innerHTML = emptyState();
    const add = scroller.querySelector('[data-a=add]');
    if (add) add.onclick = () => import('./account-dialog.js').then((m) => m.openAccountDialog());
    return;
  }
  const parts = [];
  let group = null;
  for (const m of list.slice(0, rowLimit)) {
    const g = dayGroup(m.date);
    if (g !== group) {
      group = g;
      parts.push(`<div class="list-group">${escapeHtml(g)}</div>`);
    }
    parts.push(rowHtml(m));
  }
  const canLoadMore = state.view.type === 'folder' && !state.serverResults && !state.query && !state.meta.complete;
  if (canLoadMore && list.length <= rowLimit) parts.push(`<div class="list-more"><button class="btn btn-sm" data-a="older">加载更早的邮件</button></div>`);
  if (state.view.type === 'unified' && !state.serverResults && list.length <= rowLimit) {
    parts.push(`<div class="list-more muted">“全部收件箱”显示每个邮箱最近的邮件；要看更早的，请打开对应邮箱的收件箱。</div>`);
  }
  scroller.innerHTML = parts.join('');
  scroller.scrollTop = top;
  const older = scroller.querySelector('[data-a=older]');
  if (older) older.onclick = () => loadOlder(older);
}

async function loadOlder(btn) {
  btn.disabled = true;
  btn.textContent = '正在加载…';
  try {
    await api.mail.loadOlder({ accountId: state.view.accountId, path: state.view.path });
    rowLimit += ROW_LIMIT_STEP;
    await loadMessages();
  } catch (err) {
    toast(err.message, 'error', 4000);
    btn.disabled = false;
    btn.textContent = '加载更早的邮件';
  }
}

function updateSelection() {
  scroller.querySelectorAll('.mrow').forEach((el) => el.classList.toggle('selected', state.selected.has(el.dataset.key)));
  const cur = state.current && scroller.querySelector(`.mrow[data-key="${CSS.escape(state.current)}"]`);
  if (cur) cur.scrollIntoView({ block: 'nearest' });
}

// ---------- 事件 ----------
document.addEventListener('click', (e) => {
  const row = e.target.closest('#list .mrow');
  if (!row) return;
  const key = row.dataset.key;
  const m = findMessage(key);
  const action = e.target.closest('[data-a]')?.dataset.a;
  if (action && m) {
    e.stopPropagation();
    if (action === 'star') toggleFlag([m]);
    if (action === 'archive') archive([m]);
    if (action === 'trash') trash([m]);
    if (action === 'seen') toggleSeen([m]);
    if (action === 'done') markDone([m], !aiDone(m));
    return;
  }
  select(key, { additive: modKey(e), range: e.shiftKey });
});

document.addEventListener('dblclick', (e) => {
  const row = e.target.closest('#list .mrow');
  if (!row) return;
  const m = findMessage(row.dataset.key);
  if (m && m.draft) openCompose({ mode: 'draft', source: m });
});

document.addEventListener('contextmenu', (e) => {
  const row = e.target.closest('#list .mrow');
  if (!row) return;
  e.preventDefault();
  if (!state.selected.has(row.dataset.key)) select(row.dataset.key);
  showMenu(messageMenu(selectedMessages()), e.clientX, e.clientY);
});

document.addEventListener('dragstart', (e) => {
  const row = e.target.closest && e.target.closest('#list .mrow');
  if (!row) return;
  if (!state.selected.has(row.dataset.key)) select(row.dataset.key);
  const keys = [...state.selected];
  e.dataTransfer.setData('application/x-huiyou-mail', JSON.stringify(keys));
  e.dataTransfer.effectAllowed = 'move';
  const ghost = h(`<div class="drag-ghost">${keys.length > 1 ? `${keys.length} 封邮件` : escapeHtml(findMessage(keys[0])?.subject || '邮件')}</div>`);
  document.body.appendChild(ghost);
  e.dataTransfer.setDragImage(ghost, 10, 10);
  setTimeout(() => ghost.remove(), 0);
});

export function messageMenu(msgs) {
  if (!msgs.length) return [];
  const one = msgs.length === 1 ? msgs[0] : null;
  const sameAccount = msgs.every((m) => m.accountId === msgs[0].accountId);
  const folders = sameAccount ? (state.folders[msgs[0].accountId] || []).filter((f) => !msgs.every((m) => m.path === f.path)) : [];
  const items = [];
  if (one) {
    items.push(
      { label: '回复', icon: 'reply', shortcut: 'R', onClick: () => openCompose({ mode: 'reply', source: one }) },
      { label: '全部回复', icon: 'replyAll', shortcut: 'A', onClick: () => openCompose({ mode: 'replyAll', source: one }) },
      { label: '转发', icon: 'forward', shortcut: 'F', onClick: () => openCompose({ mode: 'forward', source: one }) },
      'sep'
    );
  }
  const anyUnread = msgs.some((m) => !m.seen);
  const anyUnflagged = msgs.some((m) => !m.flagged);
  // AI 整理：标已处理、改分类；没整理过的可以单独让 AI 读
  const withAi = msgs.filter((m) => m.ai);
  if (withAi.length) {
    const allDone = withAi.every(aiDone);
    items.push({ label: allDone ? '恢复为未处理' : '标为已处理', icon: allDone ? 'undo' : 'check', onClick: () => markDone(withAi, !allDone) });
  }
  if (one && one.ai) {
    items.push({ label: 'AI 分类', icon: 'sparkle', submenu: CATS.map((c) => ({ label: c.label, checked: one.ai.category === c.id, onClick: () => setCategory(one, c.id) })) });
  } else if (one && !one.draft) {
    items.push({ label: '让 AI 读这封邮件', icon: 'sparkle', onClick: () => analyze(one) });
  }
  if (withAi.length || (one && !one.draft)) items.push('sep');
  items.push(
    { label: anyUnread ? '标为已读' : '标为未读', icon: anyUnread ? 'mailOpen' : 'mail', shortcut: 'U', onClick: () => setFlags(msgs, { seen: anyUnread }) },
    { label: anyUnflagged ? '加星标' : '取消星标', icon: 'star', shortcut: 'S', onClick: () => setFlags(msgs, { flagged: anyUnflagged }) },
    'sep',
    { label: '归档', icon: 'archive', shortcut: 'E', onClick: () => archive(msgs) },
    {
      label: '移动到',
      icon: 'folderMove',
      disabled: !folders.length,
      submenu: folders.map((f) => ({ label: f.name, icon: 'folder', onClick: () => move(msgs, f.path) })),
    },
    { label: '标为垃圾邮件', icon: 'spam', onClick: () => spam(msgs) },
    { label: one ? `拉黑 ${one.from.address || '发件人'}` : '拉黑这些发件人', icon: 'shield', onClick: () => blockSenders(msgs) },
    { label: '删除', icon: 'trash', shortcut: isMac ? '⌫' : 'Del', danger: true, onClick: () => trash(msgs) }
  );
  if (!sameAccount) items.find((i) => i.label === '移动到').disabled = true;
  return items;
}

// 单独让 AI 读一封（任何文件夹里的都行）
export async function analyze(m) {
  toast('AI 正在读这封邮件…');
  try {
    await api.triage.one({ accountId: m.accountId, path: m.path, uid: m.uid });
    await loadMessages();
    bus.emit('reader');
  } catch (err) {
    toast(err.message, 'error', 5000);
  }
}

// 拉黑发件人：以后他们的新邮件自动进“已删除”；可选把现有的也删掉
async function blockSenders(msgs) {
  const senders = [...new Set(msgs.map((m) => (m.from.address || '').toLowerCase()).filter(Boolean))];
  if (!senders.length) return;
  const choice = await choiceDialog({
    title: `拉黑 ${senders.length === 1 ? senders[0] : senders.length + ' 个发件人'}？`,
    message: '以后他们发来的新邮件会自动移到“已删除”。可以在“设置 → AI”里解除。',
    buttons: [
      { label: '拉黑，并删除这些邮件', value: 'both', danger: true },
      { label: '只拉黑', value: 'block' },
      { label: '取消', value: null },
    ],
  });
  if (!choice) return;
  await api.blocklist.add({ senders, reason: '手动拉黑' });
  if (choice === 'both') await trash(msgs);
  toast(`已拉黑 ${senders.length} 个发件人`, 'success');
}

export function focusList() {
  scroller && scroller.focus();
}

// 上下移动选中
export function moveSelection(delta) {
  const list = visibleMessages().map(msgKey);
  if (!list.length) return;
  let i = state.current ? list.indexOf(state.current) : -1;
  i = Math.max(0, Math.min(list.length - 1, i + delta));
  select(list[i]);
}

export { syncView };
