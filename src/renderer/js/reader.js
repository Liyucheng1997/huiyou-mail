// 阅读区：工具栏、邮件头、正文（沙箱 iframe，默认拦截远程图片）、附件
import { $, h, escapeHtml, bus, longDate, displayName, initials, msgKey, pecInfo, pecTag, dueInfo } from './util.js';
import { icon } from './icons.js';
import { state, api, findMessage, selectedMessages, setFlags, toggleSeen, toggleFlag, trash, archive, spam, move, folderOf, accountById, accountColorIndex, CATS, catOf, aiDone, markDone, setCategory } from './state.js';
import { toast, menuAt } from './ui.js';
import { openCompose } from './compose.js';
import { messageMenu, analyze } from './list.js';
import { renderBrief } from './brief.js';
import { attachmentBadge, attachmentsEl, historyFiles, conversation } from './attachments.js';
import { attachTranslator } from './translate.js';
import { replyHtml, replyText, replyButtons, onReplyClick } from './reply-box.js';

let root;
let loadSeq = 0;
export const opened = { message: null, thread: null }; // 当前打开的完整邮件（给回复/转发用）
const allowImages = new Set(); // 本次运行中允许显示远程图片的邮件
let shownKey = null; // 阅读区现在显示的是哪一封
let translator = null; // 当前邮件的翻译栏

export function initReader() {
  root = $('#reader');
  bus.on('reader', render);
  // 整理结果变了：概览页重画；正在看的那封只换 AI 卡片，不重新加载正文
  bus.on('triage', () => {
    if (showingBrief()) return renderBrief(root);
    refreshAiCard();
  });
  bus.on('messages', refreshAiCard);
  bus.on('accounts', () => showingBrief() && renderBrief(root));
  render();
}

// “邮件总览”里没点开邮件时，阅读区显示 AI 写的概览
const showingBrief = () => state.view.type === 'ai' && !state.serverResults && !state.current && state.selected.size <= 1;

function emptyView(text) {
  root.innerHTML = `<div class="empty reader-empty">${icon('mailOpen', 40)}<div>${escapeHtml(text)}</div></div>`;
}

