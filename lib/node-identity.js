/**
 * 节点身份（RFC-002 阶段 A）：Ed25519 密钥对 + 签名 Agent Card + TOFU 信任缓存。
 *
 * - Node ID = 'nd_' + sha256(publicKey) 前 24 位 hex；身份与网络地址解绑。
 * - 私钥存 <stateDir>/node-key.json（0600，不进快照/导出）。
 * - Agent Card 整体签名：canonical JSON（键排序）→ ed25519。
 * - 雇佣方 TOFU：首次记录 nodeId→publicKey；此后同 nodeId 公钥变更即拒绝（可能中间人，也可能提供方丢私钥，需人工确认）。
 */
import { createHash, generateKeyPairSync, sign as edSign, verify as edVerify, createPublicKey, createPrivateKey } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'

/** 稳定序列化：对象键递归排序，确保签名双方对同一对象得到同一字节串。 */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
}

export function nodeIdFromPublicKey(publicKeyB64) {
  return `nd_${createHash('sha256').update(String(publicKeyB64)).digest('hex').slice(0, 24)}`
}

/** 载入或生成节点身份。返回 { nodeId, publicKey（base64 spki）, key（私钥 KeyObject） }。 */
export async function loadOrCreateIdentity(stateDir) {
  const file = join(stateDir, 'node-key.json')
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8'))
    const key = createPrivateKey({ key: Buffer.from(raw.privateKey, 'base64'), format: 'der', type: 'pkcs8' })
    const nodeId = nodeIdFromPublicKey(raw.publicKey)
    if (raw.nodeId && raw.nodeId !== nodeId) throw new Error('node-key.json 的 nodeId 与公钥不匹配')
    return { nodeId, publicKey: raw.publicKey, key }
  } catch (err) {
    if (err.code !== 'ENOENT' && !/ENOENT/.test(String(err))) throw err
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    const privB64 = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
    const identity = { nodeId: nodeIdFromPublicKey(pubB64), publicKey: pubB64, privateKey: privB64, createdAt: Date.now() }
    await fs.mkdir(stateDir, { recursive: true })
    await fs.writeFile(file, JSON.stringify(identity, null, 2), { encoding: 'utf8', mode: 0o600 })
    return { nodeId: identity.nodeId, publicKey: pubB64, key: privateKey }
  }
}

/** 给 Agent Card 附加身份字段并签名（返回新对象，不改入参）。 */
export function signCard(identity, card) {
  const body = { ...card, nodeId: identity.nodeId, publicKey: identity.publicKey, issuedAt: Math.floor(Date.now() / 1000) }
  delete body.signature
  const signature = edSign(null, Buffer.from(canonical(body), 'utf8'), identity.key).toString('base64')
  return { ...body, signature }
}

/**
 * 验证签名 Agent Card。返回 { ok, unsigned?, nodeId?, publicKey?, reason? }。
 * 无签名（旧版网关）返回 ok:true + unsigned:true，由调用方决定降级策略。
 */
export function verifyCard(card) {
  if (!card || typeof card !== 'object') return { ok: false, reason: '卡片为空' }
  if (!card.signature) return { ok: true, unsigned: true, nodeId: card.nodeId || null }
  const { signature, publicKey, nodeId, ...body } = card
  if (!publicKey || !nodeId) return { ok: false, reason: '签名卡片缺少 publicKey / nodeId' }
  if (nodeIdFromPublicKey(publicKey) !== nodeId) return { ok: false, reason: 'nodeId 与公钥不匹配' }
  try {
    const pub = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    const bodyWithId = { ...body, nodeId, publicKey }
    const ok = edVerify(null, Buffer.from(canonical(bodyWithId), 'utf8'), pub, Buffer.from(signature, 'base64'))
    return ok ? { ok: true, nodeId, publicKey } : { ok: false, reason: '签名校验失败（卡片被篡改或非该节点签发）' }
  } catch (err) {
    return { ok: false, reason: `签名验证异常：${err?.message || err}` }
  }
}

/** TOFU 信任缓存：<stateDir>/known-nodes.json，{ nodeId: { publicKey, firstSeen, lastSeen } }。 */
export async function loadKnownNodes(stateDir) {
  try {
    const raw = JSON.parse(await fs.readFile(join(stateDir, 'known-nodes.json'), 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

export async function saveKnownNodes(stateDir, known) {
  const file = join(stateDir, 'known-nodes.json')
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fs.mkdir(stateDir, { recursive: true })
  await fs.writeFile(tmp, JSON.stringify(known, null, 2), 'utf8')
  await fs.rename(tmp, file)
}

/**
 * TOFU 校验：已验证的卡片登记/比对信任缓存。
 * 返回 { ok, reason? }；ok=false 表示公钥变更（拒绝安装）。
 */
export function tofuCheck(known, verification) {
  if (!verification.ok || verification.unsigned || !verification.nodeId) return { ok: true }
  const prev = known[verification.nodeId]
  if (prev && prev.publicKey !== verification.publicKey) {
    return { ok: false, reason: `节点 ${verification.nodeId} 的公钥与首次记录不一致——可能是中间人攻击，也可能是提供方丢失私钥重签；人工确认后删除 known-nodes.json 中该节点` }
  }
  known[verification.nodeId] = {
    publicKey: verification.publicKey,
    firstSeen: prev?.firstSeen || Date.now(),
    lastSeen: Date.now(),
  }
  return { ok: true }
}
