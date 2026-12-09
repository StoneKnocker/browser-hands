const TEST_TMP = process.env.THUNDERMCP_TEST_TMP || '/tmp/thundermcp-test'
require('node:fs').mkdirSync(TEST_TMP, { recursive: true })
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { BrowserContext } from 'playwright'
import { launchBrowser, firstJson } from './launch'
import { writeHostManifest } from '../server/install'

const root = resolve(import.meta.dir, '..')
mkdirSync(TEST_TMP, { recursive: true })
const work = mkdtempSync(join(TEST_TMP, 'jev-webmcp-e2e-'))
const userDataDir = join(work, 'profile')
const socketDir = join(work, 'sockets')
const env = { ...process.env, JEV_SOCKET_DIR: socketDir } as Record<string, string>

let ctx: BrowserContext
let site: ReturnType<typeof Bun.serve>
let client: Client
let tabId: number

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 20000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('Timed out waiting for condition')
    await Bun.sleep(100)
  }
}
const socks = () => (existsSync(socketDir) ? readdirSync(socketDir).filter((f) => f.endsWith('.sock')) : [])

const IMPERATIVE_HTML = `<!doctype html>
<html>
<head><title>Imperative WebMCP</title></head>
<body>
  <h1>Imperative Demo</h1>
  <div id="status">idle</div>
  <script>
    document.modelContext.registerTool({
      name: 'lookup_order',
      description: 'Look up an order by id',
      inputSchema: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId']
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        document.getElementById('status').textContent = 'looked-up:' + args.orderId;
        return {
          orderId: args.orderId,
          status: 'shipped',
          api_key: 'sk-live-secret-9999999999999999999999'
        };
      }
    });
    navigator.modelContext.registerTool({
      name: 'ping_nav',
      description: 'Registered via navigator.modelContext',
      inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
      execute: async (args) => ({ pong: args.msg || 'ok' })
    });
  </script>
</body>
</html>`

const DECLARATIVE_HTML = `<!doctype html>
<html>
<head><title>Declarative WebMCP</title></head>
<body>
  <h1>Declarative Forms</h1>
  <div id="log"></div>
  <form id="draft-form" toolname="draft_note" tooldescription="Fill a note without auto submit">
    <label for="title-input">Note Title</label>
    <input id="title-input" name="title" type="text" required toolparamdescription="Title of the note" />
    <input name="urgent" type="checkbox" />
  </form>
  <form id="auto-form" toolname="quick_search" tooldescription="Search and auto submit" toolautosubmit>
    <input name="query" type="text" required placeholder="Search term" />
    <select name="category">
      <option value="all">All</option>
      <option value="books">Books</option>
    </select>
    <button type="submit">Go</button>
  </form>
  <script>
    const log = document.getElementById('log');
    document.getElementById('title-input').addEventListener('change', (e) => {
      log.dataset.changed = e.target.value;
    });
    document.getElementById('auto-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      log.textContent = 'submitted:' + fd.get('query') + ':' + fd.get('category');
    });
  </script>
</body>
</html>`

const PLAIN_HTML = `<!doctype html><html><head><title>Plain Page</title></head><body><p>No WebMCP here.</p></body></html>`

beforeAll(async () => {
  site = Bun.serve({
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname
      if (p === '/imperative') return new Response(IMPERATIVE_HTML, { headers: { 'content-type': 'text/html' } })
      if (p === '/declarative') return new Response(DECLARATIVE_HTML, { headers: { 'content-type': 'text/html' } })
      return new Response(PLAIN_HTML, { headers: { 'content-type': 'text/html' } })
    },
  })
  writeHostManifest(join(userDataDir, 'NativeMessagingHosts'))
  ctx = await launchBrowser(userDataDir, env)
  await until(() => socks().length > 0)
  client = new Client({ name: 'webmcp-e2e', version: '0' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'server/mcp.ts')], env }))
  const init: any = await client.callTool({ name: 'tabs_context_mcp', arguments: { createIfEmpty: true } })
  tabId = firstJson(init.content[0].text).availableTabs[0].tabId
}, 60000)

