/**
 * AI 圆桌 · DSH 插件（host 侧）
 *
 * 一个进程内的「多参与者研讨」引擎：
 *   - 参与者接入（provider）由 lib/provider-<kind>.js 适配器实现，自动发现注册；
 *     内置 dsh（DSH 已配置模型）、openai（OpenAI 兼容接口，含 Kimi / 豆包预设）、
 *     cursor（本机 Cursor CLI）。新增接入方只需新增一个 provider 文件。
 *   - 所有参与者共享同一份对话记录，按 participants 顺序逐轮发言。
 *   - 会话与配置存在 ~/.dsh/ai-roundtable/（不进 DSH 进程目录，升级不丢）。
 *
 * 对外暴露三个入口：同源页面 /ai-roundtable/、SSE 事件流、4 个 agent 工具。
 */
import { promises as fs } from 'node:fs'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadOrCreateIdentity, signCard, verifyCard, loadKnownNodes, saveKnownNodes, tofuCheck } from './node-identity.js'
import { startTunnelClient } from './tunnel-client.js'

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

/* ------------------------------------------------------- 安全与 IO 辅助 */

const TOKEN_FILE = join(STATE_DIR, 'auth-token.txt')

/**
 * 本地 API 访问令牌：首次启动生成，存于状态目录（不进仓库、不进快照、不打日志）。
 * /api/* 一律要求携带（X-Roundtable-Token 头或 ?token= 查询参数，后者供 EventSource 使用）。
 */