async function render() {
  if (translator) translator.dispose();
  translator = null;
  const seq = ++loadSeq;
  opened.message = null;
  opened.thread = null;
  const isNew = state.current !== shownKey; // 刚点开的，还是同一封重画
  shownKey = state.selected.size > 1 ? null : state.current;
  if (state.selected.size > 1) return renderMulti();
  if (showingBrief()) return renderBrief(root);
  if (!state.current) return emptyView(state.accounts.length ? '选择一封邮件阅读' : '添加邮箱后，邮件会显示在这里');
  const summary = findMessage(state.current);
  if (!summary) return emptyView('选择一封邮件阅读');

  // 点开就算读过：不等正文下载完。以前要等正文出来再过 0.6 秒才标，
  // 网慢时还没等到就点了别的，这封就一直是未读，蓝点怎么点都还在。
  // 只在刚点开时标一次——同一封重画（比如按 U 标回未读之后）不再自动标已读
  if (isNew && !summary.seen && state.settings.markReadOnOpen !== false) setFlags([summary], { seen: true });

  root.innerHTML = '';
  root.appendChild(toolbar(summary));
  const body = h(`<div class="reader-body"><div class="reader-loading"><div class="spinner"></div></div></div>`);
  root.appendChild(body);
  // 先用摘要把邮件头画出来，正文下载完再补上
  body.innerHTML = '';
  body.appendChild(headerEl(summary, null));
  const pec = pecInfo(summary.subject);
  if (pec) body.appendChild(h(`<div class="pec-bar">${pecTag(pec)}<span>${escapeHtml(pec.tip)}</span></div>`));
  // AI 的摘要不用等正文：先放上来
  const card = aiCardEl(summary);
  if (card) body.appendChild(card);
  const loading = h('<div class="reader-loading"><div class="spinner"></div></div>');
  body.appendChild(loading);

  let msg;
  try {
    msg = await api.mail.read({ accountId: summary.accountId, path: summary.path, uid: summary.uid });
  } catch (err) {
    if (seq !== loadSeq) return;
    loading.innerHTML = `<div class="empty">${icon('warning', 34)}<div>${escapeHtml(err.message)}</div><button class="btn btn-sm" data-a="retry">重试</button></div>`;
    loading.querySelector('[data-a=retry]').onclick = render;
    return;
  }
  if (seq !== loadSeq) return;
  opened.message = { ...msg, summary };
  loading.remove();
  body.querySelector('.reader-head').replaceWith(headerEl(summary, msg));
  const files = h('<div class="reader-files"></div>');
  (body.querySelector('.pec-bar') || body.querySelector('.reader-head')).after(files);
  // PEC 回执的附件只是认证文件和自己原信的副本，收到正文下面，不占在回执前面
  if (msg.attachments.length && !msg.pecCopy) files.appendChild(attachmentsEl(msg));
  // 正文放在一个固定的容器里：“显示图片”会替换里面的元素，翻译栏切换原文 / 译文时只管这个容器
  const original = h('<div class="original"></div>');
  original.appendChild(contentEl(msg));
  translator = attachTranslator(msg, original);
  body.appendChild(translator.bar);
  body.appendChild(translator.view);
  body.appendChild(original);
  if (msg.pec) {
    const tip = body.querySelector('.pec-bar > span:last-child');
    if (tip) tip.textContent = 'PEC 认证邮件：下面就是对方发来的原信，已从附件 postacert.eml 里取出，发件人和内容都经过 PEC 服务商认证。服务商的说明和认证文件在最下面。';
    body.appendChild(pecEnvelopeEl(msg));
  }
  if (msg.pecCopy) pecReceiptEls(msg).forEach((el) => body.appendChild(el));
  opened.thread = conversation(msg);
  loadThread(opened.thread, body, seq);
}

// 会话：同一个对话里的其他邮件（包括自己的回复），按时间排在正文下面
async function loadThread(thread, body, seq) {
  let list;
  try {
    list = await thread;
  } catch {
    if (seq !== loadSeq) return;
    const retry = h('<button class="thread-hint">往来邮件读取失败，点击重试</button>');
    retry.onclick = () => {
      retry.remove();
      opened.thread = conversation(opened.message);
      loadThread(opened.thread, body, seq);
    };
    body.querySelector('.reader-files').appendChild(retry);
    return;
  }
  if (seq !== loadSeq || !list || list.length < 2) return;
  const mine = list.filter((m) => m.self && !m.current).length;
  const hint = h(`<button class="thread-hint">${icon('mails', 14)}<span>这个对话共 ${list.length} 封邮件${mine ? `，其中 ${mine} 封是你的回复` : ''}</span>${icon('chevronDown', 13)}</button>`);
  const sec = h(`<div class="thread"><div class="thread-title">${icon('mails', 15)}<span>对话 · ${list.length} 封</span></div></div>`);
  hint.onclick = () => sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const files = body.querySelector('.reader-files');
  files.appendChild(hint);
  const past = historyFiles(list);
  if (past) files.appendChild(past);
  for (const m of list) sec.appendChild(threadItem(m));
  body.appendChild(sec);
}

const names = (list) => (list || []).map((a) => a.name || a.address).join('、');

