// 问 Claude 一次、拿回一个 JSON：没有任何工具，只读只答。AI 整理和“在等对方”共用。
const ai = require('./ai-service');
const api = require('./ai-api');

function parseJson(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
}

// 直连 API。输出一直对不上格式时会以 schema_enforcement_failed 结束，重发一次多半就好
async function askApi({ system, schema, text, blocks, signal }) {
  for (let retry = false; ; retry = true) {
    const msg = await api.request({ model: ai.model(), effort: 'low', system, schema, signal, messages: [{ role: 'user', content: [...blocks, { type: 'text', text }] }] });
    const out = msg.stop_reason === 'end_turn' ? parseJson(api.textOf(msg)) : null;
    if (out) return out;
    if (msg.stop_reason === 'refusal') throw new Error('Claude 没有处理这批邮件（被安全规则拦下了）');
    if (msg.stop_reason === 'max_tokens') throw new Error('AI 的回答太长，被截断了');
    if (retry) throw new Error('AI 没有返回可用的结果');
  }
}

// 返回解析好的对象；被停止时抛出带 stopped 的错误
function askJson(req) {
  const q = { blocks: [], ...req };
  return ai.source() === 'api' ? askApi(q) : askCode(q);
}

async function askCode({ system, schema, text, blocks, signal }) {
  const sdk = await ai.sdk();
  const { exe, cwd, env } = ai.runtime();
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  if (signal.aborted) abort.abort();
  else signal.addEventListener('abort', onAbort, { once: true });
  // 带 PDF / 图片时要用“消息流”的形式才能附上文件
  const prompt = blocks.length
    ? (async function* () {
        yield { type: 'user', message: { role: 'user', content: [...blocks, { type: 'text', text }] }, parent_tool_use_id: null };
      })()
    : text;
  const q = sdk.query({
    prompt,
    options: {
      model: ai.model(),
      effort: 'low',
      systemPrompt: system,
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      outputFormat: { type: 'json_schema', schema },
      maxTurns: 4,
      persistSession: false,
      cwd,
      env,
      abortController: abort,
      ...(exe ? { pathToClaudeCodeExecutable: exe } : {}),
      stderr: (d) => {
        if (process.env.HUIYOU_AI_DEBUG) console.error('[claude]', d);
      },
    },
  });
  let out = null;
  let said = '';
  let failed = null;
  try {
    for await (const m of q) {
      if (m.type === 'assistant') {
        if (m.error) failed = ai.friendlyAiError(m.error);
        for (const b of (m.message && m.message.content) || []) if (b.type === 'text') said += b.text;
      } else if (m.type === 'result') {
        if (m.subtype !== 'success' || m.is_error) failed = failed || ai.friendlyAiError((m.errors && m.errors.join('; ')) || m.result || m.subtype);
        out = m.structured_output || parseJson(m.result) || parseJson(said);
        break;
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      q.close();
    } catch {}
  }
  if (signal.aborted) throw Object.assign(new Error('已停止'), { stopped: true });
  if (!out) throw new Error(failed || 'AI 没有返回可用的结果');
  return out;
}

module.exports = { askJson };