let cachedToken = null
async function loadOrCreateToken() {
  if (cachedToken) return cachedToken
  await ensureStateDir()
  try {
    const t = (await fs.readFile(TOKEN_FILE, 'utf8')).trim()
    if (t.length >= 16) return (cachedToken = t)
  } catch {
    /* 首次运行，下面生成 */
  }
  cachedToken = randomBytes(24).toString('base64url')
  try {
    await fs.writeFile(TOKEN_FILE, cachedToken, { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* 写盘失败时本次进程内仍可用 */
  }
  return cachedToken
}

function tokenMatches(provided, expected) {
  if (!provided || !expected) return false
  const a = Buffer.from(String(provided))
  const b = Buffer.from(String(expected))
  return a.length === b.length && timingSafeEqual(a, b)
}

/** CSRF 纵深防御：带 Origin 头的请求必须与 Host 同源（拒绝跨站表单 / DNS 重绑定）。 */
function requestOriginOk(req) {
  const origin = req.headers?.origin
  if (!origin) return true // curl、进程内调用不带 Origin
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

/** 原子写 JSON：先写临时文件再 rename，进程崩溃不会留下截断的 config / session。 */
async function writeJsonAtomic(file, value) {
  await ensureStateDir()
  // 临时文件名带随机后缀：并行发言时多个 saveSession 可能并发触发，避免互相踩踏
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
  await fs.rename(tmp, file)
}

/* ------------------------------------------------------- 工件层（RFC-001 阶段 4） */

const ARTIFACT_DIR = join(STATE_DIR, 'artifacts')
const WORKSPACE_DIR = join(ARTIFACT_DIR, 'workspace') // git 工作区：员工产出的代码/文档
const BOARD_FILE = join(ARTIFACT_DIR, 'board.json') // 任务看板

const execFileP = promisify(execFile)

/** 工件路径白名单：相对路径、无 ..、不进 .git、字符受限（防越界写）。 */
function sanitizeArtifactPath(p) {
  const norm = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!norm || norm.length > 200) return null
  if (norm.includes('..') || norm === '.git' || norm.startsWith('.git/')) return null
  if (!/^[\w\-./\u3400-\u9fff]+$/.test(norm)) return null
  return norm
}

let gitReady = null
/** 尝试用 git 留痕（commit author = 员工）；git 不可用或无变更时退化为纯文件存储。 */
async function gitCommitAll(message) {
  try {
    if (gitReady === null) {
      await execFileP('git', ['init'], { cwd: WORKSPACE_DIR, timeout: 15000 })
      await execFileP('git', ['config', 'user.email', 'roundtable@local'], { cwd: WORKSPACE_DIR })
      await execFileP('git', ['config', 'user.name', 'AI Roundtable'], { cwd: WORKSPACE_DIR })
      gitReady = true
    }
    await execFileP('git', ['add', '-A'], { cwd: WORKSPACE_DIR, timeout: 15000 })
    await execFileP('git', ['commit', '-m', message], { cwd: WORKSPACE_DIR, timeout: 15000 })
    return true
  } catch {
    return false
  }
}

/** 支持的工作流：council（共识）/ roundtable（自由讨论）/ devteam（项目制开发） */
function normalizeWorkflow(w) {
  return w === 'roundtable' || w === 'devteam' ? w : 'council'
}

/** 把外部 abort 信号与超时合并成一个信号；clear() 释放定时器与监听。 */
function combinedSignal(outer, timeoutMs, timeoutMessage) {
  const ctrl = new AbortController()
  const onAbort = () => ctrl.abort(new Error('已停止'))
  if (outer) {
    if (outer.aborted) onAbort()
    else outer.addEventListener('abort', onAbort, { once: true })
  }
  const ms = clampInt(timeoutMs, 0, 3600000, 0)
  const timer = ms > 0 ? setTimeout(() => ctrl.abort(new Error(timeoutMessage || `调用超时（${Math.round(ms / 1000)}s）`)), ms) : null
  return {
    signal: ctrl.signal,
    clear() {
      if (timer) clearTimeout(timer)
      if (outer) outer.removeEventListener('abort', onAbort)
    },
  }
}

/**
 * Cursor CLI 路径白名单校验：命令经 cmd.exe /c 执行，配置里的 cmd 若含 shell
 * 元字符可注入任意命令；这里要求路径存在、扩展名可执行、不含元字符。
 */
async function assertSafeCmdPath(cmd) {
  if (!cmd) throw new Error('Cursor CLI 命令未配置')
  if (/[&|<>^"]/.test(cmd)) throw new Error('Cursor CLI 路径包含非法字符（& | < > ^ "）')
  // Windows 下经 cmd.exe 执行，要求可执行扩展名；POSIX 直接 spawn，允许无扩展名脚本
  if (process.platform === 'win32' && !/\.(cmd|bat|exe)$/i.test(cmd)) throw new Error('Cursor CLI 路径必须以 .cmd / .bat / .exe 结尾')
  try {
    await fs.access(cmd)
  } catch {
    throw new Error(`Cursor CLI 路径不存在：${cmd}`)
  }
}

/* ------------------------------------------------------- 网关用量持久化 */

const GATEWAY_USAGE_FILE = join(STATE_DIR, 'gateway-usage.json')
const TRUST_CACHE_FILE = join(STATE_DIR, 'trust-cache.json') // RFC-002 阶段 C：要约/反馈持久化（0600）

async function loadGatewayUsage() {
  try {
    const raw = JSON.parse(await fs.readFile(GATEWAY_USAGE_FILE, 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

async function saveGatewayUsage(usage) {
  try {
    await writeJsonAtomic(GATEWAY_USAGE_FILE, usage)
  } catch {
    /* 用量落盘失败不阻断任务 */
  }
}

/**
 * Provider 自动发现：扫描 lib/provider-<kind>.js，文件名即注册键。
 * 新增一种接入方 = 新增一个文件，引擎本体零改动。
 * 查询串绕过 ESM 缓存，保证热重载后拿到的是新代码（与 index.js 外壳的 mtime 轮询配合）。
 */
async function loadProviders() {
  const v = Date.now()
  const registry = {}
  let names = []
  try {
    names = await fs.readdir(ROOT)
  } catch {
    return registry
  }
  for (const n of names) {
    const m = n.match(/^provider-([\w-]+)\.js$/)
    if (!m) continue
    try {
      const mod = await import(new URL(`${n}?v=${v}`, import.meta.url).href)
      if (typeof mod.dispatch === 'function') registry[m[1]] = mod
      else console.warn(`[ai-roundtable] ${n} 缺少 dispatch()，已跳过`)
    } catch (err) {
      console.error(`[ai-roundtable] 加载 ${n} 失败:`, err?.message || err)
    }
  }
  return registry
}

/* ------------------------------------------------------------------ config */

const DEFAULT_CONFIG = {
  topic: 'AI 圆桌里，谁最适合承担「最终拍板」的角色？',
  rounds: 2,
  workflow: 'council',
  maxTokens: 1200,
  contextBudget: 12000,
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
      cmd: process.platform === 'win32' ? '%LOCALAPPDATA%\\cursor-agent\\agent.cmd' : '%HOME%/.local/bin/agent',
      workspace: '',
      model: 'grok-4.7',
      mode: 'ask',
      timeoutMs: 420000,
      retries: 3,
    },
    {
      // 远程 AI 员工（RFC-001 阶段 2）：指向提供方网关，apiKey 填雇佣 token
      id: 'remote',
      kind: 'a2a',
      label: '远程 AI 员工（A2A 网关）',
      enabled: false,
      baseUrl: '',
      apiKey: '',
      model: '',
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
  /* ---------------------------------------------------------------
   * mode: gateway（RFC-001 阶段 2 · 提供方网关）
   * enabled=true 时，本插件把 providerId 指定的本地接入包装成一个
   * 「AI 员工」对外暴露（A2A 对齐子集）：
   *   GET  /ai-roundtable/gateway/.well-known/agent-card.json
   *   POST /ai-roundtable/gateway/a2a  （JSON-RPC tasks/send，Bearer 认证）
   * 模型用发布者自己的配置与凭据，调用方永远接触不到（D4 凭据不出域）。
   * tokens 由提供方手工签发（阶段 3 起由大厅雇佣握手中转）：
   *   { id, token, scope: 'discuss', quota: { maxTasks: 50 } }
   * --------------------------------------------------------------- */
  gateway: {
    enabled: false,
    name: '我的 AI 员工',
    description: '',
    skills: [],
    providerId: 'dsh',
    model: '',
    role: '',
    acceptPolicy: 'auto',
    publicUrl: '', // 对外可访问的网关地址（上架大厅时用），如 http://<ip>:50066/ai-roundtable/gateway
    tunnel: false, // RFC-002 阶段 D：反向隧道。true 时无需 publicUrl，节点出站连大厅 relay，gatewayUrl 自动用 /tunnel/<employeeId>
    employeeId: '', // 大厅里的员工 id，首次上架自动生成
    tokens: [],
  },
  /* AI 员工大厅（RFC-001 阶段 3）：url 为空则不接入 */
  hall: {
    url: '',
    publish: false, // 提供方：自动上架并维护员工卡片
    pollMs: 5000, // 收件箱 / 要约轮询间隔
    secret: '', // 提供方在大厅的写保护 secret，首次上架自动生成
  },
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
  cfg.gateway = { ...DEFAULT_CONFIG.gateway, ...(source.gateway && typeof source.gateway === 'object' ? source.gateway : {}) }
  if (!Array.isArray(cfg.gateway.tokens)) cfg.gateway.tokens = []
  if (!Array.isArray(cfg.gateway.skills)) cfg.gateway.skills = []
  cfg.hall = { ...DEFAULT_CONFIG.hall, ...(source.hall && typeof source.hall === 'object' ? source.hall : {}) }
  // 远程员工身份验证模式（REVIEW-v1 P1-2）：compatibility（默认，允许未验证节点但不标可信）/ strict（未验证即拒绝安装并停用存量）
  cfg.trust = { ...(source.trust && typeof source.trust === 'object' ? source.trust : {}) }
  cfg.trust.mode = cfg.trust.mode === 'strict' ? 'strict' : 'compatibility'
  cfg.rounds = clampInt(cfg.rounds, 1, 8, 2)
  cfg.maxTokens = clampInt(cfg.maxTokens, 200, 8000, 1200)
  cfg.workflow = normalizeWorkflow(cfg.workflow)
  cfg.contextBudget = clampInt(cfg.contextBudget, 2000, 50000, 12000)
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
  await writeJsonAtomic(CONFIG_FILE, cfg)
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
    this.metrics = { calls: 0, estimatedInputTokens: 0, estimatedOutputTokens: 0, actualInputTokens: 0, actualOutputTokens: 0, byModel: {} }
    this.stage = ''
    this.interrupted = null // 非 null 表示存在可续跑的中断研讨（REVIEW-v1 P0-3）
    this.stageResults = { proposals: [], critiques: [], debates: [], moderation: [], synthesis: null, consensus: [], devteam: null }
  }

  async init() {
    this.token = await loadOrCreateToken()
    this.providers = await loadProviders().catch((err) => {
      console.error('[ai-roundtable] provider 加载失败:', err?.message || err)
      return {}
    })
    this.hallApi = await import(new URL(`hall-client.js?v=${Date.now()}`, import.meta.url).href).catch((err) => {
      console.error('[ai-roundtable] hall-client 加载失败:', err?.message || err)
      return null
    })
    this.pendingOffers = [] // 雇佣方：已发出、待接单的要约（内存态，重启后可凭 offerSecret 恢复——TODO）
    this.hallTimers = []
    this.hallLastPublish = 0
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
    // 启动即落实信任模式：配置文件被手工切到 strict 时，停用存量未验证远程员工（REVIEW-v1 P1-2）
    if (this.enforceTrustMode().length) await saveConfig(this.cfg)
    this.board = await this.boardLoad()
    // RFC-002 阶段 A：节点身份（失败时降级为无签名网关，不阻断启动）
    try {
      this.identity = await loadOrCreateIdentity(STATE_DIR)
    } catch (err) {
      console.warn('[ai-roundtable] 节点身份初始化失败（网关卡片将不签名）:', err?.message || err)
      this.identity = null
    }
    this.knownNodes = await loadKnownNodes(STATE_DIR)
    // Trust Cache：恢复重启前发出/安装的要约（含 offerSecret），hallTrackOffers 接续跟踪
    const cache = await this.trustCacheLoad()
    if (Array.isArray(cache.offers) && cache.offers.length) this.pendingOffers = cache.offers
    await this.loadSession()
    this.restartHallLoops()
  }

  async loadSession() {
    try {
      const raw = JSON.parse(await fs.readFile(SESSION_FILE, 'utf8'))
      if (Array.isArray(raw.messages)) this.messages = raw.messages.map((m) => this.normalizeMessage(m))
      if (raw.topic) this.topic = raw.topic
      // running 残留 = 上次进程在研讨中途退出（热重载/重启/崩溃）：
      // 显式标记为 interrupted 并保留断点信息，而不是静默落回 idle 假装无事发生（REVIEW-v1 P0-3）
      if (raw.status === 'running') {
        this.status = 'interrupted'
        this.interrupted = { workflow: raw.workflow || 'council', stage: raw.stage || '', round: raw.round ?? 0 }
      } else if (raw.status) {
        this.status = raw.status
      }
      this.stage = raw.stage || ''
      this.totalRounds = clampInt(raw.total_rounds ?? this.totalRounds, 1, 8, 2)
      this.round = raw.round ?? 0
      if (raw.metrics) this.metrics = { ...this.metrics, ...raw.metrics }
      if (raw.stageResults && typeof raw.stageResults === 'object') this.stageResults = { ...this.stageResults, ...raw.stageResults }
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
      await writeJsonAtomic(SESSION_FILE, {
        topic: this.topic,
        status: this.status,
        round: this.round,
        total_rounds: this.totalRounds,
        stage: this.stage, // 阶段检查点：中断恢复时据此展示断点位置（REVIEW-v1 P0-3）
        workflow: this.cfg?.workflow,
        messages: this.messages,
        metrics: this.metrics,
        stageResults: this.stageResults,
      })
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
      stage: this.stage,
      interrupted: this.interrupted || null,
      workflow: this.cfg.workflow || 'council',
      maxTokens: this.cfg.maxTokens,
      contextBudget: this.cfg.contextBudget,
      metrics: this.metrics,
      stageResults: this.stageResults,
      board: this.board || { tasks: [] },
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
      trust: { mode: this.trustMode() },
      llmAvailable: Boolean(this.getLlm()),
      // 员工大厅 / A2A 网关的只读摘要（不含 secret 与 token 明文）
      hall: {
        url: this.hallBase(),
        publish: Boolean(this.cfg.hall?.publish),
        pollMs: this.cfg.hall?.pollMs || 5000,
        employeeId: this.cfg.gateway?.employeeId || '',
        gatewayEnabled: Boolean(this.cfg.gateway?.enabled),
        gatewayName: this.cfg.gateway?.name || '',
        publicUrl: this.cfg.gateway?.publicUrl || '',
        gatewayUrl: this.effectiveGatewayUrl(this.hallBase()),
        tunnel: this.cfg.gateway?.tunnel ? this.tunnelState || 'connecting' : 'off',
        acceptPolicy: this.cfg.gateway?.acceptPolicy || 'auto',
        skills: Array.isArray(this.cfg.gateway?.skills) ? this.cfg.gateway.skills : [],
        tokens: (this.cfg.gateway?.tokens || []).length,
      },
    }
  }

  modelLabel(p, prov) {
    if (!prov) return '未知接入'
    if (prov.kind === 'dsh') return `DSH · ${p.dshProvider || prov.provider || '默认'}/${p.dshModel || prov.model || '默认'}`
    if (prov.kind === 'cursor') return `Cursor CLI · ${p.cursorModel || prov.model}`
    if (prov.kind === 'a2a') return `远程员工 · ${prov.label || prov.baseUrl || '未配置网关'}`
    return p.model || prov.model || '未指定模型'
  }

  /** 远程员工身份验证模式（REVIEW-v1 P1-2）。 */
  trustMode() {
    return this.cfg?.trust?.mode === 'strict' ? 'strict' : 'compatibility'
  }

  /**
   * 信任模式收紧到 strict 时，停用所有未通过签名 Agent Card 验证的远程员工接入。
   * 只在「收紧」方向动作；切回 compatibility 不自动恢复（人工决定，避免静默重新信任）。
   */
  enforceTrustMode() {
    if (this.trustMode() !== 'strict') return []
    const disabled = []
    for (const prov of this.cfg?.providers || []) {
      if (prov.kind !== 'a2a' || prov.verified === true) continue
      if (prov.enabled === false) continue
      prov.enabled = false
      prov.trustDisabled = true
      disabled.push(prov)
      console.warn(`[ai-roundtable] 严格验证模式：远程员工接入「${prov.label || prov.id}」未通过身份验证，已停用`)
    }
    if (disabled.length) {
      this.broadcast('error', { message: `严格验证模式已停用 ${disabled.length} 个未验证的远程员工接入：${disabled.map((p) => p.label || p.id).join('、')}` })
    }
    return disabled
  }

  providerReady(p, prov) {
    if (!prov) return false
    // 严格验证模式：未通过签名 Agent Card 验证的远程员工一律不就绪（REVIEW-v1 P1-2）
    if (prov.kind === 'a2a' && this.trustMode() === 'strict' && prov.verified !== true) return false
    // 就绪判断委托给对应 provider 适配器的 ready()；适配器缺失即未就绪
    const adapter = this.providers?.[prov.kind]
    if (typeof adapter?.ready !== 'function') return false
    try {
      return Boolean(adapter.ready(this.providerEnv(), p, prov))
    } catch {
      return false
    }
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
    return rows.map((m) => `【${m.name}${m.stage ? `｜${m.stage}` : `｜第 ${m.round} 轮`}】\n${m.content}`).join('\n\n')
  }

  estimateTokens(value) {
    const text = String(value || '')
    const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length
    const other = text.length - cjk
    return Math.ceil(cjk + other / 4)
  }

  compactText(value, budget = this.cfg.contextBudget || 12000) {
    const text = String(value || '')
    if (text.length <= budget) return text
    const head = Math.floor(budget * 0.28)
    const tail = budget - head - 80
    return `${text.slice(0, head)}\n\n……中间内容已压缩，保留近期讨论……\n\n${text.slice(-tail)}`
  }

  contextForStage(stage, participant) {
    const format = (rows) => rows.map((m) => `【${m.name}】\n${m.content}`).join('\n\n')
    if (stage === 'proposal') return '当前为独立提案阶段。请不要参考其他参与者观点，独立分析原始议题。'
    if (stage === 'critique') return `以下是各方独立提案，请逐项指出逻辑漏洞、遗漏条件和可验证性问题：\n${format(this.stageResults.proposals)}`
    if (stage === 'moderator' || stage === 'moderator_update') {
      const prior = this.stageResults.moderation.length ? `\n上一轮主持决策：\n${format(this.stageResults.moderation)}` : ''
      const roster = this.cfg.participants.filter((p) => p.enabled !== false).map((p) => `${p.id}: ${p.name}`).join('\n')
      return `参与者名单（ID: 名称）：\n${roster}\n请根据提案、质疑和当前辩论进展，判断下一步应由哪些参与者回应哪些未解决问题。\n提案：\n${format(this.stageResults.proposals)}\n交叉质疑：\n${format(this.stageResults.critiques)}\n已有辩论：\n${format(this.stageResults.debates)}${prior}`
    }
    if (stage === 'debate') {
      const plan = this.stageResults.moderation.at(-1)?.plan
      const focus = plan?.focus?.length ? `\n本轮主持人指定焦点：\n${plan.focus.map((x) => `- ${x}`).join('\n')}` : ''
      return `以下是提案与交叉质疑，请只围绕未解决的关键分歧回应，不要重复已达成一致的部分。${focus}\n${format([...this.stageResults.proposals, ...this.stageResults.critiques, ...this.stageResults.debates])}`
    }
    if (stage === 'synthesis') return `请作为本轮综合者，整合提案、质疑和辩论，形成可执行方案，并明确保留的分歧：\n${format([...this.stageResults.proposals, ...this.stageResults.critiques, ...this.stageResults.debates])}`
    if (stage === 'consensus') return `请审阅综合方案，明确选择：同意 / 有条件同意 / 反对，并给出理由、条件或尚未解决的问题。\n综合方案：\n${this.stageResults.synthesis?.content || '尚无综合方案'}`
    // devteam 阶段（develop / verify 的上下文由 runDevteam 异步准备，经 preparedContext 传入）
    const dt = this.stageResults.devteam
    if (stage === 'clarify') return '当前为需求澄清阶段。请从你的专业视角独立分析项目议题，不要参考其他参与者。'
    if (stage === 'architect') return `需求澄清汇总：\n${format(dt?.clarifications || [])}`
    if (stage === 'plan') {
      const roster = this.cfg.participants.filter((p) => p.enabled !== false).map((p) => `${p.id}: ${p.name}`).join('\n')
      return `架构设计：\n${dt?.architecture?.content || '（无）'}\n\n参与者名单（ID: 名称）：\n${roster}`
    }
    return this.transcriptText()
  }

  promptFor(p, stage = 'roundtable', extra = null) {
    const role = (p.role || '').trim()
    const instructions = {
      proposal: '输出独立方案：结论、关键依据、前提假设、风险与待验证项。',
      moderator: '你是本场研讨的主持人。只输出 JSON，不要 Markdown 代码围栏。格式：{"speakers":[参与者ID,...],"focus":["待解决问题",...],"stop":false,"reason":"选择依据"}。speakers 必须从参与者名单中选择 1-3 位最有必要回应的参与者；focus 最多 3 项。若分歧已解决，stop=true 且 speakers=[]。',
      moderator_update: '你是本场研讨的主持人。根据刚完成的辩论判断是否还需要下一轮。只输出 JSON：{"speakers":[参与者ID,...],"focus":["待解决问题",...],"stop":false,"reason":"判断依据"}。只选择能补充新证据或解决具体分歧的 1-3 位参与者；若已足够收敛，stop=true 且 speakers=[]。',
      critique: '输出交叉审查：引用具体提案，指出问题并给出修正建议。',
      debate: '围绕关键分歧进行回应；只有新增证据或推理才改变立场。',
      synthesis: '形成结构化综合方案：目标、方案、实施步骤、风险、验收标准、未决事项。',
      consensus: '给出明确立场：同意 / 有条件同意 / 反对；列出条件或阻塞项。',
      roundtable: '直接给出判断与论据，并回应其他人的关键观点。',
      clarify: '输出需求澄清：项目目标、约束条件、必须向雇主确认的问题（如有）。',
      architect: '输出架构设计：技术选型、模块划分、文件清单与接口契约。',
      plan: '你是项目经理。把实现分解为开发任务，只输出 JSON 数组（不要代码围栏）：[{"id":"t1","title":"...","desc":"...","files":["相对路径"],"deps":[],"assignee":"参与者ID"}]。deps 引用其他任务 id；assignee 从参与者名单选择。',
      develop: '完成你的开发任务：用 ```file:<相对路径> 代码围栏逐个输出完整文件内容，不要省略、不要伪代码。',
      verify: '审查全部产出：核对架构契约与任务完成情况，指出缺陷，给出结论：通过 / 有条件通过 / 不通过。',
    }
    const context = extra?.preparedContext || (stage === 'roundtable' ? this.transcriptText() : this.contextForStage(stage, p))
    return this.compactText([
      '你正在参加「AI 圆桌」多参与者研讨。请基于提供的上下文完成当前阶段任务。',
      role ? `你的角色设定：${role}` : '',
      `研讨话题：${this.topic}`,
      `当前阶段：${stage}`,
      '阶段材料：', context,
      `你是「${p.name}」。${instructions[stage] || instructions.roundtable}`,
      '表达简洁、可核查；不要复述材料，不要虚构数据。使用纯文本或轻量 Markdown。',
    ].filter(Boolean).join('\n\n'))
  }

  /** 主理人：雇主可在角色上设 lead:true 指定（担任主持人/综合者/架构师/验收人）；缺省第一位启用参与者。 */
  pickLead(parts) {
    return parts.find((p) => p.lead === true) || parts[0]
  }

  parseModeratorPlan(content, participants) {
    const ids = new Set(participants.map((p) => p.id))
    const fallback = { speakers: participants.map((p) => p.id), focus: [], stop: false, reason: '主持输出无法解析，回退为全员回应' }
    const match = String(content || '').match(/\{[\s\S]*\}/)
    if (!match) return fallback
    try {
      const data = JSON.parse(match[0])
      const speakers = Array.isArray(data.speakers) ? [...new Set(data.speakers.map(String).filter((id) => ids.has(id)))].slice(0, 3) : []
      const focus = Array.isArray(data.focus) ? data.focus.map((x) => String(x).trim()).filter(Boolean).slice(0, 3) : []
      return { speakers: data.stop === true ? [] : (speakers.length ? speakers : fallback.speakers), focus, stop: data.stop === true, reason: String(data.reason || '').slice(0, 500) }
    } catch { return fallback }
  }

  recordUsage(p, modelLabel, usage) {
    const row = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, actual: Boolean(usage.actual) }
    this.metrics.calls++
    this.metrics.estimatedInputTokens += usage.estimatedInputTokens || 0
    this.metrics.estimatedOutputTokens += usage.estimatedOutputTokens || 0
    if (usage.actual) {
      this.metrics.actualInputTokens += usage.inputTokens || 0
      this.metrics.actualOutputTokens += usage.outputTokens || 0
    }
    const key = modelLabel || p.name
    const item = this.metrics.byModel[key] || (this.metrics.byModel[key] = { calls: 0, estimatedInputTokens: 0, estimatedOutputTokens: 0, actualInputTokens: 0, actualOutputTokens: 0 })
    item.calls++
    item.estimatedInputTokens += usage.estimatedInputTokens || 0
    item.estimatedOutputTokens += usage.estimatedOutputTokens || 0
    if (usage.actual) {
      item.actualInputTokens += usage.inputTokens || 0
      item.actualOutputTokens += usage.outputTokens || 0
    }
    return row
  }

  /* ---- 运行控制 ---- */
  async start({ topic, rounds, workflow, contextBudget } = {}) {
    if (this.busy) return { ok: false, message: '已经有一场研讨在进行中' }
    // 立即占位：检查与置位之间不允许插入 await，否则两个并发 start 会双双通过检查
    this.busy = true
    try {
      const parts = this.activeParticipants()
      if (!parts.length) return { ok: false, message: '没有启用的参与者：先在「接入与角色」里启用至少一个' }
      const missing = parts.filter((p) => !this.providerReady(p, this.cfg.providers.find((x) => x.id === p.providerId)))
      if (missing.length) return { ok: false, message: `这些参与者的接入还没配好：${missing.map((p) => p.name).join('、')}` }

      if (topic && String(topic).trim()) this.topic = String(topic).trim()
      this.totalRounds = clampInt(rounds ?? this.cfg.rounds, 1, 8, 2)
      if (workflow !== undefined) this.cfg.workflow = normalizeWorkflow(workflow)
      if (contextBudget !== undefined) this.cfg.contextBudget = clampInt(contextBudget, 2000, 50000, 12000)
      this.metrics = { calls: 0, estimatedInputTokens: 0, estimatedOutputTokens: 0, actualInputTokens: 0, actualOutputTokens: 0, byModel: {} }
      this.stage = '准备中'
      this.stageResults = { proposals: [], critiques: [], debates: [], moderation: [], synthesis: null, consensus: [], devteam: null }
      this.cfg.topic = this.topic
      this.cfg.rounds = this.totalRounds
      await saveConfig(this.cfg)

      this.messages = []
      this.round = 0
      this.interrupted = null // 开始新研讨即放弃旧断点
      this.status = 'running'
      this.abort = new AbortController()
      await this.saveSession()
      this.broadcast('status', { status: this.status, round: 0 })
      this.runLoop(parts).catch(() => {})
      return { ok: true, participants: parts.map((p) => p.name), rounds: this.totalRounds }
    } catch (err) {
      this.status = 'error'
      return { ok: false, message: String(err?.message || err) }
    } finally {
      // 成功路径 status === 'running'，busy 由 runLoop 的 finally 释放；其余情况立即释放
      if (this.status !== 'running') this.busy = false
    }
  }

  /**
   * 从断点续跑（REVIEW-v1 P0-3）：
   * - devteam：以看板为准重建波次循环（doing 重置为 pending，done/failed/blocked 保留）；
   * - council：提案与交叉质疑完整则保留，辩论/综合/共识重跑（粒度过细的恢复不值得，messages 里保留全程）；
   * - roundtable：从中断的轮次继续。
   * 参与者配置与中断时不一致、接入未就绪时明确报错，不强行续跑（诚实失败）。
   */
  async resume() {
    if (this.busy) return { ok: false, message: '已经有一场研讨在进行中' }
    if (this.status !== 'interrupted' || !this.interrupted) return { ok: false, message: '没有可续跑的中断研讨' }
    // 立即占位（与 start 同理）
    this.busy = true
    try {
      const parts = this.activeParticipants()
      if (!parts.length) return { ok: false, message: '没有启用的参与者，无法续跑；请先启用角色，或点「开始研讨」重开' }
      const missing = parts.filter((p) => !this.providerReady(p, this.cfg.providers.find((x) => x.id === p.providerId)))
      if (missing.length) return { ok: false, message: `这些参与者的接入还没配好：${missing.map((p) => p.name).join('、')}；续跑已取消，状态保持「已中断」，修好接入后可再续` }
      // 参与者集合与中断时不一致 → 上下文对不上，强行续跑会得到错位的结论
      const wf = this.interrupted.workflow
      const spokenBefore = new Set([
        ...(this.stageResults.proposals || []),
        ...(this.stageResults.devteam?.clarifications || []),
      ].map((m) => m.speaker))
      const drift = [...spokenBefore].filter((id) => !parts.some((p) => p.id === id))
      if (drift.length) return { ok: false, message: `参与者配置与中断时不一致（缺少 ${drift.join('、')}），无法安全续跑；请恢复配置或重新开始` }

      this.cfg.workflow = normalizeWorkflow(wf)
      const resumeFrom = this.interrupted
      this.interrupted = null
      this.status = 'running'
      this.abort = new AbortController()
      await this.saveSession()
      this.broadcast('status', { status: 'running', round: this.round, stage: `续跑中 · 从【${resumeFrom.stage || '断点'}】恢复` })
      this.runLoop(parts, resumeFrom).catch(() => {})
      return { ok: true, resumedFrom: resumeFrom }
    } catch (err) {
      this.status = 'error'
      return { ok: false, message: String(err?.message || err) }
    } finally {
      if (this.status !== 'running') this.busy = false
    }
  }

  async runLoop(parts, resume = null) {
    try {
      if ((this.cfg.workflow || 'council') === 'roundtable') {
        const fromRound = resume ? Math.max(1, this.round || 1) : 1
        for (let round = fromRound; round <= this.totalRounds; round++) {
          if (this.abort?.signal.aborted) break
          this.round = round
          this.stage = `第 ${round} 轮自由讨论`
          this.broadcast('status', { status: 'running', round, stage: this.stage })
          for (const p of parts) {
            if (this.abort?.signal.aborted) break
            await this.turn(p, round, 'roundtable')
          }
          await this.saveSession()
        }
      } else if (this.cfg.workflow === 'devteam') {
        await this.runDevteam(parts, resume)
      } else {
        // 续跑（REVIEW-v1 P0-3）：提案+质疑完整则保留，辩论/综合/共识重跑；
        // 否则全阶段重跑。中断前的部分辩论留在 messages 里可溯源，但不计入新 stageResults。
        const rs = this.stageResults
        const proposalsDone = resume && (rs.proposals?.length || 0) >= parts.length && (rs.critiques?.length || 0) >= parts.length
        if (resume) {
          rs.debates = []
          rs.moderation = []
          rs.synthesis = null
          rs.consensus = []
        }
        if (!proposalsDone) {
          this.stageResults = { proposals: [], critiques: [], debates: [], moderation: [], synthesis: null, consensus: [], devteam: null }
          // 提案与交叉质疑互相独立 → 并行派发（stageResults 仍按参与者顺序回收）
          for (const [stage, label, bucket] of [
            ['proposal', '独立提案', 'proposals'],
            ['critique', '交叉质疑', 'critiques'],
          ]) {
            if (this.abort?.signal.aborted) break
            this.stage = label
            this.round = 1
            this.broadcast('status', { status: 'running', round: 1, stage: label })
            const msgs = await this.parallelTurns(parts, 1, stage)
            for (const msg of msgs) if (msg && !msg.error) this.stageResults[bucket].push(msg)
            await this.saveSession()
          }
        }
        const moderator = this.pickLead(parts)
        if (!this.abort?.signal.aborted) {
          this.stage = '主持人制定辩论计划'
          this.round = 1
          this.broadcast('status', { status: 'running', round: 1, stage: this.stage })
          const planMsg = await this.turn(moderator, 1, 'moderator')
          if (planMsg && !planMsg.error) {
            planMsg.plan = this.parseModeratorPlan(planMsg.content, parts)
            this.stageResults.moderation.push(planMsg)
          }
        }
        for (let r = 0; r < this.totalRounds && !this.abort?.signal.aborted; r++) {
          const plan = this.stageResults.moderation.at(-1)?.plan || { speakers: parts.map((p) => p.id), focus: [], stop: false }
          if (plan.stop || !plan.speakers.length) break
          this.stage = `集中辩论 · 第 ${r + 1} 轮`
          this.round = r + 1
          this.broadcast('status', { status: 'running', round: this.round, stage: this.stage })
          const selected = parts.filter((p) => plan.speakers.includes(p.id))
          for (const p of selected) {
            if (this.abort?.signal.aborted) break
            const msg = await this.turn(p, r + 1, 'debate')
            if (msg && !msg.error) this.stageResults.debates.push(msg)
          }
          await this.saveSession()
          if (this.abort?.signal.aborted || r + 1 >= this.totalRounds) break
          this.stage = '主持人评估分歧'
          this.round = r + 2
          this.broadcast('status', { status: 'running', round: this.round, stage: this.stage })
          const next = await this.turn(moderator, r + 2, 'moderator_update')
          if (next && !next.error) {
            next.plan = this.parseModeratorPlan(next.content, parts)
            this.stageResults.moderation.push(next)
          }
        }
        if (!this.abort?.signal.aborted) {
          this.stage = '方案综合'
          this.round = this.totalRounds + 1
          const synthesis = await this.turn(moderator, this.totalRounds + 1, 'synthesis')
          if (synthesis && !synthesis.error) this.stageResults.synthesis = synthesis
          if (!this.abort?.signal.aborted) {
            this.stage = '共识确认'
            this.round = this.totalRounds + 2
            // 共识投票互相独立 → 并行派发
            const votes = await this.parallelTurns(parts, this.totalRounds + 2, 'consensus')
            for (const msg of votes) if (msg && !msg.error) this.stageResults.consensus.push(msg)
          }
        }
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

  /* ---- devteam 流程（RFC-001 阶段 4：澄清 → 架构 → 分解 → 波次开发 → 验收） ---- */

  async runDevteam(parts, resume = null) {
    // 续跑（REVIEW-v1 P0-3）：stageResults 里的 dt 是中断前最后一次检查点，能跳过的阶段不重跑
    const dt = (resume && this.stageResults.devteam) || { clarifications: [], architecture: null, tasks: [], review: null }
    this.stageResults.devteam = dt
    const aborted = () => this.abort?.signal.aborted
    const lead = this.pickLead(parts) // 架构师/项目经理/验收人：雇主可用 lead:true 指定

    // 1 需求澄清（并行）
    if (!dt.clarifications?.length) {
      this.stage = '需求澄清'
      this.round = 1
      this.broadcast('status', { status: 'running', round: 1, stage: this.stage })
      const clar = await this.parallelTurns(parts, 1, 'clarify')
      dt.clarifications = clar.filter((m) => m && !m.error)
      await this.saveSession()
      if (aborted()) return
    }

    // 2 架构设计（主理人担任架构师）
    if (!dt.architecture) {
      this.stage = '架构设计'
      this.broadcast('status', { status: 'running', round: 2, stage: this.stage })
      const arch = await this.turn(lead, 2, 'architect')
      if (arch && !arch.error) dt.architecture = arch
      await this.saveSession()
      if (aborted() || !dt.architecture) return
    }

    // 3 任务分解（主理人输出 JSON → 看板）；续跑且已有任务表时跳过，改从看板恢复
    if (!dt.tasks?.length) {
      this.stage = '任务分解'
      this.broadcast('status', { status: 'running', round: 3, stage: this.stage })
      const planMsg = await this.turn(lead, 3, 'plan')
      const plan = this.parseDevPlan(planMsg?.content, parts)
      dt.tasks = plan.tasks
      if (plan.errors.length) {
        dt.planErrors = plan.errors
        console.warn('[ai-roundtable] 任务分解计划未通过校验：', plan.errors)
        this.broadcast('error', { message: `任务分解计划存在 ${plan.errors.length} 处问题，违规任务已阻断：${plan.errors[0]}` })
      }
      // 计划期被阻断的任务同样向下游传播（其依赖者永远等不到它完成）
      this.propagateBlocked(dt.tasks)
      this.board = { project: this.topic, acceptance: 'pending', createdAt: Date.now() / 1000, tasks: dt.tasks, incomplete: dt.tasks.filter((t) => t.status !== 'done' && t.status !== 'pending').map((t) => t.id) }
      await this.boardSave()
      await this.saveSession()
      if (aborted() || !dt.tasks.length) return
    } else if (resume) {
      // 看板落盘比 session 更勤（每个任务一次），以磁盘看板为准；中断时 doing 的任务重置为 pending 重跑
      const boardTasks = this.board?.project === this.topic && Array.isArray(this.board?.tasks) && this.board.tasks.length ? this.board.tasks : null
      if (boardTasks) dt.tasks = boardTasks
      this.board = { project: this.topic, acceptance: this.board?.acceptance || 'pending', createdAt: this.board?.createdAt || Date.now() / 1000, tasks: dt.tasks }
      let resetCount = 0
      for (const t of dt.tasks) {
        if (t.status === 'doing') {
          t.status = 'pending'
          t.error = undefined
          resetCount++
        }
      }
      this.stage = '续跑 · 恢复看板'
      console.log(`[ai-roundtable] devteam 断点续跑：${dt.tasks.filter((t) => t.status === 'done').length} 个已完成任务保留，${resetCount} 个中断任务重置待跑`)
      await this.boardSave()
      await this.saveSession()
      if (aborted()) return
    }

    // 4 开发（依赖波次：波内并行派发，产出经 ```file: 围栏写入工作区）
    // 续跑时已完成的任务直接作为 done 种子，其下游可以立即进入就绪（REVIEW-v1 P0-3）
    const done = new Set(dt.tasks.filter((t) => t.status === 'done').map((t) => t.id))
    let lastRound = 3
    for (let wave = 1; wave <= 12 && !aborted(); wave++) {
      const ready = dt.tasks.filter((t) => t.status === 'pending' && (t.deps || []).every((d) => done.has(d)))
      if (!ready.length) break
      lastRound = 3 + wave
      this.stage = `开发 · 第 ${wave} 波`
      this.broadcast('status', { status: 'running', round: lastRound, stage: this.stage })
      await Promise.all(
        ready.map(async (t) => {
          t.status = 'doing'
          await this.boardSave()
          this.broadcast('state', this.snapshot())
          const p = parts.find((x) => x.id === t.assignee) || lead
          const msg = await this.turn(p, lastRound, 'develop', { task: t, preparedContext: await this.developContext(t, dt) })
          if (msg && !msg.error) {
            t.artifacts = await this.ingestFileBlocks(msg.content, p)
            t.status = 'done'
            done.add(t.id)
          } else {
            t.status = 'failed'
            t.error = msg?.error || '未知错误'
          }
          // 失败立即向下游传播，下游任务不等波次结束才被发现跑不了
          this.propagateBlocked(dt.tasks)
          await this.boardSave()
          this.broadcast('state', this.snapshot())
        }),
      )
      await this.saveSession()
    }
    if (aborted()) return

    // 4.5 终态对账：任何未完成的任务必须落到明确终态并带原因，拒绝「假成功」
    const incomplete = this.reconcileBoard(dt.tasks)
    dt.incomplete = incomplete.map((t) => t.id)
    this.board.incomplete = dt.incomplete
    if (incomplete.length) {
      console.warn(`[ai-roundtable] devteam 终态对账：${incomplete.length} 个任务未达成：`, incomplete.map((t) => `${t.id}(${t.status})`).join('、'))
      this.broadcast('error', { message: `有 ${incomplete.length} 个开发任务未达成（${incomplete.map((t) => t.id).join('、')}），验收前请在项目面板处理` })
      await this.boardSave()
    }

    // 5 集成验收（LLM 审查；人工终验经 /api/board/task 的 acceptance 字段，未完成任务会被 409 门禁拦截）
    const verifyRound = lastRound + 1
    this.stage = incomplete.length ? `集成验收 · ${incomplete.length} 项任务未达成` : '集成验收'
    this.broadcast('status', { status: 'running', round: verifyRound, stage: this.stage })
    const review = await this.turn(lead, verifyRound, 'verify', { preparedContext: await this.verifyContext(dt) })
    if (review && !review.error) dt.review = review
    await this.saveSession()
  }

  /**
   * 解析任务分解 JSON；JSON 无法解析时回退为单任务（与主持人计划同哲学）。
   * 但依赖图本身的问题（重复 ID / 自依赖 / 未知依赖 / 环路）不再静默吞掉：
   * 由 validateDevPlan 把违规任务标记为 blocked 并记录原因，随看板暴露（REVIEW-v1 P0-2）。
   * 返回 { tasks, errors }。
   */
  parseDevPlan(content, parts) {
    const fallback = () => ({ tasks: [{ id: 't1', title: '整体实现', desc: '', files: [], deps: [], assignee: (parts.find((p) => p.lead === true) || parts[0])?.id, status: 'pending', artifacts: [] }], errors: [] })
    const match = String(content || '').match(/\[[\s\S]*\]/)
    if (!match) return fallback()
    try {
      const raw = JSON.parse(match[0])
      if (!Array.isArray(raw) || !raw.length) return fallback()
      const ids = new Set(parts.map((p) => p.id))
      const tasks = raw.slice(0, 20).map((t, i) => ({
        id: String(t.id || `t${i + 1}`),
        title: String(t.title || `任务 ${i + 1}`).slice(0, 120),
        desc: String(t.desc || '').slice(0, 2000),
        files: Array.isArray(t.files) ? t.files.map(String).slice(0, 20) : [],
        deps: Array.isArray(t.deps) ? t.deps.map(String) : [],
        assignee: ids.has(t.assignee) ? t.assignee : parts[i % parts.length].id,
        status: 'pending',
        artifacts: [],
      }))
      const errors = this.validateDevPlan(tasks)
      return { tasks, errors }
    } catch {
      return fallback()
    }
  }

  /**
   * 依赖图校验：重复 ID、自依赖、未知依赖、环路（Kahn 拓扑）。
   * 违规任务就地标记 blocked + error 原因（不静默删除非法依赖）；返回错误描述列表。
   */
  validateDevPlan(tasks) {
    const block = (t, reason) => {
      t.status = 'blocked'
      t.error = reason
    }
    // 1 重复 ID：同 ID 的全部任务阻断（无法确定依赖指向哪一个）
    const counts = new Map()
    for (const t of tasks) counts.set(t.id, (counts.get(t.id) || 0) + 1)
    for (const t of tasks) {
      if (counts.get(t.id) > 1) block(t, `任务 ID「${t.id}」重复，计划无效`)
    }
    // 2 自依赖 / 3 未知依赖（点名，不静默丢弃）
    const known = new Set(tasks.map((t) => t.id))
    for (const t of tasks) {
      if (t.status === 'blocked') continue
      if ((t.deps || []).includes(t.id)) {
        block(t, `任务「${t.id}」依赖自身，计划无效`)
        continue
      }
      const unknown = (t.deps || []).filter((d) => !known.has(d))
      if (unknown.length) block(t, `任务「${t.id}」依赖不存在的任务 ${unknown.join('、')}，计划无效`)
    }
    // 4 环路检测（Kahn）：在未被阻断的任务上拓扑排序，排不完的就是环上或依赖环的任务
    const active = tasks.filter((t) => t.status !== 'blocked')
    const activeIds = new Set(active.map((t) => t.id))
    const remaining = new Map(active.map((t) => [t.id, new Set((t.deps || []).filter((d) => activeIds.has(d)))]))
    const queue = active.filter((t) => remaining.get(t.id).size === 0).map((t) => t.id)
    let processed = 0
    while (queue.length) {
      const id = queue.shift()
      processed++
      for (const [tid, deps] of remaining) {
        if (deps.delete(id) && deps.size === 0) queue.push(tid)
      }
    }
    if (processed < active.length) {
      for (const t of active) {
        if (remaining.get(t.id).size > 0) block(t, `任务「${t.id}」处于依赖环路中，无法调度`)
      }
    }
    return [...new Set(tasks.filter((t) => t.status === 'blocked' && t.error).map((t) => t.error))]
  }

  /** 失败/阻断沿依赖边向下游传播（收敛为止）；返回本次新阻断的任务。 */
  propagateBlocked(tasks) {
    const bad = new Set(tasks.filter((t) => t.status === 'failed' || t.status === 'blocked').map((t) => t.id))
    const newly = []
    for (;;) {
      let changed = false
      for (const t of tasks) {
        if (t.status !== 'pending' && t.status !== 'doing') continue
        const hit = (t.deps || []).filter((d) => bad.has(d))
        if (!hit.length) continue
        t.status = 'blocked'
        t.blockedBy = hit
        t.error = `上游任务 ${hit.join('、')} 未达成，本任务被阻断`
        bad.add(t.id)
        newly.push(t)
        changed = true
      }
      if (!changed) return newly
    }
  }

  /**
   * 终态对账：波次循环结束后，任何未 done 的任务都必须落到明确终态并带原因，
   * 不允许「流程正常结束但实际没做完」的假成功（REVIEW-v1 P0-2）。
   */
  reconcileBoard(tasks) {
    this.propagateBlocked(tasks)
    const incomplete = []
    for (const t of tasks) {
      if (t.status === 'done') continue
      if (t.status === 'pending' || t.status === 'doing') {
        t.status = 'blocked'
        t.error = t.error || '调度结束仍未执行（依赖未满足、计划无效或超出波次上限）'
      }
      incomplete.push(t)
    }
    return incomplete
  }

  async developContext(task, dt) {
    const depFiles = []
    for (const depId of task.deps || []) {
      const dep = dt.tasks.find((t) => t.id === depId)
      for (const ref of dep?.artifacts || []) {
        try {
          depFiles.push(`--- ${ref.path} ---\n${(await this.artifactRead(ref.path)).slice(0, 4000)}`)
        } catch {
          /* 读不到的依赖文件跳过 */
        }
      }
    }
    return this.compactText(
      [
        `项目：${this.topic}`,
        `架构设计：\n${dt.architecture?.content || ''}`,
        `你的开发任务：${task.id} · ${task.title}\n${task.desc}`,
        task.files.length ? `应产出文件：${task.files.join('、')}` : '',
        depFiles.length ? `上游任务的产出文件：\n${depFiles.join('\n\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    )
  }

  async verifyContext(dt) {
    const listing = await this.artifactList()
    const previews = []
    for (const f of listing.slice(0, 10)) {
      try {
        previews.push(`--- ${f.path} ---\n${(await this.artifactRead(f.path)).slice(0, 1500)}`)
      } catch {
        /* 跳过 */
      }
    }
    const incomplete = dt.tasks.filter((t) => t.status !== 'done')
    return this.compactText(
      [
        `架构设计：\n${dt.architecture?.content || ''}`,
        `任务完成情况：\n${dt.tasks.map((t) => `- ${t.id} ${t.title}：${t.status}`).join('\n')}`,
        incomplete.length
          ? `未完成任务（终态对账，必须在审查结论中明确指出项目未整体交付）：\n${incomplete.map((t) => `- ${t.id} ${t.title}：${t.status}${t.error ? `（${t.error}）` : ''}`).join('\n')}`
          : '全部任务已完成。',
        `产出文件：\n${previews.join('\n\n') || '（无）'}`,
      ].join('\n\n'),
    )
  }

  /* ---- 工件层：工作区文件 + 任务看板 ---- */

  /** 解析员工输出里的 ```file:<path> 围栏并写入工作区（author = 发言参与者，git 留痕）。 */
  async ingestFileBlocks(content, author) {
    const files = []
    const re = /```file:([^\n`]+)\n([\s\S]*?)```/g
    let m
    while ((m = re.exec(String(content || '')))) {
      const p = sanitizeArtifactPath(m[1])
      if (!p) continue
      files.push(await this.artifactWrite(p, m[2].replace(/\n$/, ''), author?.name || author?.id || 'unknown'))
    }
    return files
  }

  async artifactWrite(relPath, content, author) {
    const p = sanitizeArtifactPath(relPath)
    if (!p) throw new Error(`非法工件路径：${relPath}`)
    await fs.mkdir(WORKSPACE_DIR, { recursive: true })
    const abs = join(WORKSPACE_DIR, p)
    await fs.mkdir(dirname(abs), { recursive: true })
    await fs.writeFile(abs, content, 'utf8')
    const hash = createHash('sha256').update(content).digest('hex')
    await gitCommitAll(`${author || 'unknown'}: ${p}`)
    return { path: p, bytes: Buffer.byteLength(content), sha256: hash, author: author || 'unknown', ts: Date.now() / 1000 }
  }

  /** 读取工件内容（≤200KB，超出截断）。 */
  async artifactRead(relPath) {
    const p = sanitizeArtifactPath(relPath)
    if (!p) throw new Error(`非法工件路径：${relPath}`)
    const content = await fs.readFile(join(WORKSPACE_DIR, p), 'utf8')
    return content.length > 200_000 ? `${content.slice(0, 200_000)}\n……（已截断）` : content
  }

  async artifactReadApi(relPath) {
    try {
      return { ok: true, path: sanitizeArtifactPath(relPath), content: await this.artifactRead(relPath) }
    } catch (err) {
      return { ok: false, message: String(err?.message || err) }
    }
  }

  async artifactList() {
    const out = []
    const walk = async (dir, prefix) => {
      let entries = []
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (out.length >= 500) return
        if (e.name === '.git') continue
        const rel = prefix ? `${prefix}/${e.name}` : e.name
        if (e.isDirectory()) await walk(join(dir, e.name), rel)
        else {
          const st = await fs.stat(join(dir, e.name)).catch(() => null)
          if (st) out.push({ path: rel, bytes: st.size, mtime: st.mtimeMs / 1000 })
        }
      }
    }
    await walk(WORKSPACE_DIR, '')
    return out.sort((a, b) => a.path.localeCompare(b.path))
  }

  async boardLoad() {
    try {
      const raw = JSON.parse(await fs.readFile(BOARD_FILE, 'utf8'))
      return raw && Array.isArray(raw.tasks) ? raw : { tasks: [] }
    } catch {
      return { tasks: [] }
    }
  }

  async boardSave() {
    try {
      await writeJsonAtomic(BOARD_FILE, this.board || { tasks: [] })
    } catch {
      /* 看板落盘失败不阻断流程 */
    }
  }

  /** 人工更新任务状态 / 验收结论（验收节点是防恶意交付的强制环节，RFC-001 §6.5；REVIEW-v1 P0-2 验收门禁）。 */
  async updateBoardTask(body) {
    const t = (this.board?.tasks || []).find((x) => x.id === body?.id)
    if (!t) return { ok: false, code: 404, message: '任务不存在' }
    if (body.status !== undefined && ['pending', 'doing', 'done', 'failed', 'blocked'].includes(body.status)) t.status = body.status
    if (body.acceptance !== undefined && ['pending', 'accepted', 'rejected'].includes(body.acceptance)) {
      if (body.acceptance === 'accepted') {
        // 门禁一：任务本身必须完成
        if (t.status !== 'done') {
          return { ok: false, code: 409, message: `任务「${t.id}」未完成（当前状态：${t.status}${t.error ? `，${t.error}` : ''}），不能验收通过`, task: t }
        }
        // 门禁二：仍有任务排队/进行中时，不允许提前宣布任何成功
        const running = (this.board?.tasks || []).filter((x) => x.status === 'pending' || x.status === 'doing')
        if (running.length) {
          return { ok: false, code: 409, message: `还有 ${running.length} 个任务未执行完毕（${running.map((x) => x.id).join('、')}），不能验收`, task: t }
        }
      }
      t.acceptance = body.acceptance
    }
    await this.boardSave()
    this.broadcast('state', this.snapshot())
    return { ok: true, task: t }
  }

  /** 雇主验收后把反馈写回大厅履历（默认覆盖全部已安装的要约）。 */
  async hallFeedback(body) {
    const base = this.hallBase()
    if (!base || !this.hallApi) return { ok: false, message: '未配置大厅地址（hall.url）' }
    const targets = body?.offerId ? this.pendingOffers.filter((o) => o.id === body.offerId) : this.pendingOffers.filter((o) => o.status === 'installed' && !o.feedbackSent)
    if (!targets.length) return { ok: false, message: '没有可反馈的要约' }
    const results = []
    for (const po of targets) {
      try {
        await this.hallApi.sendFeedback(base, po.id, { secret: po.offerSecret, accepted: body?.accepted !== false, rating: body?.rating, comment: body?.comment })
        po.feedbackSent = true
        delete po.pendingFeedback
        results.push({ id: po.id, ok: true })
      } catch (err) {
        const msg = String(err?.message || err)
        if (/已写过反馈/.test(msg)) {
          po.feedbackSent = true
          delete po.pendingFeedback
          results.push({ id: po.id, ok: true, note: '此前已写过反馈' })
        } else {
          // 大厅不可达等失败：排队待补写（hallTick 恢复后重试，最终一致）
          po.pendingFeedback = { accepted: body?.accepted !== false, rating: body?.rating, comment: body?.comment, queuedAt: Date.now() }
          results.push({ id: po.id, ok: false, queued: true, error: msg })
        }
      }
    }
    await this.trustCacheSave()
    return { ok: results.every((r) => r.ok), queued: results.some((r) => r.queued), results }
  }

  async reset() {
    this.abort?.abort()
    this.messages = []
    this.metrics = { calls: 0, estimatedInputTokens: 0, estimatedOutputTokens: 0, actualInputTokens: 0, actualOutputTokens: 0, byModel: {} }
    this.stageResults = { proposals: [], critiques: [], debates: [], moderation: [], synthesis: null, consensus: [], devteam: null }
    this.round = 0
    this.stage = ''
    this.interrupted = null
    this.status = 'idle'
    this.busy = false
    await this.saveSession()
    this.broadcast('status', { status: 'idle', round: 0 })
    this.broadcast('state', this.snapshot())
    return { ok: true }
  }

  /**
   * 派发-回收：把同一阶段的任务并行派发给一组参与者，结果按 parts 顺序回收。
   * 单个参与者失败/超时只影响自己（turn 内部已隔离错误），不阻塞其他人——
   * 远程员工（kind=a2a）分钟级延迟时，提案/质疑/共识这些互相独立的阶段
   * 不再被串行等待拖住（RFC-001 阶段 2 · Orchestrator 派发-回收）。
   */
  async parallelTurns(parts, round, stage) {
    return Promise.all(
      parts.map((p) =>
        this.turn(p, round, stage).catch((err) => {
          console.error(`[ai-roundtable] ${stage} 发言失败（${p.name}）:`, err?.message || err)
          return null
        }),
      ),
    )
  }

  /* ---- 单次发言 ---- */
  async turn(p, round, stage = 'roundtable', extra = null) {
    const prov = this.cfg.providers.find((x) => x.id === p.providerId)
    const id = `m${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const modelLabel = this.modelLabel(p, prov)
    this.broadcast('msg_start', { id, speaker: p.id, name: p.name, color: p.color, model: modelLabel, round })
    let content = ''
    let error = null
    let actualUsage = null
    let prompt = ''
    try {
      prompt = this.promptFor(p, stage, extra)
      content = await this.callParticipant(p, prov, prompt, {
        onDelta: (t) => this.broadcast('delta', { id, text: t }),
        onThinking: (t) => this.broadcast('thinking', { id, text: t }),
        onNote: (t) => this.broadcast('note', { id, text: t }),
        onUsage: (u) => { actualUsage = u },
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
      stage,
      content: content || '',
      error: error || undefined,
      ts: Date.now() / 1000,
    }
    if (!error) {
      const estimatedInputTokens = this.estimateTokens(prompt)
      const estimatedOutputTokens = this.estimateTokens(content)
      msg.usage = this.recordUsage(p, modelLabel, actualUsage ? { ...actualUsage, actual: true, estimatedInputTokens, estimatedOutputTokens } : { estimatedInputTokens, estimatedOutputTokens })
      this.messages.push(msg)
    }
    this.lastActivity = Date.now()
    this.broadcast('msg_end', { ...msg, error })
    this.broadcast('metrics', this.metrics)
    await this.saveSession()
    return msg
  }

  /* ---- Provider 适配层：lib/provider-<kind>.js 自动注册，新增接入方只需新增一个文件 ---- */

  providerEnv() {
    return { ctx: this.ctx, cfg: () => this.cfg, clampInt, expandEnv, combinedSignal, assertSafeCmdPath, sleep }
  }

  async providerAdapter(kind) {
    if (!this.providers) {
      try {
        this.providers = await loadProviders()
      } catch (err) {
        console.error('[ai-roundtable] provider 加载失败:', err?.message || err)
        this.providers = {}
      }
    }
    return this.providers?.[kind] || null
  }

  async callParticipant(p, prov, prompt, hooks) {
    if (!prov) throw new Error(`参与者 ${p.name} 的接入方式不存在`)
    const adapter = await this.providerAdapter(prov.kind)
    if (typeof adapter?.dispatch !== 'function') throw new Error(`未知的接入类型：${prov.kind}（缺少 lib/provider-${prov.kind}.js）`)
    return adapter.dispatch(this.providerEnv(), p, prov, prompt, hooks)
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
    const lines = [`# AI 圆桌 · ${this.topic}`, '', `- 轮次：${this.totalRounds}`, `- 参与者：${this.cfg.participants.map((p) => p.name).join('、')}`, `- 研讨模式：${{ roundtable: '自由讨论', council: 'AI 共识流程', devteam: '开发团队' }[this.cfg.workflow] || this.cfg.workflow}`, `- Token 估算：输入 ${this.metrics.estimatedInputTokens} / 输出 ${this.metrics.estimatedOutputTokens}；实际统计输入 ${this.metrics.actualInputTokens} / 输出 ${this.metrics.actualOutputTokens}`, '']
    const modelRows = Object.entries(this.metrics.byModel || {})
    if (modelRows.length) {
      lines.push('## 模型用量明细', '', '| 模型 | 调用次数 | 估算输入 | 估算输出 | 实际输入 | 实际输出 |', '|---|---:|---:|---:|---:|---:|')
      for (const [model, u] of modelRows) lines.push(`| ${model} | ${u.calls} | ${u.estimatedInputTokens} | ${u.estimatedOutputTokens} | ${u.actualInputTokens} | ${u.actualOutputTokens} |`)
      lines.push('')
    }
    const moderationRows = this.stageResults.moderation || []
    if (moderationRows.length) {
      lines.push('## 主持人调度记录', '')
      for (const row of moderationRows) {
        const plan = row.plan || {}
        const names = (plan.speakers || []).map((id) => this.nameFor(id)).join('、') || '无（停止辩论）'
        lines.push(`- ${row.stage === 'moderator_update' ? '阶段复核' : '初始计划'}：发言者 ${names}；焦点 ${(plan.focus || []).join('；') || '未指定'}；原因 ${plan.reason || '未提供'}`)
      }
      lines.push('')
    }
    let round = null
    for (const m of this.messages) {
      if (m.round !== round) {
        round = m.round
        lines.push(`## 第 ${round} 轮`, '')
      }
      lines.push(`### ${m.name}${m.stage ? ` · ${m.stage}` : ''}${m.model ? ` · ${m.model}` : ''}`, '', m.content || (m.error ? `> 出错：${m.error}` : ''), '')
    }
    const tasks = this.board?.tasks || []
    if (tasks.length) {
      const acc = { pending: '待验收', accepted: '已验收', rejected: '已驳回' }
      lines.push('## 开发任务与产物', '', '| 任务 | 负责 | 状态 | 验收 | 产物文件 |', '|---|---|---|---|---|')
      for (const t of tasks) lines.push(`| ${t.title || t.id} | ${this.nameFor(t.assignee) || t.assignee || '-'} | ${t.status} | ${acc[t.acceptance] || '待验收'} | ${(t.files || []).map((f) => `\`${f}\``).join('<br>') || '-'} |`)
      lines.push('')
      const incomplete = tasks.filter((t) => t.status !== 'done')
      if (incomplete.length) {
        lines.push('## ⚠️ 终态对账：项目未整体交付', '')
        for (const t of incomplete) lines.push(`- **${t.id} ${t.title}**：${t.status}${t.error ? ` —— ${t.error}` : ''}`)
        lines.push('', '> 存在未完成任务，本项目不能视为成功交付；请处理阻断原因后重跑或明确放弃。', '')
      }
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
        onUsage: () => {},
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
    if (body.workflow !== undefined) cfg.workflow = normalizeWorkflow(body.workflow)
    if (body.contextBudget !== undefined) cfg.contextBudget = clampInt(body.contextBudget, 2000, 50000, 12000)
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
        lead: p.lead === true,
        role: String(p.role || ''),
      }))
    }
    // 大厅 / 网关配置（gateway.tokens 不经 API 修改，只读）
    if (body.hall && typeof body.hall === 'object') cfg.hall = { ...cfg.hall, ...body.hall, secret: cfg.hall.secret }
    if (body.gateway && typeof body.gateway === 'object') {
      const { tokens, ...rest } = body.gateway
      cfg.gateway = { ...cfg.gateway, ...rest }
    }
    // 远程员工身份验证模式（REVIEW-v1 P1-2）
    if (body.trust && typeof body.trust === 'object') {
      cfg.trust = { ...(cfg.trust || {}), ...body.trust }
      cfg.trust.mode = cfg.trust.mode === 'strict' ? 'strict' : 'compatibility'
    }
    this.cfg = cfg
    this.topic = cfg.topic
    this.enforceTrustMode() // 模式收紧立即生效：停用未验证的远程员工接入
    await saveConfig(cfg)
    this.hallLastPublish = 0 // 强制下个 tick 重新上架
    this.restartHallLoops()
    this.broadcast('state', this.snapshot())
    return { ok: true }
  }

  /* ---- mode: gateway（提供方网关，RFC-001 阶段 2） ---- */

  gatewayCard() {
    const g = this.cfg.gateway || {}
    const base = {
      name: g.name || 'AI 员工',
      description: g.description || '',
      skills: Array.isArray(g.skills) ? g.skills : [],
      provider: 'dsh-ai-roundtable gateway',
      protocol: { family: 'A2A', subset: 'tasks/send + tasks/sendSubscribe', version: '0.2' },
      capabilities: { streaming: true, pushNotifications: false },
      acceptPolicy: g.acceptPolicy || 'auto',
      endpoints: { agentCard: `${ROUTE}/gateway/.well-known/agent-card.json`, rpc: `${ROUTE}/gateway/a2a` },
    }
    // RFC-002 阶段 A：签名 Agent Card（nodeId + publicKey + issuedAt + ed25519 签名）
    return this.identity ? signCard(this.identity, base) : base
  }

  /**
   * 验证远程员工的 Agent Card（RFC-002 阶段 A，TOFU）。
   * 返回 { ok, verified, nodeId?, warning?, reason? }：签名卡 → 校验+TOFU 登记；旧版无签名卡 → ok 但 verified:false。
   */
  async verifyRemoteCard(gatewayUrl) {
    let card = null
    try {
      const a2a = await this.providerAdapter('a2a')
      card = await a2a.fetchAgentCard?.(this.providerEnv(), { baseUrl: gatewayUrl })
    } catch (err) {
      return { ok: true, verified: false, warning: `Agent Card 拉取失败，身份未验证：${err?.message || err}` }
    }
    if (!card) return { ok: true, verified: false, warning: '对方未提供 Agent Card，身份未验证' }
    const v = verifyCard(card)
    if (!v.ok) return { ok: false, reason: v.reason }
    if (v.unsigned) return { ok: true, verified: false, warning: '对方网关的 Agent Card 未签名（旧版本），身份未验证' }
    const t = tofuCheck(this.knownNodes, v)
    if (!t.ok) return { ok: false, reason: t.reason }
    await saveKnownNodes(STATE_DIR, this.knownNodes)
    return { ok: true, verified: true, nodeId: v.nodeId }
  }

  /**
   * 网关任务预检：认证（雇佣 token）→ 配额硬限制 → 参数与员工解析。
   * 成功返回 { grant, usage, used, params, prompt }；失败返回 { error }（JSON-RPC error 对象）。
   */
  async gatewayPrecheck(body, authHeader) {
    const g = this.cfg.gateway
    const fail = (code, message) => ({ error: { code, message } })
    if (!g?.enabled) return fail(-32601, '本网关未启用（gateway.enabled=false）')
    // 雇佣 token 认证（Bearer）；阶段 3 起由大厅雇佣握手签发，当前由提供方手工配置
    const presented = String(authHeader || '').replace(/^Bearer\s+/i, '')
    const grant = (g.tokens || []).find((t) => t.token && tokenMatches(presented, t.token))
    if (!grant) return fail(-32001, '未授权：缺少或错误的雇佣 token')
    if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return fail(-32600, '无效的 JSON-RPC 请求')
    // 配额硬限制：模型成本由提供方承担，网关必须能独立拒绝超额任务（RFC-001 §4.5）
    const quota = grant.quota || {}
    const usage = await loadGatewayUsage()
    const used = usage[grant.id] || (usage[grant.id] = { tasks: 0, inputTokens: 0, outputTokens: 0 })
    if (quota.maxTasks && used.tasks >= quota.maxTasks) {
      return fail(-32040, `配额已用尽（maxTasks=${quota.maxTasks}），请联系提供方续约`)
    }
    const params = body.params || {}
    const text = (Array.isArray(params.parts) ? params.parts : [])
      .filter((x) => x && x.type === 'text')
      .map((x) => x.text || '')
      .join('\n')
      .trim()
    if (!text) return fail(-32602, '任务缺少文本内容（params.parts）')
    // RFC-002 阶段 B：任务包权限对象。缺省即现状（向后兼容）；显式声明时逐条核对授权范围。
    const perms = params.permissions && typeof params.permissions === 'object' ? params.permissions : null
    if (perms) {
      const grantScopes = String(grant.scope || 'discuss').split(/[,\s]+/).filter(Boolean)
      const actions = Array.isArray(perms.allowedActions) ? perms.allowedActions.map(String) : []
      const extra = actions.filter((a) => !grantScopes.includes(a))
      if (extra.length) return fail(-32003, `任务权限超出雇佣范围：${extra.join('、')}（本 token 仅授权 ${grantScopes.join('、')}）`)
      if (!['task_only', 'project_context', undefined].includes(perms.dataScope)) return fail(-32003, `未知的数据范围：${perms.dataScope}`)
    }
    // 员工 = 网关上配置的本地接入；模型凭据留在提供方本机（D4 凭据不出域）
    const prov = this.cfg.providers.find((x) => x.id === g.providerId)
    if (!prov) return fail(-32602, `网关配置错误：providerId「${g.providerId}」不存在`)
    const employee = { id: 'employee', name: g.name || 'AI 员工', providerId: prov.id, model: g.model || '', role: g.role || '' }
    const prompt = [
      g.role ? `你的角色设定：${g.role}` : '',
      '你是被雇佣的 AI 员工，请完成雇主派发的任务。表达简洁、可核查；不要虚构数据。',
      `任务：\n${text}`,
    ]
      .filter(Boolean)
      .join('\n\n')
    return { grant, quota, usage, used, params, employee, prov, prompt, perms: params.permissions && typeof params.permissions === 'object' ? params.permissions : null }
  }

  /** 执行员工任务并记账；hooks 透传给底层 provider（网关流式派发时挂 SSE 推送）。 */
  async gatewayRun(ctx0, hooks) {
    const { employee, prov, prompt, used, usage, quota, params, perms } = ctx0
    const started = Date.now()
    let actualUsage = null
    const content = await this.callParticipant(employee, prov, prompt, {
      onDelta: hooks.onDelta || (() => {}),
      onThinking: hooks.onThinking || (() => {}),
      onNote: hooks.onNote || (() => {}),
      onUsage: (u) => {
        actualUsage = u
      },
      signal: hooks.signal,
    })
    used.tasks++
    const estIn = this.estimateTokens(prompt)
    const estOut = this.estimateTokens(content)
    used.inputTokens += actualUsage?.inputTokens ?? estIn
    used.outputTokens += actualUsage?.outputTokens ?? estOut
    await saveGatewayUsage(usage)
    return {
      id: params.id,
      status: { state: 'completed' },
      artifacts: [{ type: 'text', text: String(content || '').trim() }],
      metadata: {
        employee: employee.name,
        ms: Date.now() - started,
        usage: actualUsage ? { inputTokens: actualUsage.inputTokens, outputTokens: actualUsage.outputTokens, actual: true } : { inputTokens: estIn, outputTokens: estOut, actual: false },
        quota: quota?.maxTasks ? { tasksUsed: used.tasks, maxTasks: quota.maxTasks } : undefined,
        permissions: perms ? { dataScope: perms.dataScope || 'task_only', allowedActions: perms.allowedActions || ['discuss'], mayDelegate: perms.mayDelegate === true } : undefined,
      },
    }
  }

  /** tasks/send：一次性交付。 */
  async handleGatewayRpc(body, authHeader) {
    const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })
    if (body?.method !== 'tasks/send') return rpcError(body?.id, -32601, `不支持的方法：${body?.method}（当前子集支持 tasks/send / tasks/sendSubscribe）`)
    const pre = await this.gatewayPrecheck(body, authHeader)
    if (pre.error) return rpcError(body?.id, pre.error.code, pre.error.message)
    try {
      const result = await this.gatewayRun(pre, {})
      return { jsonrpc: '2.0', id: body.id, result }
    } catch (err) {
      return rpcError(body.id, -32000, String(err?.message || err))
    }
  }

  /**
   * tasks/sendSubscribe：SSE 流式交付。
   * 事件载荷为 JSON-RPC 通知：working 增量（delta/thinking）→ completed 终态（artifacts + metadata）。
   */
  async handleGatewayStream(body, authHeader, res) {
    const pre = await this.gatewayPrecheck(body, authHeader)
    if (pre.error) return json(res, 200, { jsonrpc: '2.0', id: body?.id ?? null, error: pre.error })
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    const notify = (payload) => {
      try {
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, ...payload })}\n\n`)
      } catch {
        /* 客户端断开 */
      }
    }
    // 客户端断连即中止模型调用——模型成本由提供方承担，不能白烧（SSE 泄漏修复）
    const ctrl = new AbortController()
    res.on('close', () => ctrl.abort(new Error('客户端断开')))
    try {
      const result = await this.gatewayRun(pre, {
        signal: ctrl.signal,
        onDelta: (t) => notify({ result: { kind: 'status-update', status: { state: 'working' }, delta: t } }),
        onThinking: (t) => notify({ result: { kind: 'status-update', status: { state: 'working' }, thinking: t } }),
        onNote: (t) => notify({ result: { kind: 'status-update', status: { state: 'working' }, note: t } }),
      })
      notify({ result: { kind: 'status-update', status: { state: 'completed' }, final: true, ...result } })
    } catch (err) {
      notify({ error: { code: -32000, message: String(err?.message || err) } })
    }
    res.end()
  }

  /* ---- AI 员工大厅（RFC-001 阶段 3）：提供方上架/接单 + 雇佣方选人/跟踪 ---- */

  hallBase() {
    return String(this.cfg?.hall?.url || '').trim().replace(/\/+$/, '')
  }

  /**
   * 员工对外网关地址（RFC-002 阶段 D）：隧道模式用大厅 relay 地址（无需公网 publicUrl），
   * 否则用手工配置的 publicUrl。上架与接单回执都走这里，保证一致。
   */
  effectiveGatewayUrl(base) {
    const g = this.cfg?.gateway || {}
    if (g.tunnel && base && g.employeeId) return `${base}/tunnel/${g.employeeId}`
    return String(g.publicUrl || '')
  }

  /** 隧道模式下的本地网关派发：只放行 /gateway/* 端点（relay 请求绝不进 /api/*）。 */
  async tunnelDispatch(req, res) {
    const path = String(req.url || '').split('?')[0].replace(/\/+$/, '')
    if (!path.startsWith(`${ROUTE}/gateway/`)) return json(res, 404, { ok: false, message: '隧道仅转发网关端点' })
    if (!this.routeHandler) this.routeHandler = createHandler(this)
    return this.routeHandler(req, res)
  }

  /** 按需建立/维持反向隧道（gateway.tunnel=true 且已上架大厅时）。 */
  ensureTunnel(base) {
    const g = this.cfg?.gateway || {}
    const want = Boolean(g.enabled && g.tunnel && this.cfg.hall?.publish && base && g.employeeId && this.cfg.hall?.secret)
    if (!want) return this.stopTunnel()
    const wsBase = base.replace(/^http/i, 'ws')
    const url = `${wsBase}/tunnel/connect?employeeId=${encodeURIComponent(g.employeeId)}&secret=${encodeURIComponent(this.cfg.hall.secret)}`
    if (this.tunnel && this.tunnel.url === url) return // 已在跑且目标未变
    this.stopTunnel()
    this.tunnel = startTunnelClient({
      url,
      handler: (req, res) => this.tunnelDispatch(req, res),
      // 并发治理（REVIEW-v1 P1-4）：默认 4 并发 / 32 排队 / 排队 30s 超时，可在 config 的 gateway 块调整
      maxInflight: clampInt(g.tunnelMaxInflight, 1, 64, 4),
      maxQueue: clampInt(g.tunnelMaxQueue, 0, 512, 32),
      queueTimeoutMs: clampInt(g.tunnelQueueTimeoutMs, 1000, 300000, 30000),
      onState: (s) => {
        this.tunnelState = s
        try {
          this.broadcast('state', this.snapshot())
        } catch {
          /* ignore */
        }
      },
    })
  }

  stopTunnel() {
    if (this.tunnel) {
      try {
        this.tunnel.stop()
      } catch {
        /* ignore */
      }
      this.tunnel = null
    }
    this.tunnelState = 'off'
  }

  restartHallLoops() {
    this.stopHallLoops()
    if (!this.hallBase() || !this.hallApi) return
    const pollMs = clampInt(this.cfg.hall.pollMs, 300, 60000, 5000)
    this.hallTimers.push(
      setInterval(() => {
        void this.hallTick().catch((e) => console.warn('[ai-roundtable] 大厅轮询:', e?.message || e))
      }, pollMs),
    )
    void this.hallTick().catch(() => {})
  }

  stopHallLoops() {
    for (const t of this.hallTimers || []) clearInterval(t)
    this.hallTimers = []
    this.stopTunnel()
  }

  async hallTick() {
    const base = this.hallBase()
    if (!base || !this.hallApi) return
    const g = this.cfg.gateway || {}
    // 提供方：上架（60s 节流）+ 收件箱接单 + 反向隧道维持
    if (g.enabled && this.cfg.hall.publish && Date.now() - this.hallLastPublish > 60000) await this.hallPublish(base)
    this.ensureTunnel(base)
    if (g.enabled && this.cfg.hall.secret && g.employeeId) await this.hallInbox(base)
    // 雇佣方：跟踪已发要约
    await this.hallTrackOffers(base)
  }

  /** 提供方：把本网关的员工卡片上架/更新到大厅（secret 与 employeeId 首次自动生成并落盘）。 */
  async hallPublish(base) {
    const g = this.cfg.gateway
    let changed = false
    if (!this.cfg.hall.secret) {
      this.cfg.hall.secret = randomBytes(24).toString('base64url')
      changed = true
    }
    if (!g.employeeId) {
      g.employeeId = `emp-${randomBytes(4).toString('hex')}`
      changed = true
    }
    if (changed) await saveConfig(this.cfg)
    const prov = this.cfg.providers.find((x) => x.id === g.providerId)
    await this.hallApi.publishEmployee(base, {
      id: g.employeeId,
      secret: this.cfg.hall.secret,
      name: g.name || 'AI 员工',
      description: g.description || '',
      skills: g.skills || [],
      availability: 'open',
      acceptPolicy: g.acceptPolicy === 'manual' ? 'manual' : 'auto',
      gatewayUrl: this.effectiveGatewayUrl(base),
      modelLabel: prov ? this.modelLabel({ providerId: prov.id }, prov) : '',
      nodeId: this.identity?.nodeId || '',
      publicKey: this.identity?.publicKey || '',
    })
    this.hallLastPublish = Date.now()
    this.ensureTunnel(base) // 隧道模式：employeeId/secret 已就绪，建立反向隧道
  }

  /** 提供方：处理收件箱。acceptPolicy=auto 时自动接单：签发项目级 token 并回执。 */
  async hallInbox(base) {
    const g = this.cfg.gateway
    const offers = await this.hallApi.inbox(base, g.employeeId, this.cfg.hall.secret)
    for (const offer of offers.filter((o) => o.status === 'pending')) {
      if ((g.acceptPolicy || 'auto') !== 'auto') continue // manual：留待提供方人工确认（UI 后续版本）
      const maxTasks = clampInt(offer.quota?.maxTasks, 1, 100000, 0) || 20
      const token = randomBytes(24).toString('base64url')
      g.tokens.push({ id: `hall-${offer.id}`, token, scope: 'discuss', quota: { maxTasks } })
      await saveConfig(this.cfg)
      await this.hallApi.respondOffer(base, offer.id, {
        secret: this.cfg.hall.secret,
        accept: true,
        participantToken: token,
        gatewayUrl: this.effectiveGatewayUrl(base),
      })
      console.log(`[ai-roundtable] 已接受雇佣要约 ${offer.id}（角色 ${offer.slotRole || '未定'}，配额 ${maxTasks} 任务）`)
    }
  }

  /** 雇佣方：跟踪已发要约；接单后自动把远程员工装进 providers + participants。 */
  async hallTrackOffers(base) {
    for (const po of this.pendingOffers) {
      if (po.status !== 'pending') continue
      let offer
      try {
        offer = await this.hallApi.getOffer(base, po.id, po.offerSecret)
      } catch {
        continue
      }
      if (offer.status === 'accepted' && offer.acceptance?.participantToken) {
        if (await this.installHiredEmployee(po, offer)) {
          po.status = 'installed'
          console.log(`[ai-roundtable] 要约 ${po.id} 已接单，远程员工「${po.employee?.name || po.employeeId}」已加入参与者`)
        } else {
          po.status = 'rejected'
        }
        await this.trustCacheSave()
      } else if (offer.status === 'declined') {
        po.status = 'declined'
        await this.trustCacheSave()
      }
    }
    // 反馈补写：大厅恢复后重发此前排队的验收反馈（最终一致）
    for (const po of this.pendingOffers) {
      if (po.status !== 'installed' || po.feedbackSent || !po.pendingFeedback) continue
      try {
        await this.hallApi.sendFeedback(base, po.id, { secret: po.offerSecret, ...po.pendingFeedback })
        po.feedbackSent = true
        delete po.pendingFeedback
        console.log(`[ai-roundtable] 要约 ${po.id} 的验收反馈已补写回大厅`)
      } catch (err) {
        if (/已写过反馈/.test(String(err?.message || err))) {
          po.feedbackSent = true
          delete po.pendingFeedback
        }
      }
    }
    await this.hallAddressRefresh(base)
  }

  /** 地址热更新（RFC-002 §5.2）：员工在大厅登记的 gatewayUrl 变更时，验签同 nodeId 后更新本地 provider。 */
  async hallAddressRefresh(base) {
    if (Date.now() - (this.hallLastRefresh || 0) < 60000) return
    this.hallLastRefresh = Date.now()
    const targets = this.pendingOffers.filter((po) => po.status === 'installed' && po.employeeId)
    if (!targets.length) return
    let employees
    try {
      employees = await this.hallApi.listEmployees(base, {})
    } catch {
      return
    }
    for (const po of targets) {
      const emp = (Array.isArray(employees) ? employees : []).find((e) => e.id === po.employeeId)
      const prov = this.cfg.providers.find((p) => p.id === `hall-${po.employeeId}`)
      if (!emp || !prov || !emp.gatewayUrl || emp.gatewayUrl === prov.baseUrl) continue
      const check = await this.verifyRemoteCard(emp.gatewayUrl)
      if (!check.ok) {
        console.warn(`[ai-roundtable] 员工「${emp.name}」地址变更的新卡片验证失败，保持旧地址：${check.reason}`)
        continue
      }
      if (prov.nodeId && check.nodeId && prov.nodeId !== check.nodeId) {
        console.warn(`[ai-roundtable] 员工「${emp.name}」地址变更后 nodeId 不一致（${prov.nodeId} → ${check.nodeId}），拒绝热更新`)
        continue
      }
      console.log(`[ai-roundtable] 员工「${emp.name}」网关地址已更新：${prov.baseUrl} → ${emp.gatewayUrl}`)
      prov.baseUrl = emp.gatewayUrl
      await saveConfig(this.cfg)
      this.broadcast('state', this.snapshot())
    }
  }

  /** 安装远程员工前做身份验证（RFC-002 阶段 A + REVIEW-v1 P1-2 验证模式）；验证失败或严格模式下未验证，拒绝安装并向面板告警。 */
  async installHiredEmployee(po, offer) {
    const emp = po.employee || {}
    const providerId = `hall-${po.employeeId}`
    const mode = this.trustMode()
    const check = await this.verifyRemoteCard(offer.acceptance.gatewayUrl)
    if (!check.ok) {
      console.error(`[ai-roundtable] 远程员工「${emp.name || po.employeeId}」身份验证失败，拒绝安装：${check.reason}`)
      this.broadcast('error', { message: `远程员工「${emp.name || po.employeeId}」身份验证失败，已拒绝安装：${check.reason}` })
      return false
    }
    // 严格模式：未通过签名验证的节点不得进入可信安装流程，不静默降级（REVIEW-v1 P1-2）
    if (mode === 'strict' && !check.verified) {
      const reason = check.warning || 'Agent Card 未通过签名验证'
      console.error(`[ai-roundtable] 严格验证模式：远程员工「${emp.name || po.employeeId}」身份未验证，拒绝安装：${reason}`)
      this.broadcast('error', { message: `严格验证模式：远程员工「${emp.name || po.employeeId}」身份未验证（${reason}），已拒绝安装` })
      return false
    }
    if (check.warning) console.warn(`[ai-roundtable] ${check.warning}`)
    // 验证轨迹：模式、结果、时间、原因随 provider 持久化，UI/日志可区分 可信/未验证/验证失败
    const trust = {
      verified: check.verified === true,
      verifiedAt: Date.now(),
      verifyMode: mode,
      verifyWarning: check.warning || '',
    }
    const existing = this.cfg.providers.find((p) => p.id === providerId)
    if (existing) {
      existing.baseUrl = offer.acceptance.gatewayUrl
      existing.apiKey = offer.acceptance.participantToken
      existing.enabled = true
      delete existing.trustDisabled
      Object.assign(existing, trust)
      existing.nodeId = check.nodeId || existing.nodeId
    } else {
      this.cfg.providers.push({
        id: providerId,
        kind: 'a2a',
        label: `远程员工 · ${emp.name || po.employeeId}`,
        enabled: true,
        baseUrl: offer.acceptance.gatewayUrl,
        apiKey: offer.acceptance.participantToken,
        model: '',
        ...trust,
        nodeId: check.nodeId || '',
      })
    }
    if (!this.cfg.participants.some((p) => p.id === providerId)) {
      this.cfg.participants.push({
        id: providerId,
        name: emp.name || '远程员工',
        providerId,
        model: '',
        color: '#5cc8ff',
        enabled: true,
        role: emp.description || '',
      })
    }
    void saveConfig(this.cfg)
    this.broadcast('state', this.snapshot())
    return true
  }

  /* ---- Trust Cache（RFC-002 阶段 C）：要约与反馈的持久化，重启/大厅宕机后续存 ---- */

  /** trust-cache.json（0600，含 offerSecret 与雇佣 token，绝不外发）。 */
  async trustCacheLoad() {
    try {
      const raw = JSON.parse(await fs.readFile(TRUST_CACHE_FILE, 'utf8'))
      return raw && typeof raw === 'object' ? raw : {}
    } catch {
      return {}
    }
  }

  async trustCacheSave() {
    try {
      await fs.mkdir(STATE_DIR, { recursive: true })
      const tmp = `${TRUST_CACHE_FILE}.${process.pid}.${Date.now()}.tmp`
      await fs.writeFile(tmp, JSON.stringify({ offers: this.pendingOffers }, null, 2), { encoding: 'utf8', mode: 0o600 })
      await fs.rename(tmp, TRUST_CACHE_FILE)
    } catch {
      /* 缓存落盘失败不阻断流程 */
    }
  }

  /** 提供方 API：收件箱里待人工确认的要约（acceptPolicy=manual 的确认界面后端）。 */
  async hallInboxApi() {
    const base = this.hallBase()
    const g = this.cfg.gateway || {}
    if (!base || !this.hallApi) return { ok: false, message: '未配置大厅地址', offers: [] }
    if (!g.enabled || !g.employeeId || !this.cfg.hall.secret) return { ok: true, offers: [], note: '未启用网关上架' }
    try {
      const rows = await this.hallApi.inbox(base, g.employeeId, this.cfg.hall.secret)
      return { ok: true, offers: (Array.isArray(rows) ? rows : []).filter((o) => o.status === 'pending') }
    } catch (err) {
      return { ok: false, message: String(err?.message || err), offers: [] }
    }
  }

  /** 提供方 API：人工接单 / 拒绝。接单时签发项目级 token（与 auto 策略同一条签发路径）。 */
  async hallRespond(body) {
    const base = this.hallBase()
    const g = this.cfg.gateway || {}
    if (!base || !this.hallApi) return { ok: false, message: '未配置大厅地址' }
    if (!g.enabled || !g.employeeId) return { ok: false, message: '未启用网关或未上架员工' }
    const offerId = String(body?.offerId || '')
    if (!offerId) return { ok: false, message: '缺少 offerId' }
    try {
      if (body?.accept === true) {
        const offers = await this.hallApi.inbox(base, g.employeeId, this.cfg.hall.secret)
        const offer = (Array.isArray(offers) ? offers : []).find((o) => o.id === offerId && o.status === 'pending')
        if (!offer) return { ok: false, message: '要约不存在或已被处理' }
        const maxTasks = clampInt(offer.quota?.maxTasks, 1, 100000, 0) || 20
        const token = randomBytes(24).toString('base64url')
        g.tokens.push({ id: `hall-${offer.id}`, token, scope: 'discuss', quota: { maxTasks } })
        await saveConfig(this.cfg)
        await this.hallApi.respondOffer(base, offerId, { secret: this.cfg.hall.secret, accept: true, participantToken: token, gatewayUrl: this.effectiveGatewayUrl(base) })
        console.log(`[ai-roundtable] 人工接受雇佣要约 ${offerId}（角色 ${offer.slotRole || '未定'}，配额 ${maxTasks} 任务）`)
        return { ok: true, accepted: true }
      }
      await this.hallApi.respondOffer(base, offerId, { secret: this.cfg.hall.secret, accept: false })
      return { ok: true, accepted: false }
    } catch (err) {
      return { ok: false, message: String(err?.message || err) }
    }
  }

  /** 雇佣方 API：浏览大厅员工目录。 */
  async hallList(searchParams) {
    const base = this.hallBase()
    if (!base || !this.hallApi) return { ok: false, message: '未配置大厅地址（hall.url）', employees: [] }
    const query = {}
    if (searchParams.get('skill')) query.skill = searchParams.get('skill')
    if (searchParams.get('availability')) query.availability = searchParams.get('availability')
    return { ok: true, employees: await this.hallApi.listEmployees(base, query) }
  }

  /** 雇佣方 API：发起雇佣要约，随后由 hallTrackOffers 自动跟踪安装。 */
  async hallHire(body) {
    const base = this.hallBase()
    if (!base || !this.hallApi) return { ok: false, message: '未配置大厅地址（hall.url）' }
    const employeeId = String(body?.employeeId || '')
    if (!employeeId) return { ok: false, message: '缺少 employeeId' }
    const employees = await this.hallApi.listEmployees(base, {})
    const employee = employees.find((e) => e.id === employeeId)
    if (!employee) return { ok: false, message: '大厅里找不到该员工' }
    const offer = await this.hallApi.createOffer(base, {
      employeeId,
      projectId: this.topic || 'roundtable',
      slotRole: String(body.slotRole || ''),
      taskScope: String(body.taskScope || ''),
      quota: { maxTasks: clampInt(body.maxTasks, 1, 10000, 20) },
    })
    this.pendingOffers.push({ id: offer.id, offerSecret: offer.offerSecret, employeeId, employee, status: 'pending', createdAt: Date.now() })
    await this.trustCacheSave()
    void this.hallTrackOffers(base) // 不等下个轮询周期，先查一次
    return { ok: true, offerId: offer.id }
  }

  hallOffers() {
    return {
      ok: true,
      offers: this.pendingOffers.map(({ offerSecret, employee, ...o }) => ({ ...o, employeeName: employee?.name || '' })),
    }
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

/** 首页动态下发：注入访问令牌，页面 JS 凭它调用 /api/*（令牌不进仓库源码）。 */
async function serveIndex(res) {
  try {
    const token = await loadOrCreateToken()
    let html = await fs.readFile(join(WEB_DIR, 'index.html'), 'utf8')
    html = html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n<script>window.__RT_TOKEN__=${JSON.stringify(token)}</script>`)
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(html)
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
      // 安全前置：/api/* 必须携带访问令牌（header 或 ?token=，后者供 EventSource 使用）。
      // 没有这道门，任何网页都能跨站表单 POST 改配置 → 替换 cursor.cmd → 命令执行。
      if (path.startsWith(`${ROUTE}/api/`)) {
        const expected = await loadOrCreateToken()
        const provided = req.headers['x-roundtable-token'] || url.searchParams.get('token')
        if (!tokenMatches(provided, expected)) return json(res, 401, { ok: false, message: '未授权：缺少或错误的访问令牌' })
      }
      if (req.method === 'POST') {
        if (!requestOriginOk(req)) return json(res, 403, { ok: false, message: '跨源请求被拒绝' })
        const ctype = String(req.headers['content-type'] || '')
        if (!ctype.startsWith('application/json')) return json(res, 415, { ok: false, message: 'Content-Type 必须是 application/json' })
      }
      // mode: gateway（提供方网关）：不走面板令牌，雇佣 token 走 Authorization: Bearer
      if (req.method === 'GET' && path === `${ROUTE}/gateway/.well-known/agent-card.json`) {
        return json(res, 200, engine.gatewayCard())
      }
      if (req.method === 'POST' && path === `${ROUTE}/gateway/a2a`) {
        const body = await readBody(req)
        // tasks/sendSubscribe 走 SSE 流式通道；tasks/send 走普通 JSON-RPC
        if (body?.method === 'tasks/sendSubscribe') return engine.handleGatewayStream(body, req.headers.authorization, res)
        return json(res, 200, await engine.handleGatewayRpc(body, req.headers.authorization))
      }
      if (req.method === 'GET') {
        if (raw === ROUTE) {
          res.writeHead(302, { Location: `${ROUTE}/` })
          return res.end()
        }
        if (path === ROUTE) return serveIndex(res)
        if (path.startsWith(`${ROUTE}/web/`)) {
          const rel = normalize(path.slice(`${ROUTE}/web/`.length)).replace(/^([/\\])+/, '')
          if (rel.includes('..')) return json(res, 400, { ok: false })
          return serveStatic(res, join(WEB_DIR, rel))
        }
        if (path === `${ROUTE}/api/state`) return json(res, 200, engine.snapshot())
        if (path === `${ROUTE}/api/export`) return json(res, 200, { markdown: engine.exportMarkdown() })
        if (path === `${ROUTE}/api/llm/models`) return json(res, 200, await engine.dshModels())
        if (path === `${ROUTE}/api/hall/employees`) return json(res, 200, await engine.hallList(url.searchParams))
        if (path === `${ROUTE}/api/hall/offers`) return json(res, 200, engine.hallOffers())
        if (path === `${ROUTE}/api/hall/inbox`) return json(res, 200, await engine.hallInboxApi())
        if (path === `${ROUTE}/api/artifacts`) return json(res, 200, { ok: true, files: await engine.artifactList() })
        if (path === `${ROUTE}/api/artifact`) return json(res, 200, await engine.artifactReadApi(url.searchParams.get('path')))
        if (path === `${ROUTE}/api/board`) return json(res, 200, { ok: true, board: engine.board || { tasks: [] } })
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
        if (path === `${ROUTE}/api/resume`) return json(res, 200, await engine.resume())
        if (path === `${ROUTE}/api/stop`) return json(res, 200, engine.stop())
        if (path === `${ROUTE}/api/reset`) return json(res, 200, await engine.reset())
        if (path === `${ROUTE}/api/say`) return json(res, 200, await engine.say(body.text))
        if (path === `${ROUTE}/api/config`) return json(res, 200, await engine.saveConfigFrom(body))
        if (path === `${ROUTE}/api/provider/test`) return json(res, 200, await engine.testProvider(body.providerId))
        if (path === `${ROUTE}/api/hall/hire`) return json(res, 200, await engine.hallHire(body))
        if (path === `${ROUTE}/api/board/task`) {
          const r = await engine.updateBoardTask(body)
          return json(res, r.code || (r.ok ? 200 : 400), r)
        }
        if (path === `${ROUTE}/api/hall/feedback`) return json(res, 200, await engine.hallFeedback(body))
        if (path === `${ROUTE}/api/hall/respond`) return json(res, 200, await engine.hallRespond(body))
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
      shared.engine?.stopHallLoops?.()
      shared.engine?.stop?.()
      shared.engine = null
    }
  })
}

export { Engine }
