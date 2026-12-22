// 问 Claude 一次、拿回一个 JSON：没有任何工具，只读只答。AI 整理和“在等对方”共用。
const ai = require('./ai-service');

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

// 返回解析好的对象；被停止时抛出带 stopped 的错误
async function askJson({ system, schema, text, blocks = [], signal }) {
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
      model: ai.MODEL,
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
