#!/usr/bin/env node
/**
 * AI 员工大厅（Hall Service · 最小实现，RFC-001 阶段 3）
 *
 * 平台层中立服务，只做三件事：
 *   1. 员工目录：提供方上架/维护 AI 员工（Agent Card 扩展），雇佣方按技能检索；
 *   2. 雇佣握手中转：要约 → 提供方接单/拒绝 → 回执（雇佣 token 由提供方签发，大厅只存证不过手模型流量）；
 *   3. 履历信誉：验收反馈写回员工的 tasks / acceptRate / rating。
 *
 * 零依赖、单文件、JSON 落盘（原子写）。默认监听 127.0.0.1:50070：
 *
 *   node hall/server.mjs [port] [dataFile]
 *
 * 也可作为模块嵌入测试：const { startHall } = await import('./server.mjs')
 *
 * 安全说明：员工记录用 secret 做写保护（首次上架签发，更新/接单需出示）；
 * 要约用 offerSecret 做读保护（仅雇佣方可查回执与写反馈）。大厅被攻破
 * 不泄漏任何可用模型凭据（D7：凭据责任在提供方）。
 */
import { createServer } from 'node:http'
import { promises as fs } from 'node:fs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acceptWebSocket } from './ws.mjs'

const VERSION = '0.1.0'

function secretMatches(a, b) {
  if (!a || !b) return false
  const x = Buffer.from(String(a))
  const y = Buffer.from(String(b))
  return x.length === y.length && timingSafeEqual(x, y)
}

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

