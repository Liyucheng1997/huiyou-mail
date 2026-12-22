// 用假的邮件服务器启动驿站：两个编出来的邮箱、十几封各种类型的邮件，不连任何真实邮箱。
// 改界面、改收信逻辑、试 AI 整理时用它，不会碰到自己正在用的数据。
//
//   npm run demo
//
// 数据放在系统临时目录的 huiyou-demo 里（想换地方就设 HUIYOU_USER_DATA）。每次启动，假服务器上的邮件都恢复原样。
// 可选的环境变量：
//   FAKE_IMAP_DELAY=3000   每条取标记 / 改标记的命令慢 3 秒（模拟慢服务器，测“点了已读又变回未读”这类问题）
//   FAKE_BODY_DELAY=4000   下载正文慢 4 秒
//   FAKE_SMTP_FAIL=1       发信一律失败（测“没有发出去”）
// 发信不会真的发：记在内存里，再存进假的“已发送”。
// AI 整理会真的调用本机的 Claude Code（用订阅额度）；不想调用就先在数据目录的 settings.json 里写 {"aiAuto": false}。
const path = require('path');
const fs = require('fs');
const os = require('os');
const project = process.env.HUIYOU_PROJECT || path.resolve(__dirname, '..', '..');
if (!process.env.HUIYOU_USER_DATA) process.env.HUIYOU_USER_DATA = path.join(os.tmpdir(), 'huiyou-demo');
const DELAY = Number(process.env.FAKE_IMAP_DELAY || 0); // 每条改标记 / 取标记命令的延迟（毫秒），模拟慢服务器
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const data = require('./data');
const { simpleParser } = require(require.resolve('mailparser', { paths: [project] }));
const MailComposer = require(require.resolve('nodemailer/lib/mail-composer', { paths: [project] }));

const SPECIAL = { INBOX: '\\Inbox', Sent: '\\Sent', Drafts: '\\Drafts', Archive: '\\Archive', Junk: '\\Junk', Trash: '\\Trash' };
const server = {}; // accountId -> { path -> { uidValidity, uidNext, messages: [...] } }
const log = [];
const outgoing = []; // “发出去”的信
global.__fakeImap = { server, log, outgoing };

async function build() {
  for (const acc of data.accounts) {
    server[acc.id] = {};
    for (const [p, list] of Object.entries(data.folders[acc.id])) {
      const box = { uidValidity: 1, uidNext: 1, messages: [] };
      // 旧的在前，uid 小
      for (const m of [...list].sort((a, b) => b.hours - a.hours)) {
        const date = new Date(data.time(m));
        const to = m.to || [{ name: acc.name, address: acc.email }];
        const messageId = m.messageId || `<${p}-${box.uidNext}@fake>`;
        const raw = await new MailComposer({
          from: m.from,
          to,
          subject: m.subject,
          text: m.text,
          html: m.html,
          date,
          messageId, inReplyTo: m.inReplyTo, references: m.references,
          attachments: m.attachments || [],
          headers: m.headers || {},
        })
          .compile()
          .build();
        const flags = new Set(m.seen ? ['\\Seen'] : []);
        const textBuf = Buffer.from(m.text, 'utf8');
        const textNode = { type: 'text/plain', part: '1', encoding: '8bit', parameters: { charset: 'utf-8' }, size: textBuf.length };
        const bodyStructure = (m.attachments || []).length
          ? {
              type: 'multipart/mixed',
              parameters: { boundary: 'x' },
              childNodes: [
                textNode,
                ...m.attachments.map((a, i) => ({ type: a.contentType, part: String(i + 2), encoding: 'base64', disposition: 'attachment', dispositionParameters: { filename: a.filename }, size: a.content.length })),
              ],
            }
          : textNode;
        box.messages.push({
          uid: box.uidNext++,
          flags,
          raw,
          textBuf,
          size: raw.length,
          internalDate: date,
          bodyStructure,
          envelope: { date, subject: m.subject, from: [m.from], to, cc: [], messageId, inReplyTo: m.inReplyTo || '' },
        });
      }
      server[acc.id][p] = box;
    }
  }
}