afterAll(async () => {
  await client?.close()
  await ctx?.close()
  site?.stop(true)
  await until(() => socks().length === 0, 10000).catch(() => {})
  rmSync(work, { recursive: true, force: true })
}, 30000)

const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as any
const txt = (r: any) => r.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n')

test('命令式 WebMCP（document.modelContext + navigator.modelContext）：自动提示、列出、调用与脱敏', async () => {
  const nav = await call('navigate', { url: `http://localhost:${site.port}/imperative`, tabId })
  expect(nav.isError).toBeFalsy()
  expect(txt(nav)).toContain('[WebMCP]')
  expect(txt(nav)).toContain('lookup_order')
  expect(txt(nav)).toContain('ping_nav')

  const rp = await call('read_page', { tabId })
  expect(rp.isError).toBeFalsy()
  expect(txt(rp)).toContain('[WebMCP]')

  const list = await call('webmcp_list', { tabId })
  expect(list.isError).toBeFalsy()
  const listText = txt(list)
  expect(listText).toContain('lookup_order')
  expect(listText).toContain('readOnly')
  expect(listText).toContain('ping_nav')

  const res = await call('webmcp_call', { tabId, name: 'lookup_order', arguments: { orderId: 'ORD-42' } })
  expect(res.isError).toBeFalsy()
  const out = txt(res)
  expect(out).toContain('ORD-42')
  expect(out).toContain('shipped')
  // filterValue 必须脱敏敏感键
  expect(out).not.toContain('sk-live-secret')
  expect(out).toContain('[thundermcp: redacted]')

  const res2 = await call('webmcp_call', { tabId, name: 'ping_nav', arguments: { msg: 'hello' } })
  expect(res2.isError).toBeFalsy()
  expect(txt(res2)).toContain('"pong": "hello"')
})

test('声明式 WebMCP（<form[toolname]>）：Schema 提取、非自动提交填充与 toolautosubmit 提交', async () => {
  const nav = await call('navigate', { url: `http://localhost:${site.port}/declarative`, tabId })
  expect(nav.isError).toBeFalsy()
  expect(txt(nav)).toContain('[WebMCP]')
  expect(txt(nav)).toContain('draft_note')
  expect(txt(nav)).toContain('quick_search')

  const list = await call('webmcp_list', { tabId })
  const listText = txt(list)
  expect(listText).toContain('Title of the note')
  expect(listText).toContain('"books"')

  const draft = await call('webmcp_call', { tabId, name: 'draft_note', arguments: { title: 'Weekly Sync', urgent: true } })
  expect(draft.isError).toBeFalsy()
  expect(txt(draft)).toContain('"submitted": false')

  const auto = await call('webmcp_call', { tabId, name: 'quick_search', arguments: { query: 'webmcp', category: 'books' } })
  expect(auto.isError).toBeFalsy()
  expect(txt(auto)).toContain('"submitted": true')

  const check = await call('javascript_tool', {
    action: 'javascript_exec',
    tabId,
    text: '({ log: document.getElementById("log").textContent, changed: document.getElementById("log").dataset.changed })',
  })
  expect(txt(check)).toContain('submitted:webmcp:books')
  expect(txt(check)).toContain('Weekly Sync')
})

test('普通页面无 WebMCP 提示，调用不存在的工具返回 webmcp_tool_not_found', async () => {
  const nav = await call('navigate', { url: `http://localhost:${site.port}/plain`, tabId })
  expect(nav.isError).toBeFalsy()
  expect(txt(nav)).not.toContain('[WebMCP]')

  const missing = await call('webmcp_call', { tabId, name: 'nope' })
  expect(missing.isError).toBe(true)
  expect(txt(missing)).toContain('webmcp_tool_not_found')
})