function threadItem(m) {
  const el = h(`<div class="titem ${m.current ? 'current' : ''}">
    <div class="titem-head">
      <span class="avatar ${m.self ? 'self' : ''}">${escapeHtml(m.self ? '我' : initials(m.from))}</span>
      <div class="titem-text">
        <div class="titem-line"><span class="titem-name">${escapeHtml(m.self ? '我' : displayName(m.from) || '(未知发件人)')}</span>${
          m.current ? '<span class="titem-tag">正在查看</span>' : ''
        }${attachmentBadge(m)}<span class="titem-date tabular">${escapeHtml(longDate(m.date))}</span></div>
        <div class="titem-snippet">${escapeHtml(m.self ? `发给 ${names(m.to)}${m.snippet ? '：' + m.snippet : ''}` : m.snippet || m.subject || '')}</div>
      </div>
    </div>
    <div class="titem-body hidden"></div>
  </div>`);
  if (m.current) return el;
  const bodyEl = el.querySelector('.titem-body');
  let loaded = false;
  el.querySelector('.titem-head').onclick = async () => {
    const open = !bodyEl.classList.toggle('hidden');
    el.classList.toggle('open', open);
    if (!open || loaded) return;
    loaded = true;
    bodyEl.innerHTML = '<div class="reader-loading"><div class="spinner"></div></div>';
    try {
      const msg = await api.mail.read({ accountId: m.accountId, path: m.path, uid: m.uid });
      bodyEl.innerHTML = '';
      bodyEl.appendChild(h(`<div class="titem-meta">发给 ${escapeHtml(names(msg.to) || '(无)')}${msg.cc.length ? `　抄送 ${escapeHtml(names(msg.cc))}` : ''}</div>`));
      if (msg.attachments.length) bodyEl.appendChild(attachmentsEl(msg));
      bodyEl.appendChild(contentEl(msg));
    } catch (err) {
      loaded = false;
      bodyEl.innerHTML = `<div class="titem-meta">${escapeHtml(err.message)}</div>`;
    }
  };
  return el;
}

function renderMulti() {
  const msgs = selectedMessages();
  root.innerHTML = '';
  const el = h(`<div class="empty reader-empty multi">
    ${icon('mails', 40)}
    <div class="multi-title">已选择 ${msgs.length} 封邮件</div>
    <div class="multi-actions">
      <button class="btn" data-a="seen">${icon('mailOpen', 15)}${msgs.some((m) => !m.seen) ? '标为已读' : '标为未读'}</button>
      <button class="btn" data-a="star">${icon('star', 15)}${msgs.some((m) => !m.flagged) ? '加星标' : '取消星标'}</button>
      <button class="btn" data-a="archive">${icon('archive', 15)}归档</button>
      <button class="btn btn-danger" data-a="trash">${icon('trash', 15)}删除</button>
    </div>
  </div>`);
  el.querySelector('[data-a=seen]').onclick = () => toggleSeen(msgs).then(render);
  el.querySelector('[data-a=star]').onclick = () => toggleFlag(msgs).then(render);
  el.querySelector('[data-a=archive]').onclick = () => archive(msgs);
  el.querySelector('[data-a=trash]').onclick = () => trash(msgs);
  root.appendChild(el);
}

