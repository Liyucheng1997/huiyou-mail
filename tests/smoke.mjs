// 把驿站真正跑一遍：
//   node tests/smoke.mjs                       源码 + 假邮箱（scripts/fake-mailbox）：整理、问答、翻译都测
//   node tests/smoke.mjs <打好包的应用>         /Applications/驿站 Yizhan.app 或 dist/win-unpacked/驿站 Yizhan.exe
// AI 一律连本地的假 Claude API，不花额度。数据放在临时目录，不碰正在用的那份。截图存到 smoke/。
// Windows 上窗口一直藏着（--hidden），不抢前台；Mac 上会显示窗口、发送真实按键，适合在 CI 里跑。
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const MAC = process.platform === 'darwin';
const packaged = process.argv[2] ? path.resolve(process.argv[2]) : null;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yizhan-smoke-'));
const data = path.join(tmp, 'data');
const shots = path.resolve('smoke');
fs.mkdirSync(shots, { recursive: true });
fs.mkdirSync(data);
const PORT = 9335;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const osa = (s) => execFileSync('/usr/bin/osascript', ['-e', s], { encoding: 'utf8', timeout: 20000 }).trim();
const keystroke = (key) => osa(`tell application "System Events" to keystroke "${key}" using command down`);
async function until(what, fn, seconds = 20) {
  for (let i = 0; i < seconds * 4; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(250);
  }
  throw Error('等不到：' + what);
}

// ---------- 假的 Claude API ----------
const calls = [];
let schemaFails = 1; // 第一次整理故意以 schema_enforcement_failed 结束，看会不会重发
const apiServer = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const auth = req.headers['x-api-key'] || String(req.headers.authorization || '').replace('Bearer ', '');
  if (auth !== 'sk-ant-good') {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid API key' } }));
  }
  if (req.url.startsWith('/v1/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: [], has_more: false, first_id: null, last_id: null }));
  }
  const r = JSON.parse(body);
  calls.push(r);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ev = (o) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
  let n = 0;
  const text = (t) => {
    ev({ type: 'content_block_start', index: n, content_block: { type: 'text', text: '' } });
    for (const c of t.match(/[^]{1,40}/g) || []) ev({ type: 'content_block_delta', index: n, delta: { type: 'text_delta', text: c } });
    ev({ type: 'content_block_stop', index: n++ });
  };
  const tool = (name, input) => {
    ev({ type: 'content_block_start', index: n, content_block: { type: 'tool_use', id: `toolu_${calls.length}_${n}`, name, input: {} } });
    ev({ type: 'content_block_delta', index: n, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
    ev({ type: 'content_block_stop', index: n++ });
  };
  const end = (stop_reason) => {
    ev({ type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } });
    ev({ type: 'message_stop' });
    res.end();
  };
  ev({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: r.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  ev({ type: 'content_block_start', index: n, content_block: { type: 'thinking', thinking: '', signature: '' } });
  ev({ type: 'content_block_delta', index: n, delta: { type: 'signature_delta', signature: 'sig' + calls.length } });
  ev({ type: 'content_block_stop', index: n++ });

  const last = r.messages.at(-1).content;
  const said = typeof last === 'string' ? last : last.map((b) => b.text || '').join('');
  if (r.output_config.format) {
    if (schemaFails-- > 0) return text('{"emails":[{"id'), end('schema_enforcement_failed');
    const ids = [...said.matchAll(/<email id="(e\d+)">/g)].map((m) => m[1]);
    const follow = 'expects' in r.output_config.format.schema.properties.emails.items.properties;
    text(JSON.stringify({ emails: ids.map((id) => (follow ? { id, expects: false, what: '', nudge: '' } : { id, category: 'info', priority: 'normal', summary: '假摘要 ' + id, points: [], deadline: '', due: '', reply: '', attachments: '', risk: false })) }));
    return end('end_turn');
  }
  if (!r.tools) return text('主题：译好的主题\n\n译好的正文'), end('end_turn');
  if (typeof last !== 'string') return text('办好了'), end('end_turn');
  if (said.includes('列一下')) return tool('list_messages', { limit: 5 }), end('tool_use');
  if (said.includes('参数错')) return tool('list_messages', { limit: 'abc' }), end('tool_use');
  if (said.includes('删掉')) return tool('delete_messages', { ids: ['m1'], reason: '测试' }), end('tool_use');
  if (said.includes('慢慢说')) return text('我想想'); // 一直不结束，用来测“停止”
  text('你好');
  end('end_turn');
});
await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));

