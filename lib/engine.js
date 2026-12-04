/**
 * AI 圆桌 · DSH 插件（host 侧）
 *
 * 一个进程内的「多参与者研讨」引擎：
 *   - 参与者可以来自 DSH 已配置的模型（kind = dsh）、任意 OpenAI 兼容接口
 *     （kind = openai，内置 Kimi / 豆包预设）或本机 Cursor CLI（kind = cursor）。
 *   - 所有参与者共享同一份对话记录，按 participants 顺序逐轮发言。
 *   - 会话与配置存在 ~/.dsh/ai-roundtable/（不进 DSH 进程目录，升级不丢）。
 *
 * 对外暴露三个入口：同源页面 /ai-roundtable/、SSE 事件流、4 个 agent 工具。
 */
import { promises as fs } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'ai-roundtable'
export const inject = ['webServer', 'tools']

const ROOT = dirname(fileURLToPath(import.meta.url))
const ROUTE = '/ai-roundtable'
const WEB_DIR = join(ROOT, '..', 'web')
const STATE_DIR = process.env.AI_ROUNDTABLE_STATE || join(homedir(), '.dsh', 'ai-roundtable')
const CONFIG_FILE = join(STATE_DIR, 'config.json')
const SESSION_FILE = join(STATE_DIR, 'session.json')
const HUMAN = 'human'
const MAX_HISTORY = 60

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

/* ------------------------------------------------------------------ config */

const DEFAULT_CONFIG = {
  topic: 'AI 圆桌里，谁最适合承担「最终拍板」的角色？',
  rounds: 2,
  maxTokens: 1200,
  providers: [
    { id: 'dsh', kind: 'dsh', label: 'DSH 本机模型', enabled: true, provider: '', model: '' },
    {
      id: 'kimi',
      kind: 'openai',
      label: 'Kimi（月之暗面）',
      enabled: true,
      baseUrl: 'https://agent-gw.kimi.com/coding/v1',
      apiKey: '',
      model: 'k3d1-agent',
    },
    {
      id: 'doubao',
      kind: 'openai',
      label: '豆包（火山方舟）',
      enabled: false,
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: '',
      model: 'doubao-seed-1-6-250615',
    },
    {
      id: 'cursor',
      kind: 'cursor',
      label: 'Cursor CLI',
      enabled: true,
      cmd: '%LOCALAPPDATA%\\cursor-agent\\agent.cmd',
      workspace: '',
      model: 'grok-4.7',
      mode: 'ask',
      timeoutMs: 420000,
      retries: 3,
    },
  ],
  participants: [
    {
      id: 'kimi',
      name: 'Kimi',
      providerId: 'kimi',
      model: '',
      color: '#7c8cff',
      enabled: true,
      role: '理性、结构化的分析者：先给明确判断，再列三条论据，最后指出边界与风险。不要复述别人已经说过的内容。',
    },
    {
      id: 'dsh',
      name: 'DSH',
      providerId: 'dsh',
      model: '',
      color: '#f0b45c',
      enabled: true,
      role: 'DSH（DeepSeek Harness 本体）：以工程落地视角审查方案，指出别人方案里不可实现、不可验收的部分，并给出更省事的替代做法。',
    },
    {
      id: 'cursor',
      name: 'Cursor',
      providerId: 'cursor',
      model: '',
      color: '#39d3c3',
      enabled: true,
      role: '工程落地视角的审查者：从真实实现可行性、成本与可验证性出发，直接反驳可被证伪的观点。',
    },
  ],
}

function expandEnv(value) {
  if (typeof value !== 'string') return value
  return value.replace(/%([^%]+)%/g, (_, k) => process.env[k] ?? '')
}

