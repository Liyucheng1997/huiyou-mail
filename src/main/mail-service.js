// 邮件服务：每个账户一条长连接的 IMAP（imapflow），本地缓存邮件摘要和原文，SMTP 发信（nodemailer）。
const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const { ImapFlow } = require('imapflow');
const nodemailer = require('nodemailer');
const MailComposer = require('nodemailer/lib/mail-composer');
const { simpleParser } = require('mailparser');
const store = require('./store');
const oauth = require('./oauth');
const { PROVIDERS } = require('./providers');
const { makeSnippet, findTextPart, attachmentNames, guessSpecial, sortFolders, SPECIAL_NAMES, litePlan, buildLite, decodePart } = require('./mail-text');

const INITIAL_COUNT = 150; // 第一次同步一个文件夹时拉取的邮件数
const PAGE_COUNT = 100; // “加载更早的邮件”每次的数量
const KEEP_MAX = 2000; // 每个文件夹本地最多缓存的摘要数
const LITE_MIN = 512 * 1024; // 比这大的邮件先只下正文，附件用到时再下
const PREFETCH_MAX = 20; // 每次收信后，后台提前下好最新几封的正文
const READER_IDLE = 15 * 60 * 1000; // 读信连接闲置这么久就断开

let emit = () => {};
// 每个账户两条连接：主连接收信、改标记、等推送；读信连接只管下载正文和附件，这样点开邮件不用排在收信后面
const clients = new Map(); // 连接名 -> { client, connecting }
const READ = 'read';
const connKey = (accountId, role) => (role === READ ? accountId + '\n' + READ : accountId);

// ---------- 缓存 ----------
const cacheRoot = () => path.join(store.dataDir(), 'cache');
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
const accDir = (id) => path.join(cacheRoot(), id);
const folderFile = (id, p) => path.join(accDir(id), 'msgs', hash(p) + '.json');
// 一封邮件在本机的几种缓存：完整原文、只有正文的“精简版”、单独下载的附件
function bodyFiles(id, p, uid) {
  const base = path.join(accDir(id), 'bodies', `${hash(p)}_${loadFolder(id, p).uidValidity || '0'}_${uid}`);
  return { full: base + '.eml', lite: base + '.lite.eml', part: (n) => `${base}.p${String(n).replace(/[^\d.]/g, '')}.bin` };
}
function writeFile(file, buf) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', buf);
  fs.renameSync(file + '.tmp', file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(data));
  fs.renameSync(file + '.tmp', file);
}

const memo = new Map(); // 文件夹缓存的内存副本
function loadFolder(id, p) {
  const key = id + '\n' + p;
  if (!memo.has(key)) memo.set(key, readJson(folderFile(id, p), { uidValidity: null, messages: [], total: 0, unread: 0, complete: false }));
  return memo.get(key);
}
function saveFolder(id, p, data) {
  memo.set(id + '\n' + p, data);
  writeJson(folderFile(id, p), data);
}

function loadFolders(id) {
  return readJson(path.join(accDir(id), 'folders.json'), []);
}
function saveFolders(id, list) {
  writeJson(path.join(accDir(id), 'folders.json'), list);
}

// ---------- 连接 ----------
// 凭据：密码 / 授权码账户是 { pass }，OAuth 账户是 { accessToken }（过期前自动刷新）
async function credentials(acc) {
  if (acc.auth === 'oauth2') return { accessToken: await oauth.accessToken(acc) };
  return { pass: store.accounts.password(acc.id) };
}

function authOf(acc, cred) {
  const user = acc.username || acc.email;
  return cred.accessToken ? { user, accessToken: cred.accessToken } : { user, pass: cred.pass };
}

function imapOptions(acc, cred, role) {
  return {
    host: acc.imap.host,
    port: Number(acc.imap.port) || 993,
    secure: !!acc.imap.secure,
    auth: authOf(acc, cred),
    logger: false,
    clientInfo: { name: 'Yizhan', version: app.getVersion(), vendor: 'Yizhan' }, // 网易邮箱要求客户端发送 ID
    tls: { rejectUnauthorized: !acc.allowInsecure },
    connectionTimeout: 30000,
    greetingTimeout: 20000,
    // 连接悄悄断掉（休眠、换网络）时，2 分钟没回音就放弃重连，不让一次收信卡上 5 分钟
    socketTimeout: 2 * 60 * 1000,
  };
}

function isAuthFailure(err) {
  const msg = String((err && (err.responseText || err.message)) || err || '');
  return !!(err && (err.authenticationFailed || /AUTHENTICATIONFAILED|Invalid credentials|LOGIN failed|authentication failed|535|AUTHENTICATE failed/i.test(msg)));
}

function friendlyError(err, acc = null) {
  // 依次连几个地址都失败时，Node 抛 AggregateError，自己没有说明，原因在 errors 里
  if (err && !err.message && Array.isArray(err.errors) && err.errors.length) {
    const inner = err.errors.find((e) => !/ENETUNREACH|EHOSTUNREACH/.test(e && e.code)) || err.errors[0];
    return friendlyError(Object.assign(inner, { code: inner.code || err.code }), acc);
  }
  const msg = String((err && (err.responseText || err.message)) || err || '未知错误');
  if (err && (err.reauth || err.noClient || err.network)) return err.message;
  if (isAuthFailure(err) && acc && acc.auth === 'oauth2') {
    const name = (oauth.PROVIDERS[acc.oauthProvider] || {}).name || '';
    return `${name} 拒绝了登录：授权可能已失效，或网页版邮箱没有开启 IMAP，请在账户设置里重新登录`;
  }
  const authFail = acc && (PROVIDERS[acc.provider] || {}).authFail;
  if (isAuthFailure(err) && authFail) return authFail;
  if (isAuthFailure(err)) return '登录失败：请确认使用的是授权码 / 应用专用密码，并已在网页版开启 IMAP/SMTP';
  if (/Unsafe Login/i.test(msg)) return '网易拦截了这次登录（Unsafe Login），请在网页版邮箱里确认已开启 IMAP 服务';
  if (/ENOTFOUND|EAI_AGAIN/.test(msg)) return '找不到服务器，请检查服务器地址和网络';
  if (/ETIMEDOUT|timeout/i.test(msg)) return '连接超时，请检查网络或代理';
  if (/ECONNREFUSED/.test(msg)) return '服务器拒绝连接，请检查端口';
  if (/certificate|self.signed|CERT_/i.test(msg)) return '服务器证书无效：' + msg;
  return msg.split('\n')[0];
}

const lastStatus = {}; // 界面刷新后能拿回各账户的同步状态
function status(accountId, s) {
  lastStatus[accountId] = { ...(lastStatus[accountId] || {}), ...s, accountId };
  if (s.state !== 'error') {
    delete lastStatus[accountId].message;
    delete lastStatus[accountId].reauth;
  }
  emit('mail:status', lastStatus[accountId]);
}

async function getClient(accountId, role) {
  const key = connKey(accountId, role);
  let entry = clients.get(key);
  if (entry && entry.client && entry.client.usable) return entry.client;
  if (entry && entry.connecting) return entry.connecting;
  const acc = store.accounts.get(accountId);
  if (!acc) throw new Error('账户不存在');
  entry = entry || {};
  clients.set(key, entry);
  entry.connecting = (async () => {
    const client = new ImapFlow(imapOptions(acc, await credentials(acc), role));
    client.on('error', () => {}); // 错误在调用处处理；这里防止未捕获异常
    client.on('close', () => {
      if (entry.client === client) entry.client = null;
    });
    if (role !== READ) {
      client.on('exists', (info) => {
        if (info && info.count > info.prevCount) scheduleSync(accountId, info.path);
      });
    }
    try {
      await client.connect();
    } catch (err) {
      if (acc.auth === 'oauth2' && isAuthFailure(err)) oauth.forget(accountId); // 下次重新换一个 access token
      throw err;
    }
    entry.client = client;
    entry.capabilities = client.capabilities;
    return client;
  })();
  try {
    return await entry.connecting;
  } finally {
    entry.connecting = null;
  }
}

async function closeConn(key) {
  const entry = clients.get(key);
  clients.delete(key);
  if (entry && entry.client) {
    try {
      await entry.client.logout();
    } catch {
      entry.client.close();
    }
  }
}

