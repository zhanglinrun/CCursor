# 更新日志

本文件记录本二改版（相对上游 **CCursor / Cursor++**）的全部改动。
fork 基准为上游 `0.0.15`。README 只负责「这是什么 / 怎么装 / 怎么配」，
改动的原因与细节放在这里。

> `0.0.18` ~ `0.0.20` 未单独发包，内容并入 `0.0.21`。

---

## 0.1.14 — Grok Build 改名前向兼容、Agent 稳定性修复与拓扑守卫 fail-closed 加固

- **Grok Build 改名前向兼容**（保持现有 `Cursor` 路径优先）：
  - `installer/src/detect.js`、`Cursor++/src/server/database/sqlite.ts` 与 `scripts/release.mjs` 新增对 `Grok Build` / `grok-build` / `GrokBuild` 跨平台安装路径、用户扩展目录与运行进程检测的兼容；
  - `Cursor++/src/routing-restart.ts` 放行 `Grok Build` / `GrokBuild` 可执行文件并在 macOS 自动探测 `Contents/MacOS/{Cursor,Grok Build,GrokBuild}`，避免后续正式改名包后一键「重新注入」失效；
  - 汉化词典同步补入 3.32.24 新增的 `Grok Build` 界面文案（共 5,178 条）。
- **修复失败重试时 `AskQuestion` 问卷重复弹出**：
  - `conversationRuntime.ts` 的 `extractCompletedToolCall` 在持久化 checkpoint 步骤时补回 `toolCallId: msg.value.callId`，确保客户端按 checkpoint 重建气泡时能正确匹配本地 `AskQuestion` 气泡。
- **修复 Shell 流异常关闭被误报为 `exitCode = 0` 成功**：
  - `execRuntime.ts` 与 `shellToolResults.ts` 改为显式区分「未收到退出码且非后台/拒绝/权限不足」的未知结果态：客户端已断连时抛出不可重试的 `Shell execution outcome unknown` 错误（`conversationRuntime.ts` 直接透传该 `ConnectError`），客户端仍在线时以失败结果（`exitCode = -1` 附说明文案）回报给模型以保留历史与缓存前缀，同时透传并序列化 `signal` 字段。
- **Agent Host 拓扑守卫与门闩改为 fail-closed**：
  - `agent-host-topology.js` 与 `patch-agent-host-gate.js` 在检测到 `[CursorAgentHostEnablementService]` 存在但拓扑赋值字段再次改名时显式报错（不再当作 pre-3.13 静默跳过），防止远端窗口悄悄绕过 BYOK；真正的 pre-3.13 版本仍正常跳过。

## 0.1.13 — 新增 Cursor 运行时界面汉化与侧栏底栏精简

- 新增 **Cursor 界面汉化（运行时 DOM 热切换）**：
  - 词典基于开源 MIT 项目 `svipm/cursor-i18n-zh`（固定提交 `7a59a59`，见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)）清洗分层并补充 Cursor 3.32+ 与核心菜单词条（内置 **5,176 条**，区分精确短语、UI 控件词与锚定动态模板），自动随扩展打包并离线可用。
  - 本地服务新增 `GET/POST /byok/i18n`（含 `ETag`/`304` 缓存与本机无 `Origin` 校验）与 `/byok/events` SSE 事件 `event: i18n` 广播，支持在 Cursor 桌面窗口与智能体（Glass）窗口实时热开/热关，关闭时无损还原所有修改节点与属性。
  - 渲染层 Hook 升级至 `__byokHookRev5`：支持从旧版 `rev3`/`rev4` 原地升级并保留原始卸载备份；内置 `<mnemonic>` 拆分菜单节点翻译（覆盖 Windows 自定义顶部菜单栏 `文件(F)` / `编辑(E)` / `选择(S)` / `查看(V)` / `转到(G)` / `终端(T)` / `帮助(H)` 及下拉菜单）；严格排除代码编辑器、终端、文件树、标签页、用户输入及 AI Markdown 正文与代码块；兼容 CCursor 自身模型搜索与刷新按钮锚点。
  - 侧栏「仪表盘」新增 **Cursor 界面汉化** 卡片（默认关闭，一键开关）、可视化 **自定义词典** 管理弹窗（「自定义翻译」与「保留英文」双页签，添加/删除即时热生效，并保留「打开 JSON 源文件」入口），以及微软官方简体中文基础包检测引导。
- 精简侧边栏底栏与服务卡片：
  - 移除底部普通用户少用的「高级设置」折叠栏（「编辑路由配置」「编辑服务商 JSON」「重新注入」仍保留在 `Ctrl+Shift+P` 命令面板；补丁缺失或 Hook 过旧时仍由顶部横幅与汉化卡片自动给出「重新注入」入口）。
  - 将版本号移至底栏左侧，底栏收敛为单行 `Cursor++ v0.1.13` + 右侧「检查更新」。

## 0.1.12 — 修复「已注入仍提示重新注入」误报与控制面板 UI 全面重设计

- 修复已正常注入补丁的 Cursor（含 3.31.15 / 3.32.4）在面板与状态栏仍误报「需要先注入路由补丁」的问题：
  - 根因：`cursor-routing.ts` 使用 `acorn.parseExpressionAt` 解析 `extensionHostProcess.js` 中的 `cursor-always-local` 条目时，因条目后紧跟逗号与下一扩展键，Acorn 返回了 `SequenceExpression` 而非 `ObjectExpression`，导致 `dist/main.js` 哈希读取失败并始终判定为缺失。
  - 修复：解包 `SequenceExpression` 并扫描全部匹配条目；新增 `inspectCursorRoutingPatch` 区分 `missing_renderer` / `missing_always_local` / `hash_mismatch` / `unreadable` 具体原因。
  - 优化状态同步逻辑：`extension.ts` / `state.ts` / `panel-provider.ts` 不再把补丁状态冻结在启动闭包内；打开面板、侧栏重新可见、启用 BYOK 或点击「重新检测」时自动复查补丁状态、同步状态栏并刷新用量。
- 全面重设计侧边栏控制面板 UI（深/浅双主题与 260–960px 响应式适配）：
  - 顶部状态条去除重复警告图标与厚重色块，改用单图标 + 状态胶囊 + 清晰诊断文案与「重新注入 / 重新检测」按钮组。
  - 重排本地服务条为单条紧凑卡片，消除窄栏折行空白；仪表盘去除「框套框」改为细发丝分隔的三列指标带，大幅收紧纵向高度并将「近 7 天 / 近 14 天」并入输入趋势头部。
  - 统一服务商列表、编辑器表单、模型卡片、联网工具、弹窗及底部折叠栏（自定义平滑旋转箭头）的极简 Cursor 原生质感。

## 0.1.11 — 修复多处 `nal_websocket_client` 字面量导致注入失败并全面加固路由注入管线

- 修复部分 Cursor 构建中 `cursor-always-local/dist/main.js` 含多处 `nal_websocket_client` 字面量导致注入报错（`expected one nal_websocket_client gate literal, found 2`）的问题：
  - `agent-websocket-guard.js` 放宽为匹配 `>= 1` 处 gate 字面量（含无插值模板字面量）与 `>= 1` 组 accepted-origin 数组，统一禁用全部匹配点（0 处时继续严格 fail-closed）；跳过对象属性键与 tagged template，并校验编辑区间互不重叠。
- 全面加固路由注入、回滚与跨版本兼容性：
  - `inject.js` / `backup.js`：中途写入失败改为按运行前字节快照回滚且仅清理本次新建备份，避免增量注入失败消耗既有卸载备份留下混合版本；已存在卸载备份的文件复用原始备份且 `extensionHostProcess.js` 与 `always-local` 同组，修复 `install → inject → uninstall` 还原覆盖风险。
  - `inject.js`：哈希表定位过滤局部阴影同名变量、检测多表歧义并纳入 Agent Host 懒加载 chunk 校验。
  - `agent-host-topology.js` / `patch-agent-host-gate.js`：共用基于 `[CursorAgentHostEnablementService]` 锚点的赋值定位，保留括号避免 `=(a||b),log()` 截断语法错误。
  - `agent-http1-guard.js` / `agent-turn-route-guard.js`：兼容单/双引号与空白变化；`cursor-routing.ts` 改为 AST 精确校验 `cursor-always-local/dist/main.js` 哈希叶子。

