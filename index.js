/**
 * @local/dsh-ai-roundtable — Host half.
 *
 * 把「AI 圆桌」做成 DSH 插件：Kimi（官方 Coding API）与 Cursor（本机 Cursor CLI）
 * 在同一份共享上下文里轮流发言，通过 DSH 自身的 HTTP 载体在同源下提供页面与 SSE。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'ai-roundtable'
export const inject = ['webServer', 'tools']

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const ROUTE = '/ai-roundtable'
const WEB_DIR = path.join(ROOT, 'web')
const STATE_DIR = path.join(os.homedir(), '.dsh', 'ai-roundtable')
const CONFIG_FILE = path.join(ROOT, 'config.json')
const SESSION_FILE = path.join(STATE_DIR, 'session.json')

const DEFAULTS = {
  order: ['kimi', 'cursor'],
  rounds: 2,
  topic: '多 AI 圆桌：这个平台最适合用来做什么？最不该被用在什么场景？',
  roles: {
    kimi: '理性、结构化的分析者：先给判断，再给三条论据，最后给边界条件与风险。',
    cursor:
      '工程落地视角的审查者：从实现可行性、成本、可验证性出发，直接指出方案里的漏洞，并给出更省事的替代路径。',
  },
  kimi: {
    baseUrl: 'https://agent-gw.kimi.com/coding/v1',
    apiKey: '',
    model: 'k3d1-agent',
    modelLabel: 'Kimi K3.1 Pro',
    maxTokens: 2500,
  },
  cursor: {
    enabled: true,
    cmd: path.join(process.env.LOCALAPPDATA || '', 'cursor-agent', 'agent.cmd'),
    workspace: process.cwd(),
    model: 'grok-4.7',
    mode: 'ask',
    timeoutMs: 420000,
    retries: 3,
  },
}

const SPEAKERS = {
  kimi: { label: 'Kimi', short: 'K' },
  cursor: { label: 'Cursor', short: 'C' },
  human: { label: '主持人', short: '主' },
}

const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)

function loadConfig() {
  let raw = {}
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
  } catch {
    raw = {}
  }
  const cfg = {
    ...DEFAULTS,
    ...raw,
    kimi: { ...DEFAULTS.kimi, ...(raw.kimi || {}) },
    cursor: { ...DEFAULTS.cursor, ...(raw.cursor || {}) },
    roles: { ...DEFAULTS.roles, ...(raw.roles || {}) },
    order: Array.isArray(raw.order) && raw.order.length ? raw.order : DEFAULTS.order,
  }
  if (process.env.AI_ROUNDTABLE_KIMI_KEY) cfg.kimi.apiKey = process.env.AI_ROUNDTABLE_KIMI_KEY
  if (process.env.AI_ROUNDTABLE_KIMI_MODEL) cfg.kimi.model = process.env.AI_ROUNDTABLE_KIMI_MODEL
  if (process.env.AI_ROUNDTABLE_CURSOR_CMD) cfg.cursor.cmd = process.env.AI_ROUNDTABLE_CURSOR_CMD
  if (process.env.AI_ROUNDTABLE_CURSOR_WORKSPACE) cfg.cursor.workspace = process.env.AI_ROUNDTABLE_CURSOR_WORKSPACE
  if (process.env.AI_ROUNDTABLE_CURSOR_MODEL) cfg.cursor.model = process.env.AI_ROUNDTABLE_CURSOR_MODEL
  if (!cfg.cursor.workspace) cfg.cursor.workspace = process.cwd()
  return cfg
}

// ---------------------------------------------------------------- engine

class Engine {
  constructor(config) {
    this.config = config
    this.listeners = new Set()
    this.totalInput = 0
    this.totalOutput = 0
    this.status = 'idle'
    this.round = 0
    this.running = false
    this.topic = config.topic
    this.rounds = config.rounds
    this.order = [...config.order]
    this.roles = { ...config.roles }
    this.cursorEnabled = !!config.cursor.enabled
    this.messages = []
    this.currentChild = null
    this.cursorCache = { at: 0, value: null }
    this.loadSession()
  }

  // --- persistence
  loadSession() {
    try {
      const data = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'))
      this.messages = Array.isArray(data.messages) ? data.messages : []
      if (data.topic) this.topic = data.topic
      if (data.roles) this.roles = { ...this.roles, ...data.roles }
      if (typeof data.rounds === 'number') this.rounds = data.rounds
      if (Array.isArray(data.order) && data.order.length) this.order = data.order
      this.status = data.status === 'running' ? 'stopped' : data.status || 'idle'
    } catch {
      /* no session yet */
    }
  }

  saveSession() {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true })
      fs.writeFileSync(
        SESSION_FILE,
        JSON.stringify(
          {
            topic: this.topic,
            rounds: this.rounds,
            order: this.order,
            roles: this.roles,
            status: this.status,
            round: this.round,
            messages: this.messages,
            updatedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        'utf8',
      )
    } catch {
      /* best effort */
    }
  }

  // --- events
  subscribe(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  emit(event, payload) {
    const line = `event: ${event}\ndata: ${JSON.stringify(payload ?? {})}\n\n`
    for (const fn of this.listeners) {
      try {
        fn(line)
      } catch {
        /* listener gone */
      }
    }
  }

  snapshot() {
    return {
      topic: this.topic,
      rounds: this.rounds,
      order: this.order,
      roles: this.roles,
      status: this.status,
      round: this.round,
      running: this.running,
      cursor_enabled: this.cursorEnabled,
      messages: this.messages,
      usage: { input: this.totalInput, output: this.totalOutput },
      providers: {
        kimi: {
          label: this.config.kimi.modelLabel,
          model: this.config.kimi.model,
          ready: !!this.config.kimi.apiKey,
        },
        cursor: { label: 'Cursor CLI', model: this.config.cursor.model, ready: true },
      },
    }
  }

  // --- control
  start(params = {}) {
    if (this.running) return { ok: false, error: '正在研讨中' }
    if (params.topic) this.topic = String(params.topic).trim()
    if (!this.topic) return { ok: false, error: '请先写一个话题' }
    if (params.rounds != null) {
      const n = Number(params.rounds)
      if (Number.isFinite(n)) this.rounds = Math.max(1, Math.min(8, Math.round(n)))
    }
    if (Array.isArray(params.order) && params.order.length) {
      this.order = params.order.filter((s) => SPEAKERS[s] && s !== 'human')
    }
    if (params.roles && typeof params.roles === 'object') {
      this.roles = { ...this.roles, ...params.roles }
    }
    if (params.cursor_enabled != null) this.cursorEnabled = !!params.cursor_enabled
    if (!this.activeOrder().length) return { ok: false, error: '至少启用一位参与者' }
    if (!this.config.kimi.apiKey)
      return { ok: false, error: '缺少 Kimi API Key：在 config.json 填写 kimi.apiKey，或设置环境变量 AI_ROUNDTABLE_KIMI_KEY' }

    this.messages = []
    this.round = 0
    this.running = true
    this.status = 'running'
    this.totalInput = 0
    this.totalOutput = 0
    this.saveSession()
    this.emit('state', this.snapshot())
    this.runLoop().catch((err) => {
      this.running = false
      this.status = 'error'
      this.emit('error', { message: String(err && err.message ? err.message : err) })
      this.emit('state', this.snapshot())
    })
    return { ok: true }
  }

  stop() {
    if (!this.running) return { ok: false, error: '当前没有在研讨' }
    this.running = false
    this.status = 'stopped'
    try {
      if (this.currentChild) this.currentChild.kill()
    } catch {
      /* ignore */
    }
    this.saveSession()
    this.emit('state', this.snapshot())
    return { ok: true }
  }

  reset() {
    this.running = false
    this.status = 'idle'
    this.round = 0
    this.messages = []
    this.totalInput = 0
    this.totalOutput = 0
    this.saveSession()
    this.emit('state', this.snapshot())
    return { ok: true }
  }

  say(text) {
    const body = String(text || '').trim()
    if (!body) return { ok: false, error: '内容为空' }
    const msg = {
      id: uid(),
      speaker: 'human',
      round: this.round + 1,
      model: '主持人',
      content: body,
      ts: Date.now(),
    }
    this.messages.push(msg)
    this.saveSession()
    this.emit('msg_end', { ...msg, error: false })
    this.emit('state', this.snapshot())
    return { ok: true, message: msg }
  }

  activeOrder() {
    return this.order.filter((s) => (s === 'cursor' ? this.cursorEnabled : true))
  }

  // --- prompts
  transcript() {
    if (!this.messages.length) return '（还没有发言）'
    const lines = [`话题：${this.topic}`, '']
    for (const m of this.messages) {
      const who = SPEAKERS[m.speaker] ? SPEAKERS[m.speaker].label : m.speaker
      lines.push(`【${who}｜第 ${m.round} 轮】`, m.content.trim(), '')
    }
    return lines.join('\n')
  }

  kimiMessages(speaker) {
    const role = this.roles.kimi || DEFAULTS.roles.kimi
    const sys = [
      `你是「AI 圆桌」的参与者 ${SPEAKERS.kimi.label}，角色设定：${role}`,
      '规则：会议主持人主导流程，你只代表自己发言，不要替别人说话，不要输出“以下是…”之类的转述。',
      '第二轮起必须先回应或反驳其他参与者此前的具体观点（点名到观点，不要泛泛而谈），再补充自己的判断。',
      '直接给结论与理由，不用客套，不要重复已经说过的内容。控制在 400 字以内，用中文。',
    ].join('\n')
    const others = this.messages.filter((m) => m.speaker !== 'kimi')
    const user = [
      `你是 ${SPEAKERS.kimi.label}。当前共享上下文如下：`,
      '',
      this.transcript(),
      others.length
        ? `请作为 ${SPEAKERS.kimi.label} 发言：先回应上面的具体观点（尤其是与你不同的），再给出你的判断与理由。`
        : `请作为 ${SPEAKERS.kimi.label} 发言：上面的话题本身就是本次议题，请直接给出判断与理由，不要要求主持人补充信息。`,
    ].join('\n')
    return [
      { role: 'system', content: sys },
      { role: 'user', content: user },
    ]
  }

  cursorPrompt() {
    const role = this.roles.cursor || DEFAULTS.roles.cursor
    return [
      `你在参加一场多 AI 圆桌研讨，你是参与者「Cursor」，角色设定：${role}`,
      '规则：只讨论，不要修改任何文件，不要运行命令，不要读取或写入工作区。',
      '第二轮起必须先回应或反驳其他参与者此前的具体观点（点名到观点），再补充你的判断。',
      '直接给结论与理由，不要客套，不重复已说过的内容。控制在 400 字以内，用中文。',
      '上方话题即本次议题，即使共享上下文还没有其他人的发言，也要直接给出你的判断，不要要求主持人补充信息。',
      '',
      '当前共享上下文：',
      this.transcript(),
      '',
      '现在请你作为 Cursor 发言。',
    ].join('\n')
  }

  // --- runs
  async runLoop() {
    const order = this.activeOrder()
    for (let round = 1; round <= this.rounds; round++) {
      this.round = round
      this.emit('round', { round, total: this.rounds })
      for (const speaker of order) {
        if (!this.running) throw new Error('研讨已停止')
        const msg = {
          id: uid(),
          speaker,
          round,
          model: speaker === 'kimi' ? this.config.kimi.modelLabel : `Cursor · ${this.config.cursor.model}`,
          content: '',
          ts: Date.now(),
        }
        this.emit('msg_start', { id: msg.id, speaker, round, model: msg.model })
        try {
          if (speaker === 'kimi') await this.turnKimi(msg)
          else await this.turnCursor(msg)
          msg.ts = Date.now()
          this.messages.push({ ...msg })
          this.saveSession()
          this.emit('msg_end', { ...msg, error: false })
        } catch (err) {
          const message = String(err && err.message ? err.message : err)
          this.status = 'error'
          this.emit('msg_end', { ...msg, error: true, errorText: message })
          this.emit('error', { speaker, message })
          if (!this.running) throw err
        }
        this.emit('state', this.snapshot())
      }
    }
    this.running = false
    if (this.status !== 'error') this.status = 'done'
    this.saveSession()
    this.emit('state', this.snapshot())
  }

  async turnKimi(msg) {
    const cfg = this.config.kimi
    const base = String(cfg.baseUrl || '').replace(/\/+$/, '')
    const body = {
      model: cfg.model,
      messages: this.kimiMessages(),
      stream: true,
      max_tokens: cfg.maxTokens,
    }
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(body),
    })
    if (!res.ok || !res.body) {
      throw new Error(`Kimi API ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`)
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let full = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue
        let payload
        try {
          payload = JSON.parse(data)
        } catch {
          continue
        }
        const choice = payload.choices && payload.choices[0]
        const delta = choice && (choice.delta || choice.message)
        if (!delta) continue
        if (delta.reasoning_content) this.emit('thinking', { id: msg.id, text: delta.reasoning_content })
        if (delta.content) {
          full += delta.content
          this.emit('delta', { id: msg.id, text: delta.content })
        }
        if (payload.usage && payload.usage.total_tokens) {
          this.totalInput += payload.usage.prompt_tokens || 0
          this.totalOutput += payload.usage.completion_tokens || 0
        }
      }
    }
    msg.content = full.trim()
    if (!msg.content) throw new Error('Kimi 没有返回内容')
  }

  async turnCursor(msg) {
    const cfg = this.config.cursor
    const retries = Math.max(1, Number(cfg.retries) || 1)
    let lastError = null
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        msg.content = await this.cursorOnce(msg, attempt)
        return
      } catch (err) {
        lastError = err
        if (!this.running) throw err
        const message = String(err && err.message ? err.message : err)
        if (!/ECONNRESET|aborted|socket hang up|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network|fetch failed/i.test(message)) break
        if (attempt < retries) {
          const waitMs = 2000 * attempt
          this.emit('cursor_progress', {
            id: msg.id,
            text: `Cursor 连接中断，${Math.round(waitMs / 1000)} 秒后第 ${attempt + 1} 次重试…`,
          })
          await new Promise((r) => setTimeout(r, waitMs))
        }
      }
    }
    throw new Error(`Cursor 调用失败：${lastError && lastError.message ? lastError.message : lastError}`)
  }

  cursorOnce(msg, attempt) {
    const cfg = this.config.cursor
    return new Promise((resolve, reject) => {
      if (!fs.existsSync(cfg.cmd)) {
        reject(new Error(`找不到 Cursor CLI：${cfg.cmd}（可用 irm 'https://cursor.com/install?win32=true' | iex 安装）`))
        return
      }
      const args = [
        '/c',
        cfg.cmd,
        '-p',
        '--output-format',
        'stream-json',
        '--stream-partial-output',
        '--mode',
        cfg.mode || 'ask',
        '--workspace',
        cfg.workspace || process.cwd(),
        '--trust',
        '--model',
        cfg.model,
      ]
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      delete env.ELECTRON_NO_ATTACH_CONSOLE
      const child = spawn('cmd.exe', args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        cwd: cfg.workspace || process.cwd(),
      })
      this.currentChild = child
      let buffer = ''
      let content = ''
      let errTail = ''
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.currentChild = null
        fn(value)
      }
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
        finish(reject, new Error('Cursor 超时'))
      }, Number(cfg.timeoutMs) || 420000)

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        buffer += chunk
        let idx
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (!line) continue
          let evt
          try {
            evt = JSON.parse(line)
          } catch {
            continue
          }
          if (evt.type === 'assistant' && evt.message && Array.isArray(evt.message.content)) {
            const text = evt.message.content
              .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
              .map((b) => b.text)
              .join('')
            if (text) {
              content += text
              this.emit('delta', { id: msg.id, text })
            }
          } else if (evt.type === 'thinking' && evt.subtype === 'delta' && evt.text) {
            this.emit('thinking', { id: msg.id, text: evt.text })
          } else if (evt.type === 'system' && evt.subtype === 'init' && evt.model) {
            this.emit('cursor_progress', { id: msg.id, text: `Cursor 已连接（${evt.model}）` })
          } else if (evt.type === 'result') {
            if (typeof evt.result === 'string' && evt.result.trim()) content = evt.result
            if (evt.usage) {
              this.totalInput += evt.usage.inputTokens || 0
              this.totalOutput += evt.usage.outputTokens || 0
            }
          }
        }
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        errTail = (errTail + chunk).slice(-4000)
      })
      child.on('error', (err) => finish(reject, err))
      child.on('close', (code) => {
        const text = content.trim()
        if (text) finish(resolve, text)
        else finish(reject, new Error(errTail.trim() || `Cursor 退出码 ${code}，没有返回内容`))
      })
      try {
        child.stdin.write(this.cursorPrompt())
        child.stdin.end()
      } catch {
        /* stdin closed early */
      }
    })
  }

  async cursorStatus() {
    const now = Date.now()
    if (this.cursorCache.value && now - this.cursorCache.at < 25000) return this.cursorCache.value
    const cfg = this.config.cursor
    const value = await new Promise((resolve) => {
      if (!fs.existsSync(cfg.cmd)) {
        resolve({ ok: false, logged_in: false, detail: `未安装：${cfg.cmd}` })
        return
      }
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      const child = spawn('cmd.exe', ['/c', cfg.cmd, 'status'], { windowsHide: true, env })
      let out = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (c) => (out += c))
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (c) => (out += c))
      child.on('close', () => {
        const text = out.trim()
        resolve({ ok: /logged in as/i.test(text), logged_in: /logged in as/i.test(text), detail: text || '无输出' })
      })
      child.on('error', (err) => resolve({ ok: false, logged_in: false, detail: String(err.message) }))
    })
    this.cursorCache = { at: now, value }
    return value
  }

  exportMarkdown() {
    const lines = [`# AI 圆桌研讨纪要`, '', `- 话题：${this.topic}`, `- 轮数：${this.rounds}`, `- 参与：${this.activeOrder().map((s) => SPEAKERS[s].label).join('、')}`, '']
    for (const m of this.messages) {
      const who = SPEAKERS[m.speaker] ? SPEAKERS[m.speaker].label : m.speaker
      lines.push(`## ${who}（第 ${m.round} 轮）`, '', m.content.trim(), '')
    }
    return lines.join('\n')
  }
}