function parseRange(range, list, byUid) {
  const out = new Set();
  for (const part of String(range).split(',')) {
    const [a, b] = part.split(':');
    const max = byUid ? Math.max(0, ...list.map((m) => m.uid)) : list.length;
    const lo = Number(a);
    const hi = b === undefined ? lo : b === '*' ? Math.max(max, lo) : Number(b);
    list.forEach((m, i) => {
      const n = byUid ? m.uid : i + 1;
      if (n >= Math.min(lo, hi) && n <= Math.max(lo, hi)) out.add(m);
    });
  }
  return [...out];
}

class ImapFlow {
  constructor(opts) {
    this.opts = opts;
    this.accountId = (data.accounts.find((a) => a.email === opts.auth.user) || data.accounts[0]).id;
    this.usable = false;
    this.capabilities = new Map();
    this.enabled = new Set();
    this.mailbox = null;
    this.handlers = {};
    this.chain = Promise.resolve();
  }
  on(ev, fn) {
    this.handlers[ev] = fn;
  }
  async connect() {
    await sleep(50);
    this.usable = true;
  }
  async logout() {
    this.usable = false;
  }
  close() {
    this.usable = false;
  }
  box(p) {
    const b = server[this.accountId][p];
    if (!b) throw new Error('Mailbox does not exist: ' + p);
    return b;
  }
  async list() {
    return Object.entries(server[this.accountId]).map(([p, b]) => ({
      path: p,
      name: p,
      delimiter: '/',
      parentPath: '',
      flags: new Set(),
      specialUse: SPECIAL[p] || null,
      status: { messages: b.messages.length, unseen: b.messages.filter((m) => !m.flags.has('\\Seen')).length },
    }));
  }
  // 一条连接上同时只能有一个文件夹锁
  async getMailboxLock(p) {
    let release;
    const prev = this.chain;
    this.chain = new Promise((r) => (release = r));
    await prev;
    const b = this.box(p);
    this.mailbox = { path: p, uidValidity: BigInt(b.uidValidity), uidNext: b.uidNext, exists: b.messages.length };
    return { release };
  }
  async status(p) {
    const b = this.box(p);
    return { messages: b.messages.length, uidNext: b.uidNext, uidValidity: BigInt(b.uidValidity), unseen: b.messages.filter((m) => !m.flags.has('\\Seen')).length };
  }
  async *fetch(range, query, opts = {}) {
    const b = this.box(this.mailbox.path);
    const list = parseRange(range, b.messages, !!opts.uid);
    // 先拍下快照再等：真实服务器也是先读出当时的状态，结果在路上花时间
    const snap = list.map((m) => ({ m, flags: new Set(m.flags) }));
    if (query.flags && !query.envelope && DELAY) await sleep(DELAY);
    for (const { m, flags } of snap) {
      const res = { uid: m.uid };
      if (query.flags) res.flags = flags;
      if (query.envelope) res.envelope = m.envelope;
      if (query.bodyStructure) res.bodyStructure = m.bodyStructure;
      if (query.internalDate) res.internalDate = m.internalDate;
      if (query.size) res.size = m.size;
      if (query.bodyParts) res.bodyParts = new Map(query.bodyParts.map((k) => [typeof k === 'string' ? k : k.key, m.textBuf.subarray(0, (k && k.maxLength) || undefined)]));
      yield res;
    }
  }
  async fetchOne(uid, query) {
    const m = this.box(this.mailbox.path).messages.find((x) => x.uid === Number(uid));
    if (!m) return false;
    await sleep(Number(process.env.FAKE_BODY_DELAY || 0));
    const res = { uid: m.uid };
    if (query.source) res.source = m.raw;
    if (query.bodyStructure) res.bodyStructure = m.bodyStructure;
    if (query.size) res.size = m.size;
    return res;
  }
  async search(crit) {
    const list = this.box(this.mailbox.path).messages;
    if (crit.seen === false) return list.filter((m) => !m.flags.has('\\Seen')).map((m) => m.uid);
    if (crit.uid) return parseRange(crit.uid, list, true).map((m) => m.uid);
    if (crit.header) return list.filter((m) => m.envelope.messageId === crit.header['Message-ID']).map((m) => m.uid);
    const q = String(crit.gmraw || (crit.or && crit.or[0].subject) || '').toLowerCase();
    return list.filter((m) => `${m.envelope.subject} ${m.textBuf}`.toLowerCase().includes(q)).map((m) => m.uid);
  }
  async messageFlagsAdd(range, flags, opts) {
    if (DELAY) await sleep(DELAY);
    log.push(['add', this.mailbox.path, range, flags.join()]);
    for (const m of parseRange(range, this.box(this.mailbox.path).messages, !!opts.uid)) flags.forEach((f) => m.flags.add(f));
  }
  async messageFlagsRemove(range, flags, opts) {
    if (DELAY) await sleep(DELAY);
    log.push(['remove', this.mailbox.path, range, flags.join()]);
    for (const m of parseRange(range, this.box(this.mailbox.path).messages, !!opts.uid)) flags.forEach((f) => m.flags.delete(f));
  }
  async messageMove(range, dest, opts) {
    if (DELAY) await sleep(DELAY);
    log.push(['move', this.mailbox.path, range, dest]);
    const src = this.box(this.mailbox.path);
    const dst = this.box(dest);
    const pick = new Set(parseRange(range, src.messages, !!opts.uid));
    src.messages = src.messages.filter((m) => !pick.has(m));
    const uidMap = new Map();
    for (const m of pick) {
      uidMap.set(m.uid, dst.uidNext);
      dst.messages.push({ ...m, uid: dst.uidNext++ });
    }
    // 不支持 UIDPLUS 的服务器不给新编号：FAKE_NO_UIDPLUS=1
    return process.env.FAKE_NO_UIDPLUS ? {} : { uidMap };
  }
  async messageDelete(range, opts) {
    const src = this.box(this.mailbox.path);
    const pick = new Set(parseRange(range, src.messages, !!opts.uid));
    src.messages = src.messages.filter((m) => !pick.has(m));
  }
  async append(p, raw, flags) {
    const mail = await simpleParser(raw);
    const box = this.box(p);
    const text = Buffer.from(mail.text || '', 'utf8');
    const list = (v) => (v ? v.value.map((a) => ({ name: a.name, address: a.address })) : []);
    box.messages.push({
      uid: box.uidNext++, flags: new Set(flags), raw, textBuf: text, size: raw.length, internalDate: mail.date || new Date(),
      bodyStructure: { type: 'text/plain', part: '1', encoding: '8bit', parameters: { charset: 'utf-8' }, size: text.length },
      envelope: { date: mail.date, subject: mail.subject || '', from: list(mail.from), to: list(mail.to), cc: list(mail.cc), messageId: mail.messageId, inReplyTo: mail.inReplyTo || '' },
    });
  }
  async mailboxCreate(name) {
    server[this.accountId][name] = { uidValidity: 1, uidNext: 1, messages: [] };
  }
}