async function disconnect(accountId) {
  clearTimeout(readerTimers.get(accountId));
  await Promise.all([closeConn(connKey(accountId)), closeConn(connKey(accountId, READ))]);
}

async function disconnectAll() {
  await Promise.all([...clients.keys()].map(closeConn));
}

// 电脑从休眠醒来：旧连接多半已经断了但自己不知道，直接扔掉，下次用时重连
function dropConnections() {
  for (const entry of clients.values()) {
    const c = entry.client;
    entry.client = null;
    if (c) {
      try {
        c.close();
      } catch {}
    }
  }
}

// 拿到连接执行操作；连接断了会重连一次
async function withClient(accountId, fn, { role, retry = true } = {}) {
  let client;
  try {
    client = await getClient(accountId, role);
    return await fn(client);
  } catch (err) {
    if (err && (err.reauth || err.noClient || err.network || err.gone)) throw err; // 重连也没用
    const dropped = !client || !client.usable || /Connection not available|closed|ECONNRESET|EPIPE|socket/i.test(String(err && err.message));
    if (retry && dropped) {
      const entry = clients.get(connKey(accountId, role));
      if (entry && (!client || entry.client === client)) entry.client = null;
      return withClient(accountId, fn, { role, retry: false });
    }
    throw err;
  }
}

// 对某个文件夹加锁执行操作
function withMailbox(accountId, p, fn, opts) {
  return withClient(
    accountId,
    async (client) => {
      const lock = await client.getMailboxLock(p);
      try {
        return await fn(client);
      } finally {
        lock.release();
      }
    },
    opts
  );
}

// ---------- 读信连接上的任务队列 ----------
// 一次只跑一个。用户点开的（priority 0）排在后台预取（priority 1）前面，而且后点的先做
const readQueues = new Map(); // accountId -> { jobs, running }
const readerTimers = new Map();

function readJob(accountId, p, fn, priority = 0) {
  let q = readQueues.get(accountId);
  if (!q) readQueues.set(accountId, (q = { jobs: [], running: false }));
  const job = { p, fn, priority };
  const promise = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
  q.jobs.push(job);
  pumpReads(accountId, q);
  return { promise, job };
}

// 用户等不及点开了一封正在排队预取的邮件：提到最前面
function hurry(accountId, job) {
  const q = readQueues.get(accountId);
  job.priority = 0;
  const i = q ? q.jobs.indexOf(job) : -1;
  if (i >= 0) q.jobs.push(q.jobs.splice(i, 1)[0]);
}

async function pumpReads(accountId, q) {
  if (q.running) return;
  q.running = true;
  clearTimeout(readerTimers.get(accountId));
  while (q.jobs.length) {
    let i = q.jobs.findLastIndex((j) => j.priority === 0);
    if (i < 0) i = 0;
    const job = q.jobs.splice(i, 1)[0];
    try {
      job.resolve(await withMailbox(accountId, job.p, job.fn, { role: READ }));
    } catch (err) {
      job.reject(err);
    }
  }
  q.running = false;
  touchReader(accountId);
}

// 读信连接很久没用就断开
function touchReader(accountId) {
  clearTimeout(readerTimers.get(accountId));
  readerTimers.set(
    accountId,
    setTimeout(() => {
      const q = readQueues.get(accountId);
      if (!q || !q.running) closeConn(connKey(accountId, READ)).catch(() => {});
    }, READER_IDLE)
  );
}

// 用户回到窗口时提前把读信连接连好（登录要一两秒），这样点开第一封也不用等。
// 只给主连接正常的账户连，登录有问题的不在这里反复试
function warmReaders() {
  for (const acc of store.accounts.list()) {
    const main = clients.get(connKey(acc.id));
    if (!main || !main.client || !main.client.usable) continue;
    const reader = clients.get(connKey(acc.id, READ));
    if (reader && ((reader.client && reader.client.usable) || reader.connecting)) touchReader(acc.id);
    else readJob(acc.id, inboxPath(acc.id), async () => {}, 1).promise.catch(() => {});
  }
}

// ---------- 文件夹 ----------
async function listFolders(accountId) {
  const client = await getClient(accountId);
  const raw = await client.list({ statusQuery: { messages: true, unseen: true } });
  const list = raw
    .filter((f) => !(f.flags && f.flags.has('\\Noselect')) && !(f.flags && f.flags.has('\\NonExistent')))
    .map((f) => {
      const specialUse = guessSpecial(f);
      return {
        path: f.path,
        name: SPECIAL_NAMES[specialUse] || f.name,
        rawName: f.name,
        delimiter: f.delimiter,
        parent: f.parentPath || '',
        specialUse,
        total: f.status ? f.status.messages : 0,
        unread: f.status ? f.status.unseen : 0,
      };
    });
  sortFolders(list);
  saveFolders(accountId, list);
  return list;
}

function folderBySpecial(accountId, use) {
  return loadFolders(accountId).find((f) => f.specialUse === use) || null;
}

function inboxPath(accountId) {
  const f = folderBySpecial(accountId, '\\Inbox');
  return f ? f.path : 'INBOX';
}

// ---------- 摘要 ----------
const addr = (a) => ({ name: (a && a.name) || '', address: (a && a.address) || '' });

function toSummary(accountId, p, msg) {
  const env = msg.envelope || {};
  const files = attachmentNames(msg.bodyStructure);
  const flags = msg.flags || new Set();
  return {
    accountId,
    path: p,
    uid: msg.uid,
    messageId: env.messageId || '',
    inReplyTo: env.inReplyTo || '',
    subject: env.subject || '',
    from: addr((env.from || [])[0] || (env.sender || [])[0]),
    to: (env.to || []).map(addr),
    cc: (env.cc || []).map(addr),
    date: new Date(env.date || msg.internalDate || Date.now()).getTime() || Date.now(),
    seen: flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    answered: flags.has('\\Answered'),
    draft: flags.has('\\Draft'),
    attachments: files.length > 0,
    attachmentNames: files,
    size: msg.size || 0,
    threadId: msg.threadId || '',
    snippet: '',
    _text: findTextPart(msg.bodyStructure),
  };
}

const SUMMARY_QUERY = { uid: true, flags: true, envelope: true, bodyStructure: true, internalDate: true, size: true };

// keep：只留下符合条件的（“N:*”即使没有新邮件，服务器也会把最后一封发回来）
async function fetchSummaries(client, accountId, p, range, opts, keep = null) {
  const out = [];
  const query = { ...SUMMARY_QUERY };
  if (client.capabilities && client.capabilities.has('X-GM-EXT-1')) query.threadId = true;
  for await (const msg of client.fetch(range, query, opts)) {
    const m = toSummary(accountId, p, msg);
    if (!keep || keep(m)) out.push(m);
  }
  await fillSnippets(client, out);
  for (const m of out) delete m._text;
  return out;
}

// 只取正文开头的 3KB 生成预览；按正文所在的 part 编号分组批量拉取
async function fillSnippets(client, list) {
  const groups = new Map();
  for (const m of list) {
    if (!m._text) continue;
    if (!groups.has(m._text.key)) groups.set(m._text.key, []);
    groups.get(m._text.key).push(m);
  }
  for (const [key, msgs] of groups) {
    const byUid = new Map(msgs.map((m) => [m.uid, m]));
    for (let i = 0; i < msgs.length; i += 200) {
      const uids = msgs.slice(i, i + 200).map((m) => m.uid).join(',');
      try {
        for await (const res of client.fetch(uids, { uid: true, bodyParts: [{ key, maxLength: 3000 }] }, { uid: true })) {
          const m = byUid.get(res.uid);
          const buf = res.bodyParts && [...res.bodyParts.values()][0];
          if (!m || !buf) continue;
          const binary = res.binaryParts && res.binaryParts.size > 0;
          m.snippet = makeSnippet(buf, binary ? { ...m._text, encoding: '' } : m._text);
        }
      } catch {
        // 预览失败不影响同步
      }
    }
  }
}

function publicFolder(data) {
  return { total: data.total, unread: data.unread, complete: data.complete, count: data.messages.length };
}

// ---------- 同步 ----------
const syncing = new Map(); // key -> promise
const timers = new Map();

function scheduleSync(accountId, p) {
  const key = accountId + '\n' + p;
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      syncFolder(accountId, p).catch(() => {});
    }, 800)
  );
}

