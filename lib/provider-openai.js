/**
 * Provider 适配器：任意 OpenAI 兼容接口（kind = openai）
 * 内置预设：Kimi（agent-gw）与豆包（火山方舟），也可以是任何兼容 /chat/completions 的端点。
 *
 * 适配器契约见 provider-dsh.js 头部注释。
 */
export const kind = 'openai'

export function ready(env, p, prov) {
  return Boolean(prov.apiKey && prov.baseUrl && (p?.model || prov.model))
}

export async function dispatch(env, p, prov, prompt, hooks) {
  const apiKey = prov.apiKey || ''
  if (!apiKey) throw new Error(`${prov.label} 缺少 API Key：在「接入与角色」里填写`)
  const base = String(prov.baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error(`${prov.label} 缺少 baseUrl`)
  const model = p.model || prov.model
  if (!model) throw new Error(`${prov.label} 缺少模型名`)
  const body = {
    model,
    messages: [
      { role: 'system', content: '你是一名严谨的研讨参与者。' },
      { role: 'user', content: prompt },
    ],
    max_tokens: env.clampInt(env.cfg().maxTokens, 200, 8000, 1200),
    stream: true,
    stream_options: { include_usage: true },
  }
  // 远端 SSE 挂起时不能永久卡住整场研讨：默认 5 分钟超时（可用 provider.timeoutMs 覆盖）
  const { signal, clear } = env.combinedSignal(hooks.signal, prov.timeoutMs ?? 300000, `${prov.label} 调用超时`)
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal,
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`${prov.label} HTTP ${res.status}：${errText.slice(0, 300)}`)
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let text = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        let json
        try {
          json = JSON.parse(payload)
        } catch {
          continue
        }
        if (json.usage) hooks.onUsage?.({ inputTokens: json.usage.prompt_tokens || 0, outputTokens: json.usage.completion_tokens || 0 })
        const delta = json.choices?.[0]?.delta || {}
        if (delta.reasoning_content) hooks.onThinking(delta.reasoning_content)
        if (delta.content) {
          text += delta.content
          hooks.onDelta(delta.content)
        }
      }
    }
    return text
  } finally {
    clear()
  }
}
