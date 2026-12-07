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

export async function startHall({ port = 50070, host = '127.0.0.1', dataFile } = {}) {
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

  /* ---- 路由 ---- */

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const path = url.pathname.replace(/\/+$/, '') || '/'
    try {
      if (req.method === 'GET' && path === '/health') return json(res, 200, { ok: true, version: VERSION, employees: Object.keys(data.employees).length, offers: Object.keys(data.offers).length })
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
  return { server, port: server.address().port, host, dataFile }
}

// CLI：node hall/server.mjs [port] [dataFile]
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.argv[2] || 50070)
  const dataFile = process.argv[3]
  const { port: p, host, dataFile: f } = await startHall({ port, dataFile })
  console.log(`AI 员工大厅 v${VERSION}：http://${host}:${p}  （数据：${f}）`)
}