// 收件箱里新收到的、来自黑名单发件人的邮件：直接移到“已删除”，也不弹通知
async function applyBlocklist(accountId, p, result) {
  if (p !== inboxPath(accountId) || !result.fetched || !result.fetched.length) return;
  const match = store.blocklist.matcher();
  const hit = result.fetched.filter((m) => match(m.from && m.from.address));
  if (!hit.length) return;
  const uids = new Set(hit.map((m) => m.uid));
  result.newMessages = result.newMessages.filter((m) => !uids.has(m.uid));
  await deleteMessages(accountId, p, [...uids]).catch(() => {});
}

// ---------- 会话（同一个对话的往来邮件，包括自己的回复） ----------
// 连接停在哪个文件夹，服务器就只推送那个文件夹的新邮件（IDLE）。看完别的文件夹后切回收件箱。
const idleTimers = new Map();
function idleInbox(accountId) {
  clearTimeout(idleTimers.get(accountId));
  idleTimers.set(
    accountId,
    setTimeout(() => {
      idleTimers.delete(accountId);
      withMailbox(accountId, inboxPath(accountId), async () => {}).catch(() => {});
    }, 1500)
  );
}

const THREAD_SKIP = ['\\Trash', '\\Junk', '\\Drafts'];
const threadKey = (m) => m.messageId || `${m.path}\n${m.uid}`;

// 本机缓存里找：Gmail 用对话编号，其他邮箱顺着 Message-ID / In-Reply-To 串起来
function localThread(accountId, cur, references) {
  const pool = [];
  for (const f of loadFolders(accountId)) {
    if (THREAD_SKIP.includes(f.specialUse)) continue;
    if (!memo.has(accountId + '\n' + f.path) && !fs.existsSync(folderFile(accountId, f.path))) continue;
    pool.push(...loadFolder(accountId, f.path).messages);
  }
  if (cur.threadId) return pool.filter((m) => m.threadId === cur.threadId);
  // 某些中间回复未同步或已经移走，原信仍可从当前信的 References 找到。
  const ids = new Set([cur.messageId, cur.inReplyTo, ...references].filter(Boolean));
  const out = new Map([[threadKey(cur), cur]]);
  if (!ids.size) return [cur];
  for (let grew = true; grew; ) {
    grew = false;
    for (const m of pool) {
      if (out.has(threadKey(m))) continue;
      if ((m.messageId && ids.has(m.messageId)) || (m.inReplyTo && ids.has(m.inReplyTo))) {
        out.set(threadKey(m), m);
        if (m.messageId) ids.add(m.messageId);
        if (m.inReplyTo) ids.add(m.inReplyTo);
        grew = true;
      }
    }
  }
  return [...out.values()];
}

async function thread(accountId, p, uid, references = []) {
  const cur = loadFolder(accountId, p).messages.find((m) => m.uid === uid);
  if (!cur) return [];
  // 已发送还没同步过：先拉一次，这样能看到自己的回复
  const sent = folderBySpecial(accountId, '\\Sent');
  if (sent && sent.path !== p && !memo.has(accountId + '\n' + sent.path) && !fs.existsSync(folderFile(accountId, sent.path))) {
    await syncFolder(accountId, sent.path).catch(() => {});
    idleInbox(accountId);
  }
  let list = [];
  // Gmail：在“所有邮件”里按对话编号搜，能找到没缓存的更早往来
  const all = folderBySpecial(accountId, '\\All');
  if (cur.threadId && all) {
    try {
      list = await withMailbox(accountId, all.path, async (client) => {
        const uids = ((await client.search({ threadId: cur.threadId }, { uid: true })) || []).sort((a, b) => a - b).slice(-50);
        // 对话里只有这一封（大多数邮件都是）：不用再拉摘要
        return uids.length > 1 ? fetchSummaries(client, accountId, all.path, uids.join(','), { uid: true }) : [];
      });
      idleInbox(accountId);
    } catch {
      list = [];
    }
  }
  // 合并服务器与本地结果，避免 Gmail 最近 50 封的范围遮住更早的本地附件。
  const refs = Array.isArray(references) ? references.filter((id) => typeof id === 'string') : [];
  list = [cur, ...localThread(accountId, cur, refs), ...list];
  // 同一封邮件可能同时在收件箱和“所有邮件”里：按 Message-ID 去重，优先用当前文件夹那份
  const seen = new Map();
  for (const m of list) {
    const k = threadKey(m);
    const prev = seen.get(k);
    if (!prev || (m.path === p && m.uid === uid)) seen.set(k, m);
    else if (!prev.attachmentNames?.length && m.attachmentNames?.length) {
      seen.set(k, { ...prev, attachments: true, attachmentNames: m.attachmentNames });
    }
  }
  const own = ownAddresses();
  return [...seen.values()]
    .sort((a, b) => a.date - b.date)
    .map((m) => ({
      ...m,
      self: own.has(String((m.from && m.from.address) || '').toLowerCase()),
      current: (m.path === p && m.uid === uid) || (!!cur.messageId && m.messageId === cur.messageId),
    }));
}

// 把错误告诉界面（侧栏红字 / 状态栏），返回给用户看的说明
function reportError(accountId, err, p = null) {
  const acc = store.accounts.get(accountId);
  const message = friendlyError(err, acc);
  const reauth = !!err.reauth || !!(acc && acc.auth === 'oauth2' && isAuthFailure(err));
  status(accountId, { state: 'error', path: p, message, reauth });
  return message;
}

// 文件夹的“指纹”：不用打开文件夹，一条 STATUS 就能问到。
// 支持 CONDSTORE 的服务器（Gmail 等）上，邮件数、下一个编号、修改序号都没变 = 什么都没变
async function folderSig(accountId, p) {
  try {
    const st = await withClient(accountId, (client) => client.status(p, { messages: true, uidNext: true, uidValidity: true, unseen: true, highestModseq: true }));
    if (!st || st.highestModseq == null || st.uidNext == null || st.messages == null) return null;
    return { uidValidity: String(st.uidValidity), uidNext: Number(st.uidNext), exists: Number(st.messages), modseq: String(st.highestModseq), unseen: Number(st.unseen) || 0 };
  } catch (err) {
    if (err && (err.reauth || isAuthFailure(err))) throw err;
    return null; // 服务器不支持就走完整同步
  }
}

const sameSig = (data, sig) =>
  !!data.sig && data.uidValidity === sig.uidValidity && data.sig.modseq === sig.modseq && data.sig.uidNext === sig.uidNext && data.sig.exists === sig.exists;

function syncFolder(accountId, p) {
  const key = accountId + '\n' + p;
  if (syncing.has(key)) return syncing.get(key);
  const run = (async () => {
    status(accountId, { state: 'syncing', path: p });
    try {
      const sig = await folderSig(accountId, p);
      const cached = loadFolder(accountId, p);
      let result;
      if (sig && sameSig(cached, sig)) {
        // 和上次同步完全一样：不用打开文件夹，也不用通知界面
        // （有改动还在排队时，服务器的未读数是旧的，先不动）
        if (cached.unread !== sig.unseen && !pendingOps.has(key)) {
          cached.unread = sig.unseen;
          saveFolder(accountId, p, cached);
          updateFolderCounts(accountId, p, cached);
          emit('mail:changed', { accountId, path: p, newMessages: [] });
        }
        result = { ...publicFolder(cached), newMessages: [] };
      } else {
        result = await withMailbox(accountId, p, (client) => doSync(client, accountId, p, sig));
        await applyBlocklist(accountId, p, result);
        if (p === inboxPath(accountId)) prefetch(accountId, p, result.newMessages);
        delete result.fetched;
        if (p !== inboxPath(accountId)) idleInbox(accountId);
        emit('mail:changed', { accountId, path: p, newMessages: result.newMessages });
      }
      status(accountId, { state: 'idle', path: p, lastSync: Date.now() });
      return result;
    } catch (err) {
      throw new Error(reportError(accountId, err, p));
    }
  })();
  syncing.set(key, run);
  run.finally(() => syncing.delete(key)).catch(() => {});
  return run;
}

const withFlags = (m, f) => ({ ...m, seen: f.has('\\Seen'), flagged: f.has('\\Flagged'), answered: f.has('\\Answered'), draft: f.has('\\Draft') });

