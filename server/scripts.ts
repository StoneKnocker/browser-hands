// Browser Hands 可复用脚本引擎：脚本存取（~/.thundermcp/scripts）、参数校验、基于本地 Unix Socket 的运行时 API（b.*）与自动标签清理。
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Conn } from './browsers'
import { findLocal, parseTree } from './find-local'
import { scriptsDir } from './paths'

export type ScriptArgSpec = {
  required?: boolean
  default?: string
  description?: string
}

export type ScriptMeta = {
  description?: string
  url?: string
  args?: Record<string, ScriptArgSpec>
}

export type ScriptSummary = {
  name: string
  path: string
  description: string
  url: string
  args: Record<string, ScriptArgSpec>
}

export type ScriptModule = {
  meta?: ScriptMeta
  default: (b: BrowserRuntime, args: Record<string, string>) => Promise<unknown> | unknown
}

export type ClickOptions = {
  button?: 'left' | 'right'
  count?: 1 | 2 | 3
  modifiers?: string
}

export type BrowserRuntime = {
  readonly tabId: number | undefined
  call(method: string, params?: Record<string, unknown>): Promise<any>
  tabs(): Promise<{ tabId: number; title: string; url: string }[]>
  newTab(url?: string): Promise<number>
  useTab(tabId: number): void
  closeTab(tabId?: number): Promise<void>
  goto(url: string, opts?: { force?: boolean }): Promise<string>
  back(): Promise<string>
  forward(): Promise<string>
  eval<T = any>(fnOrCode: string | ((...a: any[]) => T | Promise<T>), ...evalArgs: any[]): Promise<T>
  fetch<T = any>(url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }): Promise<T>
  readPage(opts?: { filter?: 'interactive' | 'all'; depth?: number; ref_id?: string; max_chars?: number }): Promise<{ pageContent: string; viewport: { width: number; height: number }; tabId: number }>
  text(opts?: { max_chars?: number }): Promise<{ title: string; url: string; source: string; text: string; tabId: number }>
  find(query: string): Promise<{ ref: string; role: string; label: string; score: number }[]>
  click(target: string | [number, number], opts?: ClickOptions): Promise<string>
  hover(target: string | [number, number]): Promise<string>
  fill(ref: string, value: string | boolean | number): Promise<string>
  type(text: string): Promise<string>
  key(text: string, repeat?: number): Promise<string>
  scroll(direction: 'up' | 'down' | 'left' | 'right', amount?: number, coordinate?: [number, number]): Promise<string>
  scrollTo(ref: string): Promise<string>
  wait(seconds: number): Promise<void>
  waitFor<T = any>(selectorOrFn: string | (() => T | Promise<T>), opts?: { timeout?: number; interval?: number }): Promise<T>
  screenshot(opts?: { scale?: number; saveTo?: string }): Promise<{ base64: string; format: string; imageId: string; path?: string }>
  network(opts?: { urlPattern?: string; method?: string; excludeStatic?: boolean; withBody?: boolean; requestId?: string; clear?: boolean; limit?: number }): Promise<string>
  console(opts?: { onlyErrors?: boolean; pattern?: string; clear?: boolean; limit?: number; jsonKeys?: string[] }): Promise<string>
}

// ---------- 名称校验与路径解析 ----------

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

export function normalizeScriptName(raw: string): string {
  const trimmed = String(raw ?? '').trim().replace(/\\/g, '/').replace(/\.(mjs|js)$/, '')
  if (!trimmed) throw new Error('invalid_script_name: script name must be non-empty.')
  const parts = trimmed.split('/')
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..' || !NAME_RE.test(seg)) {
      throw new Error(`invalid_script_name: "${raw}" contains invalid path segment "${seg}". Use letters, digits, "-", "_" or "/".`)
    }
  }
  return parts.join('/')
}

