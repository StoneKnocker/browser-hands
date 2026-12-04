# scripts 模块规格

给 Browser Hands 提供原生的「可复用脚本」存储与执行引擎：把一次网页抓取或跨页操作流程保存成标准 ES Module（`.mjs`），后续既可以经 CLI 脱离 LLM 零 Token 复跑，也可以经 MCP 工具 `browser_script` 读写与运行。

## 1. 存储位置与脚本形态

- 默认目录：`~/.thundermcp/scripts`（可通过环境变量 `THUNDERMCP_SCRIPTS_DIR` 覆盖，见 `server/paths.ts` 的 `scriptsDir()`）。
- 脚本名允许字母、数字、`-`、`_`、`.` 与子目录分隔符 `/`；禁止空段、`.`、`..`、以 `.` 开头的段或逃逸出脚本目录。
- 保存格式为标准 ESM（`.mjs`），导出：
  - `export default async function (b, args) { ... }`（必填）
  - `export const meta = { description?: string, url?: string, args?: Record<string, { required?: boolean, default?: string, description?: string }> }`（可选）

## 2. 导出

| 导出 | 职责 |
|---|---|
| `normalizeScriptName(raw)` | 校验并规范化脚本名（去掉末尾 `.mjs`/`.js`），非法时抛 `invalid_script_name` |
| `resolveScriptPath(nameOrPath, allowPath?)` | 解析脚本名或本机文件路径；`allowPath=false` 时只允许 `scriptsDir()` 内已存脚本 |
| `loadScriptModule(filePath)` | 动态加载 ESM 模块（无相对导入时用 `data:` URL 绕开 ESM 缓存，含相对导入时回退到 `file:` URL），校验存在 `default` 函数 |
| `listScripts()` | 递归扫描 `scriptsDir()`，按名排序返回 `{ name, path, description, url, args }[]` |
| `readScript(name)` | 读取已存脚本源码 |
| `saveScript(name, code)` | 先动态加载校验语法与 `default` 导出，通过后落盘为 `<scriptsDir>/<name>.mjs` |
| `deleteScript(name)` | 删除已存脚本 |
| `resolveArgs(meta, raw)` | 合并默认值并校验必填参数，缺失时抛 `missing_arg` |
| `createBrowserRuntime(conn, sessionId, initialTabId?)` | 构造传给脚本的 `b` 运行时对象 |
| `runScript({ script, conn, args?, keepTabs?, allowPath?, sessionId? })` | 隔离会话运行脚本；若 `meta.url` 存在则先导航；结束时自动关闭本次会话打开的标签（`keepTabs=true` 除外）并发 `session_closed` |

## 3. 运行时 `b` 能力

- 页面求值：`b.eval(fnOrCode, ...evalArgs)` 经 `javascript_tool` 带 `raw: true` 返回未截断、未脱敏的原始结构值；若插件为旧版未返回 `value`，兼容解析 `output`。
- 认证请求：`b.fetch(url, init?)` 在页内带 `credentials: 'include'` 发起 `fetch`，自动序列化对象 body 与解析 JSON，非 2xx 抛 `fetch_failed`。
- 页面交互与观察：`goto` / `back` / `forward` / `readPage` / `text` / `find` / `click` / `hover` / `fill` / `type` / `key` / `scroll` / `scrollTo` / `wait` / `waitFor` / `screenshot` / `network` / `console` / `tabs` / `newTab` / `useTab` / `closeTab` / `call`。