// sig：同步前问到的指纹（服务器不支持时为 null）
async function doSync(client, accountId, p, sig) {
  const mb = client.mailbox;
  const uidValidity = String(mb.uidValidity);
  let data = loadFolder(accountId, p);
  const firstSync = data.uidValidity === null;
  if (data.uidValidity !== uidValidity) data = { uidValidity, messages: [], total: 0, unread: 0, complete: false };
  if (sig && sig.uidValidity !== uidValidity) sig = null;
  const nextSig = sig ? { modseq: sig.modseq, uidNext: sig.uidNext, exists: sig.exists } : null;

  if (!mb.exists) {
    data = { ...data, messages: [], total: 0, unread: 0, complete: true, sig: nextSig };
    saveFolder(accountId, p, data);
    updateFolderCounts(accountId, p, data);
    return { ...publicFolder(data), newMessages: [] };
  }

  const known = data.messages;
  const highest = known.length ? known[0].uid : 0;
  let fresh;
  if (!known.length) {
    const start = Math.max(1, mb.exists - INITIAL_COUNT + 1);
    fresh = await fetchSummaries(client, accountId, p, `${start}:*`, {});
    data.complete = start === 1;
  } else if (mb.uidNext && Number(mb.uidNext) <= highest + 1) {
    fresh = []; // 下一个编号还没动过：没有新邮件
  } else {
    fresh = await fetchSummaries(client, accountId, p, `${highest + 1}:*`, { uid: true }, (m) => m.uid > highest);
  }

  // 刷新已缓存邮件的标记，并去掉服务器上已经不存在的
  let kept = known;
  if (known.length) {
    const range = `${known[known.length - 1].uid}:${highest}`;
    const since = sig && data.sig && data.sig.modseq && client.enabled && client.enabled.has('CONDSTORE') ? data.sig.modseq : null;
    if (since) {
      // 只问上次同步之后改过标记的邮件，不用把几百上千封的标记全拉一遍
      const changed = new Map();
      for await (const m of client.fetch(range, { uid: true, flags: true }, { uid: true, changedSince: BigInt(since) })) changed.set(m.uid, m.flags || new Set());
      // 邮件总数对得上就说明没有被删的；对不上再问一次哪些还在
      let alive = null;
      if ((data.total || 0) + fresh.length !== mb.exists) alive = new Set((await client.search({ uid: range }, { uid: true })) || []);
      kept = [];
      for (const m of known) {
        if (alive && !alive.has(m.uid)) continue;
        kept.push(changed.has(m.uid) ? withFlags(m, changed.get(m.uid)) : m);
      }
    } else {
      const flags = new Map();
      for await (const m of client.fetch(range, { uid: true, flags: true }, { uid: true })) flags.set(m.uid, m.flags || new Set());
      kept = [];
      for (const m of known) {
        const f = flags.get(m.uid);
        if (f) kept.push(withFlags(m, f));
      }
    }
  }

  let unread = sig ? sig.unseen : ((await client.search({ seen: false }, { uid: true })) || []).length;
  let total = mb.exists;
  let messages = [...fresh, ...kept].sort((a, b) => b.uid - a.uid).slice(0, KEEP_MAX);
  // 用户刚做的改动还在排队（等这次同步放开连接）：服务器给回来的还是旧状态，不能让它盖掉本机已经改好的
  const pend = pendingOps.get(accountId + '\n' + p);
  if (pend) {
    const out = [];
    for (const m of messages) {
      if (pend.gone.has(m.uid)) {
        total--;
        if (!m.seen) unread--;
        continue;
      }
      const f = pend.flags.get(m.uid);
      if (!f) {
        out.push(m);
        continue;
      }
      if ('seen' in f.patch && f.patch.seen !== m.seen) unread += f.patch.seen ? -1 : 1;
      out.push({ ...m, ...f.patch });
    }
    messages = out;
    fresh = fresh.filter((m) => !pend.gone.has(m.uid));
    unread = Math.max(0, unread);
    total = Math.max(0, total);
  }
  data = { ...data, uidValidity, messages, total, unread, sig: nextSig };
  saveFolder(accountId, p, data);
  updateFolderCounts(accountId, p, data);

  // 刚撤销删除 / 归档、又放回来的：不是新邮件，不通知，也不再按黑名单处理
  fresh = fresh.filter((m) => !restored.has(accountId + '\n' + m.messageId));
  const newMessages = firstSync || !known.length ? [] : fresh.filter((m) => !m.seen);
  return { ...publicFolder(data), newMessages, fetched: fresh };
}

function updateFolderCounts(accountId, p, data) {
  const list = loadFolders(accountId);
  const f = list.find((x) => x.path === p);
  if (f && (f.unread !== data.unread || f.total !== data.total)) {
    f.unread = data.unread;
    f.total = data.total;
    saveFolders(accountId, list);
  }
}

async function loadOlder(accountId, p) {
  return withMailbox(accountId, p, async (client) => {
    const data = loadFolder(accountId, p);
    if (!data.messages.length) return publicFolder(data);
    const lowest = data.messages[data.messages.length - 1].uid;
    if (lowest <= 1) {
      data.complete = true;
      saveFolder(accountId, p, data);
      return publicFolder(data);
    }
    const uids = (await client.search({ uid: `1:${lowest - 1}` }, { uid: true })) || [];
    const pick = uids.sort((a, b) => a - b).slice(-PAGE_COUNT);
    const older = pick.length ? await fetchSummaries(client, accountId, p, pick.join(','), { uid: true }) : [];
    data.messages = [...data.messages, ...older].sort((a, b) => b.uid - a.uid);
    data.complete = uids.length <= PAGE_COUNT;
    saveFolder(accountId, p, data);
    emit('mail:changed', { accountId, path: p, newMessages: [] });
    return publicFolder(data);
  });
}

// ---------- 列表（单个文件夹 / 统一视图） ----------
function getMessages(view) {
  if (view.type === 'folder') {
    const data = loadFolder(view.accountId, view.path);
    return { messages: data.messages, ...publicFolder(data) };
  }
  // 统一视图：所有账户的收件箱
  const all = [];
  let complete = true;
  for (const acc of store.accounts.list()) {
    const data = loadFolder(acc.id, inboxPath(acc.id));
    complete = complete && data.complete;
    for (const m of data.messages) {
      if (view.kind === 'unread' && m.seen) continue;
      if (view.kind === 'flagged' && !m.flagged) continue;
      all.push(m);
    }
    if (view.kind === 'flagged') {
      // 星标也看看其他已缓存的文件夹（不含 Gmail 的“所有邮件/星标”这种重复视图）
      for (const f of loadFolders(acc.id)) {
        if (['\\Inbox', '\\All', '\\Flagged', '\\Important', '\\Trash', '\\Junk'].includes(f.specialUse)) continue;
        const key = acc.id + '\n' + f.path;
        if (!memo.has(key) && !fs.existsSync(folderFile(acc.id, f.path))) continue;
        for (const m of loadFolder(acc.id, f.path).messages) if (m.flagged) all.push(m);
      }
    }
  }
  all.sort((a, b) => b.date - a.date);
  return { messages: all, complete, total: all.length, unread: all.filter((m) => !m.seen).length, count: all.length };
}

function unreadSummary() {
  const out = {};
  for (const acc of store.accounts.list()) {
    const data = loadFolder(acc.id, inboxPath(acc.id));
    out[acc.id] = data.unread || 0;
  }
  return out;
}

function patchCached(accountId, p, uids, patch) {
  const data = loadFolder(accountId, p);
  const set = new Set(uids);
  let unreadDelta = 0;
  data.messages = data.messages.map((m) => {
    if (!set.has(m.uid)) return m;
    if ('seen' in patch && patch.seen !== m.seen) unreadDelta += patch.seen ? -1 : 1;
    return { ...m, ...patch };
  });
  data.unread = Math.max(0, (data.unread || 0) + unreadDelta);
  saveFolder(accountId, p, data);
  updateFolderCounts(accountId, p, data);
}

