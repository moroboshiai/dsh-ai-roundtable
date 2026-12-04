// 用桩对象验证 client.js 能否正确向 slots 注册「AI 圆桌」入口与面板。
import { readFileSync } from 'node:fs'

const registrations = []
let moduleDef = null

const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: 'Fragment',
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useRef: (v) => ({ current: v }),
}

globalThis.window = {
  __ModuleLoader__: {
    load(def) {
      moduleDef = def
    },
  },
}
globalThis.fetch = async () => ({ ok: true, json: async () => ({}) })

const code = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
// client.js 是浏览器脚本：注入 window 后直接执行
new Function('window', code)(globalThis.window)

if (!moduleDef) throw new Error('ModuleLoader.load 未被调用')
if (moduleDef.id !== '@local/dsh-ai-roundtable') throw new Error(`bundle id 异常: ${moduleDef.id}`)

const exportsObj = moduleDef.factory((name) => {
  if (name === 'react') return React
  throw new Error(`意外的 require: ${name}`)
})

if (!Array.isArray(exportsObj.inject) || !exportsObj.inject.includes('slots')) {
  throw new Error(`inject 异常: ${JSON.stringify(exportsObj.inject)}`)
}

const ctx = {
  slots: {
    inject(name, cb) {
      registrations.push({ phase: 'inject', name })
      cb()
    },
    register(options, component) {
      registrations.push({
        phase: 'register',
        name: options.name,
        id: options.id,
        order: options.order,
        label: options.label,
        componentType: typeof component,
      })
      return () => {}
    },
  },
}

exportsObj.apply(ctx)

const injected = registrations.filter((r) => r.phase === 'inject').map((r) => r.name)
const registered = registrations.filter((r) => r.phase === 'register')

console.log('inject:', injected)
console.log('register:', JSON.stringify(registered, null, 2))

const expected = [
  ['sidebar.footer.action', 'ai-roundtable.toggle'],
  ['shell.overlay', 'ai-roundtable.panel'],
]
for (const [slot, id] of expected) {
  if (!injected.includes(slot)) throw new Error(`未向 ${slot} 注册`)
  const hit = registered.find((r) => r.id === id)
  if (!hit) throw new Error(`缺少注册项 ${id}`)
  if (hit.componentType !== 'function') throw new Error(`${id} 的组件不是函数`)
}

console.log('OK: 客户端注册契约通过')
