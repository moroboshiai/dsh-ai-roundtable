/**
 * Provider 适配器：DSH 已配置的模型（kind = dsh）
 *
 * 用 ctx.llm.stream 直接对话（它是“路过的模型”，不带 DSH 的工具能力）。
 *
 * 适配器契约（所有 lib/provider-*.js 统一）：
 *   export const kind: string
 *   export function ready(env, participant, provider): boolean   —— 启动前的就绪检查（同步、廉价）
 *   export async function dispatch(env, participant, provider, prompt, hooks): Promise<string>
 *
 * env 由引擎注入：{ ctx, cfg(), clampInt, expandEnv, combinedSignal, assertSafeCmdPath, sleep }
 * 适配器不得 import 引擎内部模块，保证热重载时彼此独立。
 */
export const kind = 'dsh'

function getLlm(env) {
  try {
    return env.ctx.get('llm') || null
  } catch {
    return null
  }
}

export function ready(env, p, prov) {
  return Boolean(getLlm(env) && (p?.dshProvider || prov.provider) && (p?.dshModel || prov.model))
}

export async function dispatch(env, p, prov, prompt, hooks) {
  const llm = getLlm(env)
  if (!llm) throw new Error('DSH 的 llm 服务不可用，无法使用「DSH 本机模型」')
  const provider = p.dshProvider || prov.provider
  const model = p.dshModel || prov.model
  if (!provider || !model) {
    throw new Error('DSH 参与者还没选模型：在「接入与角色」里选择 DSH 已配置的 provider / model')
  }
  const messages = [
    {
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    },
  ]
  // 远端流挂起时不能永久卡住整场研讨：默认 5 分钟超时（可用 provider.timeoutMs 覆盖）
  const { signal, clear } = env.combinedSignal(hooks.signal, prov.timeoutMs ?? 300000, 'DSH 模型调用超时')
  try {
    let text = ''
    const stream = llm.stream({
      provider,
      model,
      messages,
      maxTokens: env.clampInt(env.cfg().maxTokens, 200, 8000, 1200),
      signal,
    })
    for await (const chunk of stream) {
      if (chunk.usage) hooks.onUsage?.({ inputTokens: chunk.usage.promptTokens || chunk.usage.inputTokens || 0, outputTokens: chunk.usage.completionTokens || chunk.usage.outputTokens || 0 })
      if (chunk.type === 'text-delta' && chunk.text) {
        text += chunk.text
        hooks.onDelta(chunk.text)
      } else if (chunk.type === 'reasoning-delta' && chunk.text) {
        hooks.onThinking(chunk.text)
      }
    }
    return text
  } finally {
    clear()
  }
}
