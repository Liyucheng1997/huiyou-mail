// 邮件总览：在“邮件总览”里没点开邮件时，阅读区显示 AI 整理好的结果——
// 先是等你回复的（带拟好的回复），再是要处理的事，然后是知道就行的，广告只留一行。
// 四类各有自己的颜色（--cat），要处理和知道就行都是清单：勾掉就是处理完了，也一并标为已读。
import { h, escapeHtml, displayName, initials, shortDate, msgKey, bus, dueInfo } from './util.js';
import { attachmentBadge } from './attachments.js';
import { icon } from './icons.js';
import { state, api, aiGroups, aiDone, select, setView, markDone, doneSound, setFlags, trash, runTriage, accountById, findMessage } from './state.js';
import { openCompose } from './compose.js';
import { confirmDialog } from './ui.js';
import { replyHtml, replyButtons, onReplyClick } from './reply-box.js';

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const INFO_MAX = 12;
let infoAll = false; // 知道就行：点过“再显示”就不再只显示前 12 封

function greeting() {
  const hour = new Date().getHours();
  if (hour < 5) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 13) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

const accLabel = (m) => {
  if (state.accounts.length < 2) return '';
  const acc = accountById(m.accountId);
  return acc ? acc.label || acc.email.split('@')[1] || '' : '';
};
const who = (m) => displayName(m.from) || '(未知发件人)';

// 今明两天到期、已经过期的，单独提一句
function dueLead(g) {
  const all = [...g.reply, ...g.todo].map((m) => dueInfo(m.ai)).filter(Boolean);
  const late = all.filter((d) => d.late).length;
  const today = all.filter((d) => !d.late && d.days === 0).length;
  const tomorrow = all.filter((d) => d.days === 1).length;
  const bits = [late && `${late} 件已过期`, today && `${today} 件今天到期`, tomorrow && `${tomorrow} 件明天到期`].filter(Boolean);
  return bits.length ? `其中 ${bits.join('，')}。` : '';
}

// ---------- 接下来：有截止时间的事，按天排开 ----------
const AGENDA_DAYS = 7;
const PER_DAY = 3;
function agenda() {
  const list = state.triage.triaged
    .filter((m) => m.ai.dueAt && !m.ai.risk && m.ai.category !== 'promo' && !aiDone(m))
    .map((m) => ({ m, d: dueInfo(m.ai) }))
    // “知道就行”的过了日子就不用再提
    .filter(({ m, d }) => !(d.late && m.ai.category === 'info'))
    .sort((a, b) => a.m.ai.dueAt - b.m.ai.dueAt);
  if (!list.length) return '';
  const pill = ({ m, d }) => `<button class="apill cat-${m.ai.category} ${d.late ? 'late' : ''}" data-a="open" data-key="${escapeHtml(msgKey(m))}" title="${escapeHtml(`${m.ai.summary}\n${who(m)} · ${m.ai.deadline || d.date}`)}"><span>${d.time ? `<b class="tabular">${d.time}</b>` : ''}${escapeHtml(m.ai.summary)}</span></button>`;
  const line = (cls, label, items) => `<div class="agenda-line ${cls}"><span class="agenda-label">${label}</span><div>${items.map(({ m, d }) => `<button class="aline" data-a="open" data-key="${escapeHtml(msgKey(m))}"><b class="tabular">${d.late ? d.label : d.date}</b>${escapeHtml(m.ai.summary)}</button>`).join('')}</div></div>`;
  const late = list.filter(({ d }) => d.late);
  const near = list.filter(({ d }) => !d.late && d.days < AGENDA_DAYS);
  const far = list.filter(({ d }) => !d.late && d.days >= AGENDA_DAYS);
  const now = new Date();
  const days = Array.from({ length: AGENDA_DAYS }, (_, i) => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    const items = near.filter(({ d }) => d.days === i);
    return `<div class="aday ${i === 0 ? 'today' : ''} ${items.length ? '' : 'none'}">
      <div class="aday-h"><b class="tabular">${date.getDate()}</b><span>${i === 0 ? '今天' : i === 1 ? '明天' : WEEK[date.getDay()]}</span></div>
      ${items.slice(0, PER_DAY).map(pill).join('')}${items.length > PER_DAY ? `<div class="aday-more" title="${escapeHtml(items.slice(PER_DAY).map(({ m }) => m.ai.summary).join('\n'))}">还有 ${items.length - PER_DAY} 件</div>` : ''}
    </div>`;
  }).join('');
  return `<section class="brief-sec agenda" data-sec="agenda"><div class="brief-sec-title">${icon('calendar', 19)}<span>接下来</span></div>
    <div class="agenda-card">${late.length ? line('late', '已过期', late) : ''}${near.length ? `<div class="agenda-days">${days}</div>` : ''}${far.length ? line('', '之后', far.slice(0, 4)) : ''}</div></section>`;
}

