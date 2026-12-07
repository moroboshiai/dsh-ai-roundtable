/**
 * Provider 适配器：远程 AI 员工（kind = a2a）
 *
 * 雇佣方侧客户端：把任务派发给提供方网关（mode: gateway 暴露的 A2A 对齐子集端点）。
 * 协议（RFC-001 §4.3/§4.4 的最小实现）：
 *   - Agent Card：GET  {baseUrl}/.well-known/agent-card.json
 *   - 任务派发：POST {baseUrl}/a2a，JSON-RPC 2.0，method = "tasks/send"
 *   - 认证：Authorization: Bearer <participantToken>（雇佣握手签发，阶段 3 接入大厅中转）
 *
 * 注意：本适配器只需要「网关地址 + 雇佣 token」，不接触、也不需要员工的模型凭据——
 * 模型由发布者自配、自持、自费（RFC-001 D4）。
 *
 * 适配器契约见 provider-dsh.js 头部注释。
 */
export const kind = 'a2a'

export function ready(env, p, prov) {
  return Boolean(prov.baseUrl && prov.apiKey)
}

/** 拉取远程员工的 Agent Card（能力声明）；失败返回 null，不阻断调用。 */
export async function fetchAgentCard(env, prov, timeoutMs = 15000) {
  const base = String(prov.baseUrl || '').replace(/\/+$/, '')
  if (!base) return null
  const { signal, clear } = env.combinedSignal(undefined, timeoutMs, '获取 Agent Card 超时')
  try {
    const res = await fetch(`${base}/.well-known/agent-card.json`, { signal })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clear()
  }
}

function rpcBody(p, prompt, method) {
  const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  return {
    jsonrpc: '2.0',
    id: taskId,
    method,
    params: {
      id: taskId,
      sessionId: p.sessionId || 'roundtable',
      role: 'user',
      parts: [{ type: 'text', text: prompt }],
    },
  }
}

function parseResultText(result) {
  return (result?.artifacts || [])
    .filter((a) => a && a.type === 'text' && a.text)
    .map((a) => a.text)
    .join('\n')
    .trim()
}

/** tasks/sendSubscribe：SSE 流式交付；网关不支持时抛 err.unsupported 以便回退。 */
async function dispatchStream(base, token, body, hooks, signal) {
  const res = await fetch(`${base}/a2a`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`远程员工网关 HTTP ${res.status}：${errText.slice(0, 300)}`)
  }
  const ctype = String(res.headers.get('content-type') || '')
  if (!ctype.includes('text/event-stream')) {
    // 老网关只支持 tasks/send：会把 sendSubscribe 当未知方法返回 JSON-RPC 错误
    const rpc = await res.json().catch(() => null)
    const err = new Error(rpc?.error?.message || '网关不支持流式派发')
    err.unsupported = true
    throw err
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let text = ''
  let finalResult = null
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
      if (!payload) continue
      let msg
      try {
        msg = JSON.parse(payload)
      } catch {
        continue
      }
      if (msg.error) throw new Error(`远程员工返回错误：${msg.error.message || JSON.stringify(msg.error)}`)
      const r = msg.result || {}
      if (typeof r.delta === 'string' && r.delta) {
        text += r.delta
        hooks.onDelta(r.delta)
      }
      if (typeof r.thinking === 'string' && r.thinking) hooks.onThinking(r.thinking)
      if (r.final) finalResult = r
    }
  }
  if (!text && finalResult) text = parseResultText(finalResult)
  if (!text) throw new Error('远程员工没有返回内容')
  const usage = finalResult?.metadata?.usage
  if (usage && (usage.inputTokens || usage.outputTokens)) {
    hooks.onUsage?.({ inputTokens: usage.inputTokens || 0, outputTokens: usage.outputTokens || 0 })
  }
  return text
}

/** tasks/send：一次性交付（兼容旧网关的回退路径）。 */
async function dispatchOnce(base, token, body, hooks, signal) {
  const res = await fetch(`${base}/a2a`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`远程员工网关 HTTP ${res.status}：${errText.slice(0, 300)}`)
  }
  const rpc = await res.json()
  if (rpc.error) throw new Error(`远程员工返回错误：${rpc.error.message || JSON.stringify(rpc.error)}`)
  const result = rpc.result || {}
  const state = result.status?.state
  if (state && state !== 'completed') {
    throw new Error(`远程员工任务未达成（${state}）：${result.status?.message || '无说明'}`)
  }
  const text = parseResultText(result)
  if (!text) throw new Error('远程员工没有返回内容')
  const usage = result.metadata?.usage
  if (usage && (usage.inputTokens || usage.outputTokens)) {
    hooks.onUsage?.({ inputTokens: usage.inputTokens || 0, outputTokens: usage.outputTokens || 0 })
  }
  hooks.onDelta(text) // 非流式：一次性交付，让实时气泡先渲染，msg_end 再定稿
  return text
}

export async function dispatch(env, p, prov, prompt, hooks) {
  const base = String(prov.baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error(`${prov.label || '远程员工'} 缺少网关地址（baseUrl）`)
  const token = prov.apiKey || ''
  if (!token) throw new Error(`${prov.label || '远程员工'} 缺少雇佣 token（apiKey 字段）`)

  // 远程员工可能执行分钟级任务：默认 10 分钟超时（可用 provider.timeoutMs 覆盖）
  const { signal, clear } = env.combinedSignal(hooks.signal, prov.timeoutMs ?? 600000, '远程员工任务超时')
  try {
    hooks.onNote?.('已派单给远程员工，等待交付…')
    try {
      // 优先流式（tasks/sendSubscribe）：雇主能实时看到远程员工的产出过程
      return await dispatchStream(base, token, rpcBody(p, prompt, 'tasks/sendSubscribe'), hooks, signal)
    } catch (err) {
      // 仅当「网关不支持流式」且还没收到任何增量时回退，避免重复交付
      if (!err.unsupported) throw err
      return await dispatchOnce(base, token, rpcBody(p, prompt, 'tasks/send'), hooks, signal)
    }
  } finally {
    hooks.onNote?.('')
    clear()
  }
}
