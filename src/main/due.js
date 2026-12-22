// 把“12月23日 23:59”“1月10日前”“2026-12-28”这类截止时间变成时间戳，日程条和到期提醒都靠它。
// 返回 { at, timed }：timed=false 表示只知道是哪天，at 取那天的 23:59。认不出来就返回 null（宁可不排，也不排错）。
const DAY = 86400000;
const DATE_RE = /(?:(\d{4})\s*[年\-/.]\s*)?(\d{1,2})\s*[月\-/.]\s*(\d{1,2})(?!\d)\s*[日号]?/g;
const dayStart = (ms) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

function timeIn(s) {
  let m = s.match(/(上午|早上|中午|下午|晚上|傍晚)?\s*(\d{1,2})[:：](\d{2})/);
  if (!m) m = s.match(/(上午|早上|中午|下午|晚上|傍晚)?\s*(\d{1,2})\s*[点时](半)?/);
  if (!m) return null;
  let hour = Number(m[2]);
  const min = m[3] === '半' ? 30 : Number(m[3]) || 0;
  if (/下午|晚上|傍晚/.test(m[1] || '') && hour < 12) hour += 12;
  return hour < 24 && min < 60 ? [hour, min] : null;
}

// ref：邮件的时间。没写年份的日期按它推断；写了好几个日期时取邮件之后最早的那个
function parseDue(text, ref = Date.now()) {
  const s = String(text || '');
  const from = dayStart(ref);
  const hits = [...s.matchAll(DATE_RE)];
  let best = null;
  hits.forEach((m, i) => {
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return;
    // 没有“月 / 日”、也没有年份的“3.2”“1-5”多半不是日期
    if (!m[1] && !/[月日号]/.test(m[0])) return;
    let year = m[1] ? Number(m[1]) : new Date(ref).getFullYear();
    const make = (y) => new Date(y, month - 1, day);
    if (!m[1] && make(year).getTime() < from - 60 * DAY) year++; // 12 月收到的“1月10日”是明年
    const d = make(year);
    if (d.getMonth() !== month - 1) return; // 2月30日
    if (d.getTime() < from) return;
    const tail = s.slice(m.index + m[0].length, hits[i + 1] ? hits[i + 1].index : undefined).slice(0, 14);
    const t = timeIn(tail);
    const at = t ? d.setHours(t[0], t[1], 0, 0) : d.setHours(23, 59, 0, 0);
    if (!best || at < best.at) best = { at, timed: !!t };
  });
  return best;
}

module.exports = { parseDue, dayStart };