## 0.1.10 — 修复 Cursor 3.31.15+ 注入后模型不显示（扩展哈希表语义定位与拓扑门闩适配）

- 修复 Cursor 3.31.15+ 路由注入后模型列表不显示 BYOK 模型的问题：
  - 根因：`inject.js` 此前硬编码了 `extensionHostProcess.js` 内置扩展完整性哈希表的混淆变量名 `n3={`；Cursor 3.31.15 将该变量名压缩为 `s3={`，导致哈希同步被静默跳过、`anysphere.cursor-always-local` 因 `Hash mismatch for files: dist/main.js` 被扩展宿主拒绝激活，进而无法注册 Connect transport，模型列表刷新超时失败并停留在缓存的官方模型。
  - 修复：重构 `prepareVerifiedHashUpdate`，改为先从 `checking expected hashes for` 日志使用点反推变量名（并辅以结构回退），再用 `acorn` 解析哈希表 AST 精确改写对应扩展 `dist` 条目（支持嵌套路径，避免跨扩展误匹配）；若检测到目标版本启用了哈希校验却找不到哈希表则显式报错，不再静默跳过。
  - 同时修复 `uninstall.js` 恢复 `inject` 备份组时遗漏 `extensionHostProcess.js` 的问题，并在 `status` 命令与面板 `hasCursorRoutingPatch` 中增加 `cursor-always-local` 哈希同步检查，失步时立即提示「重新注入」。
- 适配 Cursor 3.31+ `CursorAgentHostEnablementService` 拓扑开关字段改名（`this._agentHostEnabled=` → `this._topologyEnabled=`）：`agent-host-topology.js` 与 `patch-agent-host-gate.js` 同时兼容新旧字段，且已注入旧版补丁的窗口可直接原地升级。

## 0.1.9 — 修复扩展更新检查始终误判「已是最新版本」

- 修复「检查扩展更新」与后台自动更新检查始终把 GitHub Release（`v0.1.8` 等带 `v` 前缀的 tag）误判为已是最新版本的问题：`compareVersions` 现在自动去除前导 `v` 前缀，且 `update-check.ts` 对比前先归一化版本号；同时补全更新失败提示的中文文案。

## 0.1.8 — 修复 Agent Host HTTP/2 协议错误（`ERR_HTTP2_ERROR`）

- 修复 Cursor 3.31+（以及刚从官方模式切回 BYOK 时）发送消息报 `Server error` / `ConnectError: [internal] Protocol error (ERR_HTTP2_ERROR, errno: -505)` 的问题：
  - 根因：Cursor 启动后仅每 10 分钟刷新一次 `serverConfig.http2Config`，且凭据更新（`creds`）重建传输时不会重读该配置；若缓存中仍为官方默认值且用户未手动开启 `cursor.general.disableHttp2`，`cursor-agent-host` 会对仅支持 HTTP/1.1 的本地 BYOK 服务（`127.0.0.1:39831`）发起 HTTP/2 连接导致立刻断连。
  - 修复：新增 `agent-http1-guard.js`，在 BYOK 接管 `agent.v1.AgentService/RunSSE` 期间让 `isHttp2Disabled()` 直接返回 `true`（切回官方模式时原样恢复官方 HTTP/2）；同时升级 HTTP/1.1 路由块至 `V4`，暴露 `__byokOnRouteChange` 钩子，运行时切换 BYOK 开关自动重建 transport 无需重启 Cursor。
  - 补全 `inject.js` 增量覆盖守卫的自有补丁标记列表（`__byokUrlRewrite` / `__byokSingletonUrlRewrite` / `BYOK-HTTP11-ROUTER-`），确保已注入机器一键「重新注入」平滑升级。

## 0.1.7 — 修复 v0.1.6 模型不显示、加速首轮启动与控制面板 UI 全面重设计

- 修复 `v0.1.6` 注入后模型列表不显示的问题：`installer inject`（含 VSIX 内联的一键「重新注入」worker）在修改内置扩展后，同步将 `cursor-always-local/dist/main.js` 等文件的最新 SHA-256 写回 `extensionHostProcess.js` 的完整性哈希表，彻底解决 `anysphere.cursor-always-local` 因 `Hash mismatch` 拒绝激活导致的 `No Connect transport provider registered`。
- 缩短 BYOK 开启时的 Connect transport / auth ready 等待预算，避免新窗口首个 Agent 回合被插件与技能市场加载阻塞 1.5~2.5 分钟；本地发布更新跟随标准 VSIX 安装目录（`~/.cursor/extensions`）。
- 全面优化控制面板前端 UI 与布局（深/浅色宿主主题自适应）：
  - 引入基于 `--vscode-editor-background` / `--vscode-input-background` 的清晰卡片与输入层材质，消除灰底压灰的扁平观感。
  - 顶部状态条升级为毛玻璃粘性横幅 + 实时状态指示点；主导航与统计范围升级为分段式（Segmented Control）切换器。
  - 仪表盘重排为紧凑卡片布局，用量指标收纳进子卡片格、缓存进度条加入平滑渐变、模型用量表命中率改用语义色胶囊徽标。
  - 服务商列表卡片化并配品牌首字徽章；服务编辑器改用清爽高对比输入框与强调色主按钮，精简嵌套层级。
  - 修复搜索框放大镜图标遮挡占位文字（`padding-left` 权重被全局表单规则覆盖）及激活态页签悬停变深蓝的问题。

## 0.1.6 — 标准 VSIX 安装、一键重新注入与面板入口重构

- 安装形态改为 Cursor 原生「从 VSIX 安装」的标准扩展：扩展本体只落在 `~/.cursor/extensions`，不再往 Cursor 程序目录塞扩展。Cursor 升级只覆盖程序目录，扩展与服务商、模型配置（`~/.ccursor`）都保留。
- 新增 `installer inject` 与 `check --routing-only`：路由补丁与扩展解耦，可单独预检和重新施加。内存中先构建全部补丁再落盘，目标文件形态不符或备份过期时整体中止，写入失败回滚，重复执行为幂等（已是最新则报告 current）。
- 面板新增「重新注入」：确认后写入任务锁并拉起后台 worker，等 Cursor 正常退出后注入路由、再按原 `--user-data-dir` / `--extensions-dir` 重开。worker 与依赖已内联进扩展，VSIX-only 安装不需要 Node 或 npm。
- 路由补丁缺失时顶部横幅升格为置顶告警条（告警色 + 主按钮），并隐藏 BYOK 开关——补丁没注入前自有模型本来就不会生效。注入过程若卡在 Cursor 自身的退出确认，15 秒后提示用户去对话框选择「退出」。
- 修复 worker 把退出后残留的 `--type=crashpad-handler` 进程误判为「Cursor 仍在运行」的问题；同一判定在 macOS / Linux 上也排除 Helper 与 crashpad 进程。
- 更新检查与安装提示补齐中文：面板内的检查、安装、失败提示，以及后台定时检查的「现在更新 / 发行说明 / 稍后」。
- 补丁管线按 Cursor 3.31 重新核对：`patch-inject`、`patch-always-local`、`patch-agent-host*`、`patch-proxy-39` 与 checksums 同步更新，`extensionHostProcess.js` 的签名校验行保持原样。

## 0.1.5 — 会话兼容、请求取消与模型目录自动刷新