// ---------- AI 摘要卡片 ----------
function aiCardEl(m) {
  const a = m.ai;
  if (!a) return null;
  const done = aiDone(m);
  const cat = catOf(a.category);
  const facts = [];
  const due = !done && dueInfo(a);
  if (a.deadline || due) facts.push(`<div class="ai-fact">${icon('clock', 14)}<span><b>时间</b>${escapeHtml(a.deadline || due.date)}${due ? `<span class="due-chip ${due.tone}">${due.label}</span>` : ''}</span></div>`);
  if (a.attachments) facts.push(`<div class="ai-fact">${icon('clip', 14)}<span><b>附件</b>${escapeHtml(a.attachments)}</span></div>`);
  const notes = [];
  if (a.unreadFiles && a.unreadFiles.length) notes.push(`没能读取的附件：${a.unreadFiles.join('、')}`);
  if (a.partial) notes.push('内容较长，AI 只读了前面一部分');
  const el = h(`<div class="ai-card ${done ? 'done' : ''}" data-key="${escapeHtml(a.key)}">
    <div class="ai-card-head">
      <span class="ai-card-mark">${icon('sparkle', 13)}</span>
      <button class="ai-cat" data-a="cat" title="改分类">${icon(cat.icon, 13)}<span>${cat.label}</span>${icon('chevronDown', 12)}</button>
      ${a.risk ? `<span class="ai-meta danger"><span class="state-dot danger"></span>疑似钓鱼，别点里面的链接</span>` : ''}
      ${!a.risk && !done && a.priority === 'high' ? `<span class="ai-meta warn"><span class="state-dot warning"></span>尽快</span>` : ''}
      ${done ? `<span class="ai-meta ok"><span class="state-dot success"></span>已处理</span>` : ''}
      <span class="flex"></span>
      <button class="icon-btn" data-a="redo" title="让 AI 重新读一遍">${icon('refresh', 14)}</button>
      <button class="btn btn-sm" data-a="done">${icon(done ? 'undo' : 'check', 13)}${done ? '恢复' : '已处理'}</button>
    </div>
    <div class="ai-card-sum">${escapeHtml(a.summary)}</div>
    ${a.points && a.points.length ? `<ul class="ai-card-points">${a.points.map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ul>` : ''}
    ${facts.length ? `<div class="ai-facts">${facts.join('')}</div>` : ''}
    ${
      a.reply
        ? `<div class="ai-reply">
        <div class="ai-reply-head">${icon('pen', 13)}<span>建议回复</span>${/【/.test(a.reply) ? '<span class="muted">点标出来的地方选一个或自己填</span>' : ''}</div>
        <div class="ai-reply-text">${replyHtml(a)}</div>
        <div class="ai-reply-actions">
          ${done ? `<button class="btn btn-sm" data-a="edit-reply">${icon('reply', 13)}用这段回复</button>` : replyButtons(a)}
          <button class="btn btn-sm" data-a="copy">复制</button>
        </div>
      </div>`
        : ''
    }
    ${notes.length ? `<div class="ai-card-note">${escapeHtml(notes.join('；'))}</div>` : ''}
  </div>`);
  el.dataset.sig = JSON.stringify([a, done]);
  el.onclick = (e) => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    const act = b.dataset.a;
    if (act === 'done') return markDone([m], !done);
    if (act === 'redo') {
      b.classList.add('spinning');
      return analyze(m);
    }
    if (act === 'cat') return menuAt(b, CATS.map((c) => ({ label: c.label, icon: c.icon, checked: c.id === a.category, onClick: () => setCategory(m, c.id) })));
    if (onReplyClick(b, el, m, () => el.isConnected && el.replaceWith(aiCardEl(m)))) return;
    if (act === 'copy') return navigator.clipboard.writeText(replyText(a)).then(() => toast('已复制', 'success', 1500));
  };
  return el;
}

// 整理结果变了（刚读完 / 标了已处理 / 改了分类）：只把卡片换掉
function refreshAiCard() {
  if (!root || !state.current || state.selected.size > 1) return;
  const m = findMessage(state.current);
  const head = root.querySelector('.reader-body > .reader-head');
  if (!m || !head) return;
  const old = root.querySelector('.reader-body > .ai-card');
  const sig = m.ai ? JSON.stringify([m.ai, aiDone(m)]) : '';
  if (old && old.dataset.sig === sig) return; // 没变就不动，免得打断正在选的文字
  const next = aiCardEl(m);
  if (old && next) old.replaceWith(next);
  else if (old) old.remove();
  else if (next) (head.parentElement.querySelector('.reader-files') || head).after(next);
  const btn = root.querySelector('.reader-toolbar [data-a=ai]');
  if (btn) btn.classList.toggle('hidden', !!m.ai);
}

