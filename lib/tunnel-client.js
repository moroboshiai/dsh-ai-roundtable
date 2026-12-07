/**
 * 反向隧道客户端（RFC-002 阶段 D · 提供方节点侧）。
 *
 * 节点主动出站连接大厅 relay（WebSocket），大厅把雇佣方打到
 * /tunnel/<employeeId>/* 的 HTTP 请求推下来，本客户端把它转成对本地
 * 网关路由处理器的直接调用，再把响应（含 SSE 流式增量）分块回传。
 *
 * 收益：NAT/防火墙后的个人机器无需公网地址、无需开任何监听端口，
 * 也能作为提供方被雇佣。雇佣方侧零感知（relay 地址就是普通的网关 baseUrl）。
 *
 * 协议（文本帧，JSON）：
 *   大厅 → 节点：{ type:'req', id, method, path, headers, body(base64) }
 *   节点 → 大厅：{ type:'res-start', id, status, headers }
 *                { type:'res-chunk', id, data(base64) }*
 *                { type:'res-end',   id, data?(base64) }
 *
 * 断线指数退避重连（1s → 30s 封顶），直到 stop()。
 */
import { Readable } from 'node:stream'

export function startTunnelClient({ url, handler, onState }) {
  let stopped = false
  let ws = null
  let attempt = 0
  let timer = null
  let state = 'connecting'

  function setState(s) {
    if (state === s) return
    state = s
    try {
      onState?.(s)
    } catch {
      /* ignore */
    }
  }

  function send(obj) {
    try {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj))
    } catch {
      /* ignore */
    }
  }

  /** 把大厅 relay 下来的请求转成对本地网关 handler 的调用（不经过任何本地端口）。 */
  async function dispatch(msg) {
    const bodyBuf = msg.body ? Buffer.from(String(msg.body), 'base64') : null
    const req = Readable.from(bodyBuf ? [bodyBuf] : [])
    req.method = msg.method || 'GET'
    req.url = msg.path || '/'
    req.headers = {}
    for (const [k, v] of Object.entries(msg.headers || {})) {
      if (v) req.headers[k.toLowerCase()] = v
    }
    let started = false
    const res = {
      writeHead(code, headers) {
        if (started) return
        started = true
        send({ type: 'res-start', id: msg.id, status: code, headers: headers || {} })
      },
      write(chunk) {
        if (!started) this.writeHead(200, {})
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        if (buf.length) send({ type: 'res-chunk', id: msg.id, data: buf.toString('base64') })
        return true
      },
      end(chunk) {
        if (chunk) this.write(chunk)
        if (!started) this.writeHead(200, {})
        send({ type: 'res-end', id: msg.id })
      },
      on() {
        return this
      },
    }
    try {
      await handler(req, res)
    } catch (err) {
      if (!started) {
        started = true
        send({ type: 'res-start', id: msg.id, status: 500, headers: { 'Content-Type': 'application/json; charset=utf-8' } })
      }
      send({
        type: 'res-end',
        id: msg.id,
        data: Buffer.from(JSON.stringify({ ok: false, message: String(err?.message || err) })).toString('base64'),
      })
    }
  }

  function schedule() {
    if (stopped) return
    setState('connecting')
    const delay = Math.min(30000, 1000 * 2 ** attempt++)
    timer = setTimeout(connect, delay)
  }

  function connect() {
    if (stopped) return
    setState('connecting')
    try {
      ws = new WebSocket(url)
    } catch {
      return schedule()
    }
    ws.addEventListener('open', () => {
      attempt = 0
      setState('connected')
      console.log('[ai-roundtable] 反向隧道已连接（节点经大厅 relay 对外服务，无公网地址）')
    })
    ws.addEventListener('message', (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '')
      } catch {
        return
      }
      if (msg?.type === 'req' && msg.id) void dispatch(msg)
    })
    ws.addEventListener('close', () => {
      ws = null
      schedule()
    })
    ws.addEventListener('error', () => {
      try {
        ws?.close()
      } catch {
        /* ignore */
      }
    })
  }

  connect()
  return {
    url,
    get state() {
      return state
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      try {
        ws?.close()
      } catch {
        /* ignore */
      }
    },
  }
}