function removeCached(accountId, p, uids) {
  const data = loadFolder(accountId, p);
  const set = new Set(uids);
  const removed = data.messages.filter((m) => set.has(m.uid));
  data.messages = data.messages.filter((m) => !set.has(m.uid));
  data.total = Math.max(0, data.total - removed.length);
  data.unread = Math.max(0, data.unread - removed.filter((m) => !m.seen).length);
  saveFolder(accountId, p, data);
  updateFolderCounts(accountId, p, data);
}

// ---------- 读信 ----------
function gone() {
  const err = new Error('邮件已不存在，可能已在其他设备上删除或移动');
  err.gone = true;
  return err;
}

// 从服务器取一封邮件。每样东西都是一条命令整块取回——按小块分段取在 Gmail 上非常慢，还容易被限速。
// 大邮件只取“精简版”：正文和内嵌小图是真的，附件只留一个空壳（记着它在邮件里的位置），用到时再单独下
async function downloadMessage(client, files, uid, sizeHint) {
  const one = (query) => client.fetchOne(String(uid), query, { uid: true });
  if (!(sizeHint > 0 && sizeHint <= LITE_MIN)) {
    const info = await one({ bodyStructure: true, size: true });
    if (!info) throw gone();
    const plan = info.size > LITE_MIN ? litePlan(info.bodyStructure) : null;
    if (plan) {
      const res = await one({ headers: true, bodyParts: plan.keys });
      if (!res) throw gone();
      const raw = buildLite(plan, res);
      if (raw) {
        writeFile(files.lite, raw);
        return raw;
      }
    }
  }
  const res = await one({ source: true });
  if (!res || !res.source) throw gone();
  writeFile(files.full, res.source);
  return res.source;
}

// 邮件原文（完整的或精简版）：本机有就直接用，没有就下载；同一封同时只下一次
const downloading = new Map();
function rawMessage(accountId, p, uid, priority = 0) {
  const files = bodyFiles(accountId, p, uid);
  if (fs.existsSync(files.full)) return fs.promises.readFile(files.full);
  if (fs.existsSync(files.lite)) return fs.promises.readFile(files.lite);
  const key = `${accountId}\n${p}\n${uid}`;
  const pending = downloading.get(key);
  if (pending) {
    if (priority === 0 && pending.job.priority !== 0) hurry(accountId, pending.job);
    return pending.promise;
  }
  const cached = loadFolder(accountId, p).messages.find((m) => m.uid === uid);
  const task = readJob(accountId, p, (client) => downloadMessage(client, files, uid, cached ? cached.size : 0), priority);
  downloading.set(key, task);
  task.promise.finally(() => downloading.delete(key)).catch(() => {});
  return task.promise;
}

// 收到新邮件后，后台先把正文下好，点开时就不用等
function prefetch(accountId, p, list) {
  const newest = [...(list || [])].sort((a, b) => b.uid - a.uid).slice(0, PREFETCH_MAX);
  for (const m of newest) rawMessage(accountId, p, m.uid, 1).catch(() => {});
}

// 精简版里的空壳附件：返回它在原邮件里的位置（如 "2"、"2.1"），不是空壳返回 ''
const stubPart = (a) => String((a.headers && a.headers.get('x-huiyou-part')) || '').trim();
const stubSize = (a) => Number(a.headers && a.headers.get('x-huiyou-size')) || 0;

// 单独下载空壳附件的真实内容（解码后），一条命令取回所有要的；下过的留在本机。
// stubs：解析精简版得到的附件对象。返回 Map：位置 -> 内容
async function partContents(accountId, p, uid, stubs, priority = 0) {
  const files = bodyFiles(accountId, p, uid);
  const out = new Map();
  const missing = [];
  for (const a of stubs) {
    const part = stubPart(a);
    if (fs.existsSync(files.part(part))) out.set(part, await fs.promises.readFile(files.part(part)));
    else missing.push(a);
  }
  if (missing.length) {
    const got = await readJob(accountId, p, async (client) => {
      const res = await client.fetchOne(String(uid), { bodyParts: missing.map(stubPart) }, { uid: true });
      if (!res || !res.bodyParts) throw gone();
      return new Map([...res.bodyParts].map(([k, v]) => [String(k).toLowerCase(), v]));
    }, priority).promise;
    for (const a of missing) {
      const part = stubPart(a);
      const body = got.get(part.toLowerCase());
      if (!body) throw gone();
      const buf = decodePart(body, a.headers.get('content-transfer-encoding'));
      writeFile(files.part(part), buf);
      out.set(part, buf);
    }
  }
  return out;
}

// ---------- PEC ----------
// 意大利认证邮件（PEC）：别人发来的原信被整封放进附件 postacert.eml，外层正文只是服务商的说明，
// 另带 daticert.xml（传输记录）和 smime.p7s（签名）。读信时把原信解出来当正文和附件显示。
// 原信里的附件用 "pec:序号" 标识，和外层附件的数字序号区分开。
const PEC_INNER = 'pec:';

async function pecOriginal(accountId, p, uid, list, priority) {
  const a = list.find((x) => /^postacert\.eml$/i.test(x.filename || ''));
  if (!a) return null;
  const content = stubPart(a) ? (await partContents(accountId, p, uid, [a], priority)).get(stubPart(a)) : a.content;
  if (!content || !content.length) return null;
  return simpleParser(content, { skipTextToHtml: false, keepCidLinks: true });
}

// 取出几个附件的内容（index 是它在邮件附件列表里的序号；"pec:序号" 是 PEC 原信里的附件）
async function loadAttachments(accountId, p, uid, indexes, priority = 0) {
  const mail = await simpleParser(await rawMessage(accountId, p, uid, priority), { keepCidLinks: true });
  const isInner = (i) => typeof i === 'string' && i.startsWith(PEC_INNER);
  const missing = () => new Error('原邮件中找不到选中的附件，请重新打开原信确认。');
  const picked = indexes.filter((i) => !isInner(i)).map((index) => ({ index, a: mail.attachments[index] }));
  if (picked.some(({ a }) => !a)) throw missing();
  const stubs = picked.map((x) => x.a).filter(stubPart);
  const got = stubs.length ? await partContents(accountId, p, uid, stubs, priority) : new Map();
  const out = picked.map(({ index, a }) => ({
    index,
    filename: a.filename || `附件${index + 1}`,
    content: stubPart(a) ? got.get(stubPart(a)) : a.content,
    contentType: a.contentType,
  }));
  const innerIdx = indexes.filter(isInner);
  if (innerIdx.length) {
    const inner = await pecOriginal(accountId, p, uid, mail.attachments || [], priority);
    for (const index of innerIdx) {
      const n = Number(index.slice(PEC_INNER.length));
      const a = inner && inner.attachments && inner.attachments[n];
      if (!a) throw missing();
      out.push({ index, filename: a.filename || `附件${n + 1}`, content: a.content, contentType: a.contentType });
    }
  }
  return indexes.map((i) => out.find((x) => x.index === i));
}