function insideScriptsDir(filePath: string): string {
  const root = resolve(scriptsDir())
  const full = resolve(filePath)
  const rel = relative(root, full)
  if (!rel || rel.startsWith('..') || rel.startsWith(sep)) {
    throw new Error(`invalid_script_name: "${filePath}" escapes the scripts directory.`)
  }
  return full
}

function findSavedPath(name: string): string | null {
  const norm = normalizeScriptName(name)
  const root = scriptsDir()
  for (const ext of ['.mjs', '.js']) {
    const candidate = insideScriptsDir(join(root, `${norm}${ext}`))
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** 名称或本机文件路径 → 绝对路径（allowPath=false 时只允许 scriptsDir 内的已存脚本） */
export function resolveScriptPath(nameOrPath: string, allowPath = true): { name: string; path: string } {
  const raw = String(nameOrPath ?? '').trim()
  if (!raw) throw new Error('script_not_found: script name or path is required.')
  const looksLikePath = raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../') || raw.endsWith('.mjs') || raw.endsWith('.js')
  if (allowPath && (looksLikePath || existsSync(resolve(raw)))) {
    const abs = resolve(raw)
    if (!existsSync(abs)) throw new Error(`script_not_found: file does not exist: ${abs}`)
    const base = basename(abs, extname(abs))
    return { name: base, path: abs }
  }
  const saved = findSavedPath(raw)
  if (!saved) {
    throw new Error(`script_not_found: no saved script named "${raw}" in ${scriptsDir()}.`)
  }
  return { name: normalizeScriptName(raw), path: saved }
}

// ---------- 动态加载（data URL 防 Node/Bun ESM 缓存；含相对导入时回退到 file URL） ----------

const HAS_REL_IMPORT = /(?:^|[\n;])\s*(?:import|export)\s+(?:[^'"]*from\s+)?['"]\.\.?\//
let loadNonce = 0

async function importCode(code: string, label: string, filePath?: string): Promise<ScriptModule> {
  const url =
    filePath && HAS_REL_IMPORT.test(code)
      ? `${pathToFileURL(filePath).href}?v=${++loadNonce}`
      : `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
  const mod = (await import(url)) as Partial<ScriptModule>
  if (typeof mod?.default !== 'function') {
    throw new Error(`invalid_script: "${label}" must export a default async function(b, args).`)
  }
  return { meta: mod.meta && typeof mod.meta === 'object' ? mod.meta : undefined, default: mod.default }
}

export async function loadScriptModule(filePath: string): Promise<ScriptModule> {
  const code = readFileSync(filePath, 'utf8')
  return importCode(code, filePath, filePath)
}

// ---------- 脚本库 CRUD ----------

function walkScripts(dir: string, root: string, out: string[]) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkScripts(full, root, out)
    else if (entry.isFile() && (entry.name.endsWith('.mjs') || entry.name.endsWith('.js'))) out.push(full)
  }
}

export async function listScripts(): Promise<ScriptSummary[]> {
  const root = scriptsDir()
  const files: string[] = []
  walkScripts(root, root, files)
  files.sort()
  const out: ScriptSummary[] = []
  for (const filePath of files) {
    const rel = relative(root, filePath).replace(/\\/g, '/').replace(/\.(mjs|js)$/, '')
    let meta: ScriptMeta | undefined
    try {
      meta = (await loadScriptModule(filePath)).meta
    } catch {
      meta = undefined
    }
    out.push({
      name: rel,
      path: filePath,
      description: String(meta?.description ?? ''),
      url: String(meta?.url ?? ''),
      args: meta?.args && typeof meta.args === 'object' ? meta.args : {},
    })
  }
  return out
}

export function readScript(name: string): { name: string; path: string; code: string } {
  const { name: norm, path } = resolveScriptPath(name, false)
  return { name: norm, path, code: readFileSync(path, 'utf8') }
}

export async function saveScript(name: string, code: string): Promise<{ name: string; path: string; meta?: ScriptMeta }> {
  const norm = normalizeScriptName(name)
  if (typeof code !== 'string' || !code.trim()) {
    throw new Error('invalid_script: code must be a non-empty string.')
  }
  const target = insideScriptsDir(join(scriptsDir(), `${norm}.mjs`))
  let mod: ScriptModule
  try {
    mod = await importCode(code, norm)
  } catch (e: any) {
    throw new Error(`invalid_script: failed to load script "${norm}": ${e?.message ?? e}`)
  }
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, code, 'utf8')
  return { name: norm, path: target, meta: mod.meta }
}

export function deleteScript(name: string): { name: string; path: string } {
  const { name: norm, path } = resolveScriptPath(name, false)
  unlinkSync(path)
  return { name: norm, path }
}

// ---------- 参数校验 ----------

export function resolveArgs(meta: ScriptMeta | undefined, raw: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) out[k] = String(v)
  }
  const specs = meta?.args ?? {}
  for (const [key, spec] of Object.entries(specs)) {
    if ((out[key] === undefined || out[key] === '') && spec?.default !== undefined) {
      out[key] = String(spec.default)
    }
    if (spec?.required && (out[key] === undefined || out[key] === '')) {
      const hint = spec.description ? ` (${spec.description})` : ''
      throw new Error(`missing_arg: required argument "${key}" was not provided${hint}.`)
    }
  }
  return out
}

// ---------- 运行时（b.*） ----------

function buildEvalSource(fnOrCode: string | ((...a: any[]) => unknown), evalArgs: unknown[]): string {
  if (typeof fnOrCode === 'function') {
    const serialized = evalArgs.map((a) => JSON.stringify(a)).join(', ')
    return `(${fnOrCode.toString()})(${serialized})`
  }
  if (evalArgs.length === 1 && evalArgs[0] !== null && typeof evalArgs[0] === 'object') {
    return `const args = ${JSON.stringify(evalArgs[0])};\n${fnOrCode}`
  }
  return fnOrCode
}

export function createBrowserRuntime(conn: Conn, sessionId: string, initialTabId?: number): BrowserRuntime {
  let activeTabId: number | undefined = initialTabId

  const rpc = (method: string, params: Record<string, unknown> = {}) => conn.call(method, params, sessionId)

  async function ensureTab(): Promise<number> {
    if (activeTabId !== undefined) return activeTabId
    const ctx = await rpc('tabs_context_mcp', {})
    const tabId = ctx?.initialTabId ?? ctx?.availableTabs?.[0]?.tabId
    if (typeof tabId !== 'number') {
      const created = await rpc('tabs_create_mcp', {})
      activeTabId = created.tabId
      return activeTabId!
    }
    activeTabId = tabId
    return tabId
  }

  const runtime: BrowserRuntime = {
    get tabId() {
      return activeTabId
    },
    call: (method, params = {}) => rpc(method, params),
    async tabs() {
      const r = await rpc('tabs_context_mcp', {})
      return r?.availableTabs ?? []
    },
    async newTab(url?: string) {
      const r = await rpc('tabs_create_mcp', {})
      activeTabId = r.tabId
      if (url) await runtime.goto(url)
      return r.tabId
    },
    useTab(tabId: number) {
      activeTabId = tabId
    },
    async closeTab(tabId?: number) {
      const id = tabId ?? activeTabId
      if (id === undefined) return
      await rpc('tabs_close_mcp', { tabId: id })
      if (id === activeTabId) activeTabId = undefined
    },
    async goto(url: string, opts?: { force?: boolean }) {
      const tabId = await ensureTab()
      const r = await rpc('navigate', { url, tabId, ...(opts?.force ? { force: true } : {}) })
      return String(r?.output ?? '')
    },
    async back() {
      return runtime.goto('back')
    },
    async forward() {
      return runtime.goto('forward')
    },
    async eval<T = any>(fnOrCode: string | ((...a: any[]) => T | Promise<T>), ...evalArgs: any[]): Promise<T> {
      const tabId = await ensureTab()
      const text = buildEvalSource(fnOrCode, evalArgs)
      const r = await rpc('javascript_tool', { action: 'javascript_exec', text, tabId, raw: true })
      if (r && 'value' in r) return r.value as T
      // 兼容尚未重载到新版的旧插件（返回 output 字符串）
      const out = r?.output
      if (typeof out === 'string') {
        try {
          return JSON.parse(out) as T
        } catch {
          return out as T
        }
      }
      return out as T
    },
    async fetch<T = any>(url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }): Promise<T> {
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers: Record<string, string> = { ...(init?.headers ?? {}) }
      let body: string | undefined
      if (init?.body !== undefined && init.body !== null) {
        if (typeof init.body === 'string') body = init.body
        else {
          body = JSON.stringify(init.body)
          if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
            headers['Content-Type'] = 'application/json'
          }
        }
      }
      const res = await runtime.eval(
        async (reqUrl: string, reqMethod: string, reqHeaders: Record<string, string>, reqBody: string | undefined) => {
          const opts: RequestInit = { method: reqMethod, credentials: 'include', headers: reqHeaders }
          if (reqBody !== undefined && reqMethod !== 'GET' && reqMethod !== 'HEAD') opts.body = reqBody
          const resp = await fetch(reqUrl, opts)
          const ct = resp.headers.get('content-type') || ''
          const raw = await resp.text()
          if (!resp.ok) return { __bhFetchErr: true, status: resp.status, snippet: raw.slice(0, 300) }
          if (ct.includes('json')) {
            try {
              return { __bhFetchErr: false, data: JSON.parse(raw) }
            } catch {}
          }
          try {
            return { __bhFetchErr: false, data: JSON.parse(raw) }
          } catch {
            return { __bhFetchErr: false, data: raw }
          }
        },
        url,
        method,
        headers,
        body,
      )
      if (res?.__bhFetchErr) throw new Error(`fetch_failed: HTTP ${res.status} for ${url}: ${res.snippet}`)
      return res?.data as T
    },
    async readPage(opts = {}) {
      const tabId = await ensureTab()
      return rpc('read_page', { ...opts, tabId })
    },
    async text(opts = {}) {
      const tabId = await ensureTab()
      return rpc('get_page_text', { ...opts, tabId })
    },
    async find(query: string) {
      const tabId = await ensureTab()
      const page = await rpc('read_page', { filter: 'all', tabId })
      return findLocal(parseTree(String(page?.pageContent ?? '')), query).map((m) => ({
        ref: m.ref,
        role: m.role,
        label: m.label,
        score: m.p,
      }))
    },
    async click(target, opts = {}) {
      const tabId = await ensureTab()
      const action =
        opts.button === 'right'
          ? 'right_click'
          : opts.count === 3
            ? 'triple_click'
            : opts.count === 2
              ? 'double_click'
              : 'left_click'
      const loc = typeof target === 'string' ? { ref: target } : { coordinate: target }
      const r = await rpc('computer', { action, ...loc, ...(opts.modifiers ? { modifiers: opts.modifiers } : {}), tabId })
      return String(r?.output ?? '')
    },
    async hover(target) {
      const tabId = await ensureTab()
      const loc = typeof target === 'string' ? { ref: target } : { coordinate: target }
      const r = await rpc('computer', { action: 'hover', ...loc, tabId })
      return String(r?.output ?? '')
    },
    async fill(ref, value) {
      const tabId = await ensureTab()
      const r = await rpc('form_input', { ref, value, tabId })
      return String(r?.output ?? '')
    },
    async type(text) {
      const tabId = await ensureTab()
      const r = await rpc('computer', { action: 'type', text, tabId })
      return String(r?.output ?? '')
    },
    async key(text, repeat) {
      const tabId = await ensureTab()
      const r = await rpc('computer', { action: 'key', text, ...(repeat !== undefined ? { repeat } : {}), tabId })
      return String(r?.output ?? '')
    },
    async scroll(direction, amount = 3, coordinate: [number, number] = [400, 400]) {
      const tabId = await ensureTab()
      const r = await rpc('computer', { action: 'scroll', scroll_direction: direction, scroll_amount: amount, coordinate, tabId })
      return String(r?.output ?? '')
    },
    async scrollTo(ref) {
      const tabId = await ensureTab()
      const r = await rpc('computer', { action: 'scroll_to', ref, tabId })
      return String(r?.output ?? '')
    },
    async wait(seconds) {
      await new Promise((r) => setTimeout(r, Math.max(0, seconds * 1000)))
    },
    async waitFor<T = any>(selectorOrFn: string | (() => T | Promise<T>), opts?: { timeout?: number; interval?: number }): Promise<T> {
      const timeout = opts?.timeout ?? 10000
      const interval = opts?.interval ?? 250
      const deadline = Date.now() + timeout
      while (true) {
        const val =
          typeof selectorOrFn === 'string'
            ? await runtime.eval((sel: string) => Boolean(document.querySelector(sel)), selectorOrFn)
            : await runtime.eval(selectorOrFn)
        if (val) return val as T
        if (Date.now() >= deadline) {
          throw new Error(`wait_timeout: waitFor timed out after ${timeout}ms${typeof selectorOrFn === 'string' ? ` waiting for "${selectorOrFn}"` : ''}.`)
        }
        await new Promise((r) => setTimeout(r, Math.min(interval, Math.max(10, deadline - Date.now()))))
      }
    },
    async screenshot(opts = {}) {
      const tabId = await ensureTab()
      const r = await rpc('computer', { action: 'screenshot', ...(opts.scale !== undefined ? { scale: opts.scale } : {}), tabId })
      const base64 = String(r?.base64Image ?? '')
      const format = String(r?.imageFormat ?? 'png')
      const imageId = String(r?.imageId ?? '')
      let savedPath: string | undefined
      if (opts.saveTo && base64) {
        savedPath = resolve(opts.saveTo)
        mkdirSync(dirname(savedPath), { recursive: true })
        writeFileSync(savedPath, Buffer.from(base64, 'base64'))
      }
      return { base64, format, imageId, ...(savedPath ? { path: savedPath } : {}) }
    },
    async network(opts = {}) {
      const tabId = await ensureTab()
      const r = await rpc('read_network_requests', { ...opts, tabId })
      return String(r?.output ?? '')
    },
    async console(opts = {}) {
      const tabId = await ensureTab()
      const r = await rpc('read_console_messages', { ...opts, tabId })
      return String(r?.output ?? '')
    },
  }
  return runtime
}

// ---------- 运行脚本（隔离会话 + 自动收尾关标签） ----------

export async function runScript(opts: {
  script: string
  conn: Conn
  args?: Record<string, string>
  keepTabs?: boolean
  allowPath?: boolean
  sessionId?: string
}): Promise<{ name: string; path: string; result: unknown }> {
  const { name, path } = resolveScriptPath(opts.script, opts.allowPath ?? true)
  const mod = await loadScriptModule(path)
  const args = resolveArgs(mod.meta, opts.args)
  const sid = opts.sessionId ?? `script-${randomUUID().slice(0, 8)}@${name.replace(/\//g, '-')}`

  const ctx = await opts.conn.call('tabs_context_mcp', { session_name: name }, sid)
  const initialTabId = typeof ctx?.initialTabId === 'number' ? ctx.initialTabId : ctx?.availableTabs?.[0]?.tabId
  const b = createBrowserRuntime(opts.conn, sid, initialTabId)

  try {
    if (mod.meta?.url) await b.goto(mod.meta.url)
    const result = await mod.default(b, args)
    return { name, path, result }
  } finally {
    if (!opts.keepTabs) {
      const latest = await opts.conn.call('tabs_context_mcp', {}, sid).catch(() => null)
      for (const t of latest?.availableTabs ?? []) {
        await opts.conn.call('tabs_close_mcp', { tabId: t.tabId }, sid).catch(() => {})
      }
    }
    await opts.conn.call('session_closed', {}, sid).catch(() => {})
  }
}