function toolbar(m) {
  const f = folderOf(m.accountId, m.path);
  const isDraft = m.draft || f?.specialUse === '\\Drafts';
  const el = h(`<div class="reader-toolbar">
    ${state.view.type === 'ai' && !state.serverResults ? `<button class="icon-btn" data-a="back" title="回到邮件总览 (Esc)">${icon('back')}</button><span class="tb-sep"></span>` : ''}
    <div class="tb-group">
      ${isDraft ? `<button class="btn btn-primary btn-sm" data-a="edit">${icon('pen', 14)}编辑草稿</button>` : ''}
      <button class="icon-btn" data-a="reply" title="回复 (R)">${icon('reply')}</button>
      <button class="icon-btn" data-a="replyAll" title="全部回复 (A)">${icon('replyAll')}</button>
      <button class="icon-btn" data-a="forward" title="转发 (F)">${icon('forward')}</button>
    </div>
    <span class="tb-sep"></span>
    <div class="tb-group">
      <button class="icon-btn" data-a="archive" title="归档 (E)">${icon('archive')}</button>
      <button class="icon-btn" data-a="trash" title="删除 (Delete)">${icon('trash')}</button>
      <button class="icon-btn" data-a="spam" title="垃圾邮件">${icon('spam')}</button>
      <button class="icon-btn" data-a="move" title="移动到…">${icon('folderMove')}</button>
    </div>
    <span class="tb-sep"></span>
    <div class="tb-group">
      <button class="icon-btn" data-a="seen" title="${m.seen ? '标为未读' : '标为已读'} (U)">${icon(m.seen ? 'mail' : 'mailOpen')}</button>
      <button class="icon-btn ${m.flagged ? 'starred' : ''}" data-a="star" title="星标 (S)">${icon('star')}</button>
    </div>
    <span class="flex"></span>
    <button class="btn btn-sm tb-ai ${m.ai || isDraft ? 'hidden' : ''}" data-a="ai" title="让 AI 读这封邮件：分类、摘要、回复建议">${icon('sparkle', 14)}AI 摘要</button>
    <button class="icon-btn" data-a="translate" title="翻译成中文 (T)">${icon('languages')}</button>
    <button class="icon-btn" data-a="more" title="更多">${icon('more')}</button>
  </div>`);
  const first = m;
  el.onclick = (e) => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    const a = b.dataset.a;
    // 列表刷新后邮件对象会换新的：每次点的时候取最新的那份，不然“标为未读 / 已读”会按旧状态算
    const m = findMessage(msgKey(first)) || first;
    if (a === 'back') {
      state.selected.clear();
      state.current = null;
      bus.emit('selection');
      return bus.emit('reader');
    }
    if (a === 'ai') {
      b.disabled = true;
      return analyze(m).finally(() => (b.disabled = false));
    }
    if (a === 'edit') return openCompose({ mode: 'draft', source: m });
    if (['reply', 'replyAll', 'forward'].includes(a)) return openCompose({ mode: a, source: m });
    if (a === 'archive') return archive([m]);
    if (a === 'trash') return trash([m]);
    if (a === 'spam') return spam([m]);
    if (a === 'seen') {
      const p = toggleSeen([m]); // 本地马上就改了，按钮立刻换
      b.replaceWith(toolbarSeenBtn(m));
      return p;
    }
    if (a === 'star') return toggleFlag([m]).then(() => b.classList.toggle('starred', m.flagged));
    if (a === 'move') {
      const folders = (state.folders[m.accountId] || []).filter((x) => x.path !== m.path);
      return menuAt(b, folders.length ? folders.map((x) => ({ label: x.name, icon: 'folder', onClick: () => move([m], x.path) })) : [{ label: '没有其他文件夹', disabled: true }]);
    }
    if (a === 'more') return menuAt(b, messageMenu([m]));
    if (a === 'translate') return translator && translator.run();
  };
  return el;
}

function toolbarSeenBtn(m) {
  const b = h(`<button class="icon-btn" data-a="seen" title="${m.seen ? '标为未读' : '标为已读'} (U)">${icon(m.seen ? 'mail' : 'mailOpen')}</button>`);
  return b;
}

