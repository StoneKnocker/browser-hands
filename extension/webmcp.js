// webmcp：发现并调用网页通过 WebMCP 暴露的工具（3 层探测：L1 原生 modelContextTesting / L3 MAIN shim + 声明式表单 / L2 CDP WebMCP 域），
// 并为 navigate / read_page 提供静默的 best-effort 提示。行为见 specs/webmcp.md。
import { resolveTabId } from './sessions.js'
import { filterValue } from './page-tools.js'
import { isAttached, withDebugger, send, onDebuggerEvent } from './debugger.js'
import { INJECT_TIMEOUT_MS, pageLoadingError, withTimeout } from './errors.js'

const MAX_OUTPUT = 51200
const HINT_MAX_NAMES = 8
const PROTECTED_SCHEMES = new Set(['chrome:', 'chrome-extension:', 'devtools:', 'edge:', 'about:'])

// L2 CDP 缓存：tabId -> Map<toolKey, toolObj>
const cdpTools = new Map()
const cdpEnabled = new Set()

function fail(code, message) {
  const e = new Error(message)
  if (code !== undefined) e.code = code
  return e
}
const badParams = (msg) => fail('invalid_params', msg)

// ---------- CDP 事件监听（导入即生效） ----------

function cdpKey(tool) {
  const fid = typeof tool?.frameId === 'number' ? tool.frameId : 0
  return `${fid}:${tool?.name ?? ''}`
}

onDebuggerEvent((tabId, method, params) => {
  if (method === 'WebMCP.toolsAdded') {
    let map = cdpTools.get(tabId)
    if (!map) {
      map = new Map()
      cdpTools.set(tabId, map)
    }
    const list = Array.isArray(params?.tools) ? params.tools : []
    for (const t of list) {
      if (typeof t?.name !== 'string' || !t.name) continue
      map.set(cdpKey(t), {
        name: t.name,
        description: typeof t.description === 'string' ? t.description : '',
        inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
        frameId: typeof t.frameId === 'number' ? t.frameId : 0,
        source: 'cdp',
        readOnlyHint: t.annotations?.readOnlyHint === true,
      })
    }
  } else if (method === 'WebMCP.toolsRemoved') {
    const map = cdpTools.get(tabId)
    if (!map) return
    const list = Array.isArray(params?.tools) ? params.tools : Array.isArray(params?.names) ? params.names : []
    for (const item of list) {
      const name = typeof item === 'string' ? item : item?.name
      if (!name) continue
      for (const [k, v] of [...map]) {
        if (v.name === name && (typeof item !== 'object' || item.frameId === undefined || v.frameId === item.frameId)) {
          map.delete(k)
        }
      }
    }
  }
})

chrome.debugger.onDetach.addListener((source) => {
  if (source?.tabId == null) return
  cdpTools.delete(source.tabId)
  cdpEnabled.delete(source.tabId)
})

chrome.tabs.onRemoved.addListener((tabId) => {
  cdpTools.delete(tabId)
  cdpEnabled.delete(tabId)
})

// ---------- 辅助函数 ----------

function isProtectedUrl(url) {
  if (!url) return false
  try {
    return PROTECTED_SCHEMES.has(new URL(url).protocol)
  } catch {
    return false
  }
}

async function getTabUrl(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId)
    return tab?.url || ''
  } catch {
    return ''
  }
}

function normalizeTool(raw, frameId, fallbackSource) {
  if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || !raw.name.trim()) return null
  const schema = raw.inputSchema && typeof raw.inputSchema === 'object' && !Array.isArray(raw.inputSchema)
    ? raw.inputSchema
    : { type: 'object', properties: {} }
  const source = raw.source || fallbackSource
  return {
    name: raw.name.trim(),
    description: typeof raw.description === 'string' ? raw.description : '',
    inputSchema: schema,
    frameId,
    source,
    readOnlyHint: raw.annotations?.readOnlyHint === true || raw.readOnlyHint === true,
  }
}

