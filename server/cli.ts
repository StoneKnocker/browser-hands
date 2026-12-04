// 打包成单文件时的入口：node thundermcp.mjs mcp | setup [...] | run <script> | scripts | browsers ；Chrome 拉起 native host 时第一个参数是插件 origin
const [cmd = '', ...rest] = process.argv.slice(2)

const run = async () => {
  if (cmd === 'mcp') await import('./mcp')
  else if (cmd === 'host' || cmd.startsWith('chrome-extension://')) await import('./host')
  else if (cmd === 'setup') (await import('./install')).main(rest)
  else if (cmd === 'run') await (await import('./cli-run')).runCli(rest)
  else if (cmd === 'scripts') await (await import('./cli-run')).scriptsCli(rest)
  else if (cmd === 'browsers') await (await import('./cli-run')).browsersCli(rest)
  else {
    console.log(
      [
        'Usage: node thundermcp.mjs setup [--uninstall]        write / remove the Chrome native host manifest',
        '       node thundermcp.mjs mcp                        start the MCP server (for agent config)',
        '       node thundermcp.mjs run <script> [--k v ...]   run a saved or local script without an LLM',
        '       node thundermcp.mjs scripts [--json]           list saved scripts in ~/.thundermcp/scripts',
        '       node thundermcp.mjs browsers [--json]          list connected Chrome profiles',
      ].join('\n'),
    )
    process.exit(cmd ? 1 : 0)
  }
}

run().catch((e) => {
  process.stderr.write(`Error: ${e?.message ?? e}\n`)
  process.exit(1)
})