// ---------------------------------------------------------------- http

function sendJson(res, code, value) {
  const body = JSON.stringify(value)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (c) => {
      data += c
      if (data.length > 1_000_000) {
        reject(new Error('请求体过大'))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (!data) return resolve({})
      try {
        resolve(JSON.parse(data))
      } catch {
        resolve({})
      }
    })
    req.on('error', reject)
  })
}

function createHandler(engine) {
  return async function handler(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const p = url.pathname
    if (p === ROUTE) {
      res.writeHead(302, { Location: `${ROUTE}/` })
      res.end()
      return
    }
    if (p === `${ROUTE}/` || p === `${ROUTE}/index.html`) {
      let html = ''
      try {
        html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8')
      } catch {
        sendJson(res, 500, { ok: false, error: 'web/index.html 缺失' })
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(html)
      return
    }
    if (p === `${ROUTE}/api/events`) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      res.write('retry: 2000\n\n')
      res.write(`event: state\ndata: ${JSON.stringify(engine.snapshot())}\n\n`)
      const unsubscribe = engine.subscribe((line) => res.write(line))
      const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000)
      const cleanup = () => {
        clearInterval(heartbeat)
        unsubscribe()
      }
      req.on('close', cleanup)
      req.on('error', cleanup)
      return
    }
    if (p === `${ROUTE}/api/state`) {
      sendJson(res, 200, engine.snapshot())
      return
    }
    if (p === `${ROUTE}/api/export`) {
      sendJson(res, 200, { ok: true, markdown: engine.exportMarkdown() })
      return
    }
    if (p === `${ROUTE}/api/cursor/status`) {
      sendJson(res, 200, await engine.cursorStatus())
      return
    }
    if (p.startsWith(`${ROUTE}/api/`)) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '需要 POST' })
        return
      }
      const body = await readBody(req)
      const action = p.slice(`${ROUTE}/api/`.length)
      try {
        if (action === 'start') return sendJson(res, 200, engine.start(body))
        if (action === 'stop') return sendJson(res, 200, engine.stop())
        if (action === 'reset') return sendJson(res, 200, engine.reset())
        if (action === 'say') return sendJson(res, 200, engine.say(body.text))
        if (action === 'cursor/check') return sendJson(res, 200, await engine.cursorStatus())
        sendJson(res, 404, { ok: false, error: `未知接口 ${action}` })
      } catch (err) {
        sendJson(res, 200, { ok: false, error: String(err && err.message ? err.message : err) })
      }
      return
    }
    sendJson(res, 404, { ok: false, error: 'not found' })
  }
}