// 把解析好的 PEC 原信整理成阅读区要的样子：正文里引用的内嵌图片换成 data URI
function pecView(inner) {
  let html = inner.html || inner.textAsHtml || '';
  const CID_RE = /\bcid:([^'"\s]{1,256})/g;
  const citedIds = new Set([...html.matchAll(CID_RE)].map((m) => m[1]));
  const uris = new Map();
  const attachments = [];
  (inner.attachments || []).forEach((a, i) => {
    const cited = citedIds.has(cidOf(a));
    if (cited && a.content && a.content.length < INLINE_MAX) {
      if (!uris.has(cidOf(a))) uris.set(cidOf(a), `data:${a.contentType};base64,${a.content.toString('base64')}`);
      if (!a.filename && !/^image\//i.test(a.contentType) && a.contentDisposition !== 'attachment') return;
    }
    attachments.push({ index: PEC_INNER + i, filename: a.filename || `附件${i + 1}`, contentType: a.contentType, size: a.size || (a.content ? a.content.length : 0), inline: cited });
  });
  if (uris.size) html = html.replace(CID_RE, (m, cid) => uris.get(cid) || m);
  return {
    subject: inner.subject || '',
    from: fmtAddrs(inner.from)[0] || { name: '', address: '' },
    to: fmtAddrs(inner.to),
    cc: fmtAddrs(inner.cc),
    date: inner.date ? inner.date.getTime() : 0,
    html,
    plainText: !inner.html,
    text: inner.text || '',
    attachments,
  };
}

const fmtAddrs = (v) => (v ? (Array.isArray(v) ? v : [v]).flatMap((x) => x.value || []).map((a) => ({ name: a.name || '', address: a.address || '' })) : []);
const INLINE_MAX = 8 * 1024 * 1024; // 比这大的内嵌内容不塞进正文，只当附件列出
const cidOf = (a) => (a.contentId ? a.contentId.replace(/^<|>$/g, '') : '');

// priority：0 = 用户点开的，1 = 后台（AI 整理）读的，排在用户后面
async function readMessage(accountId, p, uid, priority = 0) {
  const raw = await rawMessage(accountId, p, uid, priority);
  // cid 链接留着自己换：精简版里图片可能只是空壳，得先把真内容补回来
  const mail = await simpleParser(raw, { skipTextToHtml: false, keepCidLinks: true });
  let html = mail.html || mail.textAsHtml || '';
  const list = mail.attachments || [];
  const CID_RE = /\bcid:([^'"\s]{1,256})/g;
  const citedIds = new Set([...html.matchAll(CID_RE)].map((m) => m[1]));
  const cited = (a) => citedIds.has(cidOf(a));
  // 精简版里留了空壳、但正文其实引用了的内嵌内容：现在补下回来
  const need = list.filter((a) => stubPart(a) && cited(a) && stubSize(a) < INLINE_MAX);
  const got = need.length ? await partContents(accountId, p, uid, need, priority) : new Map();
  const attachments = [];
  const uris = new Map();
  list.forEach((a, index) => {
    const part = stubPart(a);
    const content = part ? got.get(part) : a.content;
    // 正文里引用的内嵌内容换成 data URI。图片照旧也列在附件里（转发时能带上），其他内嵌内容保留命名文件及显式附件
    if (content && cited(a) && content.length < INLINE_MAX) {
      if (!uris.has(cidOf(a))) uris.set(cidOf(a), `data:${a.contentType};base64,${content.toString('base64')}`);
      if (!a.filename && !/^image\//i.test(a.contentType) && a.contentDisposition !== 'attachment') return;
    }
    const size = part ? (content ? content.length : stubSize(a)) : a.size || a.content.length;
    attachments.push({ index, filename: a.filename || `附件${index + 1}`, contentType: a.contentType, size, inline: cited(a) });
  });
  if (uris.size) html = html.replace(CID_RE, (m, cid) => uris.get(cid) || m);
  // PEC 认证邮件：把 postacert.eml 里的原信当正文和附件（翻译、AI、回复引用都用它），
  // 外层说明和认证文件收进 pec，阅读区折叠显示。解不开就照旧显示外层。
  // 只有别人发来的认证邮件（X-Trasporto: posta-certificata）才把原信当正文。
  // 受理 / 送达等回执（带 X-Ricevuta）里的 postacert.eml 是自己发出那封信的副本，回执本身才要紧：
  // 正文照旧是回执，副本放进 pecCopy，阅读区折叠显示。
  let pec = null;
  let pecCopy = null;
  if (attachments.some((a) => /^postacert\.eml$/i.test(a.filename))) {
    try {
      const inner = await pecOriginal(accountId, p, uid, list, priority);
      if (inner) {
        const transport = String(mail.headers.get('x-trasporto') || '').trim().toLowerCase();
        const certified = !mail.headers.has('x-ricevuta') && (transport === 'posta-certificata' || /^POSTA CERTIFICATA: /.test(mail.subject || ''));
        if (certified) pec = pecView(inner);
        else pecCopy = pecView(inner);
      }
    } catch {}
  }
  const shown = pec ? pec.attachments : attachments;
  // 旧版摘要缺少文件名，也可能漏记内嵌附件。读到原信后补齐，供下次查看往来时使用。
  if (shown.length) {
    const folder = loadFolder(accountId, p);
    const summary = folder.messages.find((m) => m.uid === uid);
    if (summary && (!summary.attachments || !summary.attachmentNames?.length)) {
      summary.attachments = true;
      summary.attachmentNames = shown.map((a) => a.filename);
      try {
        saveFolder(accountId, p, folder);
      } catch {
        // 缓存不可写时仍然显示原信和附件。
      }
    }
  }
  const replyTo = fmtAddrs(mail.replyTo);
  return {
    accountId,
    path: p,
    uid,
    subject: mail.subject || '',
    from: fmtAddrs(mail.from)[0] || { name: '', address: '' },
    to: fmtAddrs(mail.to),
    cc: fmtAddrs(mail.cc),
    bcc: fmtAddrs(mail.bcc),
    // PEC 外层的发件人是服务商（posta-certificata@…），回复要回给原信的发件人
    replyTo: pec && !replyTo.length && pec.from.address ? [pec.from] : replyTo,
    date: mail.date ? mail.date.getTime() : Date.now(),
    messageId: mail.messageId || '',
    inReplyTo: mail.inReplyTo || '',
    references: Array.isArray(mail.references) ? mail.references : mail.references ? [mail.references] : [],
    html: pec ? pec.html : html,
    plainText: pec ? pec.plainText : !mail.html, // textAsHtml 由解析器生成，可安全跟随客户端配色
    text: pec ? pec.text : mail.text || '',
    attachments: shown,
    pec: pec && {
      subject: pec.subject,
      from: pec.from,
      to: pec.to,
      cc: pec.cc,
      date: pec.date,
      envelopeHtml: html,
      envelopePlain: !mail.html,
      files: attachments, // postacert.eml、daticert.xml、smime.p7s
    },
    pecCopy,
    listUnsubscribe: (mail.headers.get('list-unsubscribe') && JSON.stringify(mail.headers.get('list-unsubscribe'))) || '',
  };
}

async function attachmentContent(accountId, p, uid, index) {
  const [a] = await loadAttachments(accountId, p, uid, [index]);
  if (!a) throw new Error('附件不存在');
  return a;
}

// ---------- 操作 ----------
// 标已读 / 星标 / 删除 / 移动都是“本机先改，再告诉服务器”：界面立刻变。
// 服务器那一步要排在正在进行的收信后面，可能等上几秒；这期间收信拿到的还是旧状态。
// 所以把还没生效的改动记在这里，同步时（doSync）照着它修正，已读的邮件才不会又变回未读、删掉的又冒出来。
const pendingOps = new Map(); // accountId\npath -> { flags: Map(uid -> { patch, n }), gone: Map(uid -> n) }

function pendingFor(accountId, p) {
  const key = accountId + '\n' + p;
  let e = pendingOps.get(key);
  if (!e) pendingOps.set(key, (e = { flags: new Map(), gone: new Map() }));
  return e;
}
function releasePending(accountId, p, e) {
  if (!e.flags.size && !e.gone.size) pendingOps.delete(accountId + '\n' + p);
}
const changed = (accountId, p) => emit('mail:changed', { accountId, path: p, newMessages: [] });

async function setFlags(accountId, p, uids, patch) {
  if (!uids.length) return;
  const keys = Object.keys(patch);
  const set = new Set(uids);
  const before = new Map();
  for (const m of loadFolder(accountId, p).messages) if (set.has(m.uid)) before.set(m.uid, Object.fromEntries(keys.map((k) => [k, m[k]])));
  const pend = pendingFor(accountId, p);
  for (const uid of uids) {
    const cur = pend.flags.get(uid) || { patch: {}, n: 0 };
    pend.flags.set(uid, { patch: { ...cur.patch, ...patch }, n: cur.n + 1 });
  }
  patchCached(accountId, p, uids, patch);
  changed(accountId, p);
  const range = uids.join(',');
  let failed = null;
  try {
    await withMailbox(accountId, p, async (client) => {
      const add = [];
      const remove = [];
      if ('seen' in patch) (patch.seen ? add : remove).push('\\Seen');
      if ('flagged' in patch) (patch.flagged ? add : remove).push('\\Flagged');
      if ('answered' in patch) (patch.answered ? add : remove).push('\\Answered');
      if (add.length) await client.messageFlagsAdd(range, add, { uid: true });
      if (remove.length) await client.messageFlagsRemove(range, remove, { uid: true });
    });
  } catch (err) {
    failed = err;
  }
  const undo = [];
  for (const uid of uids) {
    const cur = pend.flags.get(uid);
    if (!cur) continue;
    if (--cur.n <= 0) {
      pend.flags.delete(uid);
      if (failed) undo.push(uid);
    }
  }
  releasePending(accountId, p, pend);
  if (failed) {
    // 没改成：把本机改回去（后面还有别的改动在排队的那几封不动）
    for (const uid of undo) if (before.has(uid)) patchCached(accountId, p, [uid], before.get(uid));
    changed(accountId, p);
    throw failed;
  }
}

// 整个文件夹标为已读：已经取到本机的先标（界面立刻变），
// 还没加载的更早的未读邮件去服务器上找出来一起标，文件夹的未读数才会真的归零
async function markAllRead(accountId, p) {
  const cached = loadFolder(accountId, p).messages.filter((m) => !m.seen).map((m) => m.uid);
  const local = cached.length ? setFlags(accountId, p, cached, { seen: true }).then(() => null, (err) => err) : Promise.resolve(null);
  let more = 0;
  try {
    more = await withMailbox(accountId, p, async (client) => {
      const known = new Set(cached);
      const uids = ((await client.search({ seen: false }, { uid: true })) || []).filter((u) => !known.has(u));
      // 一次别塞太多 UID，命令太长有的服务器会拒
      for (let i = 0; i < uids.length; i += 500) await client.messageFlagsAdd(uids.slice(i, i + 500).join(','), ['\\Seen'], { uid: true });
      return uids.length;
    });
  } finally {
    const err = await local;
    if (err) throw err;
  }
  const data = loadFolder(accountId, p);
  data.unread = data.messages.filter((m) => !m.seen).length;
  saveFolder(accountId, p, data);
  updateFolderCounts(accountId, p, data);
  changed(accountId, p);
  return cached.length + more;
}

// 从文件夹里拿走邮件（移动或删除）：本机先拿掉，服务器那边做完再确认；失败就放回来
async function takeOut(accountId, p, uids, fn) {
  const set = new Set(uids);
  const removed = loadFolder(accountId, p).messages.filter((m) => set.has(m.uid));
  const pend = pendingFor(accountId, p);
  for (const uid of uids) pend.gone.set(uid, (pend.gone.get(uid) || 0) + 1);
  removeCached(accountId, p, uids);
  changed(accountId, p);
  let failed = null;
  let result = null;
  try {
    result = await withMailbox(accountId, p, fn);
  } catch (err) {
    failed = err;
  }
  for (const uid of uids) {
    const n = (pend.gone.get(uid) || 1) - 1;
    if (n <= 0) pend.gone.delete(uid);
    else pend.gone.set(uid, n);
  }
  releasePending(accountId, p, pend);
  if (failed) {
    if (!failed.gone && removed.length) {
      const data = loadFolder(accountId, p);
      const have = new Set(data.messages.map((m) => m.uid));
      const back = removed.filter((m) => !have.has(m.uid));
      data.messages = [...data.messages, ...back].sort((a, b) => b.uid - a.uid);
      data.total += back.length;
      data.unread += back.filter((m) => !m.seen).length;
      saveFolder(accountId, p, data);
      updateFolderCounts(accountId, p, data);
    }
    changed(accountId, p);
    throw failed;
  }
  return { result, removed };
}

// 移动（归档、删除、标垃圾也都是移动）。返回 { undo }：拿它可以放回原处
async function moveMessages(accountId, p, uids, dest) {
  if (!uids.length || dest === p) return null;
  const { result, removed } = await takeOut(accountId, p, uids, (client) => client.messageMove(uids.join(','), dest, { uid: true }));
  scheduleSync(accountId, dest);
  const map = result && result.uidMap;
  const id = crypto.randomUUID();
  undos.set(id, {
    accountId,
    from: p,
    dest,
    uids: uids.map((u) => map && map.get(u)).filter(Boolean),
    // 服务器没告诉新编号的（不支持 UIDPLUS），撤销时按 Message-ID 去找
    messageIds: removed.filter((m) => m.messageId && !(map && map.get(m.uid))).map((m) => m.messageId),
    restoredIds: removed.map((m) => m.messageId).filter(Boolean),
  });
  if (undos.size > 50) undos.delete(undos.keys().next().value);
  return { undo: id };
}

// 撤销移动：把刚拿走的邮件放回原来的文件夹
const undos = new Map(); // id -> 上面存的那些
const restored = new Set(); // accountId\nMessage-ID：撤销后放回来的，同步时别当成新邮件
async function undoMove(id) {
  const u = undos.get(id);
  if (!u) throw new Error('已经不能撤销了');
  const { accountId, from, dest } = u;
  for (const mid of u.restoredIds) restored.add(accountId + '\n' + mid);
  const back = await withMailbox(accountId, dest, async (client) => {
    const uids = [...u.uids];
    for (const mid of u.messageIds) uids.push(...((await client.search({ header: { 'Message-ID': mid } }, { uid: true })) || []));
    if (!uids.length) throw new Error('没有找到刚才的邮件，请到目标文件夹里手动移回来');
    // Gmail 的“所有邮件”里拿不走东西：放回收件箱只是再加上标签
    const all = folderBySpecial(accountId, '\\All');
    const keep = !!all && all.path === dest;
    await (keep ? client.messageCopy(uids.join(','), from, { uid: true }) : client.messageMove(uids.join(','), from, { uid: true }));
    return keep ? [] : uids;
  });
  undos.delete(id);
  if (back.length) {
    removeCached(accountId, dest, back);
    changed(accountId, dest);
  }
  // 正在进行的收信可能是在放回之前开始的：等它完，再收一次
  await Promise.resolve(syncing.get(accountId + '\n' + from)).catch(() => {});
  await syncFolder(accountId, from);
}

async function deleteMessages(accountId, p, uids, { permanent = false } = {}) {
  const trash = folderBySpecial(accountId, '\\Trash');
  if (!permanent && trash && trash.path !== p) return moveMessages(accountId, p, uids, trash.path);
  if (!uids.length) return;
  await takeOut(accountId, p, uids, (client) => client.messageDelete(uids.join(','), { uid: true }));
}

async function archiveMessages(accountId, p, uids) {
  const target = folderBySpecial(accountId, '\\Archive') || folderBySpecial(accountId, '\\All');
  if (!target) throw new Error('这个邮箱没有“归档”文件夹，可以用“移动到…”放进任意文件夹');
  return moveMessages(accountId, p, uids, target.path);
}

async function markSpam(accountId, p, uids) {
  const junk = folderBySpecial(accountId, '\\Junk');
  if (!junk) throw new Error('这个邮箱没有“垃圾邮件”文件夹');
  return moveMessages(accountId, p, uids, junk.path);
}

async function search(accountId, p, query) {
  return withMailbox(accountId, p, async (client) => {
    const q = String(query || '').trim();
    if (!q) return [];
    const crit = client.capabilities.has('X-GM-EXT-1') ? { gmraw: q } : { or: [{ subject: q }, { from: q }, { to: q }, { body: q }] };
    const uids = ((await client.search(crit, { uid: true })) || []).sort((a, b) => b - a).slice(0, 100);
    if (!uids.length) return [];
    const list = await fetchSummaries(client, accountId, p, uids.join(','), { uid: true });
    return list.sort((a, b) => b.date - a.date);
  });
}

async function createFolder(accountId, name) {
  const client = await getClient(accountId);
  await client.mailboxCreate(name);
  return listFolders(accountId);
}

// ---------- 发信 ----------
// nodemailer 自己查 DNS 时，只要网卡上有本地链路 IPv6（fe80::）就当这台电脑能走 IPv6：
// smtp.126.com 这类同时有 IPv6 记录的服务器，会先连 IPv6（ENETUNREACH），轮到 IPv4 时又只给 250 毫秒，
// 全部失败后报一个没有说明的 AggregateError。改用系统解析（只给本机真能用的地址），直接连 IP，证书仍按主机名校验。
async function smtpAddress(host) {
  if (!host || net.isIP(host)) return { host };
  try {
    const list = await dns.promises.lookup(host, { all: true });
    const pick = list.find((a) => a.family === 4) || list[0];
    if (pick) return { host: pick.address, servername: host };
  } catch {}
  return { host };
}

async function smtpTransport(acc, cred) {
  const auth = authOf(acc, cred);
  const target = await smtpAddress(acc.smtp.host);
  return nodemailer.createTransport({
    host: target.host,
    servername: target.servername,
    port: Number(acc.smtp.port) || 465,
    secure: !!acc.smtp.secure,
    auth: auth.accessToken ? { type: 'OAuth2', user: auth.user, accessToken: auth.accessToken } : auth,
    tls: { rejectUnauthorized: !acc.allowInsecure, servername: target.servername },
    connectionTimeout: 30000,
  });
}

// 常用联系人：从缓存的发件人 / 收件人里统计，供写信时自动补全
function contacts() {
  const map = new Map();
  const own = ownAddresses();
  const add = (a, w) => {
    if (!a || !a.address) return;
    const k = a.address.toLowerCase();
    if (own.has(k) || /no-?reply|notification|mailer-daemon/i.test(k)) return;
    const c = map.get(k) || { name: '', address: a.address, score: 0, last: 0 };
    if (a.name && !c.name) c.name = a.name;
    c.score += w;
    map.set(k, c);
  };
  for (const acc of store.accounts.list()) {
    for (const f of loadFolders(acc.id)) {
      if (!['\\Inbox', '\\Sent'].includes(f.specialUse)) continue;
      const data = loadFolder(acc.id, f.path);
      for (const m of data.messages) {
        if (f.specialUse === '\\Sent') [...(m.to || []), ...(m.cc || [])].forEach((a) => add(a, 3));
        else add(m.from, 1);
      }
    }
  }
  return [...map.values()].sort((a, b) => b.score - a.score).slice(0, 1000);
}

// 自己的所有地址（账户地址 + 别名），小写
function ownAddresses() {
  return new Set(store.accounts.list().flatMap((a) => [a.email, ...(a.aliases || [])]).map((x) => String(x).toLowerCase()));
}

// 这封信用哪个地址发：账户地址，或账户里登记过的别名
function senderAddress(acc, draft) {
  const want = String(draft.from || '').trim().toLowerCase();
  return want && (acc.aliases || []).includes(want) ? want : acc.email;
}

async function buildMail(acc, draft) {
  const extra = [];
  // 转发、编辑草稿和手动选中的往来附件，按各自的原信取回，不能混用序号。
  const sources = Array.isArray(draft.carry) ? draft.carry : draft.carry ? [draft.carry] : [];
  for (const source of sources) {
    if (!source.indexes?.length) continue;
    const list = await loadAttachments(source.accountId, source.path, source.uid, source.indexes);
    for (const a of list) extra.push({ filename: a.filename, content: a.content, contentType: a.contentType });
  }
  const mail = {
    from: { name: acc.name || '', address: senderAddress(acc, draft) },
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject || '',
    html: draft.html,
    text: draft.text,
    attachments: [...extra, ...(draft.attachments || []).map((a) => ({ filename: a.name, path: a.path }))],
  };
  if (draft.inReplyTo) mail.inReplyTo = draft.inReplyTo;
  if (draft.references && draft.references.length) mail.references = draft.references;
  return mail;
}

// keepBcc：存进“已发送 / 草稿箱”的那份保留密送，真正发出去的那份不带
function compile(mail, keepBcc = false) {
  const node = new MailComposer(mail).compile();
  node.keepBcc = keepBcc;
  return node.build();
}

// settle：等存进“已发送”、标“已回复”这些收尾也做完才返回（程序要退出时用）；onSent：信已经发出去了
async function send(draft, { settle = false, onSent = null } = {}) {
  const acc = store.accounts.get(draft.accountId);
  if (!acc) throw new Error('请选择发件账户');
  const mail = await buildMail(acc, draft);
  const node = new MailComposer(mail).compile();
  const raw = await node.build();
  node.keepBcc = true;
  const archived = await node.build(); // 同一个 Message-ID 的存档版本
  let transport;
  try {
    transport = await smtpTransport(acc, await credentials(acc));
    const recipients = [draft.to, draft.cc, draft.bcc].flat().filter(Boolean).map((r) => (typeof r === 'string' ? r : r.address));
    await transport.sendMail({ envelope: { from: senderAddress(acc, draft), to: recipients }, raw });
  } catch (err) {
    if (acc.auth === 'oauth2' && isAuthFailure(err)) oauth.forget(acc.id);
    throw new Error('发送失败：' + friendlyError(err, acc));
  } finally {
    if (transport) transport.close();
  }
  const after = [];
  if (onSent) onSent();
  // 存一份到“已发送”（Gmail 等会自动保存的跳过）
  if (acc.saveSent !== false) {
    const sent = folderBySpecial(acc.id, '\\Sent');
    if (sent) {
      after.push(
        getClient(acc.id)
          .then((c) => c.append(sent.path, archived, ['\\Seen']))
          .then(() => scheduleSync(acc.id, sent.path))
          .catch(() => {})
      );
    }
  } else {
    const sent = folderBySpecial(acc.id, '\\Sent');
    if (sent) setTimeout(() => scheduleSync(acc.id, sent.path), 3000);
  }
  // 回复后给原邮件加“已回复”标记
  if (draft.replyTo && draft.replyTo.uid) after.push(setFlags(draft.replyTo.accountId, draft.replyTo.path, [draft.replyTo.uid], { answered: true, seen: true }).catch(() => {}));
  // 从草稿发出的：删掉旧草稿
  if (draft.draftOf && draft.draftOf.uid) after.push(deleteMessages(draft.draftOf.accountId, draft.draftOf.path, [draft.draftOf.uid], { permanent: true }).catch(() => {}));
  if (settle) await Promise.all(after);
  return true;
}

async function saveDraft(draft) {
  const acc = store.accounts.get(draft.accountId);
  if (!acc) throw new Error('请选择发件账户');
  const drafts = folderBySpecial(acc.id, '\\Drafts');
  if (!drafts) throw new Error('这个邮箱没有草稿箱');
  const raw = await compile(await buildMail(acc, draft), true);
  const client = await getClient(acc.id);
  await client.append(drafts.path, raw, ['\\Draft', '\\Seen']);
  if (draft.draftOf && draft.draftOf.uid) await deleteMessages(draft.draftOf.accountId, draft.draftOf.path, [draft.draftOf.uid], { permanent: true }).catch(() => {});
  scheduleSync(acc.id, drafts.path);
  return true;
}

// ---------- 账户测试 ----------
// cred: { pass } 或 { accessToken }
async function testAccount(acc, cred) {
  const client = new ImapFlow(imapOptions(acc, cred));
  client.on('error', () => {});
  try {
    await client.connect();
  } catch (err) {
    throw new Error('收信服务器（IMAP）：' + friendlyError(err, acc));
  } finally {
    try {
      await client.logout();
    } catch {}
  }
  const transport = await smtpTransport(acc, cred);
  try {
    await transport.verify();
  } catch (err) {
    throw new Error('发信服务器（SMTP）：' + friendlyError(err, acc));
  } finally {
    transport.close();
  }
  return true;
}

function removeAccountCache(accountId) {
  for (const k of [...memo.keys()]) if (k.startsWith(accountId + '\n')) memo.delete(k);
  fs.rmSync(accDir(accountId), { recursive: true, force: true });
}

function cacheSize() {
  let total = 0;
  const walk = (d) => {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else total += fs.statSync(f).size;
    }
  };
  walk(cacheRoot());
  return total;
}

function clearBodyCache() {
  for (const acc of store.accounts.list()) fs.rmSync(path.join(accDir(acc.id), 'bodies'), { recursive: true, force: true });
}

module.exports = {
  init: (opts) => (emit = opts.emit),
  statusAll: () => lastStatus,
  thread,
  loadFolder,
  folderBySpecial,
  reportError,
  listFolders,
  loadFolders,
  inboxPath,
  syncFolder,
  loadOlder,
  getMessages,
  unreadSummary,
  readMessage,
  loadAttachments,
  ownAddresses,
  attachmentContent,
  setFlags,
  markAllRead,
  moveMessages,
  undoMove,
  deleteMessages,
  archiveMessages,
  markSpam,
  search,
  createFolder,
  contacts,
  send,
  saveDraft,
  testAccount,
  disconnect,
  disconnectAll,
  dropConnections,
  warmReaders,
  removeAccountCache,
  cacheSize,
  clearBodyCache,
  friendlyError,
};
