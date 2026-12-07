/**
 * Provider 适配器：本机 Cursor CLI（kind = cursor）
 *
 * 以子进程方式调用 `agent -p --output-format stream-json`，解析行分隔 JSON 事件流。
 * 默认 --mode ask（只读），冷启动 30–90s，对可重试错误自动重试。
 *
 * 适配器契约见 provider-dsh.js 头部注释。
 */
import { spawn } from 'node:child_process'

export const kind = 'cursor'

export function ready(env, p, prov) {
  const cmd = env.expandEnv(prov.cmd || '')
  // 廉价的同步检查（存在性校验在 dispatch 前的 assertSafeCmdPath 里做）
  // Windows 要求可执行扩展名；macOS/Linux 的 cursor-agent 通常是无扩展名脚本
  return Boolean(cmd) && !/[&|<>^"]/.test(cmd) && (process.platform !== 'win32' || /\.(cmd|bat|exe)$/i.test(cmd))
}

export async function dispatch(env, p, prov, prompt, hooks) {
  const attempts = env.clampInt(prov.retries ?? 3, 1, 6, 3)
  let lastErr
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await cursorOnce(env, p, prov, prompt, hooks)
    } catch (err) {
      lastErr = err
      const msg = String(err?.message || err)
      // 可重试：连接中断 / 超时；用户主动停止由 hooks.signal 排除
      const retryable = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|timeout|超时/i.test(msg)
      if (attempt < attempts && retryable && !hooks.signal?.aborted) {
        hooks.onNote(`连接中断，${2 * attempt}s 后第 ${attempt + 1} 次重试…`)
        await env.sleep(2000 * attempt)
        continue
      }
      throw err
    }
  }
  throw lastErr
}

async function cursorOnce(env, p, prov, prompt, hooks) {
  const cmd = env.expandEnv(prov.cmd || '')
  await env.assertSafeCmdPath(cmd)
  return new Promise((resolvePromise, reject) => {
    const workspace = env.expandEnv(prov.workspace || '') || process.cwd()
    if (/[&|<>^"]/.test(workspace)) return reject(new Error('Cursor workspace 路径包含非法字符（& | < > ^ "）'))
    const model = p.cursorModel || prov.model
    const cliArgs = ['-p', '--output-format', 'stream-json', '--stream-partial-output', '--mode', prov.mode || 'ask', '--workspace', workspace, '--trust']
    if (model) cliArgs.push('--model', model)
    const childEnv = { ...process.env }
    delete childEnv.ELECTRON_RUN_AS_NODE
    // Windows 经 cmd.exe /c 调 .cmd/.bat；POSIX 直接执行（数组传参，无 shell 注入面）
    const proc = process.platform === 'win32'
      ? spawn('cmd.exe', ['/c', cmd, ...cliArgs], { env: childEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(cmd, cliArgs, { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
    // 外部停止信号（含网关 SSE 客户端断连）→ 杀掉子进程，不白烧模型
    const onAbort = () => {
      try { proc.kill() } catch { /* ignore */ }
      reject(new Error('已停止'))
    }
    if (hooks.signal) {
      if (hooks.signal.aborted) onAbort()
      else hooks.signal.addEventListener('abort', onAbort, { once: true })
    }
    let buf = ''
    let text = ''
    let streamed = ''
    let stderr = ''
    const timeout = setTimeout(() => {
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
      reject(new Error('Cursor CLI 超时'))
    }, env.clampInt(prov.timeoutMs ?? 420000, 30000, 900000, 420000))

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
            // --stream-partial-output 的 assistant 事件是累积快照而非增量；
            // 前端按追加渲染，这里只广播相对上一份快照的差量，避免成段重复
            const delta = piece.startsWith(streamed) ? piece.slice(streamed.length) : piece
            streamed = piece
            text = piece
            if (delta) hooks.onDelta(delta)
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
      if (hooks.signal) hooks.signal.removeEventListener('abort', onAbort)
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
