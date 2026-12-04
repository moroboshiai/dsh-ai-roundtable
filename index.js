/**
 * AI 圆桌 · DSH 插件入口（热重载外壳）
 *
 * 真正的实现在 ./lib/engine.js。外壳只做两件事：
 *   1. 声明插件元数据（name / inject）。
 *   2. 监听 lib/ 下源码的 mtime，变化时重新 import 一份新的模块实例并重建引擎，
 *      这样迭代插件时不必重启 DSH 进程（DSH 的 host 插件通常要重启才生效）。
 *
 * 生产使用可以忽略热重载：不变更文件时它只是一个 2s 一次的 stat 检查。
 */
import { promises as fs, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
  // 查询串让 Node 把每次加载视为独立模块，从而跳过 ESM 缓存
  return import(`${ENTRY.replace(/\\/g, '/')}?v=${Date.now()}`)
}

export function apply(ctx) {
  let dispose = null
  let stamp = 0
  let loading = false
  let disposed = false

  const mount = async () => {
    const mod = await importEngine()
    stamp = await sourceStamp()
    dispose = mod.setup(ctx)
  }

  const reload = async () => {
    if (loading || disposed) return
    loading = true
    try {
      const next = await sourceStamp()
      if (next !== stamp) {
        console.log('[ai-roundtable] 检测到源码变化，热重载中…')
        try {
          dispose?.()
        } catch {
          /* ignore */
        }
        dispose = null
        await mount()
        console.log('[ai-roundtable] 热重载完成')
      }
    } catch (err) {
      console.error('[ai-roundtable] 热重载失败（继续使用旧实现）:', err)
    } finally {
      loading = false
    }
  }

  ctx.effect(() => {
    mount().catch((err) => console.error('[ai-roundtable] 启动失败:', err))
    const timer = setInterval(reload, 2000)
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
