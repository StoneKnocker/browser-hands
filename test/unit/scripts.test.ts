import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Conn } from '../../server/browsers'
import {
  createBrowserRuntime,
  deleteScript,
  listScripts,
  normalizeScriptName,
  readScript,
  resolveArgs,
  resolveScriptPath,
  runScript,
  saveScript,
} from '../../server/scripts'
import { parseRunArgs } from '../../server/cli-run'

type Call = { method: string; params: any; sessionId?: string }

function makeFakeConn(handler: (c: Call) => unknown | Promise<unknown>) {
  const calls: Call[] = []
  const conn = {
    closed: false,
    path: '/fake.sock',
    call: async (method: string, params: any = {}, sessionId?: string) => {
      const c = { method, params, sessionId }
      calls.push(c)
      return handler(c)
    },
    close: () => {},
  } as unknown as Conn
  return { conn, calls }
}

let dir = ''
const prevEnv = process.env.THUNDERMCP_SCRIPTS_DIR

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'thundermcp-scripts-'))
  process.env.THUNDERMCP_SCRIPTS_DIR = dir
})

afterEach(() => {
  if (prevEnv === undefined) delete process.env.THUNDERMCP_SCRIPTS_DIR
  else process.env.THUNDERMCP_SCRIPTS_DIR = prevEnv
  rmSync(dir, { recursive: true, force: true })
})

describe('名称校验与路径解析', () => {
  test('合法名称去扩展名并保留子目录', () => {
    expect(normalizeScriptName('hn-top')).toBe('hn-top')
    expect(normalizeScriptName('github/notifications.mjs')).toBe('github/notifications')
    expect(normalizeScriptName('shop/export_v2.js')).toBe('shop/export_v2')
  })

  test.each(['', '   ', '../escape', 'a/../b', '/abs', '.hidden', 'a/.hidden', 'bad name', 'a//b'])('非法名称 %p 抛错', (bad) => {
    expect(() => normalizeScriptName(bad)).toThrow(/invalid_script_name/)
  })

  test('allowPath=false 拒绝直接文件路径', () => {
    const extFile = join(dir, 'outside.mjs')
    writeFileSync(extFile, 'export default async () => 1')
    expect(resolveScriptPath(extFile, true).path).toBe(extFile)
    expect(() => resolveScriptPath(extFile, false)).toThrow(/invalid_script_name/)
  })
})

describe('脚本库 CRUD', () => {
  test('保存、列出、读取、覆盖更新、删除全流程', async () => {
    expect(await listScripts()).toEqual([])

    const codeV1 = `
export const meta = {
  description: 'Get top stories',
  url: 'https://news.ycombinator.com',
  args: { limit: { default: '5', description: 'Max stories' } },
}
export default async function (b, args) {
  return { v: 1, limit: args.limit }
}
`
    const saved = await saveScript('hn/top', codeV1)
    expect(saved.name).toBe('hn/top')
    expect(existsSync(saved.path)).toBe(true)

    const list = await listScripts()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      name: 'hn/top',
      description: 'Get top stories',
      url: 'https://news.ycombinator.com',
      args: { limit: { default: '5', description: 'Max stories' } },
    })

    expect(readScript('hn/top').code).toBe(codeV1)

    // 覆盖保存后立即可读到新 meta（不被 ESM 缓存卡住）
    const codeV2 = `
export const meta = { description: 'Get top stories v2' }
export default async function () { return { v: 2 } }
`
    await saveScript('hn/top', codeV2)
    expect((await listScripts())[0].description).toBe('Get top stories v2')

    deleteScript('hn/top')
    expect(await listScripts()).toEqual([])
  })

  test('保存语法错误或缺少 default 导出的脚本会被拒绝且不残留文件', async () => {
    await expect(saveScript('bad-syntax', 'export default async ( {')).rejects.toThrow(/invalid_script/)
    await expect(saveScript('no-default', 'export const x = 1')).rejects.toThrow(/invalid_script/)
    expect(await listScripts()).toEqual([])
  })
})

