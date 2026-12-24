// 用自己的 API Key 直接连 Claude API，不需要装 Claude Code，按用量计费。
// Key 用系统的加密存储（Windows DPAPI / Mac 钥匙串）加密后放在 userData/ai-key.bin，不交给界面，也不写进设置文件。
const { app, net, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');

const MAX_TOKENS = 64000;
const file = () => path.join(app.getPath('userData'), 'ai-key.bin');

let sdk = null; // 用到时才加载，走订阅的人不用为它多等启动时间
const Anthropic = () => (sdk ||= require('@anthropic-ai/sdk').default);

let key = null;

// fatal：再试也一样的错误（没填 Key、Key 无效、余额不足……），自动整理遇到就停
const fail = (message, fatal = false) => Object.assign(new Error(message), { fatal });

const hasKey = () => fs.existsSync(file());

async function loadKey() {
  if (key || !hasKey()) return key;
  try {
    key = (await safeStorage.decryptStringAsync(fs.readFileSync(file()))).result || null;
  } catch {
    // 换了电脑 / 用户，或者没让驿站用钥匙串。不记住这次失败，下次还能再试
  }
  return key;
}

const client = (apiKey) =>
  new (Anthropic())({
    apiKey,
    authToken: null,
    baseURL: process.env.HUIYOU_API_URL || 'https://api.anthropic.com', // 测试时指向本地的假服务
    fetch: (url, init) => net.fetch(url, init), // 走系统代理；Node 自带的 fetch 不认系统代理
  });

// 存之前先用不花钱的模型列表接口验证一下；传空的就是清除
async function setKey(value) {
  const next = String(value || '').trim();
  if (!next) {
    fs.rmSync(file(), { force: true });
    key = null;
    return;
  }
  if (!/^[\x21-\x7e]+$/.test(next)) throw new Error('API Key 里有空格或中文，请重新复制');
  try {
    await client(next).models.list({ limit: 1 });
  } catch (e) {
    throw friendly(e);
  }
  const sealed = await safeStorage.encryptStringAsync(next);
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), sealed, { mode: 0o600 });
  key = next;
}

function friendly(e) {
  if (e && 'fatal' in e) return e;
  const A = Anthropic();
  const detail = String(e?.error?.error?.message || e?.message || e).slice(0, 300);
  if (e instanceof A.AuthenticationError || e?.type === 'authentication_error') return fail('API Key 无效或已被停用，请在“设置 → AI”里重新填写。', true);
  if (e instanceof A.APIConnectionError) return fail('连不上 Claude API（api.anthropic.com），请检查网络或代理后再试。');
  if (e?.type === 'billing_error' || /credit balance/i.test(detail)) return fail(`API 账户的余额或付款有问题，请到 Claude 控制台查看。${detail}`, true);
  if (e instanceof A.PermissionDeniedError || e?.type === 'permission_error') return fail(`这个 API Key 没有权限，或者当前地区不能使用。${detail}`, true);
  if (e instanceof A.RateLimitError || e?.type === 'rate_limit_error') return fail(`请求太频繁或达到了用量上限，稍后再试。${detail}`, true);
  if (e?.type === 'overloaded_error') return fail('Claude 现在太忙了，稍后再试。');
  return fail(`Claude API 出错：${detail}`);
}

// 发一次请求，流式接收，返回完整的回答。中途停止时抛出带 stopped 的错误
//   schema：要求只输出符合它的 JSON；tools：对话里能用的工具；onEvent：流式事件
async function request({ model, effort, system, messages, tools, schema, signal, onEvent }) {
  const apiKey = await loadKey();
  if (!apiKey) throw fail(hasKey() ? '保存的 API Key 读不出来，请在“设置 → AI”里重新填写。' : '还没有填写 API Key，请到“设置 → AI”里填写。', true);
  // 个别正常内容会被安全分类器误拦，让服务端自动换一个模型重答；Haiku 不支持
  const fallback = /haiku/.test(model) ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
  try {
    const stream = client(apiKey).beta.messages.stream(
      {
        model,
        max_tokens: MAX_TOKENS,
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        messages,
        output_config: { effort, ...(schema ? { format: { type: 'json_schema', schema } } : {}) },
        ...(tools ? { tools, cache_control: { type: 'ephemeral' } } : {}), // 对话会反复带上前文，走缓存便宜很多
        ...fallback,
      },
      { signal }
    );
    if (onEvent) for await (const ev of stream) onEvent(ev);
    return await stream.finalMessage();
  } catch (e) {
    if (signal && signal.aborted) throw Object.assign(new Error('已停止'), { stopped: true });
    throw friendly(e);
  }
}

// 中途换过模型的回答，换之前的思考和没执行的工具调用不能带回去；fallback 块本身要留在原位
function forHistory(content) {
  const cut = content.map((b) => b.type).lastIndexOf('fallback');
  return content.filter((b, i) => i >= cut || b.type === 'text' || b.type === 'fallback');
}

const textOf = (msg) => msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');

module.exports = { hasKey, loadKey, setKey, request, forHistory, textOf, tail: () => (key ? key.slice(-4) : '') };
