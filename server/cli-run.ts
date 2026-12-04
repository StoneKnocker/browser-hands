// CLI 子命令：run / scripts / browsers —— 脱离 LLM 直接驱动本机 Chrome 跑可复用脚本。
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { explainNoBrowser, type Browser } from './browsers'
import { browserName, describe as describeBrowsers, online, pick, refresh, refreshInfo } from './registry'
import { listScripts, runScript } from './scripts'

export type RunCliOptions = {
  script: string
  browser?: string
  keepTabs: boolean
  pretty: boolean
  out?: string
  args: Record<string, string>
}

export function parseRunArgs(argv: string[]): RunCliOptions {
  let script = ''
  let browser: string | undefined
  let keepTabs = false
  let pretty = false
  let out: string | undefined
  const args: Record<string, string> = {}

  const setKv = (raw: string) => {
    const eq = raw.indexOf('=')
    if (eq <= 0) throw new Error(`Invalid --arg "${raw}": expected key=value.`)
    args[raw.slice(0, eq)] = raw.slice(eq + 1)
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--keep-tabs') {
      keepTabs = true
    } else if (a === '--pretty') {
      pretty = true
    } else if (a === '--browser') {
      browser = argv[++i]
      if (!browser) throw new Error('Missing value for --browser.')
    } else if (a.startsWith('--browser=')) {
      browser = a.slice('--browser='.length)
    } else if (a === '--out' || a === '-o') {
      out = argv[++i]
      if (!out) throw new Error('Missing value for --out.')
    } else if (a.startsWith('--out=')) {
      out = a.slice('--out='.length)
    } else if (a === '--arg') {
      const kv = argv[++i]
      if (!kv) throw new Error('Missing value for --arg.')
      setKv(kv)
    } else if (a.startsWith('--arg=')) {
      setKv(a.slice('--arg='.length))
    } else if (a.startsWith('--')) {
      const body = a.slice(2)
      const eq = body.indexOf('=')
      if (eq > 0) {
        args[body.slice(0, eq)] = body.slice(eq + 1)
      } else {
        const next = argv[i + 1]
        if (next === undefined || next.startsWith('--')) {
          args[body] = 'true'
        } else {
          args[body] = next
          i++
        }
      }
    } else if (!script) {
      script = a
    } else {
      throw new Error(`Unexpected positional argument: "${a}". Pass script arguments as --key value or --arg key=value.`)
    }
  }

  if (!script) throw new Error('Usage: thundermcp run <script-name|path> [--browser <name|email|id>] [--keep-tabs] [--out <file>] [--pretty] [--key value]')
  return { script, browser, keepTabs, pretty, out, args }
}

function matchBrowser(query: string): Browser {
  const list = online()
  const q = query.trim().toLowerCase()
  const exact =
    list.find((b) => b.info.profileId.toLowerCase() === q) ??
    list.find((b) => (b.info.profileName ?? '').toLowerCase() === q) ??
    list.find((b) => (b.info.email ?? '').toLowerCase() === q) ??
    list.find((b) => browserName(b.info).toLowerCase() === q)
  if (exact) return exact
  const prefix = list.filter((b) => b.info.profileId.toLowerCase().startsWith(q))
  if (prefix.length === 1) return prefix[0]
  throw new Error(`No connected browser matched "${query}".\n${describeBrowsers(list)}`)
}

async function resolveBrowser(query?: string): Promise<Browser> {
  await refresh()
  await refreshInfo()
  if (query) return matchBrowser(query)
  const p = pick()
  if ('browser' in p) return p.browser
  throw new Error(p.none ? await explainNoBrowser() : p.error)
}

function closeAllSockets() {
  for (const b of online()) b.conn.close()
}

export async function runCli(argv: string[]) {
  const opts = parseRunArgs(argv)
  try {
    const browser = await resolveBrowser(opts.browser)
    const { result } = await runScript({
      script: opts.script,
      conn: browser.conn,
      args: opts.args,
      keepTabs: opts.keepTabs,
      allowPath: true,
    })
    const formatted =
      typeof result === 'string'
        ? result
        : JSON.stringify(result ?? null, null, opts.pretty || (process.stdout.isTTY && !opts.out) ? 2 : undefined)
    if (opts.out) {
      const target = resolve(opts.out)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, formatted + (formatted.endsWith('\n') ? '' : '\n'), 'utf8')
      process.stderr.write(`Wrote output to ${target}\n`)
    } else {
      process.stdout.write(formatted + '\n')
    }
  } finally {
    closeAllSockets()
  }
}

export async function scriptsCli(argv: string[]) {
  const asJson = argv.includes('--json')
  const items = await listScripts()
  if (asJson) {
    process.stdout.write(JSON.stringify(items, null, 2) + '\n')
    return
  }
  if (!items.length) {
    process.stdout.write('No saved scripts yet.\nAsk an agent to save one with browser_script, or drop an .mjs file into ~/.thundermcp/scripts/.\n')
    return
  }
  for (const s of items) {
    const argList = Object.entries(s.args)
      .map(([k, spec]) => (spec.required ? `--${k} <val>` : `[--${k}${spec.default !== undefined ? `=${spec.default}` : ''}]`))
      .join(' ')
    const desc = s.description ? ` — ${s.description}` : ''
    process.stdout.write(`${s.name}${desc}\n`)
    if (s.url) process.stdout.write(`  url:  ${s.url}\n`)
    if (argList) process.stdout.write(`  args: ${argList}\n`)
  }
}

export async function browsersCli(argv: string[]) {
  const asJson = argv.includes('--json')
  try {
    await refresh()
    await refreshInfo()
    const list = online()
    if (asJson) {
      const rows = list.map((b) => ({
        deviceId: b.info.profileId,
        name: browserName(b.info),
        email: b.info.email ?? '',
        platform: b.info.platform ?? '',
      }))
      process.stdout.write(JSON.stringify(rows, null, 2) + '\n')
      return
    }
    if (!list.length) {
      process.stdout.write((await explainNoBrowser()) + '\n')
      return
    }
    process.stdout.write(describeBrowsers(list) + '\n')
  } finally {
    closeAllSockets()
  }
}