- 使用 Cursor 兼容的会话格式写入客户端，保留工具结果和附图。旧会话在下一次 BYOK 请求中尝试迁移，客户端确认写入后才替换引用。压缩写入未获确认时保留原历史。
- 停止生成或断开会话时，将取消信号传到 Anthropic、OpenAI Chat / Responses 及 Gemini。Responses 保留未完成原因和服务商报告的用量。
- 用户插件查询恢复走 Cursor 官方路由，升级时移除旧路由条目。无路径且缺少来源标记的全局规则归为用户规则。
- 网关 HTML 错误显示为简短提示，可识别的临时网关挑战保留重试入口。`BidiAppend` 支持旧版 hex 和新版二进制载荷，过滤空消息与无效载荷。
- 面板显示或获取供应商模型时，后台刷新超过一小时的 models.dev 目录。获取模型直接读取供应商当前列表，可用该接口返回的有效上下文和输出上限填充新模型。

## 0.1.4 — 兼容 Cursor 3.29+ 的 BidiAppend `data_binary` 消息体

- 修复 Cursor 3.29 起 Agent 对话必然失败的 `[internal] Protocol error`：客户端把 Agent 消息体放进 `aiserver.v1.BidiAppendRequest` 的 bytes 字段 `data_binary`（field 4），而 `data`（field 1，string）留空。服务端只读 `data`，于是每次 `BidiAppend` 都是 `hasData:false`、消息被丢弃，`RunSSE` 在 `waitForMessage` 上永远等不到首条消息（表现为界面停在 Planning next moves，客户端最终抛可重试的协议错误）。
- `BidiService.bidiAppend` 现在优先取 `data`，为空时回退到 `data_binary` 并转换为 hex，复用原有 `appendMessage` 解码路径。旧版客户端行为不变；日志新增 `via` 字段标明消息实际来源（`data` / `dataBinary`），便于后续版本差异排障。

## 0.1.3 — 同步上游 0.0.16/0.0.17（Agent Window BYOK 路由与远端拓扑守卫）

对应上游 CometixSpace/CCursor `fcac85d..32f25ef`（0.0.15 → 0.0.17），剔除已随 #38/#18 整合的部分后移植以下内容：

- BYOK 开关统一走幂等入口：新增 `requestByokMode`（目标值语义 + toggle 500ms 防抖），服务端补 `POST /byok/mode`，面板新增 `cursor2plus.setByokMode`；glass 侧边栏按钮按当前显示状态发送目标值，一次点击被处理两次不再「关了又开」，旧 server 404 时回落 `/byok/toggle`。
- SSE 新增 `event: rpc-routes` 推送 ConnectRPC 规则；`pushRoutesUpdate` 改收完整 redirect 并由 `splitRedirect` 拆分，外部编辑 routes.json 时 server 进程同样推送。
- hook payload 升至 rev3（`__byokHookRev3`）：glass 窗口命中 rpc-routes 规则的 unary / server-streaming RPC 以 Connect 协议直发本地 BYOK（仅网络不可达回落 Cursor transport），修复 Agent Window 整窗绕过扩展宿主路由的问题；同时保留本 fork 的 AvailableModels 本地短路。status/check/install 识别旧版 hook 并提示 `ccursor update`，install 在改动任何文件前提前返回。
- `isInjectCurrent` 与本 fork 的 agent-gate 补丁共存：gate 已强制关闭 cursor_agent_host 时拓扑守卫包裹被覆盖，视为当前而非过期。
- HTTP/1.1 路由补齐 V3 行为：每次路由判定前按 routes.json 的 mtime+size 按需重载（切换后首批请求不再用旧规则），暴露 `globalThis.__byokRpcRouted` 同进程判定接口；注入前 `stripLegacyRouterPayload` 剥离任意旧版路由块，避免直接 install 时两层 `http.request` 包装叠加。保留本 fork 的路由日志与 legacy rebind。
- Agent Host turn 路由改为条件守卫（`agent-turn-route-guard.js`，AST 定位）：仅当 BYOK 接管 `RunSSE` 时把 `{runtime:"managed-local",reason:"eligible"}` 改走 connect，BYOK OFF 保留官方 local-loop；覆盖懒加载 chunk（3.16.29–3.18.25），有指纹找不到目标即抛错。
- 远端窗口拓扑守卫（`agent-host-topology.js` + hook 内 `__byokAgentHostTopology`）：远端窗口且 BYOK 开时 agent host 拓扑改为 legacy；扩展声明 `cursor`/`cursorAgentHost` proposal，读取实际拓扑并在错配时提示 Reload Window。
- `GetDynamicTools` 大结果溢写改为客户端写入：序列化只给出写盘计划（路径风格取工作区机器的 `env.osVersion`），由 `writeFileViaClient` 经 exec writeArgs 在 agent-exec 所在机器落盘，失败降级内联；`projectDir` 只取 `env.projectFolder`。修复远端/WSL 窗口本机落盘路径不存在或拼错（Issue #5 同症状）。
- Shell `working_directory` 原样透传：新增 `shellWorkingDirectoryArg`，兼容 snake_case 声明与历史 camelCase 输入，模型指定目录不再被静默丢弃。

## 0.1.2 — 子代理提问防挂起

- 用户提问仅由主代理发起；子代理遇到未决问题须将发现和阻塞原因汇报给主代理，不再直接等待用户回答。工具列表隐藏 `AskQuestion`，执行层同时拒绝旧历史或动态工具入口的遗留提问，立即返回结果而不进入交互等待；不代答、不假定用户已授权，保留主代理正常提问。

## 0.1.1 — 后台恢复修复、压缩与模型目录

- 参考 PI-Desktop `7a95fd0` 的安全预算：预留 `max(16384, min(最大输出, 窗口×25%), 窗口×5%)`；安全预算的 90% 触发压缩，达到安全预算硬上限才阻止普通模型请求。1M/32K 从 960K 提前至 855K，1M/64K 为 842.4K。
- 新消息和工具后续轮次均在请求前检查；估算包含工具 schema，并按服务商口径计入缓存用量。软阈值摘要失败但仍低于硬上限时可继续，硬上限处必须停下。
- 成功摘要覆盖整个旧窗口，继续当前任务时仅保留最新用户指令（上限 20K，且不超过安全预算一半）；手动摘要不携带已经结束的旧用户任务。系统提示与 Cursor preamble 保留。
- 手动/自动摘要共用预算受限的模型请求，保留服务商、模型和会话身份；超长摘要输入分块生成并合并，不丢弃源文本。空白、失败或截断的摘要不提交，也不用前 12 行文本冒充成功。
- 压缩检查点保留当前轮次，新生成的历史/归档引用先同步到客户端；摘要期间取消时不提交结果。保留 Cursor 自有协议与存储，不引入 PI 的模型工具或本地截断式恢复。
- OpenAI Chat 空响应或缺少完成标记时明确报错，不再记作正常结束；保留输出长度限制的结束原因。
- 修复后台任务成功后仍提示恢复聊天失败：后台完成通知首轮允许无文字、无工具调用且以 `stop` 正常结束，并保存通知与历史检查点；普通聊天、手动继续、工具后续轮次和摘要仍拒绝空响应，截断、过滤及残缺工具响应不放行。
- 模型目录继续采用与 PI 相同的 `models.dev/api.json` 来源，加入模型数量、更新时间与手动刷新；刷新失败保留旧目录。从端点可用模型列表选择后自动匹配原厂/明确别名元数据，填充协议、能力、上下文、输出、思考档位和快捷切换参数，不再二次选择目录来源。保留端点模型 ID，Fast 默认关闭；只有点击 Save 才写入配置，不批量修改已有模型或 API Key。
- 配置页重排为中文标题栏、模型目录卡片和服务商列表；刷新操作、更新时间与目录状态集中展示，高级配置入口折叠收纳。配置表单和模型常用标注改为中文，适配窄侧栏并跟随宿主深浅主题；不修改请求或保存逻辑。
- 更新打包快照，并为扩展单独更新提供离线目录；既有 Cursor 程序补丁不变。完全关闭所有 Cursor 窗口再启动。聊天服务本地规则摘要接口未改动。

## 0.1.0 — 自维护分支整合

