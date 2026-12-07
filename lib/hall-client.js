/**
 * HallClient：插件与「AI 员工大厅」服务的交互层（RFC-001 阶段 3）。
 *
 * 提供方：publishEmployee（上架）+ inbox/respondOffer（接单）；
 * 雇佣方：listEmployees（选人）+ createOffer/getOffer（要约跟踪）+ sendFeedback（验收写回）。
 *
 * 只做 HTTP 与错误处理，不持有状态；身份凭据（secret / offerSecret）由调用方管理。
 */

async function req(base, method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.message || `大厅 HTTP ${res.status}`)
  return data
}

const qs = (obj) => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v))
  }
  const s = p.toString()
  return s ? `?${s}` : ''
}

/** 雇佣方：浏览员工目录（可按 skill / availability 过滤）。 */
export const listEmployees = (base, query = {}) => req(base, 'GET', `/employees${qs(query)}`)

/** 提供方：上架或更新员工（更新需携带首次上架签发的 secret）。返回 { id, secret? }。 */
export const publishEmployee = (base, card) => req(base, 'POST', '/employees', card)

/** 雇佣方：发起雇佣要约。返回 { id, offerSecret }（offerSecret 用于查回执与写反馈）。 */
export const createOffer = (base, offer) => req(base, 'POST', '/offers', offer)

/** 雇佣方：查询要约状态与接单回执。 */
export const getOffer = (base, id, offerSecret) => req(base, 'GET', `/offers/${id}${qs({ secret: offerSecret })}`)

/** 提供方：收件箱（自己员工收到的要约列表）。 */
export const inbox = (base, employeeId, secret) => req(base, 'GET', `/offers/inbox${qs({ employeeId, secret })}`)

/** 提供方：响应要约。accept 时必须带 participantToken（项目级雇佣凭据，由提供方签发）。 */
export const respondOffer = (base, id, payload) => req(base, 'POST', `/offers/${id}/respond`, payload)

/** 雇佣方：验收反馈（accepted + 可选 1-5 分 rating），写回员工履历。每个要约限一次。 */
export const sendFeedback = (base, id, payload) => req(base, 'POST', `/offers/${id}/feedback`, payload)