describe('参数解析', () => {
  test('填默认值、校验必填、保留额外参数', () => {
    const meta = {
      args: {
        q: { required: true, description: 'Search query' },
        limit: { default: '10' },
      },
    }
    expect(resolveArgs(meta, { q: 'ai', extra: '1' })).toEqual({ q: 'ai', limit: '10', extra: '1' })
    expect(resolveArgs(meta, { q: 'ai', limit: '3' })).toEqual({ q: 'ai', limit: '3' })
    expect(() => resolveArgs(meta, {})).toThrow(/missing_arg.*"q"/)
  })
})

describe('BrowserRuntime (b.*)', () => {
  test('eval 支持函数序列化、字符串+args、raw 原值返回与旧插件回退', async () => {
    const { conn, calls } = makeFakeConn((c) => {
      if (c.method === 'javascript_tool') {
        if (c.params.text.includes('legacy')) return { tabId: 7, output: '{"ok":true}' }
        return { tabId: 7, value: { ran: c.params.text, raw: c.params.raw } }
      }
      return {}
    })
    const b = createBrowserRuntime(conn, 'sid-1', 7)
    const r1 = await b.eval((x: number, y: string) => `${x}-${y}`, 42, 'hi')
    expect(r1.raw).toBe(true)
    expect(r1.ran).toContain('(42, "hi")')

    const r2 = await b.eval('return args.k', { k: 'v' })
    expect(r2.ran).toContain('const args = {"k":"v"};')

    const r3 = await b.eval('legacy')
    expect(r3).toEqual({ ok: true })
    expect(calls.every((c) => c.sessionId === 'sid-1')).toBe(true)
  })

  test('fetch 包装 POST JSON 与非 2xx 报错', async () => {
    const { conn, calls } = makeFakeConn((c) => {
      if (c.params.text.includes('/ok')) return { tabId: 3, value: { __bhFetchErr: false, data: { items: [1, 2] } } }
      return { tabId: 3, value: { __bhFetchErr: true, status: 401, snippet: 'Unauthorized' } }
    })
    const b = createBrowserRuntime(conn, 'sid-2', 3)
    expect(await b.fetch('/ok', { method: 'POST', body: { a: 1 } })).toEqual({ items: [1, 2] })
    expect(calls[0].params.text).toContain('Content-Type')
    await expect(b.fetch('/denied')).rejects.toThrow(/HTTP 401/)
  })

  test('click / fill / find / waitFor / screenshot(saveTo) / network 转发正确', async () => {
    let poll = 0
    const { conn, calls } = makeFakeConn((c) => {
      if (c.method === 'read_page') return { tabId: 9, pageContent: 'button "Submit" [ref_4]', viewport: { width: 800, height: 600 } }
      if (c.method === 'javascript_tool') return { tabId: 9, value: ++poll >= 2 }
      if (c.method === 'computer' && c.params.action === 'screenshot') {
        return { tabId: 9, base64Image: Buffer.from('PNGDATA').toString('base64'), imageFormat: 'png', imageId: 'img-1', output: 'ok' }
      }
      if (c.method === 'read_network_requests') return { tabId: 9, output: '1 request(s) captured' }
      return { tabId: 9, output: 'done' }
    })
    const b = createBrowserRuntime(conn, 'sid-3', 9)
    const found = await b.find('submit')
    expect(found[0]?.ref).toBe('ref_4')
    await b.click('ref_4', { count: 2 })
    expect(calls.at(-1)?.params).toMatchObject({ action: 'double_click', ref: 'ref_4', tabId: 9 })
    await b.fill('ref_4', 'hello')
    expect(calls.at(-1)?.params).toMatchObject({ ref: 'ref_4', value: 'hello', tabId: 9 })
    expect(await b.waitFor('.ready', { timeout: 2000, interval: 10 })).toBe(true)
    expect(poll).toBe(2)

    const shotPath = join(dir, 'shots', 'out.png')
    const shot = await b.screenshot({ scale: 0.5, saveTo: shotPath })
    expect(shot.path).toBe(shotPath)
    expect(readFileSync(shotPath, 'utf8')).toBe('PNGDATA')

    expect(await b.network({ excludeStatic: true, withBody: true })).toContain('1 request(s)')
    expect(calls.at(-1)?.params).toMatchObject({ excludeStatic: true, withBody: true, tabId: 9 })
  })

  test('waitFor 超时抛 wait_timeout', async () => {
    const { conn } = makeFakeConn(() => ({ tabId: 1, value: false }))
    const b = createBrowserRuntime(conn, 'sid-4', 1)
    await expect(b.waitFor('.never', { timeout: 40, interval: 10 })).rejects.toThrow(/wait_timeout.*\.never/)
  })
})

