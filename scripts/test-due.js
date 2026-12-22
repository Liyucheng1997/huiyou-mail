// node scripts/test-due.js
const assert = require('node:assert/strict');
const { parseDue } = require('../src/main/due');
const ref = new Date(2026, 11, 20, 9, 5).getTime();
const at = (y, mo, d, h = 23, mi = 59) => new Date(y, mo - 1, d, h, mi).getTime();
const cases = [
  ['12月23日 23:59', at(2026, 12, 23), true],
  ['1月10日前', at(2027, 1, 10), false], // 跨年
  ['2027年1月5日', at(2027, 1, 5), false],
  ['2026-12-28', at(2026, 12, 28), false],
  ['2026-12-28 15:00', at(2026, 12, 28, 15, 0), true],
  ['12月23日下午2点半', at(2026, 12, 23, 14, 30), true],
  ['1月10日前交修改稿；会面定在12月21日或22日 15:00', at(2026, 12, 21, 15, 0), true],
  ['12月1日的账单，12月28日前付', at(2026, 12, 28), false], // 已经过去的日期不算
  ['2027年2月15日（AoE）', at(2027, 2, 15), false],
];
for (const [text, want, timed] of cases) assert.deepEqual(parseDue(text, ref), { at: want, timed }, text);
for (const text of ['', '尽快', '版本 3.2', '满 199 减 50', '2月30日', '13月1日', undefined]) assert.equal(parseDue(text, ref), null, String(text));
console.log('due: ok');