function addrList(list) {
  return list
    .map((a) => `<span class="addr" title="${escapeHtml(a.address)}">${escapeHtml(a.name || a.address)}</span>`)
    .join('<span class="addr-sep">、</span>');
}

function headerEl(summary, msg) {
  const from = (msg && msg.from) || summary.from;
  const to = (msg && msg.to) || summary.to || [];
  const cc = (msg && msg.cc) || summary.cc || [];
  const acc = accountById(summary.accountId);
  const el = h(`<div class="reader-head">
    <h1 class="reader-subject">${escapeHtml((msg && msg.subject) || summary.subject || '(无主题)')}</h1>
    <div class="reader-meta">
      <span class="avatar lg">${escapeHtml(initials(from))}</span>
      <div class="reader-from">
        <div class="reader-from-line"><span class="reader-name">${escapeHtml(displayName(from) || '(未知发件人)')}</span><span class="reader-addr">${escapeHtml(from.address || '')}</span></div>
        <div class="reader-to">发给 ${addrList(to) || '(无)'}${cc.length ? `<span class="reader-cc">　抄送 ${addrList(cc)}</span>` : ''}</div>
      </div>
      <div class="reader-date">
        <div class="tabular">${escapeHtml(longDate((msg && msg.date) || summary.date))}</div>
        ${acc ? `<div class="reader-acc"><span class="acc-dot acc-c${accountColorIndex(acc.id)}"></span>${escapeHtml(acc.email)}</div>` : ''}
      </div>
    </div>
  </div>`);
  return el;
}

// 默认收起的一块，第一次点开才画里面的内容
function foldEl(title, fill) {
  const el = h(`<details class="pec-envelope"><summary>${icon('chevronDown', 14)}<span>${escapeHtml(title)}</span></summary><div class="pec-envelope-body"></div></details>`);
  el.addEventListener('toggle', () => {
    const slot = el.querySelector('.pec-envelope-body');
    if (el.open && !slot.childElementCount) fill(slot);
  });
  return el;
}

// PEC 外层：服务商写的说明和认证文件（postacert.eml、daticert.xml、smime.p7s）
function pecEnvelopeEl(msg) {
  const { files, envelopeHtml, envelopePlain } = msg.pec;
  return foldEl(`PEC 认证信封：服务商的说明${files.length ? `和 ${files.length} 个认证文件` : ''}`, (slot) => {
    if (files.length) slot.appendChild(attachmentsEl({ ...msg, attachments: files }, '认证文件'));
    slot.appendChild(contentEl({ ...msg, html: envelopeHtml, plainText: envelopePlain, text: '' }));
  });
}

// PEC 回执：正文就是回执。附带的自己那封原信副本、认证文件各收成一块
function pecReceiptEls(msg) {
  const copy = msg.pecCopy;
  const out = [
    foldEl(`回执附带的原信副本：${copy.subject || '(无主题)'}${copy.attachments.length ? ` · ${copy.attachments.length} 个附件` : ''}`, (slot) => {
      if (copy.attachments.length) slot.appendChild(attachmentsEl({ ...msg, attachments: copy.attachments }, '原信附件'));
      slot.appendChild(contentEl({ ...msg, html: copy.html, plainText: copy.plainText, text: copy.text }));
    }),
  ];
  if (msg.attachments.length) out.push(foldEl(`PEC 认证文件 · ${msg.attachments.length} 个`, (slot) => slot.appendChild(attachmentsEl(msg, '认证文件'))));
  return out;
}