function mergeConfig(raw) {
  const source = raw || {}
  const cfg = { ...DEFAULT_CONFIG, ...source }

  // v0.1 配置迁移：{ kimi:{apiKey,baseUrl,model}, cursor:{cmd,workspace,model}, order:[], roles:{} }
  if (!Array.isArray(source.providers) && (source.kimi || source.cursor)) {
    const kimi = source.kimi || {}
    const cursor = source.cursor || {}
    cfg.providers = DEFAULT_CONFIG.providers.map((p) => {
      if (p.id === 'kimi') {
        return {
          ...p,
          apiKey: kimi.apiKey || '',
          baseUrl: kimi.baseUrl || p.baseUrl,
          model: kimi.model || p.model,
        }
      }
      if (p.id === 'cursor') {
        return {
          ...p,
          cmd: cursor.cmd || p.cmd,
          workspace: cursor.workspace || p.workspace,
          model: cursor.model || p.model,
          mode: cursor.mode || p.mode,
          timeoutMs: cursor.timeoutMs || p.timeoutMs,
          retries: cursor.retries || p.retries,
        }
      }
      return p
    })
    const legacyRoles = source.roles || {}
    const order = Array.isArray(source.order) && source.order.length ? source.order : ['kimi', 'dsh', 'cursor']
    cfg.participants = DEFAULT_CONFIG.participants
      .filter((p) => order.includes(p.id))
      .map((p) => ({ ...p, role: legacyRoles[p.id] || p.role }))
      .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
  }

  cfg.providers = Array.isArray(cfg.providers) && cfg.providers.length ? cfg.providers : DEFAULT_CONFIG.providers
  cfg.participants = Array.isArray(cfg.participants) && cfg.participants.length ? cfg.participants : DEFAULT_CONFIG.participants
  cfg.rounds = clampInt(cfg.rounds, 1, 8, 2)
  cfg.maxTokens = clampInt(cfg.maxTokens, 200, 8000, 1200)
  // 环境变量覆盖（方便 CI / 无 UI 场景）
  const envKey = process.env.AI_ROUNDTABLE_KIMI_KEY
  if (envKey) {
    const kimi = cfg.providers.find((p) => p.id === 'kimi')
    if (kimi && !kimi.apiKey) kimi.apiKey = envKey
  }
  const envDoubao = process.env.AI_ROUNDTABLE_DOUBAO_KEY
  if (envDoubao) {
    const d = cfg.providers.find((p) => p.id === 'doubao')
    if (d && !d.apiKey) d.apiKey = envDoubao
  }
  return cfg
}

function clampInt(v, min, max, dflt) {
  const n = Number.parseInt(v, 10)
  if (!Number.isFinite(n)) return dflt
  return Math.min(max, Math.max(min, n))
}

async function ensureStateDir() {
  await fs.mkdir(STATE_DIR, { recursive: true })
}

async function loadConfig() {
  await ensureStateDir()
  try {
    const raw = JSON.parse(await fs.readFile(CONFIG_FILE, 'utf8'))
    return mergeConfig(raw)
  } catch {
    // 没有用户级配置时，尝试迁移插件目录里的旧版 config.json（v0.1）
    let legacy = null
    try {
      legacy = JSON.parse(await fs.readFile(join(ROOT, '..', 'config.json'), 'utf8'))
    } catch {
      /* 没有旧配置 */
    }
    const cfg = mergeConfig(legacy)
    await saveConfig(cfg)
    return cfg
  }
}

async function saveConfig(cfg) {
  await ensureStateDir()
  await fs.writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8')
}

function maskSecret(s) {
  if (!s) return ''
  if (s.length <= 8) return '••••'
  return s.slice(0, 4) + '••••' + s.slice(-4)
}

function publicProvider(p) {
  const out = { ...p }
  if (out.apiKey) out.apiKeyMask = maskSecret(out.apiKey)
  delete out.apiKey
  return out
}

/* ------------------------------------------------------------------ engine */

class Engine {
  constructor(ctx) {
    this.ctx = ctx
    this.cfg = null
    this.messages = []
    this.status = 'idle'
    this.round = 0
    this.totalRounds = 2
    this.topic = DEFAULT_CONFIG.topic
    this.clients = new Set()
    this.abort = null
    this.busy = false
    this.lastActivity = 0
  }

  async init() {
    this.cfg = await loadConfig()
    // 若 DSH 接入还没选模型，就跟随 DSH 当前默认模型
    const dshProv = this.cfg.providers.find((p) => p.kind === 'dsh')
    if (dshProv && (!dshProv.provider || !dshProv.model)) {
      try {
        const sel = this.ctx.get('agentDefaultModel')?.currentSelection?.()
        if (sel) {
          dshProv.provider = dshProv.provider || sel.provider
          dshProv.model = dshProv.model || sel.model
          await saveConfig(this.cfg)
        }
      } catch {
        /* 拿不到默认模型时保持为空，UI 里会提示 */
      }
    }
    this.topic = this.cfg.topic
    this.totalRounds = this.cfg.rounds
    await this.loadSession()
  }

