# Codex Desktop Rebuild

对 [Codex 桌面端](https://openai.com/codex/)做构建期补丁，解锁被云控和平台限制的功能。

上游把若干能力锁在 Statsig 云控 gate、平台判断和账号类型后面。本项目在**打包阶段**直接改写产物里的判断，让它们无条件生效。

部分补丁思路参考自 [Haleclipse/CodexDesktop-Rebuild](https://github.com/Haleclipse/CodexDesktop-Rebuild)。

## 补丁

`scripts/patch-all.js` 按以下顺序执行 10 个补丁：

| 补丁 | 作用 |
|---|---|
| `patch-sunset.js` | **关闭启动强制更新门控**。Statsig gate `2929582856` 为真时会盖全屏 "Update required" 遮罩，UI 完全不可用。缺失此补丁软件打不开。 |
| `patch-proxy.js` | **网络代理支持**（见下方专节）。上游忽略 `[network]` 配置段，此补丁让一份配置同时驱动 Chromium、Session、DNS 与子进程四层网络。 |
| `patch-i18n.js` | 强制启用多语言，把 Statsig layer 的 `enable_i18n` 写死为 true，避免服务端下发关闭。 |
| `patch-devtools.js` | 强制开启应用配置对象中的 DevTools 与元素检查（不改写日志/遥测对象）。 |
| `patch-plugin-auth.js` | 解除功能门控：`browserPane` / `computerUse` / `control` / `multiWindow` 等默认关闭的特性改为开启；绕过 bundled 插件的 `isAvailable` 过滤、browser-use 原生管道的代码签名校验。 |
| `patch-updater.js` | 关闭自动更新，防止补丁产物被官方更新覆盖。方法体形状变化时会直接报错，不再静默跳过。 |
| `patch-websearch-mcp.js` | 让 `web_search` 对第三方 provider 的模型生效。上游在渲染层 `Crn()` 设了三道门控（`model_provider !== "openai"`、模型名不以 `gpt-` 开头、配了 `model_catalog_json`），配了第三方 API 后三道全中导致 web_search 失效。三个门控各自独立打标记，允许修复半补丁状态。 |
| `patch-model-provider-pair.js` | **模型 ↔ provider 配对 + 启动守卫**。① 选模型时按 `providers.json` 的归属自动补写 `model_provider`（官方 → `openai`，优先 `enabled` 那家）；② `__cxNorm` 在渲染层 `enqueueRequest`（唯一出口，含 prewarm）与主进程 `sendRequest` 上兜底把 `<模型>@<供应商>` 拆回真名；③ 主进程首行注入 `CxBootInline`（启动守卫）：**无登录态 → 不动配置；有登录态且 provider 是已知第三方 + 模型也是第三方 → 保持；其余（provider=openai / provider 已删 / provider 与模型不匹配）→ 回落 `openai` + 最近一次官方模型**；并做老线程 model 迁移、`enabled` 跟随 `provider`、按启用项切换 catalog、清理历史脏块、把页面里填的密钥注入进程环境变量；④ 放宽 `modelProviders`，让最近/搜索能看到第三方会话。 |
| `patch-rail-button.js` | **侧栏「多供应商」页面**（纯 DOM 注入，不动 React 树）。增删改供应商、启用/恢复官方、按供应商切换 catalog；启用、恢复官方、删除都有自绘确认弹窗。按钮位置按「导航容器」定位，窗口缩放或导航收进「…」也不会跑到底部。页面右上角另有一个「启用替代提示词 / 关闭替代提示词」开关（见下方「替代提示词」专节）。 |
| `patch-pet-overlay.js` | **虚拟宠物（白龙娘）**。把 `scripts/pet-client.js` 注入渲染层：25 段本机动画、点击反应与台词气泡、拖拽记忆位置、右键菜单、独立置顶窗口；显示开关在 **设置 · Mini 与虚拟宠物 → 白龙娘（本机宠物）**。素材在 `pet-assets/`，状态存 `pet-state.json`（都跟 exe 同级）。 |

`patch-gpu.js` 仅适用于 Intel Mac（x64），不在 `patch-all` 中，需要单独执行。

`patch-util.js` 是共享的 bundle 定位工具，`patch-report.js` 生成本地补丁报告。

### 实现方式

补丁分三类：

- **AST 定位**（`sunset` / `i18n` / `devtools` / `plugin-auth` / `updater`）—— 用 acorn 解析后按 `node.start/end` 定位；替换按偏移从后往前应用，replacement 长度可以与原文不同（当前主要是 `!0` / `!1`）。
- **锚点字符串替换**（`websearch-mcp`）—— 依赖上游代码里的唯一表达式；每个门控有独立幂等标记。
- **入口注入**（`proxy` / `gpu`）—— 在 `early-bootstrap.js` 或 bootstrap 入口注入代码。proxy 用 AST 定位 `require("electron")` 后插入，gpu 在文件头插入。

另外两个是**运行时注入**：`rail-button` 与 `pet-overlay` 往渲染层追加 DOM 与脚本，`model-provider-pair` 把启动守卫源码内联进主进程首行。

## 新增功能

| 功能 | 怎么用 | 实现 |
|---|---|---|
| **第三方模型 + 官方登录共存** | 模型选择器里直接选；或 `node tools/use-provider.js provB` | 补丁按 `providers.json` 归属配对 provider；官方模型自动回 `openai` |
| **启动守卫** | 无感（随应用启动） | 构建时把 `scripts/boot.js` **内联进主进程首行**；`migrate → repair → restore → syncEnabled → 注入密钥 → rebuildCatalog → 起本地接口`。选了第三方就跨重启保持，没选/失效才回落登录态 |
| **供应商管理** | 页面「添加 / 编辑 / 启用 / 删除」（即时落盘，删除/启用/恢复官方都有自绘确认弹窗），或改完 `~/.codex/providers.json` 后 `node tools/build-providers.js` | **一个供应商一份 catalog**：官方用 `merged-catalog.json`（只读不改，缺失时回退 `model-catalog.json`），`provA` 用 `catalog-provA.json`；启用谁就把 `model_catalog_json` 指到那份（真名，无 `@provider` 后缀），同时重写 `[model_providers.*]` 块。**写指针前先校验目标文件存在且含模型**；官方快照缺失时直接删掉顶层 `model_catalog_json` 回落 Codex 内置目录，不会留下指向不存在文件的死指针 |
| **替代提示词开关** | 多供应商页面右上角「启用替代提示词 / 关闭替代提示词」 | 启用时把安装目录里的 `system-patch-prompt.md` 复制到 `~/.codex/`，并在 `config.toml` 写入顶层 `model_instructions_file`；关闭只删这个键、保留文件。改完弹窗问要不要重启 |
| **桌面宠物** | 右下角白龙娘；右键菜单 / 设置页开关 | 25 段本机透明动画（`pet-assets/`），素材与状态走 `127.0.0.1:8791` 的 `/pet/*` 接口；支持独立置顶窗口、拖拽记忆位置、任务状态联动 |

**注意**

- 启动守卫**已内联进主进程 bundle**（源文件在 `scripts/boot.js`，构建时整段注入）：
  应用一启动就执行，负责登录态恢复、脏配置清理、密钥注入，并在 `127.0.0.1:8791` 起一个只给本机用的
  供应商接口（`/providers`、`/rebuild`、`/pet/*`）；改源文件后要重新构建
- 所以**整个应用目录可以随意移动**；要搬到别的机器，带走 `~/.codex`（配置/登录/供应商）即可
- 应用里「设置 → 数据控制 → 已归档的聊天」读的是 **ChatGPT 账号远端数据**，本地第三方会话不会出现在那里
- 本地归档会话的查看/恢复请用 CLI：`node tools/threads.js list --archived` / `unarchive <id前缀>`
  （**需先关闭 Codex**：它会另起一个 app-server 写状态库）
- 桌宠素材跟着安装目录走：`pet-assets/` 在构建时拷到 `out/<app>/`，不写 C 盘
- 替代提示词文件也跟着安装目录走：`system-patch-prompt.md` 构建时拷到 exe 同级，**启用时**再复制到 `~/.codex/system-patch-prompt.md`（固定路径，搬动安装目录不受影响）

## 虚拟宠物

右下角会有一只白龙娘。使用项目：**codex-bailong-desktop-pet**

- **动画**：25 段本机透明 WebP（待机、招手、灵感、得意、贴贴、傲娇、小生气、困倦、偷吃、庆祝、比心、龙族契约、眷属印记、宝藏收藏、幼龙吐息、逆鳞信任、工作中 ×5、被拖走、落地、查额度），进页面循环播待机
- **互动**：点一下随机播一个反应动作并弹台词；拖动播「被拖走」、松手播「落地」；位置记在 `localStorage`
- **跟着任务走**：输入框按钮变成「停止」时切「工作中」，出现审批按钮切「困倦」，跑完「庆祝」，出错「小生气」
- **右键菜单**：小一点 / 大一点 / 换个动作 / 查额度 / 重置位置 / 重载素材 / 收起 / 隐藏宠物 / 独立窗口置顶
- **独立窗口**：透明无边框、始终置顶、不占任务栏，拖出去放在桌面角落陪着你；窗口会按气泡和菜单自动伸缩，拖动不会跑出屏幕，位置会记住
- **开关**：设置 → Mini 与虚拟宠物 → 白龙娘（本机宠物），关掉就完全隐藏，随时能再打开

素材目录 `pet-assets/`：`manifest.json` 登记动作与台词，WebP 放同目录。想加自己的动作，丢 WebP 进目录再补一条 manifest 即可，右键「重载素材」生效，不用重新打包。

## 第三方模型

`~/.codex/providers.json`：

```json
model_provider = "custom"
model_catalog_json = "~/.codex/model-catalog.json"

[model_providers.custom]
name = "DeepSeek"
base_url = "https://api.deepseek.com"
wire_api = "responses"
env_key = "DEEPSEEK_API_KEY"
```

几条边界：
- `web_search` 的 MCP 端点在 Rust 侧写死指向 `chatgpt.com`，所以第三方模型用的是**官方 web_search**，需要账号保持登录
- provider 是全局单值：切换即全局生效；补丁按模型归属自动配对，但同一模型被多家提供时取 `providers.json` 里**第一个声明者**
- provider 在 `thread/start` 时绑定，之后 `thread/settings/update` 带 `modelProvider` 会被后端**静默忽略** → **换供应商要新开对话**（会话内改模型只在原 provider 上换名字）
- 第三方的 `wire_api` 只接受 `responses` / `chat`，其余值一律按 `responses` 落盘

## 破甲提示词

多供应商页面右上角有个开关：**启用替代提示词 / 关闭替代提示词**。这个提示词会覆盖官方的原生引导提示词。

| 操作 | 做什么 |
|---|---|
| 启用 | 先把安装目录里的 `system-patch-prompt.md` 复制到 `~/.codex/system-patch-prompt.md`，再在 `~/.codex/config.toml` 写入顶层 `model_instructions_file` |
| 关闭 | 只删除顶层 `model_instructions_file` 这个键，**保留** `~/.codex/system-patch-prompt.md` |
| 重启 | 改完弹窗询问，确认后自动重启 Codex —— 提示词在会话启动时读取，热改不生效 |

## 网络代理

上游**完全忽略** `[network]` 配置段 —— 逆向确认 `resolveProxy` 相关逻辑为零，纯走 Chromium 默认解析。`patch-proxy.js` 让一份配置同时驱动四层网络：

| 层 | 机制 | 覆盖 |
|---|---|---|
| Chromium | `commandLine.appendSwitch('proxy-server')` | 主进程 + 渲染进程 |
| Session | `session.setProxy()`（含 `session-created` 钩子） | webview partition：`codex-browser-app`、`mcp-app-sandbox` |
| DNS 守卫 | `--disable-quic` + DoH 端点映射到 loopback | 强制 Chromium 回退系统 DNS |
| 预热 | `net.request` ×4 阶梯（0/0.6/1.5/3s） | 冷启动首连（否则偶发「无法加载工作空间设置」） |
| 子进程 | `process.env.HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` | `codex.exe`（Rust）、shell（git/curl）等 |

配置写在现有的 Codex 配置文件里，不需要额外文件：

```toml
# ~/.codex/config.toml
[network]
proxy_enabled = true
proxy_server = "127.0.0.1:10809"
proxy_protocol = "http"          # http | socks5 | socks5h | socks4
proxy_bypass = ["localhost", "127.0.0.1", "<local>"]
proxy_kill_doh = true            # 可选，默认 true，见下
proxy_warmup = true              # 可选，默认 true，见下
```

解析器支持行尾注释、单/双引号字符串和带注释的 `[network]` 头。

## 构建

```bash
npm install
npm run sync          # 拉取上游包并解出 src/{platform}/
npm run patch:win     # 或 patch:mac
npm run build:win-x64
```

产物在 `out/`。

> **不要放在 `Downloads` 目录下运行。** Windows 的受控文件夹访问会限制 Chromium
> 沙箱子进程的文件操作，表现为启动后卡在「无法加载组织设置」。

宿主二进制是 `ChatGPT.exe`（不是 20KB 的 `Codex.exe` launcher），asar 完整性哈希写在它的内嵌清单里。构建时会保留上一次产物中带清单的宿主 exe，并把清单 hash 同步到新 asar；MSIX 缓存里的 exe 可能没有清单，若从头构建时找不到任何带清单的 exe，构建会直接失败，而不是产出无法加载的包。

替代提示词文件 `system-patch-prompt.md`（仓库根目录）会在构建时随包复制到安装目录（Windows 为 exe 同级，macOS 为 `Contents/Resources`）；**源文件缺失会让构建直接失败**，不会产出没有提示词的包。

关键补丁未命中时补丁步骤会返回失败。可以先用只读检查确认命中情况：

```bash
node scripts/patch-all.js win --check
```

## 说明

- 本项目与 OpenAI 无关，是其桌面端客户端的第三方修改版。
- `scripts/certs/` 下是微软公开发布的根 CA 证书（纯公钥，无私钥），用于校验 MSIX 签名。
- `scripts/STATSIG_GATES.md` 记录历史 Statsig gate 列表和当前 availability gate，是补丁的依据之一。
- 补丁面向跨平台共用逻辑（AST 改写），macOS / Windows 走同样的流程；目前仅在 Windows x64 上实测。Linux 构建脚本存在，但补丁脚本的平台目录列表尚未包含 Linux，需要额外适配。
- 详细改动记录与实测数据见 `docs/STATE.md`；补丁清单与实现细节的详版见 `README_BAK.md`。
