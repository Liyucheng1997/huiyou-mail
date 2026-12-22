// 建议回复：【】是 AI 留给用户拿主意的地方。点一下就能选（有选项时）或自己填，全填好了可以直接发，
// 不用打开写信窗口。总览的卡片和阅读区的摘要卡片共用。
import { escapeHtml } from './util.js';
import { icon } from './icons.js';
import { menuAt, promptDialog, toast } from './ui.js';
import { openCompose, quickReply } from './compose.js';

const BLANK = /【([^】]*)】/g; // 不限长度：漏掉一处，占位的文字就会原样发给对方
const fills = new Map(); // 邮件的整理 key -> { reply, values: [填的内容] }，重画、撤回后都还在

function filled(ai) {
  let f = fills.get(ai.key);
  // 重新整理过、回复变了：以前填的作废
  if (!f || f.reply !== ai.reply) fills.set(ai.key, (f = { reply: ai.reply, values: [] }));
  return f.values;
}

// “14:00 / 16:30” → 两个选项；日期里的 12/23 不拆
function optionsOf(hint) {
  const parts = hint.split(/\s+\/\s+|／|\s*\|\s*/).map((s) => s.trim()).filter(Boolean);
  return parts.length > 1 ? parts : [];
}

export function replyHtml(ai) {
  const values = filled(ai);
  let out = '';
  let last = 0;
  let i = 0;
  for (const m of ai.reply.matchAll(BLANK)) {
    out += escapeHtml(ai.reply.slice(last, m.index));
    const v = values[i];
    out += `<button class="blank ${v ? 'filled' : ''}" data-a="blank" data-i="${i}" title="${v ? '点击修改' : optionsOf(m[1]).length ? '点击选择' : '点击填写'}">${escapeHtml(v || m[1] || '填写')}${icon('chevronDown', 11)}</button>`;
    last = m.index + m[0].length;
    i++;
  }
  return out + escapeHtml(ai.reply.slice(last));
}

export function replyText(ai) {
  const values = filled(ai);
  let i = 0;
  return ai.reply.replace(BLANK, (raw) => values[i++] || raw);
}
export const blanksLeft = (ai) => {
  const values = filled(ai);
  return [...ai.reply.matchAll(BLANK)].filter((_, i) => !values[i]).length;
};

export function replyButtons(ai) {
  const n = blanksLeft(ai);
  return `<button class="btn btn-sm btn-primary" data-a="send-reply">${icon(n ? 'pen' : 'send', 13)}${n ? `还有 ${n} 处要你定` : '发送'}</button>
    <button class="btn btn-sm" data-a="edit-reply" title="在写信窗口里打开，可以改正文、加附件、抄送">改一改</button>`;
}

function fill(box, m, i, redraw) {
  const hint = [...m.ai.reply.matchAll(BLANK)][i][1];
  const set = (v) => {
    filled(m.ai)[i] = v;
    redraw();
  };
  const own = async () => {
    const v = await promptDialog({ title: '填写这一处', label: hint, value: filled(m.ai)[i] || '', okText: '填好了' });
    if (v != null) set(v);
  };
  const options = optionsOf(hint);
  if (!options.length) return own();
  const el = box.querySelector(`.blank[data-i="${i}"]`);
  menuAt(el, [...options.map((o) => ({ label: o, checked: filled(m.ai)[i] === o, onClick: () => set(o) })), 'sep', { label: '自己写…', icon: 'pen', onClick: own }]);
}

// 处理卡片里和回复有关的点击；不归它管的返回 false。redraw：填完以后重画这张卡片
export function onReplyClick(b, box, m, redraw) {
  const act = b.dataset.a;
  if (act === 'blank') fill(box, m, Number(b.dataset.i), redraw);
  else if (act === 'edit-reply') openCompose({ mode: 'reply', source: m, prefill: { body: replyText(m.ai) } });
  else if (act === 'send-reply') {
    if (blanksLeft(m.ai)) {
      const next = box.querySelector('.blank:not(.filled)');
      next.scrollIntoView({ block: 'nearest' });
      fill(box, m, Number(next.dataset.i), redraw);
    } else {
      b.disabled = true;
      quickReply(m, replyText(m.ai))
        .catch((err) => toast(err.message, 'error', 5000))
        .finally(() => (b.disabled = false));
    }
  } else return false;
  return true;
}