- 保留 Yoahoug 0.0.26 的功能及原提交历史，整合上游 #31、#33、#38、#30、#35、#18、#17。
- 统一 Auto/default 与模型启用状态，修复 Request 覆盖参数丢失和 Agent turn 补丁误判。
- 完善 glass 预检和失败退出码；类型、Lint、单测与版本一致性统一由 `scripts/verify.mjs` 验证。
- 更新渠道改为 zhanglinrun/CCursor，锁定 pnpm，并同步发版时的 installer lockfile 版本。
- 对 Windows Cursor 3.27.12 完成只读补丁预检；真实供应商及 SSH Agent 端到端验收仍需实际使用验证。
- 本版本为本地源码整合与构建，尚未公开发布。完整来源与限制见 `docs/INTEGRATION.md`。

以下 0.0.26 及更早条目保留自 Yoahoug 增强分支。

---

## 0.0.26 — 面板内手动检查更新，并修复 Windows 上装不上

### 新增：面板里的 Check for Updates 按钮

原先只有后台定时检查（4 小时一次）的弹窗通道，用户想主动确认「有没有新版本」
只能等，或自己去翻 GitHub Release。现在配置页底部的 `Edit Routes` /
`Edit providers.json` 下面多了一个按钮，点一下即完成「检查 → 有则安装」：

- 标签随阶段变化：`Check for Updates` → `Checking…` → `Updating to x.y.z…`，
  进行中禁用按钮，避免重复触发；状态只有一个来源（store 的 `updatePhase`），
  不会出现「按钮写着已完成、实际还在装」这类不一致
- 已是最新 → 提示当前版本；有新版本 → 下载 `.vsix` 就地覆盖，提示重启 Cursor
- 与后台检查共用同一段安装逻辑（新抽出的 `installLatest`），两者行为保证一致；
  差别只在呈现方式：手动触发只在面板内给 toast，不再额外弹系统通知

按钮单独占一行，而不是和上面两个并排：那两个是「打开配置文件」，这个是「替换扩展本体」，
语义不同，混在一行容易被当成第三份配置。

### 修复：Windows 上更新必然失败

`update-check.ts` 解压 `.vsix` 时写死了 `unzip`，但 Windows 10+ 自带的是 bsdtar
（`tar` 能处理 zip），**并没有** `unzip` —— 于是更新一到解压就以 ENOENT 失败，
等于这条通道在 Windows 上从未真正可用。现在按平台选命令（Windows 用 `tar`，
macOS / Linux 用 `unzip`）并互相兜底一次。

`installer/` 与 `scripts/release.mjs` 早就按平台区分了，只有扩展内这条就地更新漏了。

### 说明

改的是扩展自身代码，需**重启 Cursor** 才生效。因此本版本的按钮要等装完之后才能用；
在装到 `0.0.26` 之前，升级仍走原有的后台弹窗（或 `node scripts/release.mjs`）。


## 0.0.25 — 修复 Web Tools 的 Test connection 卡在测试中

### 问题

面板里 Web Tools 的 **Test connection** 按钮（Search 与 Fetch 两个页签都是）点下去后
状态永远停在 `Testing…`，既不出结果也不报错，看起来像请求被卡死了。实际与目标地址
通不通无关 —— 请求**根本没有发出去**。

### 根因：载荷字段覆盖了消息类型

`post()` 构造消息时先写信封字段、后展开载荷：

```ts
post(type: string, payload?: any) {
  vscode.postMessage({ type, ...payload })   // 载荷展开在后
}
```

而调用方为了传「服务商类型」也用了 `type` 这个字段名：

```ts
this.post('testSearchProvider', {
  type,                                       // ← 与信封字段撞名
  apiKey: this.getSearchProviderKey(type),
  baseUrl: this.getSearchProviderBaseUrl(type),
})
```

`...payload` 展开在后，`'tavily'` 把信封里的 `'testSearchProvider'` 覆盖掉了。实际发出
去的是 `{ type: 'tavily', … }`；宿主侧 `switch (msg.type)` 里没有这个分支，而 switch
原本也没有 `default`，于是消息被**静默丢弃**，回包自然永远不会来。webview 侧只因
「发了请求」就把 `searchTesting` 置为 `true` 且再无复位机会，按钮就永久停在测试中。

这也解释了为什么失败得如此"干净"：没有报错、没有超时、日志里也什么都看不到。

### 修复

- **载荷字段改名** `type` → `providerType`（Search 与 Fetch 两处，宿主侧同步改读该字段）。
- **信封优先**：`post()` 改为 `{ ...payload, type }`，让这类撞名退化成「丢一个载荷字段」
  而不是「整条消息消失」——两个都是 bug，但后者表现为界面无限转圈，排查成本高得多。
- **宿主补 `default` 分支**并记 `warn` 日志，未知消息类型一律留痕，不再无声无息。

### 说明

`panel-provider.ts` 里的 webview 脚本是模块级缓存的，更新后需**重启 Cursor** 才会加载
新代码；沿用 `cursor2plus-*.vsix` 旧包安装的也会停留在旧构建上。


## 0.0.24 — 模型排序、仪表盘口径、浮层修复

本轮四项改动全部来自实际使用中暴露的问题：模型列表无法按常用度排序、
仪表盘数字对不上账、浮层透字、以及悬停提示在淡出时闪一下。

### 模型列表支持拖动排序

顺序是有意义的：Cursor 的模型选择器按 `providers.json` 里 `models` 数组的顺序
渲染（见 `server/config/providersStore.ts` 的 `flattenModels`），常用模型排在前面
能少滚动。所以这里改的是**真实数组顺序**，会和其它字段一样进 draft 走
dirty → 保存流程，而不是只在界面上排序。

几处刻意的选择：

- **独立握把，而不是整条头部可拖** —— 头部已绑了点击展开，两者叠在一起时想展开
  手一抖就变成排序。图标用纯 CSS 画（codicon 里没有 gripper 一类字形）。
- **插入位置按卡片中线判定**，不看鼠标移动方向 —— 后者在"往上拖但还没越过中线"时
  会让插入点提前跳变，看着比实际更靠前。
- **拖动全程不改数组，drop 时一次做完**，否则列表在鼠标底下重排，反而更难放到位。
- **插入线用伪元素画**而不是 border：改 border 会让卡片高度变化，鼠标一移动列表就抖。
- 被拖走的卡片留半透明而不是 `display: none`，否则下方卡片立刻补位，用户会丢失
  "我从哪里拖出来"的参照。

重排逻辑抽到 `src/shared/listReorder.ts` 并补测试（9 例）。这里有个容易漏的分支：
`splice` 摘掉被拖元素后，目标元素下标会整体左移一位，沿用摘除前的下标会让**向下拖**
插错位置 —— 向上拖恰好正确，所以手测很容易放过。

### 仪表盘按「今日 / 全部累计」拆分

原先只有一个合计，语义是「最近 14 天窗口」，但界面上没写清，会被读成「累计总量」；
真去对账才发现对不上，而且窗口一滚动，同一个数字还会自己变小。

改为一趟遍历同时算出三个口径，各自显式标注范围：`today`（本地时区当天）、
`allTime`（全部记录，不受窗口限制）、`window`（最近 14 天，趋势图与「按模型」表用）。
今日在上、累计在下而不是并排 —— 两块回答的是不同问题（"今天有没有白花" vs
"总体上省了多少"），时间尺度也不同，并排会诱使人横向比较。

顺带修掉两处读数问题：

- 「全部」副标题原本写 `since <起点>`，单端会被当成当前日期（数据只攒了两天时，
  `since 09-16` 看着就像面板没刷新）。改为给完整的 `起点 → 终点` 区间，右端取真实
  的最晚记录时间而不是"今天"，免得几天没用时看着像新数据。
- 「暂无数据」原先判的是窗口内 calls，超过 14 天没用过的用户会看到空面板，而累计
  区块其实有数。改用 `allTime` 判定。

### 修复浮层透字