  async loadSession() {
    try {
      const raw = JSON.parse(await fs.readFile(SESSION_FILE, 'utf8'))
      if (Array.isArray(raw.messages)) this.messages = raw.messages.map((m) => this.normalizeMessage(m))
      if (raw.topic) this.topic = raw.topic
      if (raw.status && raw.status !== 'running') this.status = raw.status
      this.totalRounds = clampInt(raw.total_rounds ?? this.totalRounds, 1, 8, 2)
      this.round = raw.round ?? 0
    } catch {
      /* 首次运行没有会话文件 */
    }
  }

  /** 兼容 v0.1 存档：老消息没有 name / color，避免前端出现 undefined */
  normalizeMessage(m) {
    if (!m || typeof m !== 'object') return m
    const speaker = m.speaker || m.id || ''
    const p = this.cfg.participants.find((x) => x.id === speaker)
    return {
      ...m,
      speaker,
      name: m.name || (speaker === HUMAN ? '主持人' : p?.name || speaker || '参与者'),
      color: m.color || p?.color || (speaker === HUMAN ? '#8ad2ff' : '#9aa4c7'),
      model: m.model || '',
    }
  }

  /** 找到参与者（或旧存档里的 speaker id）的显示名 */
  nameFor(speaker) {
    if (speaker === HUMAN) return '主持人'
    const p = this.cfg.participants.find((x) => x.id === speaker)
    return p?.name || speaker || '参与者'
  }

  async saveSession() {
    try {
      await ensureStateDir()
      await fs.writeFile(
        SESSION_FILE,
        JSON.stringify(
          { topic: this.topic, status: this.status, round: this.round, total_rounds: this.totalRounds, messages: this.messages },
          null,
          2,
        ),
        'utf8',
      )
    } catch {
      /* 会话落盘失败不影响研讨 */
    }
  }

