// 待发送：点了“发送”以后先等几秒，这段时间可以撤回；到点才真的发。
// 排队中的信同时写在 outbox.json 里：发送失败、程序被强行关掉，写好的内容都还在。
const crypto = require('crypto');
const store = require('./store');
const mail = require('./mail-service');

const FILE = 'outbox.json';
let emit = () => {};
let leftovers = null;
const entries = new Map(); // id -> { id, draft, state: waiting | sending | failed, timer, job }

function persist() {
  store.writeJson(FILE, [...(leftovers || []), ...entries.values()].map(({ id, draft, state }) => ({ id, draft, state })));
}

function fire(e) {
  clearTimeout(e.timer);
  if (e.job) return e.job;
  e.state = 'sending';
  e.job = (async () => {
    try {
      await mail.send(e.draft, { settle: true, onSent: () => emit('outbox:status', { id: e.id, state: 'sent' }) });
      entries.delete(e.id);
    } catch (err) {
      e.state = 'failed';
      e.job = null;
      emit('outbox:status', { id: e.id, state: 'failed', error: err.message, subject: e.draft.subject || '' });
    }
    persist();
  })();
  return e.job;
}

function queue(draft, delay) {
  if (!store.accounts.get(draft.accountId)) throw new Error('请选择发件账户');
  const e = { id: crypto.randomUUID(), draft, state: 'waiting' };
  entries.set(e.id, e);
  persist();
  e.timer = setTimeout(() => fire(e), Math.max(0, delay));
  return e.id;
}

// 撤回：还没开始发才行
function cancel(id) {
  const e = entries.get(id);
  if (!e || e.state !== 'waiting') return false;
  clearTimeout(e.timer);
  entries.delete(id);
  persist();
  return true;
}

// 发送失败的那封，拿回去重新编辑
function take(id) {
  const e = entries.get(id);
  if (!e || e.state !== 'failed') return null;
  entries.delete(id);
  persist();
  return e.draft;
}

const pending = () => [...entries.values()].some((e) => e.state !== 'failed');

// 要退出了：等着的马上发，正在发的等它发完
async function flush(timeout = 45000) {
  const jobs = [...entries.values()].filter((e) => e.state !== 'failed').map(fire);
  if (jobs.length) await Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, timeout))]);
}

// 上次没发完就被关掉的：不自动补发（说不清到底发出去没有），存进草稿箱让用户自己看
async function rescue() {
  if (!leftovers) leftovers = store.readJson(FILE, []).filter((x) => x && x.id && x.draft && !entries.has(x.id));
  let n = 0;
  for (const x of [...leftovers]) {
    try {
      await mail.saveDraft(x.draft);
      n++;
    } catch {
      // 没网、没有草稿箱：留着，和发送失败的一样处理
      entries.set(x.id, { id: x.id, draft: x.draft, state: 'failed' });
      emit('outbox:status', { id: x.id, state: 'failed', error: '上次退出前没有发完', subject: x.draft.subject || '' });
    }
    leftovers.splice(leftovers.indexOf(x), 1);
  }
  if (n) emit('outbox:rescued', { count: n });
  if (n || entries.size) persist();
}

module.exports = {
  init(emitter) {
    emit = emitter;
    leftovers = store.readJson(FILE, []).filter((x) => x && x.id && x.draft);
  },
  queue,
  cancel,
  take,
  pending,
  flush,
  rescue,
};