// ---------- 页内执行函数（会被 executeScript 序列化，不可引用外部闭包） ----------

function probeFrameInMain() {
  const tools = []
  const seen = new Set()

  // L1: Chrome native navigator.modelContextTesting
  const testing = typeof navigator !== 'undefined' ? navigator.modelContextTesting : null
  if (testing && typeof testing.listTools === 'function') {
    try {
      const list = testing.listTools()
      if (Array.isArray(list)) {
        for (const t of list) {
          if (!t || typeof t.name !== 'string' || !t.name.trim()) continue
          let schema = t.inputSchema
          if (typeof schema === 'string') {
            try {
              schema = JSON.parse(schema)
            } catch {
              schema = { type: 'object', properties: {} }
            }
          }
          const name = t.name.trim()
          seen.add(name)
          tools.push({
            name,
            description: typeof t.description === 'string' ? t.description : '',
            inputSchema: schema && typeof schema === 'object' ? schema : { type: 'object', properties: {} },
            annotations: t.annotations && typeof t.annotations === 'object' ? t.annotations : {},
            source: 'native',
          })
        }
      }
    } catch {
      // Fall through to L3
    }
  }

  // L3: MAIN world shim (imperative + declarative)
  const shim = globalThis.__thundermcpWebMCP
  if (shim && typeof shim.listTools === 'function') {
    try {
      const list = shim.listTools()
      if (Array.isArray(list)) {
        for (const t of list) {
          if (!t || typeof t.name !== 'string' || !t.name.trim() || seen.has(t.name.trim())) continue
          seen.add(t.name.trim())
          tools.push(t)
        }
      }
    } catch {
      // Ignore shim errors
    }
  } else if (typeof document !== 'undefined' && document.querySelectorAll) {
    // Fallback if page loaded before extension reload: scan declarative forms directly
    const forms = document.querySelectorAll('form[toolname]')
    for (const form of forms) {
      const name = (form.getAttribute('toolname') || '').trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      tools.push({
        name,
        description: (form.getAttribute('tooldescription') || '').trim(),
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: false },
        source: 'declarative',
      })
    }
  }

  return { tools, hasShim: Boolean(shim) }
}

async function execInMain(name, args, preferredSource) {
  const payload = args && typeof args === 'object' ? args : {}

  // L1: Chrome native navigator.modelContextTesting
  const testing = typeof navigator !== 'undefined' ? navigator.modelContextTesting : null
  if (preferredSource === 'native' || (!preferredSource && testing && typeof testing.executeTool === 'function')) {
    if (testing && typeof testing.executeTool === 'function') {
      try {
        const res = await testing.executeTool(name, payload)
        return { ok: true, result: res, via: 'native' }
      } catch (e) {
        const msg = String(e?.message ?? e ?? '')
        const isTypeMismatch = e instanceof TypeError || /string|json|argument|parameter/i.test(msg)
        if (isTypeMismatch) {
          try {
            const res = await testing.executeTool(name, JSON.stringify(payload))
            return { ok: true, result: res, via: 'native' }
          } catch (e2) {
            return { ok: false, error: String(e2?.message ?? e2) }
          }
        }
        return { ok: false, error: msg }
      }
    }
  }

  // L3: MAIN world shim
  const shim = globalThis.__thundermcpWebMCP
  if (shim && typeof shim.executeTool === 'function') {
    try {
      return await shim.executeTool(name, payload)
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e) }
    }
  }

  return { ok: false, notFound: true, error: `WebMCP tool "${name}" not found` }
}

// ---------- 探测汇总（L1 + L3 + 可选 L2 CDP） ----------