  /* ---- 事件广播 ---- */
  subscribe(res, snapshot) {
    this.clients.add(res)
    this.writeEvent(res, 'state', snapshot)
    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n')
      } catch {
        /* ignore */
      }
    }, 15000)
    res.on('close', () => {
      clearInterval(ping)
      this.clients.delete(res)
    })
  }

  writeEvent(res, type, data) {
    try {
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
    } catch {
      this.clients.delete(res)
    }
  }

  broadcast(type, data) {
    for (const res of [...this.clients]) this.writeEvent(res, type, data)
  }

  /* ---- 快照 ---- */
  activeParticipants() {
    const byId = new Map(this.cfg.providers.map((p) => [p.id, p]))
    return this.cfg.participants.filter((p) => p.enabled !== false && byId.has(p.providerId))
  }

  snapshot() {
    return {
      topic: this.topic,
      status: this.status,
      round: this.round,
      total_rounds: this.totalRounds,
      busy: this.busy,
      messages: this.messages,
      participants: this.cfg.participants.map((p) => {
        const prov = this.cfg.providers.find((x) => x.id === p.providerId)
        return {
          ...p,
          providerLabel: prov ? prov.label : p.providerId,
          modelLabel: this.modelLabel(p, prov),
          ready: this.providerReady(p, prov),
        }
      }),
      providers: this.cfg.providers.map((p) => ({ ...publicProvider(p), ready: this.providerReady(null, p) })),
      llmAvailable: Boolean(this.getLlm()),
    }
  }

  modelLabel(p, prov) {
    if (!prov) return '未知接入'
    if (prov.kind === 'dsh') return `DSH · ${p.dshProvider || prov.provider || '默认'}/${p.dshModel || prov.model || '默认'}`
    if (prov.kind === 'cursor') return `Cursor CLI · ${p.cursorModel || prov.model}`
    return p.model || prov.model || '未指定模型'
  }

  providerReady(p, prov) {
    if (!prov) return false
    if (prov.kind === 'dsh') return Boolean(this.getLlm())
    if (prov.kind === 'cursor') return Boolean(expandEnv(prov.cmd))
    return Boolean(prov.apiKey && prov.baseUrl && (p?.model || prov.model))
  }

  getLlm() {
    try {
      return this.ctx.get('llm') || null
    } catch {
      return null
    }
  }

  transcript(limit = MAX_HISTORY) {
    return this.messages.slice(-limit)
  }

  transcriptText(limit = 24) {
    const rows = this.transcript(limit)
    if (!rows.length) return '（还没有人发言。）'
    return rows
      .map((m) => `【${m.name}｜第 ${m.round} 轮】\n${m.content}`)
      .join('\n\n')
  }

  promptFor(p) {
    const role = (p.role || '').trim()
    return [
      '你正在参加一个名为「AI 圆桌」的多参与者研讨，所有参与者（人类与 AI）共享同一份对话记录。',
      role ? `你的角色设定：${role}` : '',
      '',
      `研讨话题：${this.topic}`,
      '',
      '目前为止的对话记录：',
      this.transcriptText(),
      '',
      '现在请你作为『' + p.name + '』发言：',
      '- 直接给出你的判断与论据，不要复述别人已经说过的内容；',
      '- 与记录中其他人的观点冲突时，明确指出你不同意谁、为什么；',
      '- 300-600 字，纯文本或轻量 Markdown（可用 **加粗**、列表），不要输出代码块。',
      '- 话题本身就是议题，不要要求主持人补充信息。',
    ]
      .filter((x) => x !== '')
      .join('\n')
  }

  /* ---- 运行控制 ---- */
  async start({ topic, rounds } = {}) {
    if (this.busy) return { ok: false, message: '已经有一场研讨在进行中' }
    const parts = this.activeParticipants()
    if (!parts.length) return { ok: false, message: '没有启用的参与者：先在「接入与角色」里启用至少一个' }
    const missing = parts.filter((p) => !this.providerReady(p, this.cfg.providers.find((x) => x.id === p.providerId)))
    if (missing.length) return { ok: false, message: `这些参与者的接入还没配好：${missing.map((p) => p.name).join('、')}` }

    if (topic && String(topic).trim()) this.topic = String(topic).trim()
    this.totalRounds = clampInt(rounds ?? this.cfg.rounds, 1, 8, 2)
    this.cfg.topic = this.topic
    this.cfg.rounds = this.totalRounds
    await saveConfig(this.cfg)

    this.messages = []
    this.round = 0
    this.status = 'running'
    this.abort = new AbortController()
    this.busy = true
    await this.saveSession()
    this.broadcast('status', { status: this.status, round: 0 })
    this.runLoop(parts).catch(() => {})
    return { ok: true, participants: parts.map((p) => p.name), rounds: this.totalRounds }
  }

  async runLoop(parts) {
    try {
      for (let round = 1; round <= this.totalRounds; round++) {
        if (this.abort?.signal.aborted) break
        this.round = round
        this.broadcast('status', { status: 'running', round })
        for (const p of parts) {
          if (this.abort?.signal.aborted) break
          await this.turn(p, round)
        }
        await this.saveSession()
      }
      this.status = this.abort?.signal.aborted ? 'stopped' : 'done'
    } catch (err) {
      this.status = 'error'
      this.broadcast('error', { message: String(err?.message || err) })
    } finally {
      this.busy = false
      await this.saveSession()
      this.broadcast('status', { status: this.status, round: this.round })
    }
  }

  stop() {
    this.abort?.abort()
    this.status = 'stopped'
    this.broadcast('status', { status: this.status, round: this.round })
    return { ok: true }
  }

  async reset() {
    this.abort?.abort()
    this.messages = []
    this.round = 0
    this.status = 'idle'
    this.busy = false
    await this.saveSession()
    this.broadcast('status', { status: 'idle', round: 0 })
    this.broadcast('state', this.snapshot())
    return { ok: true }
  }

  /* ---- 单次发言 ---- */
  async turn(p, round) {
    const prov = this.cfg.providers.find((x) => x.id === p.providerId)
    const id = `m${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const modelLabel = this.modelLabel(p, prov)
    this.broadcast('msg_start', { id, speaker: p.id, name: p.name, color: p.color, model: modelLabel, round })
    let content = ''
    let error = null
    try {
      const prompt = this.promptFor(p)
      content = await this.callParticipant(p, prov, prompt, {
        onDelta: (t) => this.broadcast('delta', { id, text: t }),
        onThinking: (t) => this.broadcast('thinking', { id, text: t }),
        onNote: (t) => this.broadcast('note', { id, text: t }),
        signal: this.abort?.signal,
      })
      content = String(content || '').trim()
      if (!content) throw new Error('模型没有返回内容')
    } catch (err) {
      error = String(err?.message || err)
      if (/aborted/i.test(error) || this.abort?.signal.aborted) error = '已停止'
    }
    const msg = {
      id,
      speaker: p.id,
      name: p.name,
      color: p.color,
      model: modelLabel,
      round,
      content: content || '',
      error: error || undefined,
      ts: Date.now() / 1000,
    }
    if (!error) this.messages.push(msg)
    this.lastActivity = Date.now()
    this.broadcast('msg_end', { ...msg, error })
    await this.saveSession()
    return msg
  }

  async callParticipant(p, prov, prompt, hooks) {
    if (!prov) throw new Error(`参与者 ${p.name} 的接入方式不存在`)
    if (prov.kind === 'cursor') return this.callCursor(p, prov, prompt, hooks)
    if (prov.kind === 'dsh') return this.callDsh(p, prov, prompt, hooks)
    return this.callOpenAI(p, prov, prompt, hooks)
  }

  /* --- DSH 已配置的模型 --- */
  async callDsh(p, prov, prompt, hooks) {
    const llm = this.getLlm()
    if (!llm) throw new Error('DSH 的 llm 服务不可用，无法使用「DSH 本机模型」')
    const provider = p.dshProvider || prov.provider
    const model = p.dshModel || prov.model
    if (!provider || !model) {
      throw new Error('DSH 参与者还没选模型：在「接入与角色」里选择 DSH 已配置的 provider / model')
    }
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
        ],
      },
    ]
    let text = ''
    let thinking = ''
    const stream = llm.stream({
      provider,
      model,
      messages,
      maxTokens: clampInt(this.cfg.maxTokens, 200, 8000, 1200),
      signal: hooks.signal,
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta' && chunk.text) {
        text += chunk.text
        hooks.onDelta(chunk.text)
      } else if (chunk.type === 'reasoning-delta' && chunk.text) {
        thinking += chunk.text
        hooks.onThinking(chunk.text)
      }
    }
    return text
  }

  /* --- OpenAI 兼容（Kimi / 豆包 / 自定义） --- */
  async callOpenAI(p, prov, prompt, hooks) {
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
      max_tokens: clampInt(this.cfg.maxTokens, 200, 8000, 1200),
      stream: true,
    }
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: hooks.signal,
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
        const delta = json.choices?.[0]?.delta || {}
        if (delta.reasoning_content) hooks.onThinking(delta.reasoning_content)
        if (delta.content) {
          text += delta.content
          hooks.onDelta(delta.content)
        }
      }
    }
    return text
  }

  /* --- 本机 Cursor CLI --- */
  async callCursor(p, prov, prompt, hooks) {
    const attempts = clampInt(prov.retries ?? 3, 1, 6, 3)
    let lastErr
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await this.cursorOnce(p, prov, prompt, hooks)
      } catch (err) {
        lastErr = err
        const msg = String(err?.message || err)
        const retryable = /ECONNRESET|aborted|socket hang up|ECONNREFUSED|timeout|aborted/i.test(msg)
        if (attempt < attempts && retryable && !this.abort?.signal.aborted) {
          hooks.onNote(`连接中断，${2 * attempt}s 后第 ${attempt + 1} 次重试…`)
          await sleep(2000 * attempt)
          continue
        }
        throw err
      }
    }
    throw lastErr
  }

  cursorOnce(p, prov, prompt, hooks) {
    return new Promise((resolvePromise, reject) => {
      const cmd = expandEnv(prov.cmd || '')
      if (!cmd) return reject(new Error('Cursor CLI 命令未配置'))
      const workspace = expandEnv(prov.workspace || '') || process.cwd()
      const model = p.cursorModel || prov.model
      const args = ['/c', cmd, '-p', '--output-format', 'stream-json', '--stream-partial-output', '--mode', prov.mode || 'ask', '--workspace', workspace, '--trust']
      if (model) args.push('--model', model)
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      const proc = spawn('cmd.exe', args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      let buf = ''
      let text = ''
      let stderr = ''
      const timeout = setTimeout(() => {
        try {
          proc.kill()
        } catch {
          /* ignore */
        }
        reject(new Error('Cursor CLI 超时'))
      }, clampInt(prov.timeoutMs ?? 420000, 30000, 900000, 420000))

      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk) => {
        buf += chunk
        let idx
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (!line.startsWith('{')) continue
          let evt
          try {
            evt = JSON.parse(line)
          } catch {
            continue
          }
          if (evt.type === 'assistant' && Array.isArray(evt.message?.content)) {
            const piece = evt.message.content
              .filter((b) => b && b.type === 'text')
              .map((b) => b.text)
              .join('')
            if (piece) {
              text = piece
              hooks.onDelta(piece)
            }
          } else if (evt.type === 'thinking' && evt.subtype === 'delta' && evt.text) {
            hooks.onThinking(evt.text)
          } else if (evt.type === 'result') {
            if (evt.is_error) reject(new Error(`Cursor CLI 返回错误：${evt.result || evt.subtype}`))
            else {
              text = String(evt.result ?? text)
              clearTimeout(timeout)
              proc.stdin.end()
              resolvePromise(text)
            }
          }
        }
      })
      proc.stderr.setEncoding('utf8')
      proc.stderr.on('data', (d) => {
        stderr += d
      })
      proc.on('error', (err) => {
        clearTimeout(timeout)
        reject(err)
      })
      proc.on('close', (code) => {
        clearTimeout(timeout)
        if (code === 0 && !text) return resolvePromise('')
        if (code !== 0) return reject(new Error(`Cursor CLI 退出码 ${code}${stderr ? '：' + stderr.trim().slice(0, 200) : ''}`))
        resolvePromise(text)
      })
      try {
        proc.stdin.write(prompt)
        proc.stdin.end()
      } catch {
        /* ignore */
      }
    })
  }

  /* ---- 主持人插话 ---- */
  async say(text) {
    const clean = String(text || '').trim()
    if (!clean) return { ok: false, message: '插话内容为空' }
    const msg = {
      id: `h${Date.now()}`,
      speaker: HUMAN,
      name: '主持人',
      color: '#fbbf24',
      model: '',
      round: this.round || 1,
      content: clean,
      ts: Date.now() / 1000,
    }
    this.messages.push(msg)
    this.broadcast('msg_end', msg)
    await this.saveSession()
    return { ok: true, message: msg }
  }

  /* ---- 导出 ---- */
  exportMarkdown() {
    const lines = [`# AI 圆桌 · ${this.topic}`, '', `- 轮次：${this.totalRounds}`, `- 参与者：${this.cfg.participants.map((p) => p.name).join('、')}`, '']
    let round = null
    for (const m of this.messages) {
      if (m.round !== round) {
        round = m.round
        lines.push(`## 第 ${round} 轮`, '')
      }
      lines.push(`### ${m.name}${m.model ? ` · ${m.model}` : ''}`, '', m.content || (m.error ? `> 出错：${m.error}` : ''), '')
    }
    return lines.join('\n')
  }

  /* ---- 接入测试 ---- */
  async testProvider(providerId) {
    const prov = this.cfg.providers.find((x) => x.id === providerId)
    if (!prov) return { ok: false, error: '接入方式不存在' }
    const started = Date.now()
    const fake = this.cfg.participants.find((p) => p.providerId === providerId) || { name: prov.label, providerId }
    try {
      const out = await this.callParticipant(fake, prov, '请只回复两个字：可用', {
        onDelta: () => {},
        onThinking: () => {},
        onNote: () => {},
        signal: undefined,
      })
      return { ok: true, ms: Date.now() - started, sample: String(out).slice(0, 120) }
    } catch (err) {
      return { ok: false, ms: Date.now() - started, error: String(err?.message || err) }
    }
  }

  async saveConfigFrom(body) {
    const cfg = this.cfg
    if (body.topic !== undefined) cfg.topic = String(body.topic)
    if (body.rounds !== undefined) cfg.rounds = clampInt(body.rounds, 1, 8, 2)
    if (body.maxTokens !== undefined) cfg.maxTokens = clampInt(body.maxTokens, 200, 8000, 1200)
    if (Array.isArray(body.providers)) {
      for (const incoming of body.providers) {
        const target = cfg.providers.find((x) => x.id === incoming.id)
        if (!target) continue
        for (const key of ['label', 'enabled', 'baseUrl', 'model', 'provider', 'cmd', 'workspace', 'mode', 'retries', 'timeoutMs']) {
          if (incoming[key] !== undefined) target[key] = incoming[key]
        }
        if (incoming.apiKey !== undefined && incoming.apiKey !== '' && !String(incoming.apiKey).includes('••••')) {
          target.apiKey = String(incoming.apiKey)
        }
        if (incoming.clearApiKey) target.apiKey = ''
      }
    }
    if (Array.isArray(body.participants)) {
      cfg.participants = body.participants.map((p, i) => ({
        id: String(p.id || `p${i + 1}`),
        name: String(p.name || `参与者 ${i + 1}`),
        providerId: String(p.providerId || ''),
        model: p.model || '',
        color: p.color || '#7c8cff',
        enabled: p.enabled !== false,
        role: String(p.role || ''),
      }))
    }
    this.cfg = cfg
    this.topic = cfg.topic
    await saveConfig(cfg)
    this.broadcast('state', this.snapshot())
    return { ok: true }
  }

  async dshModels() {
    const llm = this.getLlm()
    if (!llm) return { ok: false, error: 'llm 服务不可用', providers: [], models: {} }
    let providers = []
    let models = {}
    let current = null
    try {
      providers = (llm.listProviders() || []).map((p) => ({ id: p.id, name: p.name || p.id }))
      for (const p of providers) {
        try {
          const list = await llm.listModels(p.id)
          models[p.id] = (list || []).map((m) => ({ id: m.id, name: m.name || m.id }))
        } catch {
          models[p.id] = []
        }
      }
    } catch (err) {
      return { ok: false, error: String(err?.message || err), providers, models }
    }
    try {
      const sel = this.ctx.get('agentDefaultModel')?.currentSelection?.()
      if (sel) current = { provider: sel.provider, model: sel.model }
    } catch {
      /* ignore */
    }
    return { ok: true, providers, models, current }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/* --------------------------------------------------------------- http 层 */

function json(res, code, data) {
  const body = JSON.stringify(data)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolvePromise, reject) => {
    let data = ''
    req.on('data', (c) => {
      data += c
      if (data.length > 2_000_000) reject(new Error('body too large'))
    })
    req.on('end', () => {
      if (!data) return resolvePromise({})
      try {
        resolvePromise(JSON.parse(data))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

async function serveStatic(res, filePath) {
  try {
    const data = await fs.readFile(filePath)
    res.writeHead(200, {
      'Content-Type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    })
    res.end(data)
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('not found')
  }
}

function createHandler(engine) {
  return async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const raw = url.pathname
    const path = raw.replace(/\/+$/, '') || '/'
    try {
      if (req.method === 'GET') {
        if (raw === ROUTE) {
          res.writeHead(302, { Location: `${ROUTE}/` })
          return res.end()
        }
        if (path === ROUTE) return serveStatic(res, join(WEB_DIR, 'index.html'))
        if (path.startsWith(`${ROUTE}/web/`)) {
          const rel = normalize(path.slice(`${ROUTE}/web/`.length)).replace(/^([/\\])+/, '')
          if (rel.includes('..')) return json(res, 400, { ok: false })
          return serveStatic(res, join(WEB_DIR, rel))
        }
        if (path === `${ROUTE}/api/state`) return json(res, 200, engine.snapshot())
        if (path === `${ROUTE}/api/export`) return json(res, 200, { markdown: engine.exportMarkdown() })
        if (path === `${ROUTE}/api/llm/models`) return json(res, 200, await engine.dshModels())
        if (path === `${ROUTE}/api/events`) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          })
          res.write('retry: 3000\n\n')
          engine.subscribe(res, engine.snapshot())
          return
        }
      }
      if (req.method === 'POST') {
        const body = await readBody(req)
        if (path === `${ROUTE}/api/start`) return json(res, 200, await engine.start(body))
        if (path === `${ROUTE}/api/stop`) return json(res, 200, engine.stop())
        if (path === `${ROUTE}/api/reset`) return json(res, 200, await engine.reset())
        if (path === `${ROUTE}/api/say`) return json(res, 200, await engine.say(body.text))
        if (path === `${ROUTE}/api/config`) return json(res, 200, await engine.saveConfigFrom(body))
        if (path === `${ROUTE}/api/provider/test`) return json(res, 200, await engine.testProvider(body.providerId))
      }
      return json(res, 404, { ok: false, message: 'not found' })
    } catch (err) {
      return json(res, 500, { ok: false, message: String(err?.message || err) })
    }
  }
}

/* ---------------------------------------------------------------- 工具集 */

function registerTools(ctx, engine) {
  const disposers = []
  disposers.push(
    ctx.tools.register({
      name: 'roundtable_start',
      description:
        '启动本机「AI 圆桌」研讨：所有启用的参与者（DSH 本机模型 / Kimi / 豆包 / Cursor 等）针对话题多轮交替发言，共享同一份上下文，结果在 AI 圆桌面板里实时可见。',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: '研讨话题' },
          rounds: { type: 'integer', description: '轮数，1-8，默认 2' },
        },
        required: ['topic'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args) {
        const r = await engine.start({ topic: args.topic, rounds: args.rounds })
        if (!r.ok) return `启动失败：${r.message}`
        return `已开始：${r.participants.join('、')}，共 ${r.rounds} 轮。用 roundtable_status 查看进度。`
      },
    }),
  )
  disposers.push(
    ctx.tools.register({
      name: 'roundtable_status',
      description: '读取 AI 圆桌当前的共享上下文与状态（不会触发新的发言）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute() {
        const s = engine.snapshot()
        const head = `话题：${s.topic}\n状态：${s.status}，第 ${s.round}/${s.total_rounds} 轮`
        if (!s.messages.length) return `${head}\n\n（还没有发言）`
        return (
          head +
          '\n\n' +
          s.messages
            .map((m) => `【${m.name}｜第 ${m.round} 轮${m.error ? '·出错' : ''}】\n${m.error ? `> ${m.error}` : m.content}`)
            .join('\n\n')
        )
      },
    }),
  )
  disposers.push(
    ctx.tools.register({
      name: 'roundtable_say',
      description: '以主持人身份往 AI 圆桌里插一句话，它会进入共享上下文，下一轮所有参与者都能看到。',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: '主持人的话' } },
        required: ['text'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args) {
        const r = await engine.say(args.text)
        return r.ok ? '已插入共享上下文。' : `插话失败：${r.message}`
      },
    }),
  )
  disposers.push(
    ctx.tools.register({
      name: 'roundtable_stop',
      description: '停止正在进行的 AI 圆桌研讨。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute() {
        engine.stop()
        return '已停止。'
      },
    }),
  )
  return () => {
    for (const d of disposers) {
      try {
        d()
      } catch {
        /* ignore */
      }
    }
  }
}

/* ------------------------------------------------------------------ apply */

const shared = { engine: null, route: null }

export function setup(ctx) {
  return ctx.effect(() => {
    let engine = shared.engine
    if (!engine) {
      engine = new Engine(ctx)
      shared.engine = engine
      engine.init().catch((err) => console.error('[ai-roundtable] 初始化失败:', err))
    }

    if (!shared.route) {
      try {
        const dispose = ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler: createHandler(engine) })
        shared.route = dispose
      } catch (err) {
        console.warn('[ai-roundtable] 路由已存在，复用：', String(err?.message || err))
      }
    }

    const disposeTools = registerTools(ctx, shared.engine)

    return () => {
      try {
        disposeTools()
      } catch {
        /* ignore */
      }
      if (shared.route) {
        try {
          shared.route()
        } catch {
          /* ignore */
        }
        shared.route = null
      }
      shared.engine?.stop?.()
      shared.engine = null
    }
  })
}

export { Engine }
export const Config = undefined