弹窗、图表悬浮读数面板、下拉/提示三处浮层都用「当前前景色叠一小层」的 surface
当底（4~11% 墨水）。这个做法在卡片背景上没问题，但浮在**已有内容**之上时会直接
透出底下的字：弹窗盖在表单上，底下字段名透上来和弹窗文字叠成两层；读数面板浮在
柱子和指标卡上，数字叠数字。

- **弹窗**改用不透明的控件底色（`editorWidget.background` 本来就是给这类浮层的
  颜色，两套主题都成立）；阴影改用黑色而不是 `--cpp-ink`（前景色在深色主题下接近
  白，做阴影会变成一圈发白光晕）；遮罩换成纯黑压暗，去掉 `backdrop-filter`。
- **悬浮件**补齐取值链：`editorHoverWidget.*` / `editorWidget.*` 这几个颜色 VS Code
  **是有值**的，但值来自色彩注册表的默认项（`editorHoverWidget.background` 默认 =
  `editorWidget.background`），主题 JSON 里查不到 —— 直接写
  `var(--vscode-editorHoverWidget-background)` 会一路落回兜底，于是浮层变半透明。

### 修复图表悬停提示闪出空盒子

鼠标移出柱状图后，提示框会先闪一下小方块再消失。原因是「关闭」与「清空」被当成了
同一件事：`clearUsageHover` 立刻把状态置空，而淡出动画有 120ms —— 这段过渡里
`x-text` 的日期和 `x-for` 的数值行都取不到数据，盒子遂收缩到 `min-width` + 内边距，
变成一个空框闪一下；同时 `left` 落回兜底的 `50%`，所以它还会先横跳到图表中央。

拆开这两个动作：新增 `usageTipLast` 记住最后一次悬浮的目标，`clearUsageHover`
只关不删，取值一律走 `usageHover ?? usageTipLast`，让提示框带着文字整体淡下去。

### 上游模型列表显示可读名，并修正解析

「Fetch models」拿到的列表原先只显示 id。部分中转站会把 id 混淆成不可读的串
（把 `flash` 倒写成 `hsalf` 之类），整列看下来没有一行认得出。

改为两项布局：主行用上游给的 `display_name`，副行是真实 id（等宽字体，方便逐字
比对），两者一致时不显示副行。配套修正解析逻辑 —— 之前有三个形状没覆盖到：只读
camelCase 的 `displayName`（该中转站返回 snake_case，于是可读名被整个丢掉）、
时间戳只按秒级处理（毫秒与 ISO 字符串会排错序）、只认顶层数组（`{ data: [...] }`
与 `{ models: [...] }` 都解不出来）。

解析逻辑抽到 `src/shared/remoteModels.ts` 并补测试（15 例）。应用某个上游模型时，
也一并把 `display_name` 填进 Display Name（这正是最容易手敲错的地方），只在用户
没填过时才写，不覆盖已改好的名字。

### 开发：面板前端本地预览

面板 UI 的验证原先只能靠装一遍扩展再看，改一行样式要走完整的构建 → 覆盖扩展目录
→ 重启流程，配色和间距这类需要反复试的参数基本没法调。

`npm run dev:ui` 起一个本地预览：复用**真实的** panel-provider 与 webview 代码，
只替换接入层（`vscode` 模块、`acquireVsCodeApi`、以及会抢端口的 `src/server`），
其余配置 store、用量统计、模型测试都是真代码。预览脚本与产物不进 VSIX。


## 0.0.23 — 项目级审查与修复

本轮是对整个仓库的一次静态与运行时审查（完整报告见 `AUDIT.md`）。
结论是**没有推翻既有设计**：`0.0.16` 的 Web Search 修复、`0.0.21` 的协议下沉
与地址归一化都保持原样，改动集中在安全守卫、可证明的性能热点、静默失败与
静态检查盲区四类。除下面第一条外，其余都是行为不变或只增加日志。

### 修复 WebFetch 的私网地址守卫漏判

`isValidUrl` 拿 `new URL().hostname` 直接与字面量比较，但该字段对 IPv6 返回的是
**带方括号**的形式（`[::1]`），尾点也保留。于是「WebFetch 不许抓本机与内网」
这条守卫在下列写法下**整个失效**：

```
http://[::1]:8080/          hostname === "[::1]"      不等于 '::1'
http://[::ffff:127.0.0.1]/  hostname === "[::ffff:7f00:1]"
http://[fd00::1]/           ULA 私网段，同样漏网
http://localhost./          尾点没剥
```

反方向也错：原实现对 hostname 直接跑 `/^(10\.|127\.)/`，会把 `10.example.com`
这类**普通域名**误判成内网。

改成先归一化主机名（剥方括号、去尾点），只有真正的 IPv4 字面量才参与网段判断，
IPv4-mapped IPv6（`::ffff:7f00:1`）先还原成点分十进制再走同一套规则，并补齐
`fc00::/7`、`fe80::/10`、`100.64/10`、`169.254/16` 与整段 `127/8`。

**这是本轮唯一一处行为收紧**：如果你曾依赖 `localhost.` 或 `0x7f000001` 形式抓本机
页面会受影响（正常写 `http://localhost:3000/` 仍然放行）。

### 消除 skill frontmatter 正则的二次回溯

`contextCatalog` 从工作区的 `SKILL.md` 里提取 frontmatter，正则形如
`/^---\s*\n([\s\S]*?)\n---/`。`\s` 包含 `\n`，于是 `\s*` 与紧随其后的 `\n` 争抢
同一批换行，构成 super-linear backtracking。SKILL.md 的长度不受控，而这段代码跑在
扩展宿主进程的**同步**路径上，一份损坏的文件就是一次肉眼可见的编辑器卡顿：

| 损坏输入 | 修复前 |
|---|---|
| 10KB | 16.5 ms |
| 20KB | 69.1 ms |
| 40KB | 254.4 ms |

改为「水平空白 + **恰好一个**换行」后，40KB 降到 **0.02 ms**，合法文件无退化。
关键是换行必须是单个 `\n` 而不是 `\n+` —— 写成 `\n+` 时它会与后面的
`([\s\S]*?)` 再次共享换行，回溯只是换了地方，等于没修。

### context breakdown 提速 97%

`buildContextBreakdown` 对 system prompt、每个工具 schema、preamble 的每一段
**分别**调 `countTokens`，而这些内容在同一会话的每轮之间逐字节相同，却每轮重新
encode 一遍（44KB 的 system prompt 单次约 0.9ms）。为 `countTokens` 加了一层
**有界 LRU 缓存**（上限 500，防止长会话吃内存）：

- 首轮冷启动基本不变；
- **稳态（同一会话后续轮次）从 13.8ms 降到 0.55ms** —— 这才是每轮都走的那条路径。

缓存 key 是文本本身、无失效钩子。将来若引入「同一段文本在不同配置下 token 数不同」
的机制，这个缓存会静默返回错值，届时需要一并调整。

### 静默失败补日志（不改控制流）

- **blob 解码失败**：重建 compacted messages 时跳过损坏 blob 原本毫无痕迹，用户只
  看到「上下文莫名变短」。现在落一条 `logger.warn` 并带 `undecodableBlobs` 计数。
- **canvas 目录损坏**：`lookupCanvasByKey` 读 `meta.json` 失败时静默跳过，现在记录是哪个目录。

其余 19 处 `catch` 已逐一确认，要么有日志、要么把错误重新抛出（`toolRuntime` 的 8 处
都会把错误包成 `Error: ...` 回给模型），属于正确的可见失败，未做改动。

### 无界内存与 TDZ 隐患

- **blob 内存缓存无上限**：`cleanupBlobCache()` 此前全仓 0 个调用点，而每个 blob 是
  一整条消息体（含工具结果，可达数百 KB）。现在写满 10000 条时触发一次清理，
  不引入额外定时器。
- **`waitForMessageMatching` 的 TDZ**：`cleanup` 引用尚未初始化的 `const timer`，
  在「无超时且 listener 被同步触发」的极端路径上会抛 `ReferenceError`。改为先声明
  再赋值，行为不变。

