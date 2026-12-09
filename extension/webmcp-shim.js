// MAIN world shim: injected at document_start across all frames.
// Captures imperative WebMCP tools (document.modelContext & navigator.modelContext)
// and scans/executes declarative <form[toolname]> tools without requiring Chrome flags.
(() => {
  if (globalThis.__thundermcpWebMCP) return

  const registry = new Map() // name -> { name, description, inputSchema, annotations, execute }

  function defaultSchema() {
    return { type: 'object', properties: {} }
  }

  function normalizeSchema(schema) {
    if (schema && typeof schema === 'object' && !Array.isArray(schema)) return schema
    return defaultSchema()
  }

  function normalizeAnnotations(annotations) {
    if (!annotations || typeof annotations !== 'object') return {}
    const out = {}
    if (typeof annotations.readOnlyHint === 'boolean') out.readOnlyHint = annotations.readOnlyHint
    if (typeof annotations.destructiveHint === 'boolean') out.destructiveHint = annotations.destructiveHint
    if (typeof annotations.consequentialHint === 'boolean') out.consequentialHint = annotations.consequentialHint
    if (typeof annotations.untrustedContentHint === 'boolean') out.untrustedContentHint = annotations.untrustedContentHint
    if (typeof annotations.idempotentHint === 'boolean') out.idempotentHint = annotations.idempotentHint
    if (typeof annotations.openWorldHint === 'boolean') out.openWorldHint = annotations.openWorldHint
    return out
  }

  function recordTool(def, options) {
    if (!def || typeof def !== 'object') return
    const name = typeof def.name === 'string' ? def.name.trim() : ''
    if (!name || typeof def.execute !== 'function') return
    const entry = {
      name,
      description: typeof def.description === 'string' ? def.description : '',
      inputSchema: normalizeSchema(def.inputSchema),
      annotations: normalizeAnnotations(def.annotations),
      execute: def.execute,
    }
    registry.set(name, entry)
    const sig = options && options.signal
    if (sig && typeof sig.addEventListener === 'function') {
      if (sig.aborted) {
        if (registry.get(name) === entry) registry.delete(name)
      } else {
        sig.addEventListener(
          'abort',
          () => {
            if (registry.get(name) === entry) registry.delete(name)
          },
          { once: true },
        )
      }
    }
  }

  function removeTool(name) {
    if (typeof name === 'string') registry.delete(name.trim())
  }

  function replaceContext(options) {
    registry.clear()
    const list = options && Array.isArray(options.tools) ? options.tools : []
    for (const def of list) recordTool(def)
  }

  function clearAll() {
    registry.clear()
  }

  function createPolyfillContext() {
    return {
      registerTool(def, options) {
        if (!def || typeof def !== 'object' || typeof def.name !== 'string' || !def.name.trim()) {
          throw new TypeError('WebMCP registerTool requires a non-empty tool name')
        }
        if (typeof def.execute !== 'function') {
          throw new TypeError(`WebMCP tool "${def.name}" requires an execute function`)
        }
        recordTool(def, options)
      },
      unregisterTool(name) {
        removeTool(name)
      },
      provideContext(options) {
        replaceContext(options)
      },
      clearContext() {
        clearAll()
      },
      listTools() {
        return [...registry.values()].map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: t.annotations,
        }))
      },
    }
  }

  const wrapped = new WeakSet()

  function wrapNativeContext(ctx) {
    if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function') || wrapped.has(ctx)) return
    wrapped.add(ctx)

    const wrapMethod = (key, hook) => {
      const orig = ctx[key]
      if (typeof orig !== 'function') return
      try {
        Object.defineProperty(ctx, key, {
          configurable: true,
          writable: true,
          value(...args) {
            const result = orig.apply(this, args)
            try {
              hook(...args)
            } catch {
              // Never break native behavior
            }
            return result
          },
        })
      } catch {
        // Non-configurable native method; skip wrapping silently
      }
    }

    wrapMethod('registerTool', (def, options) => recordTool(def, options))
    wrapMethod('unregisterTool', (name) => removeTool(name))
    wrapMethod('provideContext', (options) => replaceContext(options))
    wrapMethod('clearContext', () => clearAll())
  }

  function installContextHost() {
    const docCtx = typeof document !== 'undefined' ? document.modelContext : undefined
    const navCtx = typeof navigator !== 'undefined' ? navigator.modelContext : undefined

    if (docCtx) wrapNativeContext(docCtx)
    if (navCtx) wrapNativeContext(navCtx)

    if (!docCtx && !navCtx) {
      const shared = createPolyfillContext()
      if (typeof document !== 'undefined') {
        try {
          Object.defineProperty(document, 'modelContext', {
            configurable: true,
            enumerable: true,
            writable: true,
            value: shared,
          })
        } catch {}
      }
      if (typeof navigator !== 'undefined') {
        try {
          Object.defineProperty(navigator, 'modelContext', {
            configurable: true,
            enumerable: true,
            writable: true,
            value: shared,
          })
        } catch {}
      }
    }
  }

  // ---------- Declarative <form[toolname]> ----------

  const SKIP_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image'])

  function fieldDescription(el, form) {
    const attr = el.getAttribute && el.getAttribute('toolparamdescription')
    if (attr && attr.trim()) return attr.trim()
    if (el.id && form) {
      const lbl = form.querySelector(`label[for="${CSS.escape ? CSS.escape(el.id) : el.id}"]`)
      if (lbl && lbl.textContent && lbl.textContent.trim()) return lbl.textContent.trim()
    }
    const closestLabel = el.closest && el.closest('label')
    if (closestLabel && closestLabel.textContent && closestLabel.textContent.trim()) {
      return closestLabel.textContent.trim()
    }
    const aria = el.getAttribute && el.getAttribute('aria-label')
    if (aria && aria.trim()) return aria.trim()
    const ph = el.getAttribute && el.getAttribute('placeholder')
    if (ph && ph.trim()) return ph.trim()
    return ''
  }

  function scanDeclarativeForms() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return []
    const forms = document.querySelectorAll('form[toolname]')
    const out = []
    for (const form of forms) {
      const name = (form.getAttribute('toolname') || '').trim()
      if (!name) continue
      const description = (form.getAttribute('tooldescription') || '').trim()
      const properties = {}
      const required = []
      const radioGroups = new Map()

      const controls = form.querySelectorAll('input, select, textarea')
      for (const el of controls) {
        if (el.disabled) continue
        const fieldName = (el.getAttribute('name') || '').trim()
        if (!fieldName) continue
        const tag = el.tagName.toLowerCase()
        const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : tag
        if (tag === 'input' && SKIP_TYPES.has(type)) continue

        if (type === 'radio') {
          let group = radioGroups.get(fieldName)
          if (!group) {
            group = { type: 'string', enum: [], description: fieldDescription(el, form) }
            radioGroups.set(fieldName, group)
          }
          if (el.value !== undefined && !group.enum.includes(el.value)) group.enum.push(el.value)
          if (el.required && !required.includes(fieldName)) required.push(fieldName)
          continue
        }

        const prop = {}
        if (type === 'number' || type === 'range') prop.type = 'number'
        else if (type === 'checkbox') prop.type = 'boolean'
        else prop.type = 'string'

        if (tag === 'select') {
          const opts = [...el.options].map((o) => o.value).filter((v) => v !== '')
          if (opts.length) prop.enum = opts
        }

        const desc = fieldDescription(el, form)
        if (desc) prop.description = desc
        properties[fieldName] = prop
        if (el.required && !required.includes(fieldName)) required.push(fieldName)
      }

      for (const [fieldName, group] of radioGroups) {
        const prop = { type: 'string' }
        if (group.enum.length) prop.enum = group.enum
        if (group.description) prop.description = group.description
        properties[fieldName] = prop
      }

      const inputSchema = { type: 'object', properties }
      if (required.length) inputSchema.required = required

      out.push({
        name,
        description,
        inputSchema,
        annotations: { readOnlyHint: false },
        source: 'declarative',
        autoSubmit: form.hasAttribute('toolautosubmit'),
        form,
      })
    }
    return out
  }

  function setControlValue(el, value) {
    const tag = el.tagName.toLowerCase()
    const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : tag

    if (type === 'checkbox') {
      const checked = Boolean(value)
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set
      if (setter) setter.call(el, checked)
      else el.checked = checked
    } else if (type === 'radio') {
      const matched = String(el.value) === String(value)
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set
      if (setter) setter.call(el, matched)
      else el.checked = matched
    } else if (tag === 'select') {
      const strVal = String(value)
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      if (setter) setter.call(el, strVal)
      else el.value = strVal
    } else if (tag === 'textarea') {
      const strVal = String(value)
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      if (setter) setter.call(el, strVal)
      else el.value = strVal
    } else {
      const strVal = String(value)
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      if (setter) setter.call(el, strVal)
      else el.value = strVal
    }

    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }

  function executeDeclarativeForm(entry, args) {
    const form = entry.form
    const params = args && typeof args === 'object' ? args : {}
    const fieldsFilled = []

    for (const [key, val] of Object.entries(params)) {
      if (val === undefined) continue
      const controls = [...form.querySelectorAll('input, select, textarea')].filter(
        (el) => !el.disabled && el.getAttribute('name') === key,
      )
      if (!controls.length) continue
      const isRadio = controls[0].tagName.toLowerCase() === 'input' && (controls[0].getAttribute('type') || '').toLowerCase() === 'radio'
      if (isRadio) {
        for (const r of controls) {
          if (String(r.value) === String(val)) {
            setControlValue(r, val)
            fieldsFilled.push(key)
            break
          }
        }
      } else {
        setControlValue(controls[0], val)
        fieldsFilled.push(key)
      }
    }

    if (typeof form.checkValidity === 'function' && !form.checkValidity()) {
      const invalid = [...form.querySelectorAll(':invalid')].map((el) => ({
        name: el.getAttribute('name') || '',
        message: el.validationMessage || 'Invalid value',
      }))
      return {
        ok: false,
        error: `Form validation failed: ${invalid.map((x) => `${x.name}: ${x.message}`).join('; ')}`,
      }
    }

    if (entry.autoSubmit) {
      if (typeof form.requestSubmit === 'function') form.requestSubmit()
      else form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      return {
        ok: true,
        result: { submitted: true, autoSubmit: true, fieldsFilled },
      }
    }

    return {
      ok: true,
      result: {
        submitted: false,
        autoSubmit: false,
        fieldsFilled,
        note: 'Form filled; toolautosubmit is not set so it was not submitted automatically.',
      },
    }
  }

  // ---------- Public bridge for extension ----------

  function listTools() {
    const byName = new Map()
    for (const t of registry.values()) {
      byName.set(t.name, {
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: t.annotations,
        source: 'imperative',
      })
    }
    for (const f of scanDeclarativeForms()) {
      if (!byName.has(f.name)) {
        byName.set(f.name, {
          name: f.name,
          description: f.description,
          inputSchema: f.inputSchema,
          annotations: f.annotations,
          source: 'declarative',
        })
      }
    }
    return [...byName.values()]
  }

  async function executeTool(name, args) {
    const key = typeof name === 'string' ? name.trim() : ''
    const imp = registry.get(key)
    if (imp) {
      const ac = typeof AbortController === 'function' ? new AbortController() : null
      const client = {
        ...(ac ? { signal: ac.signal } : {}),
        requestUserInteraction: async (cb) => (typeof cb === 'function' ? cb() : undefined),
      }
      const res = await imp.execute(args && typeof args === 'object' ? args : {}, client)
      return { ok: true, result: res }
    }
    const dec = scanDeclarativeForms().find((f) => f.name === key)
    if (dec) return executeDeclarativeForm(dec, args)
    return { ok: false, notFound: true, error: `WebMCP tool "${key}" not found` }
  }

  installContextHost()

  try {
    Object.defineProperty(globalThis, '__thundermcpWebMCP', {
      configurable: true,
      enumerable: false,
      writable: false,
      value: Object.freeze({ listTools, executeTool }),
    })
  } catch {
    globalThis.__thundermcpWebMCP = { listTools, executeTool }
  }
})()