// ---------- 在等对方：自己发出去、过了几天没回音的 ----------
function waitRow(m) {
  const to = (m.to || []).map(displayName).join('、');
  return `<div class="brow wait-row" data-wait="${escapeHtml(m.wait.key)}">
    <button class="brow-check" data-a="wait-done" title="不等了">${icon('check', 12)}</button>
    <div class="brow-main">
      <div class="brow-sum">${escapeHtml(m.wait.what || m.subject)}</div>
      <div class="brow-meta">${escapeHtml(to)}<span class="sep">·</span>${escapeHtml(m.subject || '(无主题)')}<span class="sep">·</span>${m.wait.days} 天没回音</div>
    </div>
    <button class="btn btn-sm btn-quiet" data-a="wait-open">看原信</button>
    <button class="btn btn-sm btn-soft" data-a="nudge" title="打开写信窗口，催问已经起草好">催一下</button>
  </div>`;
}

// 一句话说清今天的情况
function lead(g, total, st) {
  if (!state.accounts.length) return '添加邮箱后，AI 会在你每次打开时把新邮件读一遍，告诉你哪些要回、哪些要办、哪些看一眼就行。';
  if (!total) {
    if (st.state === 'running') return 'AI 正在读你的新邮件，读完会在这里告诉你哪些要回、哪些要办。';
    if (!st.ready) return 'AI 整理需要你电脑上装有 Claude Code，并且已经登录。';
    if (state.triage.pending) return `最近 ${st.days} 天有 ${state.triage.pending} 封邮件还没读。`;
    return `最近 ${st.days} 天没有新邮件。`;
  }
  const head = st.state === 'running' ? '正在整理来信，已读' : '最近 ' + st.days + ' 天已整理';
  return head + ' ' + total + ' 封，' + (g.reply.length || g.todo.length
    ? g.reply.length + ' 封等你回复，' + g.todo.length + ' 件事待办。'
    : '暂时没有需要回复或处理的邮件。') + dueLead(g);
}

function banner(st) {
  // 正在读的进度显示在总览标题和状态栏
  if (st.state === 'running' || !state.accounts.length) return '';
  if (!st.ready) return `<div class="brief-banner"><div class="brief-banner-row"><span class="state-dot warning"></span><span>没有找到 Claude Code。安装后在终端运行 <code>claude</code> 登录，或者在设置里指定它的位置。</span><span class="flex"></span><button class="btn btn-sm" data-a="settings">去设置</button></div></div>`;
  if (st.error) return `<div class="brief-banner"><div class="brief-banner-row"><span class="state-dot danger"></span><span>${escapeHtml(st.error)}</span><span class="flex"></span><button class="btn btn-sm" data-a="run">重试</button></div></div>`;
  if (state.triage.pending) return `<div class="brief-banner"><div class="brief-banner-row"><span class="state-dot"></span><span>还有 ${state.triage.pending} 封邮件没读${st.auto ? '' : '（自动整理已关闭）'}</span><span class="flex"></span><button class="btn btn-sm btn-soft" data-a="run">${icon('sparkle', 13)}现在整理</button></div></div>`;
  return '';
}