### 把 handlers/services/database 纳入 lint

这三个目录一直被 `eslint.config.mjs` 的 `ignores` 整体排除，是仓库里最大的一块静态
检查盲区（约 9000 行 agent 核心逻辑零 lint）。查证该文件只有一个上游 vendored 提交，
说明这批 `ignores` 是**历史原因而非技术原因** —— 里面既没有生成代码，语法也没有不兼容。

先对这批目录跑一次纯格式 `--fix`，再手工处理剩余告警，然后删掉 5 个 `ignores`
条目。唯一保留的局部豁免是 `EditNotebook.ts` 的 `style/no-tabs`：那 18 处行首制表符
在工具描述的模板字符串**内部**，是发给模型的描述原文，改空格会改变模型可见的 payload。

**顺带修掉一个门禁陷阱**：`pnpm run lint` 在开发环境里会因为 `VSCODE_PID` 存在而进入
`@antfu/eslint-config` 的 editor 模式，**静默关掉一部分规则**并只打印一行提示 ——
也就是说此前「lint 0 error」有一半是假的。现在需要 `CI=true` 才是全量规则集的结果。

### 说明：约 95% 的 diff 是纯格式

上面那次 `--fix` 触及 141 个文件、约 2 万行改动，绝大部分是缩进 4 空格改 2 空格与
去掉行尾分号。「只动格式」由两道独立验证保证：对 4 个 provider 的全部工具描述与
`inputSchema` 做 SHA256 比对（与格式化前逐字节相同）、对 `parseRunRequest` 的输入
做稳定序列化摘要（前后一致）。审阅 diff 时建议跳过这个提交。

### 撤回：patch header 正则的改写

曾把 `PATCH_FILE_HEADER_PATTERN` 的 `\s+` 改成 `[^\S\n]+`（形状上更像安全写法），
用结构感知差分测试后发现那是错的，已撤回：`\s` 含 `\n`，所以 `File:` 后直接换行时
原写法仍能匹配到下一行的路径，改后**整体不匹配** —— 40 万条随机输入里有 53428 条
「原来能取到路径、改后取不到」。而性能上两者同量级（8192 空格：17.07ms vs 16.49ms），
没有收益。保留原写法并就地豁免 lint。

### 结构拆分与测试

- `conversationRuntime.ts`（1316 行）拆出 `contextBreakdown.ts`、
  `editStreamExtractor.ts`、`editStreamDiagnostics.ts`；
- `parseRunRequest.ts` 拆出 `protocol/mcpNormalization.ts`；
- `app.ts` 里 store 之外的纯函数移到 `webview/serialization.ts` 与 `webview/errorLabels.ts`
  （Alpine store 本身靠 `this` 互相调用，未拆）。
- 三处拆分都是**先纯移动、再改动**，各自独立提交，便于审阅。

测试从 442 增至 506（新增 `webUrlGuard`、`webFetchFailures`、`tokenCounterCache`、
`subagentDescriptionSplit`、`skillFrontmatter` 五个文件），锁定上面每一条修复。

### 未处理（已知边界）

- **动态 DNS 域名**（如 `127.0.0.1.nip.io`）仍可绕过私网守卫，且重定向后的最终地址
  未重新校验 —— 这是修复前就存在的缺口，本轮未加重，但 SSRF 防护仍不完整。
- `fallbackStripHtml` 目前无调用点，但无法从仓库判定它是刻意保留的降级路径还是
  遗忘的残留，故保留并就地豁免 unused 告警。
- 仓库混用 LF 与 CRLF，`--fix` 会把被改动行统一成 LF，导致 diff 偏大；如需归一
  建议单独提交并配 `.gitattributes`。

---

## 0.0.22 — 界面打磨

### 浮层改为毛玻璃

面板的浮层（两处下拉、toast）原本用 `--cpp-surface` 作底。但那是「当前前景色的
4% 叠加」—— 衬在面板上做卡片背景刚好，当**浮层**底就等于全透明：底下的字段文字
会直接透上来和选项叠在一起，两层字互相干扰，谁都读不清。

另起一套浮层材质：取主题里本就给下拉/悬浮件用的 `editorWidget` 背景作基底，
再叠背景模糊。半透明、能透出环境色，但底下内容被虚化到不影响阅读。

语义色 toast 有个连带问题：原先直接 `background: var(--cpp-danger-soft)` 覆盖，
一覆盖又变回透明。改为两层背景叠加（色调层压在玻璃底之上），两个效果都保住。

### 修复密码框旁的图标不显示

图标来自 **Cursor 本体**的 `codicon.ttf`（在扩展目录之外，省得自己再打包一份
141KB 字体），但 webview 只允许加载 `localResourceRoots` 之内的本地资源，
而代码没有声明它 —— 字体请求被拦下后静默回退到系统字体，而 `.codicon` 用的是
私有区码位，系统字体里没有，于是渲染成缺字方块。

注意 `localResourceRoots` 一旦显式给出就会**替换**默认值，所以扩展目录必须一并列上。
顺带加了字体存在性检查：找不到就不注入 `@font-face`（按钮是空的，好过方块乱码）。

### 协议分段控件改为一行居中

`.seg-btn` 原本是 `flex-direction: column`，而三档并排时每档只有约 60px，
`Anthropic Messages` 这种全称会被折成两行、把三个按钮撑得高低不齐。
改为一行居中 + `white-space: nowrap`，标签同时换成短名（全称移入悬浮提示）。

### 仪表盘：删掉冗余指标，补上总量

`Cache Write` 卡片的值取的是 `nonCachedInputTokens`（该中转站不上报
`cache_creation_input_tokens`），而命中率卡片下方那行 `4.2M new` 用的是同一个量 ——
等于把一份数据画了两遍，其中一遍还只标了个 `est.`。

该卡片删除，改为独立的一块 **Prompt 总量**（缓存读取 + 未命中输入，即这一窗口
真正发给模型的输入量）。它原先只是 Calls 卡片下面一行几乎看不见的小字，
升为独立卡片后 Calls 下方那行就去掉了。

指标网格同时改为 6 等分，使「主指标通栏」与「小卡片三等分」两种跨度能并存，
消除原先 Calls 单独占一行的空位。

### 顺带修正

- OpenAI 一档的提示文案漏了 `/v1`。地址改为「前缀 + 协议补全」之后实际路径是
  `/v1/chat/completions`，原文案还停留在 `/chat/completions`，等于提示本身会误导人。

---

## 0.0.21 — 协议下沉、连通性测试、用量仪表盘

### 协议从「中转站级」下沉到「模型级」

**问题**：协议原本是整个中转站的属性。但一个中转站（一个地址、一个 Key）几乎总会
同时挂 `gpt` / `gemini` / `grok` / `glm` / `deepseek`，各家走各的接口形态 ——
而分流是中转站内部做的。用户既无法判断「这个中转站属于哪一类协议」，也不该为了
同一个地址建好几条 provider 记录、把密钥重复填。

**改动**：

- 协议移到 `ProviderModel.type`，中转站那层不再有协议设置
- 未显式选择时按模型名推导（官方域名推 Responses，中转站推 Chat Completions，
  其余回落到 Anthropic Messages —— 第三方聚合中转站以 Anthropic 形态最普遍），
  并在保存/测试前**固化**进配置
- 探测规则只有一条，在 `src/shared/providerProtocol.ts`。服务端不重复实现推导，
  否则两边会悄悄分叉成「界面说 Anthropic、实际请求走 OpenAI」

`provider.type` 字段保留，但降级为「模型没有 `type` 时的回落值」，只为手写的
`providers.json` 服务。

### 地址改为只填前缀，版本段由协议补全

**根因**：两个 SDK 都是 `baseURL + path` 的字符串直拼，不做任何智能补全，
而它们对版本段的要求**正好相反**：

