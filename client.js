/**
 * @local/dsh-ai-roundtable — Client half.
 *
 * 在侧栏底部放一个「AI 圆桌」按钮；点开后在全帧浮层里嵌一块面板，
 * 面板内容来自 Host 插件注册的同源路由 /ai-roundtable/（含 SSE 实时流）。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-ai-roundtable',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const store = { open: false, listeners: new Set() }
    function setOpen(next) {
      store.open = next
      for (const fn of store.listeners) fn(next)
    }
    function useOpen() {
      const [open, set] = React.useState(store.open)
      React.useEffect(() => {
        const fn = (v) => set(v)
        store.listeners.add(fn)
        set(store.open)
        return () => store.listeners.delete(fn)
      }, [])
      return open
    }

    const accent = '#7c5cff'

    function RoundtableButton(props) {
      const wide = !!(props && props.wide)
      const [hover, setHover] = React.useState(false)
      return h(
        'button',
        {
          type: 'button',
          title: 'AI 圆桌 · Kimi × Cursor',
          onClick: () => setOpen(!store.open),
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: wide ? 'flex-start' : 'center',
            gap: 8,
            width: wide ? '100%' : 34,
            height: 34,
            padding: wide ? '0 10px' : 0,
            border: 'none',
            borderRadius: 9,
            cursor: 'pointer',
            background: hover || store.open ? 'rgba(124,92,255,0.16)' : 'transparent',
            color: 'inherit',
            fontSize: 13,
            lineHeight: 1,
            opacity: 0.86,
            transition: 'background 120ms ease',
          },
        },
        h(
          'svg',
          { width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
          h('path', {
            d: 'M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7A2.5 2.5 0 0 1 17.5 16H9l-4 3.5v-3.5H6.5',
            stroke: 'currentColor',
            strokeWidth: 1.7,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          }),
          h('circle', { cx: 9, cy: 10, r: 1.15, fill: accent }),
          h('circle', { cx: 15, cy: 10, r: 1.15, fill: accent }),
        ),
        wide ? h('span', { style: { whiteSpace: 'nowrap' } }, 'AI 圆桌') : null,
      )
    }

    function RoundtablePanel() {
      const open = useOpen()
      if (!open) return null
      const origin = window.location.origin
      const src = origin + '/ai-roundtable/'
      return h(
        'div',
        {
          style: {
            position: 'fixed',
            top: 14,
            right: 14,
            bottom: 14,
            width: 'min(860px, calc(100vw - 28px))',
            display: 'flex',
            flexDirection: 'column',
            pointerEvents: 'auto',
            borderRadius: 14,
            overflow: 'hidden',
            background: '#0a0d14',
            border: '1px solid rgba(255,255,255,0.14)',
            boxShadow: '0 24px 80px rgba(0,0,0,0.55)',
            zIndex: 30,
          },
        },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              padding: '8px 12px',
              background: 'rgba(255,255,255,0.04)',
              borderBottom: '1px solid rgba(255,255,255,0.08)',
              color: '#e8eaf2',
              fontSize: 13,
            },
          },
          h('span', { style: { display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600 } },
            h('span', { style: { width: 8, height: 8, borderRadius: 4, background: accent, display: 'inline-block' } }),
            'AI 圆桌 · Kimi × Cursor',
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => setOpen(false),
              title: '关闭',
              style: {
                border: 'none',
                background: 'transparent',
                color: '#c9cede',
                cursor: 'pointer',
                fontSize: 18,
                lineHeight: 1,
                padding: '2px 6px',
                borderRadius: 6,
              },
            },
            '×',
          ),
        ),
        h('iframe', {
          src,
          title: 'AI 圆桌',
          style: { flex: 1, width: '100%', border: 'none', display: 'block', background: '#0a0d14' },
        }),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            { name: 'sidebar.footer.action', id: 'ai-roundtable.toggle', order: 20, label: 'AI 圆桌' },
            RoundtableButton,
          ),
        )
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'ai-roundtable.panel', order: 60 }, RoundtablePanel),
        )
      },
    }
  },
})