function meta(m, extra = []) {
  const bits = [escapeHtml(who(m))];
  const acc = accLabel(m);
  if (acc) bits.push(escapeHtml(acc));
  bits.push(shortDate(m.date));
  return [...bits, ...extra].join('<span class="sep">·</span>');
}

function replyCard(m) {
  const a = m.ai;
  return `<div class="bcard cat-reply" data-key="${escapeHtml(msgKey(m))}">
    <div class="bcard-top">
      <span class="avatar">${escapeHtml(initials(m.from))}</span>
      <div class="bcard-who">
        <div class="bcard-name">${escapeHtml(who(m))}${attachmentBadge(m)}${a.priority === 'high' ? '<span class="ai-meta warn"><span class="state-dot warning"></span>尽快</span>' : ''}${dueInfo(a) ? `<span class="due-chip ${dueInfo(a).tone}">${dueInfo(a).label}</span>` : ''}</div>
        <div class="bcard-sub">${escapeHtml(m.subject || '(无主题)')}</div>
      </div>
      <div class="bcard-date tabular">${accLabel(m) ? `${escapeHtml(accLabel(m))}<span class="sep">·</span>` : ''}${shortDate(m.date)}</div>
    </div>
    <div class="bcard-sum">${escapeHtml(a.summary)}</div>
    ${a.points.length ? `<ul class="ai-card-points">${a.points.slice(0, 4).map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ul>` : ''}
    ${a.reply ? `<div class="bcard-reply"><div class="bcard-reply-label">${icon('pen', 12)}建议回复</div><div class="bcard-reply-text">${replyHtml(a)}</div></div>` : ''}
    <div class="bcard-actions">
      ${a.reply ? replyButtons(a) : `<button class="btn btn-sm btn-soft" data-a="reply">${icon('reply', 13)}回复</button>`}
      <button class="btn btn-sm" data-a="open">看原邮件</button>
      <span class="flex"></span>
      <button class="btn btn-sm btn-quiet" data-a="done">${icon('check', 13)}已处理</button>
    </div>
  </div>`;
}

// 要处理 / 知道就行：一行一件，左边的圆圈勾掉就是处理完了
function checkRow(m, tip) {
  const a = m.ai;
  const extra = m.attachments ? [attachmentBadge(m)] : [];
  const due = dueInfo(a);
  if (a.deadline || due) extra.push(`<span class="brow-due">${icon('clock', 12)}${escapeHtml(a.deadline || due.date)}</span>`);
  // “知道就行”的只标还没到的，过去了就不用催
  if (due && !(due.late && a.category === 'info')) extra.push(`<span class="due-chip ${due.tone}">${due.label}</span>`);
  return `<div class="brow ${m.seen ? '' : 'unread'}" data-key="${escapeHtml(msgKey(m))}">
    <button class="brow-check" data-a="done" title="${tip}">${icon('check', 12)}</button>
    <div class="brow-main">
      <div class="brow-sum">${escapeHtml(a.summary)}${a.priority === 'high' ? '<span class="ai-meta warn"><span class="state-dot warning"></span>尽快</span>' : ''}</div>
      <div class="brow-meta">${meta(m, extra)}</div>
    </div>
  </div>`;
}

const sectionIcons = { reply: 'reply', todo: 'todo', info: 'book', wait: 'hourglass' };
const section = (id, title, n, body, tools = '') =>
  `<section class="brief-sec cat-${id}" data-sec="${id}"><div class="brief-sec-title">${icon(sectionIcons[id], 19)}<span>${title}</span><span class="tabular">${n}</span><span class="flex"></span>${tools}</div>${body}</section>`;

// 勾掉：标为已处理，没读过的一并标为已读（处理完了就不该再算未读）
function finish(list) {
  if (!list.length) return;
  markDone(list, true);
  const unseen = list.filter((m) => !m.seen);
  if (unseen.length) setFlags(unseen, { seen: true });
}

export function renderBrief(root) {
  const prev = root.querySelector('.brief');
  const scroll = prev ? prev.scrollTop : 0;
  const g = aiGroups();
  const st = state.triage.status;
  const total = state.triage.triaged.length;
  const waiting = state.triage.waiting || [];
  const now = new Date();
  const infoShown = infoAll ? g.info : g.info.slice(0, INFO_MAX);

  const stats = [
    { id: 'reply', label: '等你回复', n: g.reply.length },
    { id: 'todo', label: '要处理', n: g.todo.length },
    { id: 'info', label: '知道就行', n: g.info.length },
    { id: 'promo', label: '广告已放一边', n: g.promo.length },
  ];
  const risks = g.promo.filter((m) => m.ai.risk).length;
  const senders = [...new Set(g.promo.map(who))];

  const running = st.state === 'running';
  const el = h(`<div class="brief"><div class="brief-inner">
    <div class="brief-toolbar">
      ${icon('overview', 17)}<b>邮件总览</b><span class="flex"></span>
      <button class="btn btn-quiet btn-sm" data-a="list">${icon('list', 15)}${state.briefList ? '收起列表' : '分组列表'}</button>
      <button class="btn btn-quiet btn-sm" data-a="organize">${icon(running ? 'close' : 'refresh', 14)}${running ? '停止整理 ' + st.done + '/' + st.total : '整理新邮件'}</button>
    </div>
    <div class="brief-head">
      <div class="kicker">${now.getMonth() + 1}月${now.getDate()}日 · ${WEEK[now.getDay()]}</div>
      <h1 class="brief-title">${greeting()}</h1>
      <div class="brief-lead">${escapeHtml(lead(g, total, st))}</div>
      ${!state.accounts.length ? `<button class="btn btn-primary" data-a="add">${icon('plus', 15)}添加邮箱</button>` : ''}
    </div>
    ${banner(st)}
    ${
      total
        ? `<div class="brief-stats">${stats
            .map((s) => `<button class="stat cat-${s.id} ${s.n ? '' : 'zero'}" data-a="jump" data-g="${s.id}"><span class="stat-n tabular">${s.n}</span><span class="stat-l"><span class="cat-dot"></span>${s.label}</span></button>`)
            .join('')}</div>`
        : ''
    }
    ${agenda()}
    <div class="brief-columns ${g.reply.length && (waiting.length || g.todo.length || g.info.length || g.promo.length) ? 'split' : ''}">
    ${g.reply.length ? section('reply', '等你回复', g.reply.length, `<div class="bcards">${g.reply.map(replyCard).join('')}</div>`) : ''}
    <div class="brief-others">
    ${g.todo.length ? section('todo', '要处理', g.todo.length, `<div class="brows">${g.todo.map((m) => checkRow(m, '标为已处理')).join('')}</div>`) : ''}
    ${waiting.length ? section('wait', '在等对方', waiting.length, `<div class="brows">${waiting.map(waitRow).join('')}</div>`) : ''}
    ${
      g.info.length
        ? section(
            'info',
            '知道就行',
            g.info.length,
            `<div class="brows">${infoShown.map((m) => checkRow(m, '知道了')).join('')}</div>${
              g.info.length > infoShown.length ? `<button class="brief-more link-btn" data-a="info-more">再显示 ${g.info.length - infoShown.length} 封</button>` : ''
            }`,
            `<button class="btn btn-sm btn-quiet" data-a="info-all" title="把这 ${g.info.length} 封都勾掉，也一并标为已读">${icon('checkAll', 13)}全部知道了</button>`
          )
        : ''
    }
    ${
      g.promo.length
        ? `<section class="brief-sec cat-promo" data-sec="promo"><div class="brief-promo">
        <span class="brief-promo-ico">${icon('megaphone', 16)}</span>
        <div class="brief-promo-text"><div>${g.promo.length} 封广告推广已放到一边${risks ? `<span class="ai-meta danger"> · ${risks} 封疑似钓鱼</span>` : ''}</div><div class="muted">${escapeHtml(senders.slice(0, 4).join('、'))}${senders.length > 4 ? ' 等' : ''}</div></div>
        <button class="btn btn-sm" data-a="show-promo">看一眼</button>
        <button class="btn btn-sm" data-a="clean">全部移到已删除</button>
      </div></section>`
        : ''
    }
    </div></div>
    ${g.done.length ? `<button class="btn btn-quiet brief-done muted" data-a="show-done">${icon('check', 13)}已处理 ${g.done.length} 封</button>` : ''}
  </div></div>`);

  el.onclick = async (e) => {
    const b = e.target.closest('[data-a]');
    const row = e.target.closest('[data-key]');
    const m = row ? findMessage(row.dataset.key) || state.triage.triaged.find((x) => msgKey(x) === row.dataset.key) : null;
    const act = b ? b.dataset.a : row ? 'open' : e.target.closest('[data-wait]') ? 'wait-open' : null;
    if (!act) return;
    if (act === 'organize') return running ? api.triage.stop() : runTriage();
    if (act === 'list') {
      state.briefList = !state.briefList && !state.query.trim();
      if (state.query) bus.emit('clear-search');
      bus.emit('messages');
      return renderBrief(root);
    }
    if (act === 'run') return runTriage();
    if (act === 'settings') return import('./settings.js').then((x) => x.openSettings('ai'));
    if (act === 'add') return import('./account-dialog.js').then((x) => x.openAccountDialog());
    if (act === 'jump') {
      const sec = el.querySelector(`[data-sec="${b.dataset.g}"]`);
      if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (act === 'show-promo' || act === 'show-done') {
      const group = act === 'show-promo' ? 'promo' : 'done';
      state.briefList = true;
      state.aiOpen[group] = true;
      if (state.query) bus.emit('clear-search');
      bus.emit('messages');
      renderBrief(root);
      requestAnimationFrame(() => document.querySelector('#list .ai-group[data-g="' + group + '"]')?.scrollIntoView({ block: 'start' }));
      return;
    }
    if (act === 'info-more') {
      infoAll = true;
      return renderBrief(root);
    }
    if (act === 'info-all') return finish(aiGroups().info);
    if (act === 'clean') {
      const list = aiGroups().promo;
      const ok = await confirmDialog({ title: `把 ${list.length} 封广告邮件移到“已删除”？`, message: '之后还能在“已删除”里找回来。', okText: '移到已删除', danger: true });
      if (ok) trash(list);
      return;
    }
    const waitKey = e.target.closest('[data-wait]')?.dataset.wait;
    const sent = waitKey && (state.triage.waiting || []).find((x) => x.wait.key === waitKey);
    if (sent) {
      if (act === 'wait-done') {
        doneSound();
        state.triage.waiting = state.triage.waiting.filter((x) => x !== sent);
        api.triage.waitDone({ key: waitKey, done: true });
        return bus.emit('triage');
      }
      if (act === 'nudge') return openCompose({ mode: 'reply', source: sent, prefill: sent.wait.nudge ? { body: sent.wait.nudge } : undefined });
      await setView({ type: 'folder', accountId: sent.accountId, path: sent.path });
      return select(msgKey(sent));
    }
    if (!m) return;
    if (b && row && onReplyClick(b, row, m, () => renderBrief(root))) return;
    if (act === 'done') return finish([m]);
    if (act === 'reply') return openCompose({ mode: 'reply', source: m });
    if (act === 'open') {
      if (m.ai.category === 'promo') state.aiOpen.promo = true;
      return select(msgKey(m));
    }
  };

  root.innerHTML = '';
  root.appendChild(el);
  el.scrollTop = scroll;
}