// ---------- 启动应用，用 CDP 操作 ----------
let child, ws, seq = 0;
const waiting = new Map();
const errors = [];
const cdp = (method, params = {}) => new Promise((resolve, reject) => {
  waiting.set(++seq, { resolve, reject });
  ws.send(JSON.stringify({ id: seq, method, params }));
});
async function js(expression) {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
async function launch() {
  const flags = [`--remote-debugging-port=${PORT}`, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', ...(MAC ? [] : ['--hidden'])];
  const exe = packaged ? (MAC ? path.join(packaged, 'Contents/MacOS/驿站 Yizhan') : packaged) : createRequire(import.meta.url)('electron');
  const env = { ...process.env, HUIYOU_USER_DATA: data, HUIYOU_API_URL: `http://127.0.0.1:${apiServer.address().port}` };
  delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(exe, [...(packaged ? [] : ['scripts/fake-mailbox/main.js']), ...flags], { env, stdio: ['ignore', 'inherit', 'inherit'] });
  const page = await until('应用启动', () => fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page' && t.url.includes('index.html')), () => null), 40);
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (!m.id) return;
    const { resolve, reject } = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) reject(Error(m.error.message)); else resolve(m.result);
  };
  await cdp('Runtime.enable');
  await until('界面画好', () => js(`!!document.querySelector('.ai-empty')`));
}
async function shot(name) {
  const r = await Promise.race([cdp('Page.captureScreenshot', { format: 'png' }), sleep(8000)]);
  if (r) fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(r.data, 'base64'));
  if (MAC) try { execFileSync('/usr/sbin/screencapture', ['-x', path.join(shots, `${name}-screen.png`)]); } catch {}
}
const front = () => osa(`tell application "System Events" to set frontmost of (first process whose unix id is ${child.pid}) to true`);
async function quit() {
  const gone = new Promise((r) => child.once('exit', r));
  if (MAC) {
    front();
    await sleep(500);
    keystroke('q');
  } else cdp('Browser.close').catch(() => {});
  assert.notEqual(await Promise.race([gone, sleep(15000).then(() => 'timeout')]), 'timeout', '没有正常退出');
}
const step = async (name, fn, only = true, why = '这里不测') => {
  if (!only) return console.log(`﹣ ${name}（${why}）`);
  await fn();
  console.log('✔ ' + name);
};
// 在“问 AI”里说一句话，等它答完；approve：弹出确认卡片时点哪个
const ask = (text, { approve, stop } = {}) => js(`new Promise((resolve) => {
  const seen = [];
  const off = api.ai.onEvent((e) => {
    seen.push(e);
    if (e.type === 'approval') setTimeout(() => document.querySelector('.ai-approve:not(.answered) [data-ok="${approve ? 1 : 0}"]').click(), 200);
    if (e.type === 'text' && ${!!stop}) setTimeout(() => document.querySelector('.ai-send').click(), 200);
    if (e.type === 'done') { off(); resolve(seen); }
  });
  const box = document.querySelector('.ai-input textarea');
  box.value = ${JSON.stringify(text)};
  document.querySelector('.ai-send').click();
})`);
const chats = () => calls.filter((c) => c.tools); // 只看对话的请求，后台整理的不算
const said = (seen) => seen.filter((e) => e.type === 'text').map((e) => e.delta).join('');

if (packaged) {
  // 打好包的应用没法换成假邮箱：放一个连不上的账户，只为了进到主界面
  const server = { host: '127.0.0.1', port: 9, secure: true };
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify([{ id: 'a1', email: 'test@example.com', name: '', label: '测试', auth: 'password', password: 'b64:eA==', imap: server, smtp: server, aliases: [], createdAt: 1 }]));
}

