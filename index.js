/**
 * AI 圆桌 · DSH 插件入口（热重载外壳）
 *
 * 真正的实现在 ./lib/engine.js。外壳只做两件事：
 *   1. 声明插件元数据（name / inject）。
 *   2. 监听 lib/ 下源码的 mtime，变化时重新 import 一份新的模块实例并重建引擎，
 *      这样迭代插件时不必重启 DSH 进程（DSH 的 host 插件通常要重启才生效）。
 *
 * 注意：本文件自身的改动仍然需要重启 DSH；只有 lib/*.js 的改动是热重载的。
 * 生产使用可以忽略热重载：不变更文件时它只是一个 2s 一次的 stat 检查。
 */
import { promises as fs, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const name = 'ai-roundtable'
export const inject = ['webServer', 'tools']

const ROOT = dirname(fileURLToPath(import.meta.url))
const LIB = join(ROOT, 'lib')
const ENTRY = join(LIB, 'engine.js')

async function sourceStamp() {
  try {
    const names = await fs.readdir(LIB)
    let stamp = 0
    for (const n of names) {
      if (!n.endsWith('.js')) continue
      try {
        stamp = Math.max(stamp, statSync(join(LIB, n)).mtimeMs)
      } catch {
        /* ignore */
      }
    }
    return stamp
  } catch {
    return 0
  }
}

async function importEngine() {
  // 必须是 file:// URL（Windows 下直接 import('C:/...') 会报 ERR_UNSUPPORTED_ESM_URL_SCHEME）；
  // 查询串让 Node 把每次加载视为独立模块，从而跳过 ESM 缓存。
  return import(`${pathToFileURL(ENTRY).href}?v=${Date.now()}`)
}

export function apply(ctx) {
  let dispose = null
  let stamp = 0
  let loading = false
  let disposed = false
  let failures = 0

  const mount = async () => {
    const mod = await importEngine()
    if (typeof mod.setup !== 'function') throw new Error('lib/engine.js 没有导出 setup()')
    const next = await sourceStamp()
    dispose = mod.setup(ctx)
    stamp = next
    failures = 0
    return true
  }

  const reload = async () => {
    if (loading || disposed) return
    loading = true
    try {
      const next = await sourceStamp()
      if (next !== stamp) {
        const first = stamp === 0
        if (!first) console.log('[ai-roundtable] 检测到源码变化，热重载中…')
        try {
          dispose?.()
        } catch {
          /* ignore */
        }
        dispose = null
        await mount()
        console.log('[ai-roundtable] 已挂载' + (first ? '' : '（热重载完成）'))
      }
    } catch (err) {
      failures++
      // 失败时保持 stamp 不变 → 每 2s 自动重试；日志只在第 1、2 次和每 30 次打一条，避免刷屏
      if (failures <= 2 || failures % 30 === 0) {
        console.error(`[ai-roundtable] 加载 lib/engine.js 失败（第 ${failures} 次，将自动重试）:`, err?.message || err)
      }
    } finally {
      loading = false
    }
  }

  ctx.effect(() => {
    void reload()
    const timer = setInterval(() => void reload(), 2000)
    return () => {
      disposed = true
      clearInterval(timer)
      try {
        dispose?.()
      } catch {
        /* ignore */
      }
      dispose = null
    }
  })
}