function readBody(req) {
  return new Promise((resolvePromise, reject) => {
    let data = ''
    req.on('data', (c) => {
      data += c
      if (data.length > 500_000) reject(new Error('body too large'))
    })
    req.on('end', () => {
      try {
        resolvePromise(data ? JSON.parse(data) : {})
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

/** 读原始字节（隧道 relay 转发用，不解析 JSON）。上限 8MB。 */
function readRawBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolvePromise, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolvePromise(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** 员工公开视图：绝不外泄写保护 secret。 */
function publicEmployee(e) {
  const { secret, ...pub } = e
  const r = e.reputation || {}
  return {
    ...pub,
    reputation: {
      tasks: r.tasks || 0,
      accepted: r.accepted || 0,
      acceptRate: r.tasks ? (r.accepted || 0) / r.tasks : null,
      rating: r.ratingCount ? Math.round((r.ratingSum / r.ratingCount) * 10) / 10 : null,
      ratingCount: r.ratingCount || 0,
    },
  }
}

export async function startHall({ port = 50070, host = '127.0.0.1', dataFile, tunnelMaxPending = 64 } = {}) {
  dataFile = dataFile || join(process.cwd(), 'hall-data.json')
  let data = { employees: {}, offers: {} }
  try {
    const raw = JSON.parse(await fs.readFile(dataFile, 'utf8'))
    if (raw && typeof raw === 'object') data = { employees: raw.employees || {}, offers: raw.offers || {} }
  } catch {
    /* 首次启动 */
  }

  async function persist() {
    const tmp = `${dataFile}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    await fs.mkdir(dirname(dataFile), { recursive: true })
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
    // Windows 上杀软/搜索索引会短暂占用目标文件导致 rename EPERM，重试几次即可
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(tmp, dataFile)
        return
      } catch (err) {
        if ((err?.code === 'EPERM' || err?.code === 'EACCES') && attempt < 5) {
          await new Promise((r) => setTimeout(r, 80 * (attempt + 1)))
          continue
        }
        throw err
      }
    }
  }

  /* ---- 员工目录 ---- */

  async function publish(body, res) {
    const id = String(body.id || '').trim() || `emp-${randomBytes(4).toString('hex')}`
    const existing = data.employees[id]
    if (existing && !secretMatches(body.secret, existing.secret)) {
      return json(res, 403, { ok: false, message: 'secret 错误：只有上架者本人能更新该员工' })
    }
    // 写保护 secret：首次上架优先采用提供方自携的（≥16 字符），否则由大厅签发并返回
    const secret = existing ? existing.secret : typeof body.secret === 'string' && body.secret.length >= 16 ? body.secret : randomBytes(24).toString('base64url')
    data.employees[id] = {
      id,
      secret,
      name: String(body.name || existing?.name || 'AI 员工').slice(0, 80),
      description: String(body.description ?? existing?.description ?? '').slice(0, 2000),
      skills: Array.isArray(body.skills) ? body.skills.map(String).slice(0, 20) : existing?.skills || [],
      availability: ['open', 'busy', 'closed'].includes(body.availability) ? body.availability : existing?.availability || 'open',
      acceptPolicy: body.acceptPolicy === 'manual' ? 'manual' : existing?.acceptPolicy || 'auto',
      gatewayUrl: String(body.gatewayUrl ?? existing?.gatewayUrl ?? '').slice(0, 500),
      modelLabel: String(body.modelLabel ?? existing?.modelLabel ?? '').slice(0, 200),
      nodeId: String(body.nodeId ?? existing?.nodeId ?? '').slice(0, 40),
      publicKey: String(body.publicKey ?? existing?.publicKey ?? '').slice(0, 200),
      reputation: existing?.reputation || { tasks: 0, accepted: 0, ratingSum: 0, ratingCount: 0 },
      createdAt: existing?.createdAt || Date.now(),
      updatedAt: Date.now(),
    }
    await persist()
    return json(res, 200, { ok: true, id, ...(existing ? {} : { secret }) })
  }

  function list(url, res) {
    const skill = url.searchParams.get('skill')
    const availability = url.searchParams.get('availability')
    let rows = Object.values(data.employees)
    if (skill) rows = rows.filter((e) => (e.skills || []).includes(skill))
    if (availability) rows = rows.filter((e) => e.availability === availability)
    rows.sort((a, b) => b.updatedAt - a.updatedAt)
    return json(res, 200, rows.map(publicEmployee))
  }

  function getEmployee(id, res) {
    const e = data.employees[id]
    if (!e) return json(res, 404, { ok: false, message: '员工不存在' })
    return json(res, 200, publicEmployee(e))
  }

  /* ---- 雇佣握手中转 ---- */

  async function createOffer(body, res) {
    const employeeId = String(body.employeeId || '')
    if (!data.employees[employeeId]) return json(res, 404, { ok: false, message: '员工不存在' })
    const id = `off-${randomBytes(6).toString('hex')}`
    const offerSecret = randomBytes(24).toString('base64url')
    data.offers[id] = {
      id,
      offerSecret,
      employeeId,
      projectId: String(body.projectId || '').slice(0, 200),
      slotRole: String(body.slotRole || '').slice(0, 100),
      taskScope: String(body.taskScope || '').slice(0, 2000),
      quota: body.quota && typeof body.quota === 'object' ? { maxTasks: Number(body.quota.maxTasks) || 0 } : {},
      status: 'pending', // pending → accepted / declined
      acceptance: null,
      feedback: null,
      createdAt: Date.now(),
    }
    await persist()
    return json(res, 200, { ok: true, id, offerSecret })
  }

  function inbox(url, res) {
    const employeeId = url.searchParams.get('employeeId') || ''
    const e = data.employees[employeeId]
    if (!e || !secretMatches(url.searchParams.get('secret'), e.secret)) {
      return json(res, 403, { ok: false, message: 'secret 错误' })
    }
    const rows = Object.values(data.offers)
      .filter((o) => o.employeeId === employeeId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(({ offerSecret, ...o }) => o) // 收件箱不回传雇佣方的 offerSecret
    return json(res, 200, rows)
  }

  async function respondOffer(id, body, res) {
    const offer = data.offers[id]
    if (!offer) return json(res, 404, { ok: false, message: '要约不存在' })
    const e = data.employees[offer.employeeId]
    if (!e || !secretMatches(body.secret, e.secret)) return json(res, 403, { ok: false, message: 'secret 错误' })
    if (offer.status !== 'pending') return json(res, 409, { ok: false, message: `要约已处理（${offer.status}）` })
    if (body.accept) {
      const participantToken = String(body.participantToken || '')
      if (!participantToken) return json(res, 400, { ok: false, message: '接单必须携带 participantToken' })
      offer.status = 'accepted'
      offer.acceptance = { participantToken, gatewayUrl: String(body.gatewayUrl || e.gatewayUrl || '').slice(0, 500), acceptedAt: Date.now() }
    } else {
      offer.status = 'declined'
      offer.acceptance = { reason: String(body.reason || '').slice(0, 500), acceptedAt: Date.now() }
    }
    await persist()
    return json(res, 200, { ok: true, status: offer.status })
  }

  function getOffer(id, url, res) {
    const offer = data.offers[id]
    if (!offer) return json(res, 404, { ok: false, message: '要约不存在' })
    if (!secretMatches(url.searchParams.get('secret'), offer.offerSecret)) {
      return json(res, 403, { ok: false, message: 'offerSecret 错误' })
    }
    return json(res, 200, offer)
  }

  async function feedback(id, body, res) {
    const offer = data.offers[id]
    if (!offer) return json(res, 404, { ok: false, message: '要约不存在' })
    if (!secretMatches(body.secret, offer.offerSecret)) return json(res, 403, { ok: false, message: 'offerSecret 错误' })
    if (offer.status !== 'accepted') return json(res, 409, { ok: false, message: '只有已接单的要约能写反馈' })
    if (offer.feedback) return json(res, 409, { ok: false, message: '该要约已写过反馈' })
    const rating = Number(body.rating)
    offer.feedback = { accepted: body.accepted !== false, rating: Number.isFinite(rating) ? Math.min(5, Math.max(1, rating)) : null, comment: String(body.comment || '').slice(0, 1000), at: Date.now() }
    const e = data.employees[offer.employeeId]
    if (e) {
      const r = e.reputation || (e.reputation = { tasks: 0, accepted: 0, ratingSum: 0, ratingCount: 0 })
      r.tasks++
      if (offer.feedback.accepted) r.accepted++
      if (offer.feedback.rating) {
        r.ratingSum += offer.feedback.rating
        r.ratingCount++
      }
    }
    await persist()
    return json(res, 200, { ok: true })
  }

  /* ---- 反向隧道 relay（RFC-002 阶段 D） ----
   * NAT/防火墙后的节点主动出站连 /tunnel/connect（WebSocket，employeeId+secret 鉴权），
   * 大厅把 /tunnel/<employeeId>/* 的 HTTP 请求封装成 WS 消息推给节点，节点本地处理后流式回传。
   * 多路复用：一条 WS 上并发多个请求，用 id 关联。relay 只做转发，不解析任务内容（D10：明文 relay 是明示的信任假设）。 */

  const tunnels = new Map() // employeeId → { conn, pending: Map<reqId, {res, timer}>, lastPong }

  function relayMessage(tun, msg) {
    const p = tun.pending.get(msg.id)
    if (!p) return
    if (msg.type === 'res-start') {
      if (p.timer) {
        clearTimeout(p.timer)
        p.timer = null
      }
      const headers = msg.headers && typeof msg.headers === 'object' ? msg.headers : {}
      delete headers['transfer-encoding'] // 分块编码由本端重新组织
      delete headers.connection
      p.res.writeHead(Number(msg.status) || 200, headers)
    } else if (msg.type === 'res-chunk') {
      if (msg.data) p.res.write(Buffer.from(String(msg.data), 'base64'))
    } else if (msg.type === 'res-end') {
      tun.pending.delete(msg.id)
      if (p.timer) clearTimeout(p.timer)
      if (msg.data) p.res.write(Buffer.from(String(msg.data), 'base64'))
      p.res.end()
    }
  }

  function relayRequest(employeeId, sub, url, req, res) {
    const tun = tunnels.get(employeeId)
    if (!tun) return json(res, 503, { ok: false, message: '该员工的节点隧道未连接（提供方离线或尚未建立反向隧道）' })
    // 背压（REVIEW-v1 P1-4）：每条隧道的待响应请求有界，超限快速失败，不静默积压
    if (tun.pending.size >= tunnelMaxPending) return json(res, 429, { ok: false, message: `该员工的隧道待响应请求已达上限（${tunnelMaxPending}），请稍后重试` })
    return (async () => {
      const raw = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' ? await readRawBody(req) : Buffer.alloc(0)
      const id = `r-${randomBytes(8).toString('hex')}`
      // 首字节超时 60s；进入流式后不设总超时（SSE 任务可能分钟级），隧道断开由 close 兜底
      const timer = setTimeout(() => {
        if (tun.pending.delete(id)) json(res, 504, { ok: false, message: '隧道对端响应超时' })
      }, 60000)
      tun.pending.set(id, { res, timer })
      // /tunnel/<empId>/x/y → 节点侧的 /ai-roundtable/gateway/x/y
      const target = `/ai-roundtable/gateway${sub === '/' ? '' : sub}${url.search || ''}`
      tun.conn.sendJson({
        type: 'req',
        id,
        method: req.method,
        path: target,
        headers: {
          'content-type': String(req.headers['content-type'] || ''),
          authorization: String(req.headers.authorization || ''),
          accept: String(req.headers.accept || ''),
        },
        body: raw.length ? raw.toString('base64') : '',
      })
    })().catch((err) => json(res, 500, { ok: false, message: String(err?.message || err) }))
  }

  /* ---- 路由 ---- */

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const path = url.pathname.replace(/\/+$/, '') || '/'
    try {
      if (req.method === 'GET' && path === '/health') return json(res, 200, { ok: true, version: VERSION, employees: Object.keys(data.employees).length, offers: Object.keys(data.offers).length, tunnels: tunnels.size })
      const tunMatch = url.pathname.match(/^\/tunnel\/([\w-]+)(\/.*)?$/)
      if (tunMatch) return relayRequest(tunMatch[1], tunMatch[2] || '/', url, req, res)
      if (req.method === 'POST' && path === '/employees') return publish(await readBody(req), res)
      if (req.method === 'GET' && path === '/employees') return list(url, res)
      const empMatch = path.match(/^\/employees\/([\w-]+)$/)
      if (req.method === 'GET' && empMatch) return getEmployee(empMatch[1], res)
      if (req.method === 'POST' && path === '/offers') return createOffer(await readBody(req), res)
      if (req.method === 'GET' && path === '/offers/inbox') return inbox(url, res)
      const respMatch = path.match(/^\/offers\/([\w-]+)\/respond$/)
      if (req.method === 'POST' && respMatch) return respondOffer(respMatch[1], await readBody(req), res)
      const fbMatch = path.match(/^\/offers\/([\w-]+)\/feedback$/)
      if (req.method === 'POST' && fbMatch) return feedback(fbMatch[1], await readBody(req), res)
      const offerMatch = path.match(/^\/offers\/([\w-]+)$/)
      if (req.method === 'GET' && offerMatch) return getOffer(offerMatch[1], url, res)
      return json(res, 404, { ok: false, message: 'not found' })
    } catch (err) {
      return json(res, 500, { ok: false, message: String(err?.message || err) })
    }
  })

  await new Promise((r) => server.listen(port, host, r))

  /* ---- 隧道接入：WebSocket upgrade ---- */
  server.on('upgrade', (req, socket) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      if (url.pathname.replace(/\/+$/, '') !== '/tunnel/connect') return socket.destroy()
      const employeeId = url.searchParams.get('employeeId') || ''
      const e = data.employees[employeeId]
      if (!e || !secretMatches(url.searchParams.get('secret'), e.secret)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return socket.destroy()
      }
      const conn = acceptWebSocket(req, socket)
      if (!conn) return
      const old = tunnels.get(employeeId)
      if (old) old.conn.close() // 同一员工新连接顶掉旧连接（重连场景）
      const tun = { conn, pending: new Map(), lastPong: Date.now() }
      tunnels.set(employeeId, tun)
      conn.on('message', (text) => {
        let msg
        try {
          msg = JSON.parse(text)
        } catch {
          return
        }
        relayMessage(tun, msg)
      })
      conn.on('pong', () => {
        tun.lastPong = Date.now()
      })
      conn.on('close', () => {
        if (tunnels.get(employeeId) === tun) tunnels.delete(employeeId)
        for (const [id, p] of tun.pending) {
          if (p.timer) clearTimeout(p.timer)
          try {
            json(p.res, 502, { ok: false, message: '节点隧道中断' })
          } catch {
            /* ignore */
          }
          tun.pending.delete(id)
        }
      })
      console.log(`[hall] 员工 ${employeeId} 的反向隧道已建立（共 ${tunnels.size} 条）`)
    } catch {
      socket.destroy()
    }
  })

  // 心跳：25s 一次 ping，75s 无 pong 判定死亡并断开（节点侧会自动重连）
  const pingTimer = setInterval(() => {
    for (const tun of tunnels.values()) {
      if (Date.now() - tun.lastPong > 75000) {
        tun.conn.close()
      } else {
        tun.conn.ping()
      }
    }
  }, 25000)
  server.on('close', () => clearInterval(pingTimer))

  return { server, port: server.address().port, host, dataFile, tunnels }
}

// CLI：node hall/server.mjs [port] [dataFile] [host]
//   跨机部署时 host 传 0.0.0.0（默认 127.0.0.1 仅本机）；也可用环境变量 HALL_HOST 指定。
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.argv[2] || 50070)
  const dataFile = process.argv[3]
  const host = process.argv[4] || process.env.HALL_HOST || '127.0.0.1'
  const { port: p, host: h, dataFile: f } = await startHall({ port, dataFile, host })
  console.log(`AI 员工大厅 v${VERSION}：http://${h}:${p}  （数据：${f}）`)
}