const REMOTE_RE = /(<img[^>]+src\s*=\s*["']?\s*https?:|url\(\s*["']?\s*https?:|<link[^>]+href\s*=\s*["']?\s*https?:|background\s*=\s*["']?\s*https?:)/i;

function contentEl(msg) {
  const key = `${msg.accountId}|${msg.path}|${msg.uid}`;
  const wrap = h('<div class="reader-content"></div>');
  const hasRemote = REMOTE_RE.test(msg.html);
  const allow = state.settings.loadRemoteImages || allowImages.has(key);
  if (hasRemote && !allow) {
    const bar = h(`<div class="remote-bar"><span class="state-dot warning"></span><span>为保护隐私，已阻止远程图片</span><button class="btn btn-ghost btn-sm">显示图片</button></div>`);
    bar.querySelector('button').onclick = () => {
      allowImages.add(key);
      wrap.replaceWith(contentEl(msg));
    };
    wrap.appendChild(bar);
  }
  const frame = document.createElement('iframe');
  frame.className = !msg.plainText && msg.html ? 'mail-frame' : 'mail-frame plain-mail';
  // 不允许脚本；允许同源只是为了让外层量高度、接管链接点击
  frame.setAttribute('sandbox', 'allow-same-origin allow-popups allow-popups-to-escape-sandbox');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.srcdoc = buildDoc(msg, allow);
  frame.onload = () => {
    const doc = frame.contentDocument;
    if (!doc) return;
    doc.addEventListener('click', (e) => {
      const a = e.target.closest('a[href]');
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute('href');
      if (/^(https?|mailto):/i.test(href)) {
        if (/^mailto:/i.test(href)) openCompose({ mode: 'new', to: decodeURIComponent(href.slice(7).split('?')[0]) });
        else api.app.openExternal(href);
      }
    });
    const fit = () => {
      // 量正文本身的高度（量 html 会拿到 iframe 自己的高度，只增不减）
      const b = doc.body;
      frame.style.height = Math.max(60, b ? Math.ceil(b.scrollHeight + b.getBoundingClientRect().top) + 4 : 120) + 'px';
    };
    fit();
    new ResizeObserver(fit).observe(doc.body || doc.documentElement);
    doc.querySelectorAll('img').forEach((img) => img.addEventListener('load', fit));
  };
  wrap.appendChild(frame);
  return wrap;
}

function buildDoc(msg, allowRemote) {
  const plain = msg.plainText || !msg.html;
  let html = msg.html || `<pre>${escapeHtml(msg.text || '')}</pre>`;
  html = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<meta[^>]+http-equiv[^>]*>/gi, '');
  // 被拦截的远程图片直接隐藏，免得显示破图图标
  if (!allowRemote) html = html.replace(/<img\b([^>]*?)\bsrc\s*=\s*(["']?)\s*https?:/gi, '<img data-blocked="1" style="display:none"$1src=$2about:blank#');
  const img = allowRemote ? "img-src data: blob: https: http:; media-src https: http:; font-src data: https:;" : 'img-src data: blob:; font-src data:;';
  const csp = `default-src 'none'; style-src 'unsafe-inline' ${allowRemote ? 'https: http:' : ''}; ${img}`;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<base target="_blank">
<style>
  html,body{margin:0;padding:0;background:${plain ? 'transparent' : '#fff'};color:${plain ? '#182e2d' : '#1d1d1f'};}
  html{overflow-y:hidden;}
  ${plain ? 'html{color-scheme:light dark}@media(prefers-color-scheme:dark){html,body{background:#162a2e;color:#ebf4ef}body a{color:#87dfcb}body blockquote{color:#b4cfca}}' : ''}
  body{font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;font-size:14px;line-height:1.65;padding:4px 2px 24px;word-wrap:break-word;overflow-wrap:anywhere;}
  img{max-width:100%;height:auto;}
  table{max-width:100%;}
  pre{white-space:pre-wrap;font-family:inherit;margin:0;}
  blockquote{margin:8px 0;padding-left:12px;border-left:3px solid #d2d2d7;color:#6e6e73;}
  a{color:#08796c;}
</style></head><body>${html}</body></html>`;
}

// 给快捷键用
export function readerAction(a) {
  if (a === 'translate') return translator && translator.run();
  const m = state.current && findMessage(state.current);
  if (!m) return;
  if (['reply', 'replyAll', 'forward'].includes(a)) openCompose({ mode: a, source: m });
}
