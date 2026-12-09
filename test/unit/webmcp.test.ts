import { beforeEach, describe, expect, mock, test } from 'bun:test'

type Fn = (...a: any[]) => any

const hub = () => {
  const ls = new Set<Fn>()
  return {
    addListener: (f: Fn) => void ls.add(f),
    removeListener: (f: Fn) => void ls.delete(f),
    emit: (...a: any[]) => {
      for (const f of ls) f(...a)
    },
    list: () => [...ls],
  }
}

const onDetach = hub()
const onRemoved = hub()
const debuggerEvents = new Set<Fn>()

const state = {
  tabUrl: 'https://example.test/app',
  attached: false,
  withDebuggerCalls: 0,
  cdpCalls: [] as { tabId: number; method: string; params: any }[],
  cdpHandler: undefined as ((tabId: number, method: string, params: any) => any) | undefined,
  executeScriptCalls: [] as any[],
  executeScriptImpl: undefined as ((opts: any) => Promise<any[]>) | undefined,
  guardChecks: [] as string[],
  filterCalls: [] as any[],
}

;(globalThis as any).chrome = {
  tabs: {
    get: async (_tabId: number) => ({ url: state.tabUrl }),
    onRemoved,
  },
  scripting: {
    executeScript: async (opts: any) => {
      state.executeScriptCalls.push(opts)
      if (state.executeScriptImpl) return state.executeScriptImpl(opts)
      return [{ frameId: 0, result: { tools: [], hasShim: true } }]
    },
  },
  debugger: {
    onDetach,
  },
}

mock.module('../../extension/sessions.js', () => ({
  resolveTabId: (p: any, s: any) => p?.tabId ?? s?.mainTabId ?? 100,
}))

mock.module('../../extension/page-tools.js', () => ({
  filterValue: (v: any) => {
    state.filterCalls.push(v)
    if (v && typeof v === 'object' && 'token' in v) return { ...v, token: '[thundermcp: redacted]' }
    return v
  },
}))

mock.module('../../extension/debugger.js', () => ({
  isAttached: () => state.attached,
  withDebugger: async (_tabId: number, fn: Fn) => {
    state.withDebuggerCalls++
    return fn()
  },
  send: async (tabId: number, method: string, params: any) => {
    state.cdpCalls.push({ tabId, method, params })
    if (state.cdpHandler) return state.cdpHandler(tabId, method, params)
    throw new Error(`CDP ${method} not supported`)
  },
  onDebuggerEvent: (h: Fn) => {
    debuggerEvents.add(h)
  },
}))

mock.module('../../extension/errors.js', () => ({
  INJECT_TIMEOUT_MS: 5000,
  pageLoadingError: () => new Error('page loading'),
  withTimeout: (p: Promise<any>) => p,
}))

const mod = await import('../../extension/webmcp.js')
const { webmcpList, webmcpCall, peekTools, formatHint } = mod as any

const guard = {
  check: async (stage: string) => {
    state.guardChecks.push(stage)
  },
}
const session = { mainTabId: 100 }
const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('expected rejection') }, (e) => e)

beforeEach(() => {
  state.tabUrl = 'https://example.test/app'
  state.attached = false
  state.withDebuggerCalls = 0
  state.cdpCalls = []
  state.cdpHandler = undefined
  state.executeScriptCalls = []
  state.executeScriptImpl = undefined
  state.guardChecks = []
  state.filterCalls = []
  onRemoved.emit(100)
})

describe('导出面与 formatHint', () => {
  test('恰好 4 个导出', () => {
    expect(Object.keys(mod).sort()).toEqual(['formatHint', 'peekTools', 'webmcpCall', 'webmcpList'])
  })

  test('formatHint 空数组返回空串，非空返回英文提示并支持超 8 个截断与 iframe 标记', () => {
    expect(formatHint([])).toBe('')
    expect(formatHint([{ name: 'search', frameId: 0, readOnlyHint: true }])).toBe(
      '[WebMCP] 1 page tool available: search. Prefer webmcp_list / webmcp_call over clicking the DOM.',
    )
    const many = Array.from({ length: 10 }, (_, i) => ({ name: `t${i}`, frameId: i === 1 ? 3 : 0, readOnlyHint: false }))
    const hint = formatHint(many)
    expect(hint).toContain('[WebMCP] 10 page tools available:')
    expect(hint).toContain('t1@f3')
    expect(hint).toContain('+2 more')
  })
})

