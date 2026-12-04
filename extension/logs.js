// 标签页控制台 / 网络日志：懒开启收集，按标签分桶，换站清空，空闲自动停止。
import { send, onDebuggerEvent, onDebuggerAttached, holdDebugger, releaseDebugger, isAttached } from './debugger.js'
import { sessionClosedHooks, resolveTabId } from './sessions.js'
import { redactUrl } from './redact.js'

const TEXT_CAP = 16384
const BODY_CAP = 8192
const CONSOLE_CAP = 10000
const NETWORK_CAP = 1000
const DEFAULT_LIMIT = 100
const FAILED_STATUS = 503
const DOMAINS = ['Runtime', 'Network']
const STATIC_EXTS = new Set(['js', 'mjs', 'css', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'woff', 'woff2', 'ttf', 'eot', 'otf', 'map'])
const SENSITIVE_HEADER_PARTS = ['cookie', 'authorization', 'token', 'secret', 'password', 'credential', 'apikey', 'session']

let idleMs = 60000

// tabId → 桶：{ host, live, timer, starting, consoleList, netList, netById }
const buckets = new Map()

function hostOf(url) {
  try {
    return new URL(url).hostname || ''
  } catch {
    return ''
  }
}

// 把文本里出现的 http(s) 网址逐个脱敏
function scrub(text) {
  return String(text).replace(/https?:\/\/[^\s"'<>()]+/g, (u) => redactUrl(u))
}

const where = (f) => `${redactUrl(f.url || '')}:${f.lineNumber ?? 0}:${f.columnNumber ?? 0}`

function argText(a) {
  if (!a) return ''
  if ('value' in a && a.value !== undefined && (a.value === null || typeof a.value !== 'object')) return String(a.value)
  if (a.description != null) return String(a.description)
  if ('unserializableValue' in a) return String(a.unserializableValue)
  if (a.value !== undefined) {
    try {
      return JSON.stringify(a.value)
    } catch {
      return String(a.value)
    }
  }
  return a.type || ''
}

// 单参数截到上限，总长截到两倍上限（第一个参数必在）
function joinArgs(args) {
  let out = ''
  for (const a of args || []) {
    const piece = argText(a).slice(0, TEXT_CAP)
    const next = out ? `${out} ${piece}` : piece
    if (out && next.length > 2 * TEXT_CAP) {
      out = next.slice(0, 2 * TEXT_CAP)
      break
    }
    out = next
  }
  return out
}

function pushCapped(list, item, cap, onDrop) {
  list.push(item)
  while (list.length > cap) {
    const gone = list.shift() // 注意：不能写成 onDrop?.(list.shift())，可选调用会短路掉 shift
    if (onDrop) onDrop(gone)
  }
}

function recordConsole(b, p) {
  const frames = p.stackTrace?.callFrames || []
  pushCapped(b.consoleList, {
    kind: p.type || 'log',
    at: p.timestamp ?? Date.now(),
    body: scrub(joinArgs(p.args)),
    place: frames[0] ? where(frames[0]) : '',
    stack: [],
  }, CONSOLE_CAP)
}

function recordException(b, p) {
  const d = p.exceptionDetails || {}
  const raw = d.exception?.description || d.text || 'Unknown uncaught exception'
  const frames = d.stackTrace?.callFrames || []
  pushCapped(b.consoleList, {
    kind: 'exception',
    at: p.timestamp ?? Date.now(),
    body: scrub(String(raw).slice(0, TEXT_CAP)),
    place: d.url ? where(d) : '',
    stack: frames.map((f) => `${f.functionName || '(anonymous)'} @ ${where(f)}`),
  }, CONSOLE_CAP)
}

function isSensitiveHeader(name) {
  const squashed = String(name).toLowerCase().replace(/[^a-z0-9]/g, '')
  return SENSITIVE_HEADER_PARTS.some((part) => squashed.includes(part))
}

function redactHeaders(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = {}
  let count = 0
  for (const [k, v] of Object.entries(raw)) {
    out[k] = isSensitiveHeader(k) ? '[redacted]' : scrub(String(v)).slice(0, 512)
    count++
  }
  return count ? out : null
}

function capBody(text) {
  const s = scrub(String(text))
  return s.length > BODY_CAP ? `${s.slice(0, BODY_CAP)}…[truncated, ${s.length - BODY_CAP} chars omitted]` : s
}

function isStaticUrl(url) {
  if (url.includes('/_next/static/')) return true
  const path = url.split('?')[0].split('#')[0]
  const dot = path.lastIndexOf('.')
  if (dot < 0 || dot < path.lastIndexOf('/')) return false
  return STATIC_EXTS.has(path.slice(dot + 1).toLowerCase())
}

function recordRequest(b, p) {
  const entry = {
    id: p.requestId,
    url: redactUrl(p.request?.url || ''),
    method: String(p.request?.method || 'GET').toUpperCase(),
    status: null,
    mimeType: '',
    reqHeaders: redactHeaders(p.request?.headers),
    postData: typeof p.request?.postData === 'string' && p.request.postData.length ? capBody(p.request.postData) : null,
    resHeaders: null,
  }
  b.netById.set(entry.id, entry)
  pushCapped(b.netList, entry, NETWORK_CAP, (gone) => {
    if (b.netById.get(gone.id) === gone) b.netById.delete(gone.id)
  })
}

// CDP 事件：同步落库
onDebuggerEvent((tabId, method, params) => {
  const b = buckets.get(tabId)
  if (!b || !b.live) return
  const p = params || {}
  switch (method) {
    case 'Runtime.consoleAPICalled': return recordConsole(b, p)
    case 'Runtime.exceptionThrown': return recordException(b, p)
    case 'Network.requestWillBeSent': return recordRequest(b, p)
    case 'Network.responseReceived': {
      const e = b.netById.get(p.requestId)
      if (e) {
        e.status = p.response?.status ?? e.status
        if (typeof p.response?.mimeType === 'string') e.mimeType = p.response.mimeType
        const rh = redactHeaders(p.response?.headers)
        if (rh) e.resHeaders = rh
      }
      return
    }
    case 'Network.loadingFailed': {
      const e = b.netById.get(p.requestId)
      if (e) e.status = FAILED_STATUS
    }
  }
})

const enableAll = (tabId) => Promise.all(DOMAINS.map((d) => send(tabId, `${d}.enable`)))

onDebuggerAttached((tabId) => {
  if (buckets.get(tabId)?.live) enableAll(tabId).catch(() => {})
})

// 停止收集：保留记录
function halt(tabId) {
  const b = buckets.get(tabId)
  if (!b) return
  clearTimeout(b.timer)
  b.timer = null
  if (!b.live) return
  b.live = false
  releaseDebugger(tabId)
  if (isAttached(tabId)) for (const d of DOMAINS) send(tabId, `${d}.disable`).catch(() => {})
}

// 彻底遗忘：停收集并丢记录
function forget(tabId) {
  halt(tabId)
  buckets.delete(tabId)
}

chrome.tabs.onRemoved.addListener((tabId) => forget(tabId))
sessionClosedHooks.push((tabIds) => {
  for (const id of tabIds || []) forget(id)
})
chrome.tabs.onUpdated.addListener((tabId, info) => {
  const b = buckets.get(tabId)
  if (!b || !info || !info.url) return
  const h = hostOf(info.url)
  if (h === b.host) return
  b.host = h
  b.consoleList.length = 0
  b.netList.length = 0
  b.netById.clear()
})

function armTimer(tabId, b) {
  clearTimeout(b.timer)
  b.timer = setTimeout(() => halt(tabId), idleMs)
}

async function ensureLive(tabId, url) {
  let b = buckets.get(tabId)
  if (!b) {
    b = { host: hostOf(url), live: false, timer: null, starting: null, consoleList: [], netList: [], netById: new Map() }
    buckets.set(tabId, b)
  }
  if (!b.live) {
    if (!b.starting) {
      b.starting = (async () => {
        holdDebugger(tabId)
        try {
          await enableAll(tabId)
          b.live = true
        } catch (e) {
          releaseDebugger(tabId)
          throw e
        } finally {
          b.starting = null
        }
      })()
    }
    await b.starting
  }
  armTimer(tabId, b)
  return b
}

// 公共前置：守卫 → 取标签 → 开收集；任何失败包装后抛出
async function withTab(tool, prefix, p, s, g, render) {
  try {
    const tabId = resolveTabId(p || {}, s)
    if (g) await g.check(tool)
    const info = await chrome.tabs.get(tabId)
    if (!info?.url) throw new Error(`Tab ${tabId} has no URL to read from`)
    const b = await ensureLive(tabId, info.url)
    return { tabId, output: await render(b, tabId) }
  } catch (e) {
    const err = new Error(`${prefix}: ${e?.message || 'unknown failure'}`)
    if (e?.code !== undefined) err.code = e.code
    throw err
  }
}

const limitOf = (n) => (Number.isInteger(n) && n >= 0 ? n : DEFAULT_LIMIT)
const clock = (t) => {
  const ms = t > 1e12 ? t : t * 1000
  return new Date(ms).toISOString().slice(11, 23)
}

function makeMatcher(pattern) {
  if (!pattern) return () => true
  try {
    const re = new RegExp(pattern, 'i')
    return (s) => re.test(s)
  } catch {
    const needle = pattern.toLowerCase()
    return (s) => s.toLowerCase().includes(needle)
  }
}

// 只留下给定字段名，以及通往它们的上层对象 / 数组；什么都没留下时返回 undefined
function pickKeys(v, keys) {
  if (Array.isArray(v)) {
    const kept = v.map((x) => pickKeys(x, keys)).filter((x) => x !== undefined)
    return kept.length ? kept : undefined
  }
  if (v && typeof v === 'object') {
    const out = {}
    for (const [k, x] of Object.entries(v)) {
      if (keys.has(k)) out[k] = x
      else {
        const sub = pickKeys(x, keys)
        if (sub !== undefined) out[k] = sub
      }
    }
    return Object.keys(out).length ? out : undefined
  }
  return undefined
}

// jsonKeys：正文整段是 JSON 对象 / 数组时，压成只含这些字段的一行；否则原样
function projectBody(body, keys) {
  if (!keys) return body
  const t = body.trim()
  if (!(t.startsWith('{') || t.startsWith('['))) return body
  let v
  try {
    v = JSON.parse(t)
  } catch {
    return body
  }
  const kept = pickKeys(v, keys)
  return kept === undefined ? (Array.isArray(v) ? '[]' : '{}') : JSON.stringify(kept)
}

function keySet(list) {
  if (!Array.isArray(list)) return null
  const keys = list.filter((k) => typeof k === 'string' && k !== '')
  return keys.length ? new Set(keys) : null
}

export async function readConsole(p, s, g) {
  return withTab('read_console_messages', 'Could not read console output', p, s, g, (b) => {
    const q = p || {}
    const hit = makeMatcher(q.pattern)
    const rows = b.consoleList.filter((e) => (!q.onlyErrors || e.kind === 'error' || e.kind === 'exception') && hit(e.body))
    const lim = limitOf(q.limit)
    const shown = rows.slice(0, lim)
    if (q.clear) b.consoleList.length = 0
    if (!rows.length) {
      return `Nothing in the console ${q.onlyErrors ? 'error' : 'log'} buffer for this tab yet. Capture begins with the first call to this tool, so reload the page to collect output from its initial load.`
    }
    let head = `${rows.length} ${q.onlyErrors ? 'error' : 'console'} entries captured`
    if (shown.length < rows.length) head += ` — listing the oldest ${shown.length}`
    const keys = keySet(q.jsonKeys)
    const blocks = shown.map((e, i) => {
      const lines = [`#${i + 1} ${clock(e.at)} ${e.kind.toUpperCase()}${e.place ? ` (${e.place})` : ''}`, `  ${projectBody(e.body, keys)}`]
      for (const f of e.stack) lines.push(`    at ${f}`)
      return lines.join('\n')
    })
    return [`${head}:`, ...blocks].join('\n\n')
  })
}

async function fetchResponseBody(tabId, requestId) {
  try {
    const r = await send(tabId, 'Network.getResponseBody', { requestId })
    if (!r || typeof r.body !== 'string') return '(empty)'
    if (r.base64Encoded) {
      const bytes = Math.floor((r.body.length * 3) / 4)
      return `(binary response, ~${bytes} bytes)`
    }
    return capBody(r.body)
  } catch (e) {
    return `(unavailable: ${e?.message || 'body not cached'})`
  }
}

async function formatNetworkEntry(tabId, e, index, detailed) {
  const head = `[${index + 1}] [id=${e.id}] ${e.method} ${e.url} -> ${e.status ?? 'pending'}`
  if (!detailed) return head
  const lines = [head]
  if (e.mimeType) lines.push(`  MIME: ${e.mimeType}`)
  if (e.reqHeaders) lines.push(`  Request headers: ${JSON.stringify(e.reqHeaders)}`)
  if (e.postData) lines.push(`  Request body: ${e.postData}`)
  if (e.resHeaders) lines.push(`  Response headers: ${JSON.stringify(e.resHeaders)}`)
  if (e.status !== null && e.status !== FAILED_STATUS) {
    lines.push(`  Response body: ${await fetchResponseBody(tabId, e.id)}`)
  }
  return lines.join('\n')
}

export async function readNetwork(p, s, g) {
  return withTab('read_network_requests', 'Could not read network activity', p, s, g, async (b, tabId) => {
    const q = p || {}
    if (typeof q.requestId === 'string' && q.requestId) {
      const hit = b.netById.get(q.requestId)
      if (!hit) {
        return `No captured request with id "${q.requestId}" for this tab. Capture begins with the first call to this tool; reload the page or interact with it to generate traffic.`
      }
      const block = await formatNetworkEntry(tabId, hit, 0, true)
      if (q.clear) {
        b.netList.length = 0
        b.netById.clear()
      }
      return `1 request(s) captured:\n${block}`
    }
    const pat = q.urlPattern || ''
    const methodFilter = typeof q.method === 'string' && q.method ? q.method.toUpperCase() : ''
    let rows = b.netList.slice()
    if (q.excludeStatic) rows = rows.filter((e) => !isStaticUrl(e.url))
    if (methodFilter) rows = rows.filter((e) => e.method === methodFilter)
    if (pat) rows = rows.filter((e) => e.url.includes(pat))
    const lim = limitOf(q.limit)
    const shown = rows.slice(0, lim)
    const detailed = Boolean(q.withBody)
    const lines = await Promise.all(shown.map((e, i) => formatNetworkEntry(tabId, e, i, detailed)))
    if (q.clear) {
      b.netList.length = 0
      b.netById.clear()
    }
    const echo = pat ? ` matching "${pat}"` : ''
    if (!rows.length) {
      return `No captured requests${echo} for this tab yet. Capture begins with the first call to this tool; reload the page or interact with it to generate traffic.`
    }
    let head = `${rows.length} request(s) captured${echo}`
    if (shown.length < rows.length) head += ` — listing the oldest ${shown.length}`
    return [`${head}:`, ...lines].join(detailed ? '\n\n' : '\n')
  })
}

// 端到端测试钩子
globalThis.__jevLogs = {
  setIdleMs: (n) => {
    idleMs = n
  },
  isListening: (tabId) => !!buckets.get(tabId)?.live,
  stop: (tabId) => halt(tabId),
  counts: (tabId) => {
    const b = buckets.get(tabId)
    return { console: b ? b.consoleList.length : 0, network: b ? b.netList.length : 0 }
  },
}
