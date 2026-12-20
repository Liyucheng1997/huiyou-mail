// 把附件变成 AI 能读的东西：文本类直接取文字，Word / Excel / PowerPoint 解开取文字，
// PDF 和图片原样交给 Claude（它能直接看）。其他类型只报文件名。
const zlib = require('zlib');
const iconv = require('iconv-lite');
const { htmlToText } = require('./mail-text');

const TEXT_MAX = 6000; // 每个附件最多给 AI 这么多字
const PDF_MAX = 4 * 1024 * 1024;
const IMAGE_MAX = 3 * 1024 * 1024;
const OFFICE_MAX = 20 * 1024 * 1024;
const UNZIP_MAX = 30 * 1024 * 1024; // 单个文件解压后的上限，防压缩炸弹

const ext = (name) => (String(name || '').match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
const TEXT_EXT = new Set(['txt', 'csv', 'tsv', 'md', 'json', 'xml', 'log', 'ics', 'vcf', 'yml', 'yaml', 'ini', 'srt']);
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

// ---------- ZIP（docx / xlsx / pptx 都是 zip） ----------
// 只读中央目录，按需解压；不支持 ZIP64 和加密（遇到就当读不了）
function zipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const map = new Map();
  for (let i = 0; i < count && off + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const size = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const local = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    map.set(name, { flags, method, compSize, size, local });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: [...map.keys()],
    read(name) {
      const e = map.get(name);
      if (!e || e.flags & 1 || e.size > UNZIP_MAX || e.local + 30 > buf.length) return null;
      if (buf.readUInt32LE(e.local) !== 0x04034b50) return null;
      const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
      const raw = buf.subarray(start, start + e.compSize);
      try {
        if (e.method === 0) return raw;
        if (e.method === 8) return zlib.inflateRawSync(raw, { maxOutputLength: UNZIP_MAX });
      } catch {}
      return null;
    },
  };
}

const XML_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unxml = (s) =>
  s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    }
    return XML_ENT[e.toLowerCase()] ?? m;
  });
const strip = (xml) => unxml(xml.replace(/<[^>]+>/g, ''));

function docxText(zip) {
  const xml = zip.read('word/document.xml');
  if (!xml) return '';
  return strip(
    xml
      .toString('utf8')
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<\/w:tc>/g, '\t')
      .replace(/<\/w:p>/g, '\n')
  );
}

function pptxText(zip) {
  const slides = zip.names
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
  const out = [];
  slides.slice(0, 60).forEach((name, i) => {
    const xml = zip.read(name);
    if (!xml) return;
    const text = strip(xml.toString('utf8').replace(/<\/a:p>/g, '\n')).replace(/\n{2,}/g, '\n').trim();
    if (text) out.push(`[第 ${i + 1} 页]\n${text}`);
  });
  return out.join('\n\n');
}

function xlsxText(zip) {
  const shared = [];
  const ss = zip.read('xl/sharedStrings.xml');
  if (ss) for (const m of ss.toString('utf8').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(strip(m[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')));
  const sheets = zip.names
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
  const out = [];
  let budget = TEXT_MAX * 2;
  for (const [i, name] of sheets.slice(0, 5).entries()) {
    const xml = zip.read(name);
    if (!xml || budget <= 0) continue;
    const lines = [];
    for (const row of xml.toString('utf8').matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const c of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const type = (c[1].match(/\bt="(\w+)"/) || [, ''])[1];
        const body = c[2] || '';
        const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [, ''])[1];
        if (type === 's') cells.push(shared[Number(v)] || '');
        else if (type === 'inlineStr') cells.push(strip(body));
        else cells.push(unxml(v));
      }
      const line = cells.join('\t').replace(/\t+$/, '');
      if (line.trim()) {
        lines.push(line);
        budget -= line.length + 1;
        if (budget <= 0) break;
      }
    }
    if (lines.length) out.push(`[工作表 ${i + 1}]\n${lines.join('\n')}`);
  }
  return out.join('\n\n');
}

function decodeText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return iconv.decode(buf, 'utf16le');
  const s = buf.toString('utf8');
  // 不是合法的 UTF-8（出现很多替换符）：国内的 txt / csv 多半是 GBK
  const bad = (s.match(/\uFFFD/g) || []).length;
  return bad > 3 && bad > s.length / 200 ? iconv.decode(buf, 'gb18030') : s;
}

const tidy = (s) =>
  String(s || '')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// 返回 { name, type, size, text?, truncated?, block?, note? }
//   text：取出来的文字；block：交给 Claude 的内容块（PDF / 图片）；note：没读成的原因
function describe({ filename, contentType, content }) {
  const name = filename || '附件';
  const type = String(contentType || '').toLowerCase();
  const size = content ? content.length : 0;
  const info = { name, type, size };
  if (!content || !size) return { ...info, note: '空文件' };
  const e = ext(name);
  try {
    if (type === 'application/pdf' || e === 'pdf') {
      if (size > PDF_MAX) return { ...info, note: 'PDF 太大，没有读取' };
      if (content.subarray(0, 5).toString('latin1') !== '%PDF-') return { ...info, note: '不是有效的 PDF' };
      return { ...info, block: { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: content.toString('base64') } } };
    }
    if (IMAGE_TYPES[e] || /^image\/(png|jpe?g|gif|webp)$/.test(type)) {
      if (size > IMAGE_MAX) return { ...info, note: '图片太大，没有读取' };
      const media = IMAGE_TYPES[e] || type.replace('image/jpg', 'image/jpeg');
      return { ...info, block: { type: 'image', source: { type: 'base64', media_type: media, data: content.toString('base64') } } };
    }
    let text = null;
    if (['docx', 'xlsx', 'pptx'].includes(e) || /officedocument\.(wordprocessingml|spreadsheetml|presentationml)/.test(type)) {
      if (size > OFFICE_MAX) return { ...info, note: '文件太大，没有读取' };
      const zip = zipEntries(content);
      if (!zip) return { ...info, note: '读不了这个文件' };
      if (e === 'docx' || /wordprocessingml/.test(type)) text = docxText(zip);
      else if (e === 'xlsx' || /spreadsheetml/.test(type)) text = xlsxText(zip);
      else text = pptxText(zip);
    } else if (e === 'html' || e === 'htm' || type === 'text/html') {
      text = htmlToText(decodeText(content));
    } else if (TEXT_EXT.has(e) || /^text\//.test(type) || type === 'application/json') {
      text = decodeText(content.subarray(0, 512 * 1024));
    }
    if (text === null) return { ...info, note: '这种格式读不了，只知道文件名' };
    text = tidy(text);
    if (!text) return { ...info, note: '里面没有文字' };
    return { ...info, text: text.slice(0, TEXT_MAX), truncated: text.length > TEXT_MAX };
  } catch {
    return { ...info, note: '读取失败' };
  }
}

module.exports = { describe, tidy };