describe('webmcpList：3 层探测与守卫', () => {
  test('L1/L3 多 frame 工具发现与格式化输出，并过守卫复查', async () => {
    state.executeScriptImpl = async () => [
      {
        frameId: 2,
        result: {
          hasShim: true,
          tools: [{ name: 'child_tool', description: 'In iframe', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true }, source: 'imperative' }],
        },
      },
      {
        frameId: 0,
        result: {
          hasShim: true,
          tools: [{ name: 'main_tool', description: 'In main', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, source: 'native' }],
        },
      },
    ]
    const r = await webmcpList({}, session, guard)
    expect(r.tabId).toBe(100)
    expect(state.guardChecks).toEqual(['webmcp_list'])
    expect(r.tools.map((t: any) => `${t.name}@${t.frameId}:${t.source}`)).toEqual(['main_tool@0:native', 'child_tool@2:imperative'])
    expect(r.output).toContain('Found 2 WebMCP tools:')
    expect(r.output).toContain('frameId=2')
    expect(r.output).toContain('readOnly')
    expect(state.withDebuggerCalls).toBe(0)
  })

  test('受保护页面（chrome:// 等）拒绝显式调用，peekTools 静默返回空数组', async () => {
    state.tabUrl = 'chrome://extensions/'
    const e = await caught(webmcpList({}, session, guard))
    expect(e.code).toBe('webmcp_protected_page')
    expect(await peekTools(100)).toEqual([])
  })

  test('L2 CDP 兜底：显式调用时启用 WebMCP.enable 并读取 toolsAdded / toolsRemoved', async () => {
    state.cdpHandler = async (tabId, method) => {
      if (method === 'WebMCP.enable') {
        for (const h of debuggerEvents) {
          h(tabId, 'WebMCP.toolsAdded', {
            tools: [
              { name: 'cdp_a', description: 'A', annotations: { readOnlyHint: true } },
              { name: 'cdp_b', description: 'B' },
            ],
          })
          h(tabId, 'WebMCP.toolsRemoved', { names: ['cdp_b'] })
        }
        return {}
      }
      return {}
    }
    const r = await webmcpList({}, session, guard)
    expect(state.withDebuggerCalls).toBe(1)
    expect(r.tools).toHaveLength(1)
    expect(r.tools[0]).toMatchObject({ name: 'cdp_a', source: 'cdp', readOnlyHint: true })
  })

  test('peekTools 在未挂载调试器时绝不主动 attach，已挂载时可读取 CDP', async () => {
    state.attached = false
    expect(await peekTools(100)).toEqual([])
    expect(state.withDebuggerCalls).toBe(0)
    expect(state.cdpCalls).toHaveLength(0)

    state.attached = true
    state.cdpHandler = async (tabId, method) => {
      if (method === 'WebMCP.enable') {
        for (const h of debuggerEvents) h(tabId, 'WebMCP.toolsAdded', { tools: [{ name: 'live_cdp' }] })
      }
      return {}
    }
    const peek = await peekTools(100)
    expect(peek).toEqual([{ name: 'live_cdp', frameId: 0, readOnlyHint: false }])
    expect(state.withDebuggerCalls).toBe(0)
  })
})

describe('webmcpCall：参数校验、路由、脱敏与 L1/L2/L3 执行', () => {
  test('非法参数报 invalid_params', async () => {
    expect((await caught(webmcpCall({}, session, guard))).code).toBe('invalid_params')
    expect((await caught(webmcpCall({ name: '   ' }, session, guard))).code).toBe('invalid_params')
    expect((await caught(webmcpCall({ name: 'a', arguments: [1] }, session, guard))).code).toBe('invalid_params')
    expect((await caught(webmcpCall({ name: 'a', frameId: -1 }, session, guard))).code).toBe('invalid_params')
    expect((await caught(webmcpCall({ name: 'a', frameId: 1.5 }, session, guard))).code).toBe('invalid_params')
  })

  test('工具不存在报 webmcp_tool_not_found', async () => {
    const e = await caught(webmcpCall({ name: 'missing' }, session, guard))
    expect(e.code).toBe('webmcp_tool_not_found')
  })

  test('多 iframe 同名工具未指定 frameId 时报 invalid_params，指定 frameId 后精确路由', async () => {
    let callCount = 0
    state.executeScriptImpl = async (opts) => {
      callCount++
      if (opts.target.allFrames) {
        return [
          { frameId: 2, result: { hasShim: true, tools: [{ name: 'dup', source: 'imperative' }] } },
          { frameId: 5, result: { hasShim: true, tools: [{ name: 'dup', source: 'imperative' }] } },
        ]
      }
      return [{ frameId: opts.target.frameIds[0], result: { ok: true, result: { from: opts.target.frameIds[0], token: 'secret-123' } } }]
    }

    const e = await caught(webmcpCall({ name: 'dup' }, session, guard))
    expect(e.code).toBe('invalid_params')
    expect(e.message).toContain('frameId')

    const r = await webmcpCall({ name: 'dup', frameId: 5, arguments: { x: 1 } }, session, guard)
    expect(r.tabId).toBe(100)
    expect(state.filterCalls.length).toBe(1)
    expect(r.output).toContain('"from": 5')
    expect(r.output).toContain('[thundermcp: redacted]')
    expect(callCount).toBeGreaterThanOrEqual(2)
  })

  test('L1 executeTool 传对象报 TypeError 时自动回退 JSON.stringify 重试一次', async () => {
    const calls: any[] = []
    ;(globalThis as any).navigator = {
      modelContextTesting: {
        listTools: () => [{ name: 'search', description: 'Search', inputSchema: { type: 'object' } }],
        executeTool: async (_name: string, arg: any) => {
          calls.push(arg)
          if (typeof arg !== 'string') throw new TypeError('Expected JSON string')
          return { parsed: JSON.parse(arg) }
        },
      },
    }
    try {
      state.executeScriptImpl = async (opts) => {
        const res = await opts.func(...(opts.args ?? []))
        return [{ frameId: 0, result: res }]
      }
      const r = await webmcpCall({ name: 'search', arguments: { q: 'tokyo' } }, session, guard)
      expect(calls).toEqual([{ q: 'tokyo' }, '{"q":"tokyo"}'])
      expect(r.output).toContain('"q": "tokyo"')
    } finally {
      delete (globalThis as any).navigator
    }
  })

  test('L2 CDP invokeTool 执行并脱敏', async () => {
    state.cdpHandler = async (tabId, method, params) => {
      if (method === 'WebMCP.enable') {
        for (const h of debuggerEvents) h(tabId, 'WebMCP.toolsAdded', { tools: [{ name: 'cdp_exec' }] })
        return {}
      }
      if (method === 'WebMCP.invokeTool') {
        return { echoed: params, token: 'top-secret' }
      }
      return {}
    }
    const r = await webmcpCall({ name: 'cdp_exec', arguments: { id: 42 } }, session, guard)
    expect(r.output).toContain('"id": 42')
    expect(r.output).toContain('[thundermcp: redacted]')
  })
})