async function probeMainFrames(tabId, ensureShim) {
  let frames
  try {
    frames = await withTimeout(
      chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func: probeFrameInMain }),
      INJECT_TIMEOUT_MS,
      pageLoadingError,
    )
  } catch {
    return []
  }

  // 显式调用时，若有 frame 尚未注入 shim（如扩展刚重载），补注入一次再扫
  if (ensureShim && Array.isArray(frames)) {
    const missing = frames.filter((f) => f?.result && !f.result.hasShim).map((f) => f.frameId)
    if (missing.length) {
      try {
        await withTimeout(
          chrome.scripting.executeScript({ target: { tabId, frameIds: missing }, world: 'MAIN', files: ['webmcp-shim.js'] }),
          INJECT_TIMEOUT_MS,
          pageLoadingError,
        )
        const again = await withTimeout(
          chrome.scripting.executeScript({ target: { tabId, frameIds: missing }, world: 'MAIN', func: probeFrameInMain }),
          INJECT_TIMEOUT_MS,
          pageLoadingError,
        )
        for (const a of again) {
          const idx = frames.findIndex((f) => f.frameId === a.frameId)
          if (idx >= 0) frames[idx] = a
        }
      } catch {
        // Ignore best-effort reinjection failure
      }
    }
  }

  const tools = []
  if (!Array.isArray(frames)) return tools
  frames.sort((a, b) => (a.frameId ?? 0) - (b.frameId ?? 0))
  for (const f of frames) {
    const list = f?.result?.tools
    if (!Array.isArray(list)) continue
    const fid = typeof f.frameId === 'number' ? f.frameId : 0
    for (const raw of list) {
      const t = normalizeTool(raw, fid, 'imperative')
      if (t) tools.push(t)
    }
  }
  return tools
}

async function probeCdp(tabId, allowAttach) {
  if (!allowAttach && !isAttached(tabId)) return []
  const runEnable = async () => {
    if (!cdpEnabled.has(tabId)) {
      try {
        await send(tabId, 'WebMCP.enable', {})
        cdpEnabled.add(tabId)
      } catch {
        return []
      }
    }
    const map = cdpTools.get(tabId)
    return map ? [...map.values()] : []
  }
  try {
    if (isAttached(tabId)) return await runEnable()
    return await withDebugger(tabId, runEnable)
  } catch {
    return []
  }
}

async function discoverTools(tabId, { allowAttach, ensureShim }) {
  const mainTools = await probeMainFrames(tabId, ensureShim)
  if (mainTools.length > 0) return mainTools
  return probeCdp(tabId, allowAttach)
}

function serializeResult(raw) {
  const filtered = filterValue(raw)
  let text = typeof filtered === 'string' ? filtered : JSON.stringify(filtered, null, 2)
  if (text === undefined) text = 'undefined'
  if (text.length > MAX_OUTPUT) {
    text = text.slice(0, MAX_OUTPUT) + `\n[thundermcp: output truncated at ${MAX_OUTPUT} chars]`
  }
  return text
}

function formatToolList(tools) {
  if (!tools.length) return 'No WebMCP tools found on this page.'
  const lines = [`Found ${tools.length} WebMCP tool${tools.length === 1 ? '' : 's'}:`]
  for (const t of tools) {
    const tags = [t.source]
    if (t.frameId !== 0) tags.push(`frameId=${t.frameId}`)
    if (t.readOnlyHint) tags.push('readOnly')
    lines.push(`\n- ${t.name} [${tags.join(', ')}]`)
    if (t.description) lines.push(`  Description: ${t.description}`)
    lines.push(`  inputSchema: ${JSON.stringify(t.inputSchema)}`)
  }
  return lines.join('\n')
}

// ---------- 冻结的导出 ----------

export function formatHint(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return ''
  const shown = tools.slice(0, HINT_MAX_NAMES).map((t) => (t.frameId ? `${t.name}@f${t.frameId}` : t.name))
  const more = tools.length > HINT_MAX_NAMES ? `, +${tools.length - HINT_MAX_NAMES} more` : ''
  const noun = tools.length === 1 ? 'page tool' : 'page tools'
  return `[WebMCP] ${tools.length} ${noun} available: ${shown.join(', ')}${more}. Prefer webmcp_list / webmcp_call over clicking the DOM.`
}