// ---------------------------------------------------------------- tools

function textBlocks(text) {
  return [{ type: 'text', text }]
}

function statusText(snap) {
  if (!snap.messages.length) return '圆桌当前没有记录。'
  const lines = [`话题：${snap.topic}`, `状态：${snap.status}，第 ${snap.round}/${snap.rounds} 轮`]
  for (const m of snap.messages) {
    const who = SPEAKERS[m.speaker] ? SPEAKERS[m.speaker].label : m.speaker
    lines.push('', `【${who}｜第 ${m.round} 轮】`, m.content.trim())
  }
  return lines.join('\n')
}

function registerTools(ctx, engine) {
  const disposers = []

  disposers.push(
    ctx.tools.register({
      name: 'roundtable_start',
      description:
        '启动本机「AI 圆桌」研讨：Kimi 与 Cursor 会针对话题多轮交替发言，结果在 DSH 的 AI 圆桌面板里实时可见。',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: '研讨话题' },
          rounds: { type: 'integer', description: '轮数，1-8，默认 2' },
          order: {
            type: 'array',
            items: { type: 'string', enum: ['kimi', 'cursor'] },
            description: '发言顺序，默认 kimi → cursor',
          },
        },
        required: ['topic'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, message: { type: 'string' } } },
        render: (_args, value) => textBlocks(String(value && value.message ? value.message : '')),
      },
      async execute(args) {
        const result = engine.start(args || {})
        if (!result.ok) throw new Error(result.error)
        return { ok: true, message: `圆桌已开始：${engine.topic}（${engine.rounds} 轮，${engine.activeOrder().join(' → ')}）` }
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'roundtable_status',
      description: '读取 AI 圆桌当前的共享上下文与状态（不会触发新的发言）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', properties: { text: { type: 'string' } } },
        render: (_args, value) => textBlocks(String(value && value.text ? value.text : '')),
      },
      async execute() {
        const snap = engine.snapshot()
        return { text: statusText(snap) }
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'roundtable_say',
      description: '以主持人身份往 AI 圆桌里插一句话，它会进入共享上下文，下一轮两位参与者都能看到。',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: '主持人的话' } },
        required: ['text'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, message: { type: 'string' } } },
        render: (_args, value) => textBlocks(String(value && value.message ? value.message : '')),
      },
      async execute(args) {
        const result = engine.say(args && args.text)
        if (!result.ok) throw new Error(result.error)
        return { ok: true, message: '已加入共享上下文。' }
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'roundtable_stop',
      description: '停止正在进行的 AI 圆桌研讨。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, message: { type: 'string' } } },
        render: (_args, value) => textBlocks(String(value && value.message ? value.message : '')),
      },
      async execute() {
        const result = engine.stop()
        return { ok: !!result.ok, message: result.ok ? '已停止。' : result.error || '当前没有在研讨' }
      },
    }),
  )

  return () => disposers.forEach((dispose) => dispose())
}

// ---------------------------------------------------------------- plugin

/** 进程级共享状态：同一进程里重复激活（HMR、开关插件）复用同一引擎与同一条路由。 */
const shared = { engine: null, route: null }

export function apply(ctx, pluginConfig = {}) {
  const config = { ...loadConfig(), ...(pluginConfig || {}) }
  if (!shared.engine) shared.engine = new Engine(config)
  const engine = shared.engine

  ctx.effect(() => {
    if (shared.route) return () => {}
    try {
      const dispose = ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE,
        handler: createHandler(engine),
      })
      shared.route = dispose
      return () => {
        shared.route = null
        if (typeof dispose === 'function') dispose()
      }
    } catch (err) {
      // 已有同名路由（例如上一次激活留下的）时不要拖垮整个插件。
      console.warn(`[ai-roundtable] route ${ROUTE} 注册失败：${err && err.message ? err.message : err}`)
      return () => {}
    }
  })

  ctx.effect(() => registerTools(ctx, engine))
}