try {
  if (!MAC) fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ aiSource: 'api' }));
  await launch();
  await step('启动，平台识别正确', async () => {
    const info = await js('api.app.info()');
    assert.equal(info.platform, process.platform);
    assert.equal(info.packaged, !!packaged);
    assert.equal(await js('document.documentElement.dataset.os || null'), MAC ? 'mac' : null);
    if (MAC) assert(await js(`document.querySelector('.brand-name').getBoundingClientRect().left >= 80`), '品牌名压到了窗口按钮');
  });
  await step('默认用 API Key 和 Opus 5.6；没填 Key 时说清楚', async () => {
    const st = await js('api.ai.status()');
    assert.equal(st.source, 'api');
    assert.equal(st.model, 'claude-opus-5-6');
    assert.equal(st.ready, false);
    assert.match(st.problem, /API Key/);
    assert.match(await js(`document.querySelector('.ai-sub').textContent`), /Opus 5\.6 · 使用你的 API Key/);
  });
  await step('在设置里填 Key：错的不收，对的加密保存', async () => {
    await js(`import('./js/settings.js').then((m) => m.openSettings('ai'))`);
    const type = (v) => js(`(() => { const f = document.querySelector('.key-form'); f.querySelector('input').value = ${JSON.stringify(v)}; f.requestSubmit(); })()`);
    await until('设置页', () => js(`!!document.querySelector('.key-form')`));
    await type('sk-ant-bad');
    await until('Key 无效的提示', () => js(`document.querySelector('.settings-main').textContent.includes('API Key 无效')`));
    assert(!fs.existsSync(path.join(data, 'ai-key.bin')));
    await type(' sk-ant-good ');
    await until('保存成功', () => js(`document.querySelector('.settings-main').textContent.includes('结尾 good')`));
    assert(!fs.readFileSync(path.join(data, 'ai-key.bin')).includes('sk-ant-good'), 'Key 没有加密');
    await js(`document.querySelector('.key-form').scrollIntoView({ block: 'center' })`);
    await sleep(500);
    await shot('1-settings');
    await js(`document.querySelector('.settings-x').click()`);
  });
  await step('自动整理：格式不对会重发，结果进“邮件总览”', async () => {
    await until('整理完', () => js(`api.triage.status().then((s) => s.lastRun && s.state === 'idle')`), 40);
    const { messages, status } = await js('api.triage.list()');
    assert.equal(status.error, '');
    assert(messages.length > 5 && messages.every((m) => /^假摘要/.test(m.ai.summary)));
    const [first, again] = calls.filter((c) => c.output_config.format);
    assert.equal(first.model, 'claude-opus-5-6');
    assert.equal(first.output_config.effort, 'low');
    assert.equal(first.fallbacks, 'default');
    assert(again);
    assert(calls.some((c) => Array.isArray(c.messages[0].content) && c.messages[0].content.some((b) => b.type === 'document' || b.type === 'image')), 'PDF / 图片没有带上');
    await sleep(800);
    await shot('2-overview');
  }, !packaged, '打好包的应用没有假邮箱');
  await step('问 AI：查邮件、参数不对、追问带上前文', async () => {
    await js(`document.querySelector('.ai-btn').click()`);
    const a = await ask('列一下邮件');
    assert.equal(said(a), '办好了');
    assert.deepEqual(a.filter((e) => e.type === 'tool_done').map((e) => e.error), [false]);
    assert.equal(chats()[0].tools.length, 15);
    assert.match(chats()[1].messages[1].content[0].signature, /^sig/, '思考内容没有原样带回');
    const b = await ask('参数错');
    assert.deepEqual(b.filter((e) => e.type === 'tool_done').map((e) => e.error), [true]);
    assert.deepEqual(chats().at(-1).messages.slice(0, 4), [...chats()[1].messages, { role: 'assistant', content: chats().at(-1).messages[3].content }]);
  });
  await step('问 AI：删除要确认，拒绝就不删，同意才删', async () => {
    const count = () => js(`api.mail.messages({ type: 'unified', kind: 'inbox' }).then((r) => r.messages.length)`);
    const before = await count();
    await ask('删掉它', { approve: false });
    const refused = chats().at(-1).messages.at(-1).content[0];
    assert(refused.is_error && /拒绝/.test(refused.content[0].text));
    assert.equal(await count(), before);
    if (packaged) return;
    await ask('删掉它', { approve: true });
    assert.equal(chats().at(-1).messages.at(-1).content[0].is_error, false);
    await until('少一封', async () => (await count()) === before - 1);
  });
  await step('问 AI：停止后还能接着问', async () => {
    const s = await ask('慢慢说', { stop: true });
    assert.equal(s.at(-1).error, null);
    assert.equal(said(await ask('你好')), '你好');
    assert.match(chats().at(-1).messages.at(-1).content, /中途停止/);
    await shot('3-chat');
  });
  await step('翻译', async () => {
    const r = await js(`(async () => {
      const m = (await api.mail.messages({ type: 'unified', kind: 'inbox' })).messages[0];
      return new Promise((resolve) => {
        const off = api.ai.onTranslate((e) => { if (e.type !== 'delta') { off(); resolve(e); } });
        api.ai.translate({ requestId: 't1', accountId: m.accountId, path: m.path, uid: m.uid });
      });
    })()`);
    assert.deepEqual([r.type, r.subject, r.body], ['done', '译好的主题', '译好的正文']);
  }, !packaged, '打好包的应用没有假邮箱');
  await step('换模型：Haiku 不带 fallbacks', async () => {
    await js(`api.settings.set({ aiModel: 'claude-haiku-5-5' })`);
    await ask('你好');
    assert.equal(chats().at(-1).model, 'claude-haiku-5-5');
    assert.equal(chats().at(-1).fallbacks, undefined);
    await js(`api.settings.set({ aiModel: '' })`);
  });
  await step('Claude 订阅那条路还在', async () => {
    await js(`api.settings.set({ aiSource: 'code' })`);
    const st = await js('api.ai.status()');
    assert.equal(st.source, 'code');
    assert.equal(st.ready, !!st.path);
    await js(`api.settings.set({ aiSource: 'api' })`);
  });
  await step('⌘N 写邮件、⌘V 粘贴、⌘, 设置', async () => {
    front();
    await sleep(800);
    keystroke('n');
    await until('写信窗口', () => js(`!!document.querySelector('.cf-subject')`));
    await sleep(1000); // 窗口打开后会自动把光标放到“收件人”，等它放完再换地方
    await js(`document.querySelector('.cf-subject').focus()`);
    execFileSync('/usr/bin/pbcopy', { input: 'yizhan' });
    keystroke('v');
    await until('粘贴', () => js(`document.querySelector('.cf-subject').value === 'yizhan'`));
    await shot('4-compose');
    keystroke('a');
    keystroke('x');
    await sleep(300);
    await js(`document.querySelector('[data-a=discard]').click()`);
    await sleep(800);
    keystroke(',');
    await until('设置', () => js(`!!document.querySelector('.settings')`));
    await js(`document.querySelector('.settings-x').click()`);
  }, MAC, '只在 Mac 上测');
  await step('⌘W 关窗口不退出，再打开还在', async () => {
    await sleep(500);
    keystroke('w');
    await until('窗口藏起来', () => js('document.hidden'));
    assert.equal(child.exitCode, null);
    osa(`tell application "System Events" to tell (first process whose unix id is ${child.pid}) to click menu item "打开主窗口" of menu "窗口" of menu bar 1`);
    await until('窗口回来', () => js('!document.hidden'));
  }, MAC, '只在 Mac 上测');
  if (MAC) {
    // 没有开发者签名的应用，系统不一定让登记登录项；只看结果，不算失败
    await js('api.settings.set({ openAtLogin: true })').catch((e) => console.log('﹣ 开机自动启动：' + e.message));
    await js('api.settings.set({ openAtLogin: false })').catch(() => {});
  }
  await step('退出', quit);
  await launch();
  await step('重新打开，API Key 还在', async () => {
    const st = await js('api.ai.status()');
    assert(st.ready && st.keyTail === 'good', JSON.stringify(st));
    await quit();
  });
  assert.deepEqual(errors, [], '界面有报错');
  console.log('\n全部通过');
} catch (e) {
  console.error('✖', e);
  if (errors.length) console.error('界面报错：', errors);
  try { await shot('failure'); } catch {}
  child?.kill('SIGKILL');
  process.exit(1);
}
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
process.exit(0);