export async function peekTools(tabId) {
  try {
    const url = await getTabUrl(tabId)
    if (isProtectedUrl(url)) return []
    const tools = await discoverTools(tabId, { allowAttach: false, ensureShim: false })
    return tools.map((t) => ({ name: t.name, frameId: t.frameId, readOnlyHint: t.readOnlyHint }))
  } catch {
    return []
  }
}

export async function webmcpList(params, s, g) {
  const tabId = resolveTabId(params, s)
  if (g) await g.check('webmcp_list')
  const url = await getTabUrl(tabId)
  if (isProtectedUrl(url)) {
    throw fail('webmcp_protected_page', `WebMCP is unavailable on protected page: ${url}`)
  }
  const tools = await discoverTools(tabId, { allowAttach: true, ensureShim: true })
  return { tabId, output: formatToolList(tools), tools }
}

export async function webmcpCall(params, s, g) {
  const rawName = params?.name
  if (typeof rawName !== 'string' || !rawName.trim()) {
    throw badParams('webmcp_call requires a non-empty "name"')
  }
  const name = rawName.trim()

  const args = params?.arguments
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
    throw badParams('"arguments" must be a JSON object')
  }

  const hasFrameId = params?.frameId !== undefined
  if (hasFrameId && (!Number.isInteger(params.frameId) || params.frameId < 0)) {
    throw badParams('"frameId" must be a non-negative integer')
  }

  const tabId = resolveTabId(params, s)
  if (g) await g.check('webmcp_call')
  const url = await getTabUrl(tabId)
  if (isProtectedUrl(url)) {
    throw fail('webmcp_protected_page', `WebMCP is unavailable on protected page: ${url}`)
  }

  const tools = await discoverTools(tabId, { allowAttach: true, ensureShim: true })
  const matches = hasFrameId
    ? tools.filter((t) => t.name === name && t.frameId === params.frameId)
    : tools.filter((t) => t.name === name)

  if (matches.length === 0) {
    throw fail('webmcp_tool_not_found', `WebMCP tool "${name}" was not found${hasFrameId ? ` in frame ${params.frameId}` : ' on this page'}`)
  }

  let target = matches[0]
  if (!hasFrameId && matches.length > 1) {
    const inMain = matches.find((t) => t.frameId === 0)
    if (inMain) {
      target = inMain
    } else {
      const fids = matches.map((t) => t.frameId).join(', ')
      throw badParams(`WebMCP tool "${name}" exists in multiple iframes (${fids}); pass "frameId" to disambiguate`)
    }
  }

  // L2: CDP execution
  if (target.source === 'cdp') {
    try {
      const res = await withDebugger(tabId, () =>
        send(tabId, 'WebMCP.invokeTool', { name: target.name, arguments: args ?? {} }),
      )
      return { tabId, output: serializeResult(res) }
    } catch (e) {
      throw fail('webmcp_execution_failed', `WebMCP tool "${name}" failed: ${e?.message ?? e}`)
    }
  }

  // L1 / L3: MAIN world execution in target frame
  let execRes
  try {
    const [r] = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId, frameIds: [target.frameId] },
        world: 'MAIN',
        func: execInMain,
        args: [target.name, args ?? {}, target.source],
      }),
      INJECT_TIMEOUT_MS,
      pageLoadingError,
    )
    execRes = r?.result
  } catch (e) {
    throw fail('webmcp_execution_failed', `WebMCP tool "${name}" failed: ${e?.message ?? e}`)
  }

  if (!execRes || execRes.ok !== true) {
    if (execRes?.notFound) {
      throw fail('webmcp_tool_not_found', execRes.error || `WebMCP tool "${name}" was not found`)
    }
    throw fail('webmcp_execution_failed', `WebMCP tool "${name}" failed: ${execRes?.error || 'unknown error'}`)
  }

  return { tabId, output: serializeResult(execRes.result) }
}