| 协议 | baseURL 该不该带 `/v1` | 原因 |
|---|---|---|
| `anthropic` | **不该** | SDK 自己拼 `/v1/messages` |
| `openai-chat` | **必须** | SDK 只拼 `/chat/completions` |
| `openai-responses` | **必须** | SDK 只拼 `/responses` |
| `gemini` | **不该带 `/v1beta`** | SDK 自己拼 |

所以「一个中转站一个 baseURL」**不可能同时喂对 Anthropic 与 OpenAI 模型**：
带 `/v1` 则 Anthropic 变成 `/v1/v1/messages`，不带则 OpenAI 打到
`/chat/completions` 而中转站实际是 `/v1/chat/completions`，直接 404。

**改动**：用户只填地址前缀，版本段与请求路径都由生效协议决定。
同一个前缀 `http://10.66.66.66:8317` 挂不同模型会各自拼对：

```text
anthropic         → http://10.66.66.66:8317/v1/messages
openai-chat       → http://10.66.66.66:8317/v1/chat/completions
openai-responses  → http://10.66.66.66:8317/v1/responses
gemini            → http://10.66.66.66:8317/v1beta/models/<model>:streamGenerateContent
```

前缀里已经带了该版本段就不重复；反过来，不该带的协议会把它剥掉，
因此老配置里带着 `/v1` 的地址会被自动纠正，而不是变成 `/v1/v1/messages`。

代价是提示语变少了：原先两条「OpenAI 缺 `/v1`」「Anthropic 多带 `/v1`」的警告
已无意义（现在自动处理），只剩一个真坑 —— 把**完整端点**当前缀填进来（路径会拼两遍）。

### 模型连通性测试

面板里可对单个模型发一次真实请求，走的是与正式调用**完全相同的代码路径**
（含地址拼接、鉴权、参数装配、SSE 解析），因此测通基本就等于能用，而不只是
「端口开着」。

指标设计上有两个刻意的选择：

- **提示词是为测量设计的**，不是 ping。让模型「输出 1 到 120」能产生长度稳定、
  非平凡（约 600 token）的输出；纯 ping 只有一两个 token，算出来的 tokens/s
  会被首字延迟完全淹没
- **双首字指标**：thinking 模型的第一个事件是思考 token 而非正文。只记「第一个字节」
  会得到一个好看但毫无意义的首字延迟，所以「正文首字」与「首个响应事件」分开记

### 协议一键探测

中转站同时挂多家模型时，接口形态和模型名之间没有可靠对应关系 ——
`glm-4.6` 可能走 Anthropic 路径也可能走 OpenAI 路径，只有打一发真实请求才知道。

所以提供 Auto-detect：把该模型逐个协议试一遍，返回能通的那个并直接写进配置。
把「当前生效协议」放在第一个试（它通常就是对的，命中时只花一次请求）；
刻意串行以免触发限流；只在用户显式点击时才跑。

### 用量统计仪表盘

新增 `~/.ccursor/usage-stats.jsonl`：每完成一轮追加一条记录，据此算出缓存命中率、
每日趋势、按模型与中转站归因。

主打指标是**缓存命中率**（缓存读取 / (缓存读取 + 未命中输入)），而不是笼统的
token 总量 —— 它要回答的具体问题是「我的中转站有没有真的在做前缀缓存」。

各协议对「输入 token」的定义并不一致，落统计前统一归一化：

| 协议 | 口径 |
|---|---|
| `anthropic` | `input_tokens` **不含**缓存读写，缓存量在独立字段里 |
| `openai-chat` | `prompt_tokens` **已包含** `cached_tokens`（是子集） |
| `openai-responses` | `input_tokens` 已包含 `cached_tokens` |
| `gemini` | `promptTokenCount` 已包含隐式缓存命中 |

直接相加会把 anthropic 的 prompt 少算、把 OpenAI 的缓存重复计入。

统计行同时记 `provider`（显示名）与 `providerId`（稳定 id）—— 名称可以被用户改、
id 不会，改名后才把历史数据归到一起，否则同一个中转站会被拆成两行、命中率也被拆散。

### 其他

- **修复仪表盘首屏不显示**：`activeTab` 初值就是 `dashboard`，而两个拉取入口
  （`setTab` / `toggleUsage`）都不会被触发，必须手切页签才加载。改为首次收到
  state 时主动拉一次
- **危险操作加二次确认**：删除中转站 / 移除模型现在要确认，并说明影响范围
- **删除若干无人阅读的说明性提示**：常驻的推算说明挪到 `est.` 角标的悬浮提示里

---

## 0.0.17 — 发布链路改造

### 更新检测改走本仓库

原 `update-check.ts` 查的是 npm 上的 `@cometix/ccursor`，并提示执行
`npx @cometix/ccursor update` —— 这条命令装的是**官方版**，会把二改的地方整个覆盖掉。

改为检查本仓库的 GitHub Release（仓库是 public，匿名可读，不需要 token）。
提示里提供 **Update Now**：直接下载 Release 里挂着的 `.vsix`，解压后就地覆盖当前
扩展目录，完成后提示重启 Cursor。另给 **Release Notes** 与 **Later** 两个选项。

下载地址取自 Release 资产而非 npm，因此不依赖 npm 上是否存在同名包 ——
发布通道完全由本仓库掌控。

### 线上构建改为本地一键发布

原先由 GitHub Actions 打 tag 后自动构建发布。但线上构建持续报错，且排查链路很长:
build agent 上没有 Cursor 环境，扩展到原生模块相关的失败很难在远端复现。

**删除**：`release.yml`（线上构建发布）、`ci.yml`（远端构建门禁）、
`scripts/pre-commit` + `scripts/install-hooks.mjs`（本地 pre-commit 门禁）、
`Cursor++/scripts/verify.mjs`（上述两者共用的门禁脚本）。

**保留**：`upstream-watch.yml`（每日检测上游更新，只提醒、不自动合并）。

新流程只依赖一条命令：

```bash
node scripts/release.mjs --bump patch
```

依次完成：前置检查 → 版本一致性 → typecheck/lint/单测 → 生产构建 →
多端产物校验 → 打包 VSIX → 更新本地扩展 → 提交版本号 / 打 tag / 推送 / 发 Release。

#### 为什么默认同时更新本地扩展

只推 Release 的话，本机跑的还是旧代码 —— 这个仓库就踩过这个坑：二改功能都已提交，
但本地扩展停在旧构建上，而**版本号没变**，从版本上根本看不出差异。
所以默认把本地一并更新，保证「发出去的版本 = 本机在跑的版本」。

几个实现上的取舍：

- **顺序放在推送之前**。这样「装不上」这类问题会在创建公开 Release 之前就暴露；
  反过来会出现「Release 已发布、本机却没更新成功」的半成品状态
- **不调用 installer 的 `install()`**。那条路径会连带重打 Cursor 本体补丁
  （renderer hook / always-local / 签名绕过…），而这里只是替换扩展本体，
  补丁早就在位，重打一遍既慢又多一份备份噪音
- **按内容差异写入**，而不是整体删除重拷。目录里体积最大的是一整套 supermarkdown
  原生模块（8 个 `.node`，约 27MB）而它们几乎从不变化，无条件重写会让「某个 `.node`
  正被运行中的 Cursor 占用」直接导致整个安装失败
- **装完校验**：确认多端原生模块都在、且落盘的 `package.json` 版本与目标版本一致
- **旧版本备份**到 `~/.ccursor/backups/`（保留最近 3 份）。特意不放在 `/tmp` ——
  那里重启后会被系统清掉，真要回滚时已经没了

#### 为什么本地构建依然兼容多端

VSIX 里带的不是单平台产物。`supermarkdown` 的原生模块按平台分发，构建时会被
**全部**复制进 `dist/` 并打进包：

```text
supermarkdown.darwin-arm64.node      supermarkdown.linux-x64-gnu.node
supermarkdown.darwin-x64.node        supermarkdown.linux-x64-musl.node
supermarkdown.linux-arm64-gnu.node   supermarkdown.win32-arm64-msvc.node
supermarkdown.linux-arm64-musl.node  supermarkdown.win32-x64-msvc.node
```