describe('runScript 生命周期', () => {
  test('自动按 meta.url 导航、传参执行、结束自动关闭标签并发 session_closed', async () => {
    await saveScript(
      'demo/grab',
      `
export const meta = {
  description: 'Demo scraper',
  url: 'https://demo.test/list',
  args: { limit: { default: '2' } },
}
export default async function (b, args) {
  return await b.eval((n) => n * 10, Number(args.limit))
}
`,
    )
    const tabs = [{ tabId: 101, title: 'Demo', url: 'https://demo.test/list' }]
    const { conn, calls } = makeFakeConn((c) => {
      if (c.method === 'tabs_context_mcp') return { initialTabId: 101, availableTabs: tabs }
      if (c.method === 'navigate') return { tabId: 101, output: 'Opened' }
      if (c.method === 'javascript_tool') return { tabId: 101, value: 30 }
      return { tabId: 101 }
    })

    const res = await runScript({ script: 'demo/grab', conn, args: { limit: '3' } })
    expect(res.result).toBe(30)
    expect(calls.map((c) => c.method)).toEqual([
      'tabs_context_mcp',
      'navigate',
      'javascript_tool',
      'tabs_context_mcp',
      'tabs_close_mcp',
      'session_closed',
    ])
    expect(calls[1].params.url).toBe('https://demo.test/list')
    expect(calls[4].params.tabId).toBe(101)
  })

  test('脚本抛错时仍关闭标签并发 session_closed；keepTabs=true 时保留标签但仍发 session_closed', async () => {
    await saveScript('boom', 'export default async function () { throw new Error("kaboom") }')
    const { conn, calls } = makeFakeConn((c) => {
      if (c.method === 'tabs_context_mcp') return { initialTabId: 55, availableTabs: [{ tabId: 55, title: '', url: 'about:blank' }] }
      return {}
    })

    await expect(runScript({ script: 'boom', conn })).rejects.toThrow('kaboom')
    expect(calls.some((c) => c.method === 'tabs_close_mcp' && c.params.tabId === 55)).toBe(true)
    expect(calls.at(-1)?.method).toBe('session_closed')

    calls.length = 0
    await expect(runScript({ script: 'boom', conn, keepTabs: true })).rejects.toThrow('kaboom')
    expect(calls.some((c) => c.method === 'tabs_close_mcp')).toBe(false)
    expect(calls.at(-1)?.method).toBe('session_closed')
  })
})

describe('CLI run 参数解析', () => {
  test('解析脚本名、内置选项与透传脚本参数', () => {
    const o = parseRunArgs(['hn/top', '--browser', 'Work', '--keep-tabs', '--pretty', '--out', 'out.json', '--arg', 'a=1=2', '--limit', '15', '--tag=ai', '--flag'])
    expect(o).toEqual({
      script: 'hn/top',
      browser: 'Work',
      keepTabs: true,
      pretty: true,
      out: 'out.json',
      args: { a: '1=2', limit: '15', tag: 'ai', flag: 'true' },
    })
  })

  test('缺脚本名或非法 --arg 抛错', () => {
    expect(() => parseRunArgs([])).toThrow(/Usage/)
    expect(() => parseRunArgs(['demo', '--arg', 'noequals'])).toThrow(/key=value/)
  })
})
