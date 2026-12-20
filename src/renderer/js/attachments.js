// 附件和所属邮件始终一起传递。IMAP 摘要只用作提示，不能拿它推断下载序号。
import { h, escapeHtml, displayName, fmtSize, longDate } from './util.js';
import { icon } from './icons.js';
import { api } from './state.js';
import { toast } from './ui.js';

export const mailRef = ({ accountId, path, uid }) => ({ accountId, path, uid });
export const conversation = (msg) => api.mail.thread({ ...mailRef(msg), references: msg.references });

export function attachmentBadge(m) {
  if (Array.isArray(m.attachments) ? !m.attachments.length : !m.attachments) return '';
  const names = m.attachmentNames?.join('、') || '含附件';
  return `<span class="attachment-badge" title="${escapeHtml(names)}">${icon('clip', 13)}附件</span>`;
}

export function attachmentsEl(msg, label = '本封附件') {
  const size = msg.attachments.reduce((sum, a) => sum + a.size, 0);
  const el = h(`<section class="file-panel">
    <div class="file-heading">${icon('clip', 17)}${label} · ${msg.attachments.length} 个<span class="file-total">${fmtSize(size)}</span></div>
    <div class="attachments"></div></section>`);
  const grid = el.querySelector('.attachments');
  for (const a of msg.attachments) {
    const name = escapeHtml(a.filename);
    const ext = a.filename.match(/\.([a-z0-9]{1,6})$/i)?.[1].toUpperCase();
    const item = h(`<div class="att">
      <button class="att-open" title="打开 ${name}" aria-label="打开 ${name}">
        <span class="att-ico">${icon(/^image\//.test(a.contentType) ? 'image' : 'file', 21)}</span>
        <span class="att-text"><bdi class="att-name">${name}</bdi>
          <span class="att-size tabular">${ext ? ext + ' · ' : ''}${fmtSize(a.size)}<span class="att-action">打开</span></span>
        </span>
      </button>
      <button class="att-dl" title="另存为 ${name}" aria-label="另存为 ${name}">${icon('download', 16)}另存为</button>
    </div>`);
    const ref = { ...mailRef(msg), index: a.index };
    item.onclick = async (e) => {
      const btn = e.target.closest('button');
      if (!btn || btn.disabled) return;
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      try {
        if (btn.classList.contains('att-dl')) {
          if (await api.mail.saveAttachment(ref)) toast('已保存', 'success');
        } else {
          await api.mail.openAttachment(ref);
        }
      } catch (err) {
        toast(err.message, 'error', 4000);
      } finally {
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
      }
    };
    grid.appendChild(item);
  }
  return el;
}

// 先列出邮件来源，点开后才按原信解析文件；会话较长也不会自动下载整串正文。
export function historyFiles(list, renderFiles = (msg) => attachmentsEl(msg, '附件')) {
  const sources = list.filter((m) => !m.current && m.attachments).reverse();
  if (!sources.length) return null;
  const panel = h(`<section class="file-panel past-files"><div class="file-heading">${icon('clip', 17)}往来附件 · ${sources.length} 封邮件</div></section>`);
  for (const m of sources) {
    const who = m.self ? '我' : displayName(m.from) || '未知发件人';
    const title = m.attachmentNames?.join('、') || '原信含附件';
    const row = h(`<details class="file-source"><summary>
      <span class="att-text"><span class="att-name" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
      <span class="att-size">${escapeHtml(who)} · ${escapeHtml(longDate(m.date))}</span></span>
      <span class="att-action">查看附件</span>${icon('chevronDown', 15)}</summary>
      <div class="source-files"></div></details>`);
    const slot = row.querySelector('.source-files');
    const load = async () => {
      slot.innerHTML = '<div class="att-size">正在读取附件…</div>';
      try {
        const msg = await api.mail.read(mailRef(m));
        if (!msg.attachments.length) throw new Error('暂时无法读取附件，请展开原信核对。');
        slot.replaceChildren(renderFiles(msg));
      } catch (err) {
        slot.innerHTML = `<span class="att-size">${escapeHtml(err.message)}</span> <button type="button" class="link-btn">重试</button>`;
        slot.querySelector('button').onclick = load;
      }
    };
    row.ontoggle = () => {
      if (row.open && !slot.hasChildNodes()) load();
    };
    panel.appendChild(row);
  }
  return panel;
}
