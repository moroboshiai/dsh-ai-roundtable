/**
 * 零依赖 WebSocket 服务端（RFC 6455 最小子集，RFC-002 阶段 D 反向隧道用）。
 *
 * 只实现隧道 relay 需要的部分：
 *   - 握手（Sec-WebSocket-Accept）
 *   - 帧解码：client→server 必带 mask，支持 16/64 位扩展长度、TCP 分段重组、continuation 分片
 *   - 帧编码：server→client 不 mask
 *   - ping → 自动回 pong；close 握手
 *
 * 不做：扩展协商（permessage-deflate 等）、子协议、二进制消息语义（收到也按字节上抛）。
 */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/**
 * 在 http server 的 'upgrade' 事件里接管 socket，完成 WS 握手。
 * 失败返回 null（socket 已销毁）；成功返回 WsConnection。
 *   事件：'message'(string) / 'pong' / 'close'
 */
export function acceptWebSocket(req, socket, { maxMessage = 8 * 1024 * 1024 } = {}) {
  const key = String(req.headers['sec-websocket-key'] || '')
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.destroy()
    return null
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )
  socket.setNoDelay(true)
  return new WsConnection(socket, maxMessage)
}

class WsConnection extends EventEmitter {
  constructor(socket, maxMessage) {
    super()
    this.socket = socket
    this.maxMessage = maxMessage
    this.closed = false
    this.buf = Buffer.alloc(0)
    this.frag = null // { chunks: [], size }
    socket.on('data', (chunk) => {
      if (this.closed) return
      try {
        this.#onData(chunk)
      } catch {
        this.close()
      }
    })
    const onClose = () => {
      if (this.closed) return
      this.closed = true
      this.emit('close')
    }
    socket.on('close', onClose)
    socket.on('end', onClose)
    socket.on('error', onClose)
  }

  sendText(text) {
    if (this.closed) return
    this.#sendFrame(0x1, Buffer.from(String(text), 'utf8'))
  }

  sendJson(obj) {
    this.sendText(JSON.stringify(obj))
  }

  ping() {
    if (this.closed) return
    this.#sendFrame(0x9, Buffer.alloc(0))
  }

  close() {
    if (this.closed) return
    try {
      this.#sendFrame(0x8, Buffer.alloc(0))
    } catch {
      /* ignore */
    }
    this.closed = true
    try {
      this.socket.end()
    } catch {
      /* ignore */
    }
    this.emit('close')
  }

  #onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    for (;;) {
      const frame = this.#parseFrame()
      if (!frame) break
      this.#handleFrame(frame)
      if (this.closed) return
    }
  }

  #parseFrame() {
    const b = this.buf
    if (b.length < 2) return null
    const fin = (b[0] & 0x80) !== 0
    const opcode = b[0] & 0x0f
    const masked = (b[1] & 0x80) !== 0
    let len = b[1] & 0x7f
    let off = 2
    if (len === 126) {
      if (b.length < 4) return null
      len = b.readUInt16BE(2)
      off = 4
    } else if (len === 127) {
      if (b.length < 10) return null
      const big = b.readBigUInt64BE(2)
      if (big > BigInt(this.maxMessage)) return this.close() && null
      len = Number(big)
      off = 10
    }
    if (len > this.maxMessage) return this.close() && null
    let mask = null
    if (masked) {
      if (b.length < off + 4) return null
      mask = b.subarray(off, off + 4)
      off += 4
    }
    if (b.length < off + len) return null
    let payload
    if (mask) {
      payload = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i++) payload[i] = b[off + i] ^ mask[i & 3]
    } else {
      payload = Buffer.from(b.subarray(off, off + len))
    }
    this.buf = b.subarray(off + len)
    return { fin, opcode, payload }
  }

  #handleFrame({ fin, opcode, payload }) {
    switch (opcode) {
      case 0x8: // close
        this.close()
        return
      case 0x9: // ping → pong
        this.#sendFrame(0xa, payload)
        return
      case 0xa: // pong
        this.emit('pong')
        return
      case 0x0: // continuation
        if (!this.frag) return this.close()
        this.frag.chunks.push(payload)
        this.frag.size += payload.length
        if (this.frag.size > this.maxMessage) return this.close()
        if (fin) {
          const whole = Buffer.concat(this.frag.chunks)
          this.frag = null
          this.emit('message', whole.toString('utf8'))
        }
        return
      case 0x1: // text
      case 0x2: // binary（隧道只用文本，但按字节上抛无害）
        if (!fin) {
          this.frag = { chunks: [payload], size: payload.length }
          return
        }
        this.emit('message', payload.toString('utf8'))
        return
      default:
        this.close()
    }
  }

  #sendFrame(opcode, payload) {
    const len = payload.length
    let header
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len])
    } else if (len < 65536) {
      header = Buffer.allocUnsafe(4)
      header[0] = 0x80 | opcode
      header[1] = 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.allocUnsafe(10)
      header[0] = 0x80 | opcode
      header[1] = 127
      header.writeBigUInt64BE(BigInt(len), 2)
    }
    this.socket.write(Buffer.concat([header, payload]))
  }
}