扩展在运行时按 `process.platform` / `arch` 加载对应文件，因此**在 macOS 上构建出的
VSIX 可以直接发给 Windows / Linux 用户**。脚本在打包前会逐个校验这套文件是否齐全
（外加 `extension.js` / `webview.js` / `o200k_base.js`），缺任何一个就中止发布。

#### 与更新通道的衔接

扩展内的 `update-check.ts` 读 `releases/latest` 并下载其中的 `.vsix` 资产，
因此脚本必须发布成**正式** Release（非 draft / 非 prerelease），且 tag 去掉 `v`
前缀后要与 `package.json` 的 `version` 完全一致 —— 版本错位会让用户永远看到
「有新版本」却装不上。脚本在读版本、查重、`--verify-tag` 三处都做了校验。

### 修复发布脚本在 Windows 上完全无法运行

Node 出于安全考虑（CVE-2024-27980）拒绝 `spawnSync` 直接执行 `.cmd` / `.bat`，
Windows 上会立刻以 `EINVAL` 失败 —— 而这个脚本最常跑在 Windows（Cursor 所在机器）。
改用 `process.execPath` + 包内 JS 入口调用 CLI，三个平台走同一条代码路径。

---

## 0.0.16 — Web Tools 修复

改动集中在 **Web Search / Web Tools** 这一块。

### 修复 Web Search 静默失败（核心修复）

**现象**：搜索返回了看似正常、实际毫无价值的「结果」，例如：

```text
About DuckDuckGo    duckduckgo.com
/lite               duckduckgo.com
here                duckduckgo.com
```

**根因**（三层叠加）：

| # | 问题 | 说明 |
|---|---|---|
| 1 | **反爬页未被识别** | DuckDuckGo 对抓取请求返回 **HTTP 202 + 人机验证页**。而 `202` 属于 2xx 区间，`response.ok` 为 `true`，旧代码完全察觉不到异常 |
| 2 | **兜底正则抓错东西** | 主正则匹配不到结果节点时，会回退到「抓取页面所有 `<a>` 链接」。于是在验证页上把 `About DuckDuckGo` / `/lite` / `here` 这几个**导航链接**当成了搜索结果返回给模型 |
| 3 | **兜底无视配置** | `catch` 分支**硬编码**调用 DuckDuckGo，即使该 provider 在配置里是 `enabled: false` 也照样调用 |

**修复**：

- 显式判断 `status === 202`，以及页面是否含 `Select all squares containing a duck`
  等挑战页特征，命中即抛错
- **删除**了「抓取全页链接」的危险兜底分支
- 兜底逻辑改为尊重配置开关，并新增 `fallbackToDuckDuckGo` 开关（默认 `true`，可关闭）
- 失败时抛出包含 provider 名称与原因的可读错误，而不是静默返回垃圾数据

### 搜索服务商支持自定义 Base URL

Tavily 的 API 地址原本是**硬编码**的 `https://api.tavily.com/search`，无法指向
自建中转 / 代理网关。

- `SearchProviderEntry` 新增 `baseUrl?: string` 字段
- `searchTavily()` 改为 `searchTavily(apiKey, term, max, baseUrl?)`，支持地址覆盖
  并自动去除尾部斜杠
- 面板中 Tavily 卡片新增 **Base URL** 输入框（留空则走官方地址）

### 新增 Test connection

走的是与真实搜索**完全相同的代码路径**（`searchWithProvider`），因此能一并验证
地址可达性、Key 有效性、响应结构能否被正确解析：

- 成功：`OK — N result(s) in Xms via <endpoint>`
- 失败：红色文字显示具体原因（连接不通 / 401 / 配额 / 0 结果等）

### 精简搜索服务商列表

面板中搜索侧由 6 个精简为 2 个：

| 保留 | 移除 |
|---|---|
| Tavily（主力，支持 Base URL） | Exa |
| DuckDuckGo（兜底开关） | Brave Search |
| | Jina |
| | Firecrawl |

> 移除的仅是**面板入口与默认配置项**，`web.ts` 中各 provider 的实现代码
> （`searchExa` / `searchBrave` / `searchJina` / `searchFirecrawl`）**保持原样保留**，
> 仍可通过直接编辑 `~/.ccursor/web-tools.json` 使用。

### 抓取（Fetch）改为 Tavily，默认启用

**问题**：内置抓取（supermarkdown）是**本机直连**的，遇到 Cloudflare 挑战页必定失败。
实测 `https://linux.do/t/topic/1957183/1912` 稳定返回：

```text
HTTP/2 403
cf-mitigated: challenge
server: cloudflare
title: Just a moment...
```

换 UA（Chrome / curl / Googlebot）都是 403，与请求头无关 —— 是站点侧的人在验证。

**改动**：Fetch 侧由 `builtin | jina | firecrawl` 精简为 `builtin | tavily`，
**默认 `tavily`**：

| 保留 | 移除 |
|---|---|
| **Tavily Extract（默认）** | Jina Reader（无 key 免费档，出口 IP 已被限流，实测工具内直接 403） |
| Built-in（零配置兜底） | Firecrawl（同样依赖外部服务，功能被 Tavily 覆盖） |

Tavily Extract 的请求从 Tavily 服务端出口发出，因此能穿透上述挑战页。

#### 实现要点

- **必须用 `extract_depth: "advanced"`**。默认的 basic 档位对 linux.do 会直接返回
  `Failed to fetch url`，实测稳定复现
- **自动识别 Discourse 论坛 JSON**。抓 `https://<forum>/t/topic/<id>.json` 时，
  Tavily 返回的是原始 JSON（一页 20 帖约 90–135KB），直接透传会被 10 万字符上限
  截断，且 `cooked` 字段全是 HTML 转义。现在会还原成带楼层号的 markdown：

  ```markdown
  # Cursor++ 轻指南

  ## #1 — 楼主 (2026-04-13)
  （楼主正文，用 post.raw 原始 markdown）

  ## #2 — 回复者 (2026-04-13)
  （回复正文）
  ```

- **分页抓取**：Discourse 主题每页 20 帖，加 `?page=N` 即可翻页（该帖共 1947 楼
  ≈ 95 页）。实测连续 12 页 **12/12 成功**，单次请求约 3 秒
- **两层回退**：未填 key 时回退内置抓取；Tavily 调用失败时也回退内置抓取并在日志留
  `[WEB] tavily fetch failed; falling back to builtin`。避免「配了 Tavily 反而连
  普通站点都抓不了」

  但回退会掩盖真实故障：Base URL 配错或服务不可达时，用户只会看到内置抓取的 403，
  误以为「Tavily 没生效」。因此**两者都失败时会把两个原因一起抛出**：

  ```text
  Tavily fetch failed: connect ECONNREFUSED 10.66.66.66:8181.
  Built-in fallback also failed: HTTP 403 Forbidden
  ```

- **配置复用**：Tavily 抓取**不单独存 key**，而是复用 Search 标签页里 Tavily 那一项的
  `apiKey` 与 `baseUrl` —— 两者是同一个账号，分开配置会让用户重复填写，也容易两边
  填成不同的 key。未配置时显示黄色警告，说明当前会回退到内置抓取

- **老配置归一化**：遗留的 `fetch.jina` / `fetch.firecrawl` 以及已下线的 provider 值，
  在读取时会被自动归一化（`normalizeFetchProvider`）为默认值，不需要手动清理

### 其他

- 新增 `WebToolsConfig.search.fallbackToDuckDuckGo` 字段（配置存储读写已同步）
- 面板新增测试按钮与结果提示的样式
- 修复 `Cursor++/pnpm-workspace.yaml` 中 `allowBuilds` 的占位符
  （原值为 `set this to true or false`，会导致 `pnpm run vsix` 直接失败）
- 修复 `protocol.test.ts` 的既有失败：测试 fixture 缺 `source` 字段导致用户规则被
  归类为 always 规则（该用例在改动前就无法通过）
