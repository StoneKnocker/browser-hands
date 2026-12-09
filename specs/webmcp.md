# webmcp 模块规格

负责：在浏览器扩展侧发现并调用网页通过 WebMCP 暴露的工具，覆盖开启与未开启 Chrome 实验 Flag 的浏览器，并为 `navigate` / `read_page` 提供静默的页面工具提示。

页面侧配套注入脚本：`extension/webmcp-shim.js`（由 `manifest.json` 的 `content_scripts` 以 `run_at: "document_start"`、`world: "MAIN"`、`all_frames: true` 注入）。

## 1. 冻结的导出签名

实现文件：`extension/webmcp.js`。恰好 4 个导出：

| 导出 | 参数 | 返回 |
|---|---|---|
| `webmcpList` | `(params: object, s: Session, g?: Guard)` | `Promise<{ tabId: number, output: string, tools: WebMcpTool[] }>` |
| `webmcpCall` | `(params: object, s: Session, g?: Guard)` | `Promise<{ tabId: number, output: string }>` |
| `peekTools` | `(tabId: number)` | `Promise<WebMcpSummary[]>`；永不 reject |
| `formatHint` | `(tools: WebMcpSummary[])` | `string`，同步纯函数 |

### 导入时的副作用

导入 `extension/webmcp.js` 后：
- 在 `onDebuggerEvent` 上挂 1 个监听（接收 CDP `WebMCP.toolsAdded` / `WebMCP.toolsRemoved` 事件）。
- 在 `chrome.debugger.onDetach` 与 `chrome.tabs.onRemoved` 上各挂 1 个监听（清理该标签的 CDP 工具缓存）。
- 不调用其他 `chrome.*` 接口，不主动挂载调试器，不起计时器。

## 2. 依赖

| 模块 | 导出 | 用途 |
|---|---|---|
| `./sessions.js` | `resolveTabId` | 解析本次操作的目标 `tabId` |
| `./page-tools.js` | `filterValue` | 对 `webmcp_call` 的返回值脱敏与截断 |
| `./debugger.js` | `isAttached`, `withDebugger`, `send`, `onDebuggerEvent` | L2 CDP `WebMCP` 域探测与调用 |
| `./errors.js` | `INJECT_TIMEOUT_MS`, `pageLoadingError`, `withTimeout` | 限制 `chrome.scripting.executeScript` 等待时间 |

用到的 Chrome 接口：`chrome.tabs.get`、`chrome.scripting.executeScript`、`chrome.debugger.onDetach`、`chrome.tabs.onRemoved`。

## 3. 数据结构

### `WebMcpTool`（`webmcpList` 返回的每项）

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` | `string` | 工具名 |
| `description` | `string` | 工具说明（缺省为空串） |
| `inputSchema` | `object` | JSON Schema 对象（缺省为 `{ type: 'object', properties: {} }`） |
| `frameId` | `number` | 所在 frameId（主 frame 为 `0`） |
| `source` | `'native' \| 'cdp' \| 'imperative' \| 'declarative'` | 发现层级与来源 |
| `readOnlyHint` | `boolean` | 是否只读（取 `annotations.readOnlyHint === true`） |

### `WebMcpSummary`（`peekTools` 返回的每项）

`{ name: string, frameId: number, readOnlyHint: boolean }`。

## 4. 三层探测与执行策略

| 层级 | 探测方式 | 适用场景 |
|---|---|---|
| L1（优先） | 在各 frame `MAIN` world 检查 `navigator.modelContextTesting`（`listTools()` / `executeTool(name, args)`） | 开启了 `chrome://flags/#enable-webmcp-testing` 的浏览器 |
| L3（零 Flag 兜底） | 在同一次 `MAIN` world 脚本调用中检查 `window.__thundermcpWebMCP`（由 `webmcp-shim.js` 提供：兼容 `document.modelContext` 与 `navigator.modelContext` 的 polyfill / 无侵入代理，外加声明式 `<form[toolname]>` 扫描） | 未开启 Flag 或原生 API 未暴露 testing 接口的普通 Chrome |
| L2（CDP 域） | 经 `debugger.js` 尝试 `WebMCP.enable` / 监听 `WebMCP.toolsAdded` & `WebMCP.toolsRemoved` / 调用 `WebMCP.invokeTool` | L1 与 L3 均无工具时的 CDP 兜底 |

### L1 参数兼容
调用 `navigator.modelContextTesting.executeTool(name, args)` 时：先传普通对象 `args ?? {}`；若同步或异步抛出 `TypeError` / 参数类型不匹配错误（旧版 Chrome 要求 JSON 字符串），自动以 `JSON.stringify(args ?? {})` 重试一次。

### L2 调试器挂载约束（防弹窗）
- `peekTools(tabId)`（供 `navigate` / `read_page` 静默提示）：**仅当 L1+L3 为空且 `isAttached(tabId)` 已为 `true` 时**才读取/启用 CDP；**绝不主动 `attach`**。
- `webmcpList` / `webmcpCall`（显式调用）：仅当 L1+L3 未找到工具时，才通过 `withDebugger` 尝试 `WebMCP.enable`；若当前浏览器不支持 CDP `WebMCP` 域，静默降级为空，不抛错。

### L3 声明式 `<form[toolname]>` 规则
- 扫描所有 `form[toolname]`（`toolname` 非空）。
- 遍历表单控件（`input`、`select`、`textarea`，跳过 `disabled`、无 `name` 及 `hidden`/`submit`/`button`/`reset`/`image` 类型），根据 `type`、`required`、`toolparamdescription`（回退关联 `label` / `aria-label` / `placeholder`）与 `select`/`radio` 选项生成 JSON Schema。
- 调用时填充对应控件（使用原生 prototype setter 兼容受控框架），依次派发 `input` 与 `change` 事件（`bubbles: true`）。
- 若表单带 `toolautosubmit` 属性，自动触发提交（`requestSubmit()` 或 `submit` 事件）并返回 `{ submitted: true, autoSubmit: true, fieldsFilled }`；否则仅填充不自动提交，返回 `{ submitted: false, autoSubmit: false, fieldsFilled, note }`。

## 5. 错误码

| 情形 | `code` |
|---|---|
| 参数不合法（`name` 缺省/空串、`arguments` 非对象、`frameId` 非非负整数、未指定 `frameId` 且多 frame 存在同名工具） | `'invalid_params'` |
| 受保护页面（`chrome:`、`chrome-extension:`、`devtools:`、`edge:`、`about:`）上显式调用 `webmcp_list` / `webmcp_call` | `'webmcp_protected_page'` |
| 目标工具不存在 | `'webmcp_tool_not_found'` |
| 页面工具执行抛错或返回失败 | `'webmcp_execution_failed'` |

## 6. 脱敏、截断与守卫

- `webmcpList` / `webmcpCall` 在有 `g`（Guard）时，执行前先调用 `await g.check(...)`；换站错误原样透传。
- `webmcpCall` 返回值必须经过 `filterValue()` 脱敏后再序列化为文本，输出超过 `51200` 字符时截断并附截断提示。
- `peekTools(tabId)` 在受保护页面、脚本注入失败或任何异常下均静默返回 `[]`，永不 reject。
- `formatHint(tools)`：数组为空返回 `''`；非空返回单行英文提示，以 `[WebMCP]` 开头，列出工具名（超过 8 个时截断并注明余数）并引导优先使用 `webmcp_list` / `webmcp_call`。