function patch(name, exports) {
  const file = require.resolve(name, { paths: [project] });
  require.cache[file] = { id: file, filename: file, loaded: true, exports, children: [], paths: [] };
}

(async () => {
  await build();
  patch('imapflow', { ImapFlow });
  patch('nodemailer', {
    createTransport: () => ({
      async sendMail(mail) {
        if (process.env.FAKE_SMTP_FAIL) throw new Error('假服务器：拒绝发信');
        outgoing.push(mail);
        log.push(['send', mail.envelope.to.join()]);
      },
      async verify() {},
      close() {},
    }),
  });
  // 第一次用这个数据目录：写入两个假账户
  const dir = process.env.HUIYOU_USER_DATA;
  fs.mkdirSync(dir, { recursive: true });
  const accFile = path.join(dir, 'accounts.json');
  if (!fs.existsSync(accFile)) {
    fs.writeFileSync(
      accFile,
      JSON.stringify(
        data.accounts.map((a) => ({
          ...a,
          auth: 'password',
          password: 'b64:' + Buffer.from('fake').toString('base64'),
          imap: { host: 'imap.fake.invalid', port: 993, secure: true },
          smtp: { host: 'smtp.fake.invalid', port: 465, secure: true },
          aliases: [],
          createdAt: Date.now(),
        }))
      )
    );
  }
  require(path.join(project, 'src', 'main', 'main.js'));
})();
