# Codex Desktop Rebuild

对 [Codex 桌面端](https://openai.com/codex/)做构建期补丁，解除云控 gate 与平台限制，补齐官方缺失的本机能力（密钥注入、供应商模型目录、破甲提示词、桌宠与额度面板）。

补丁在**打包阶段**直接改写产物，不依赖运行时 Hook。思路参考 [Haleclipse/CodexDesktop-Rebuild](https://github.com/Haleclipse/CodexDesktop-Rebuild)。

## 补丁

`scripts/patch-all.js` 依次执行 8 个补丁：

| 补丁 | 作用 |
|---|---|
| `patch-sunset.js` | 关闭启动强制更新门控（Statsig gate `2929582856`），否则全屏 "Update required" 界面不可用。 |
| `patch-proxy.js` | 让 `[network]` 配置同时驱动 Chromium、Session、DNS、子进程四层网络（见「网络代理」）。 |
| `patch-devtools.js` | 开启 DevTools 与元素检查。 |
| `patch-plugin-auth.js` | 解除 `browserPane`、`computerUse`、`control`、`multiWindow` 等功能门控，跳过 bundled 插件 `isAvailable` 过滤与 browser-use 原生管道签名校验。 |
| `patch-updater.js` | 关闭自动更新，防止补丁产物被官方更新覆盖。 |
| `patch-boot.js` | 内联启动守卫 `scripts/boot.js`：密钥注入、供应商模型目录同步、app-server 热重启钩子、本地接口 `127.0.0.1:8791`（`/pet/*`、`/provider-key`、`/provider-check`、`/provider-models`、`/prompt`）；`/pet/quota` 直读官方 `/wham/usage`，`/pet/tokens` 统计本机会话日志。 |
| `patch-telemetry.js` | `[analytics] enabled = false` 时拦截 Electron 侧 Statsig / Sentry / Datadog / analytics-events 上报，放行业务与门控配置请求。 |
| `patch-pet-overlay.js` | 注入白龙桌宠 `scripts/pet-client.js`（动画、走动、贴边收纳、任务联动、额度浮窗、右键菜单、独立置顶窗口）；在官方「模型提供商与网关」页注入破甲提示词开关，在官方供应商对话框注入「API 密钥」「模型列表」输入框；放行 CSP `127.0.0.1:8791`。 |

`patch-gpu.js` 仅适用于 Intel Mac（x64），需单独执行，不在 `patch-all` 中。

### 实现方式

- **AST 定位**（sunset / devtools / plugin-auth / updater）：acorn 解析后按节点偏移替换（主要是 `!0` / `!1`）。
- **标记替换**（boot）：带版本标记，可重复执行，旧注入整段剥离。
- **入口注入**（proxy / gpu）：在 bootstrap 入口插入代码。
- **运行时注入**（pet-overlay）：渲染层追加 DOM/脚本并放行 CSP。

## 新增功能

| 功能 | 怎么用 | 实现要点 |
|---|---|---|
| **模型提供商** | 官方 **设置 → 模型提供商与网关** 添加/编辑/切换；对话框「API 密钥环境变量」下方多出「API 密钥」与「模型列表」 | 密钥存 `~/.codex/provider-keys.json`（按供应商归属，不写 `config.toml`），模型列表存 `~/.codex/provider-models.json` 并生成 `catalog-<id>.json`；同 `env_key` 复用或归属他人时拦截（红字 20s + 409）；保存后延迟约 2.5s 合并热重启（仅重启 `codex.exe`）；切换供应商由文件监听自动同步 `model_catalog_json`，删除/改名清理或迁移孤儿数据 |
| **启动守卫** | 随应用启动，无感 | 内联进主进程首行：按供应商注入密钥（spawn 前从 `cx-provider-env.json` 刷新，运行中换密钥即时生效）、同步模型目录、暴露本地接口 |
| **破甲提示词** | 设置 → 模型提供商与网关，副标题下方开关 + 版本下拉 | 写 `model_instructions_file` 并热重启模型服务，页面不刷新；预设随包在 `prompt-presets/` |
| **桌面宠物** | 右下角白龙娘；设置 → Mini 与虚拟宠物 → 白龙娘 | 见「虚拟宠物」 |

## 虚拟宠物

使用项目：**codex-bailong-desktop-pet**，素材在 `pet-assets/`（跟安装目录走）。

- **动画**：32 段本机透明 WebP，覆盖待机、绘本、抱枕、掌机、尾巴、走动、招手、庆祝、生气、困倦、工作中 ×5（收到任务 / 处理 / 整理归档 / 翻阅资料 / 查看细节）、查额度等。
- **走动**：右键切换 边缘散步 / 侧边驻留 / 窗口避让 / 原地不动；独立窗口模式下整个置顶窗口在屏幕上移动；拖到左右边缘 12px 内自动贴边收纳，悬停探出。
- **互动与任务联动**：点击随机反应 + 台词；拖动/落地有动作；按界面语义切换工作动作，完成后「庆祝」、出错「小生气」；完成提醒累加角标，点击标记已读。
- **额度浮窗**：双击桌宠或右键「查额度」打开独立浮窗——周/30天、5小时额度条（按剩余量渐变配色）、各窗口重置倒计时、涨跌徽章（与上一周期同进度对比，|Δ|≥8% 显示 `+X%`/`-X%`，样本不足显示「观察中」）；下方为可折叠 **Token 明细**：今日 Token、本机累计、输入（含缓存）/ 输出（含推理）拆分与按模型 Top5。可拖动、`↻` 刷新、Esc 关闭。
- **独立窗口**：透明无边框、置顶、不占任务栏，跟随气泡/菜单/面板自动伸缩，位置记忆。
- **右键菜单**：小一点 / 大一点 / 换个动作 / 查额度 / 散散步 / 走动方式 / 贴边收纳 / 音效 / 标记已读 / 重置位置 / 重载素材 / 收起 / 隐藏宠物 / 独立窗口置顶。
- **数据源**：额度来自 `/pet/quota`（官方 `/wham/usage`，历史样本存 `~/.codex/cx-quota-history.json`）；Token 明细来自 `/pet/tokens`（本机 `~/.codex/sessions` 与 `archived_sessions` 会话日志）。

## 第三方模型

用官方 **设置 → 模型提供商与网关** 管理，配置写入 `config.toml`：

```toml
model_provider = "deepseek"
model_catalog_json = 'C:\Users\Misaki\.codex\catalog-deepseek.json'

[model_providers.deepseek]
name = "DeepSeek"
base_url = "https://api.deepseek.com"
wire_api = "responses"
env_key = "DEEPSEEK_API_KEY"
```

官方只写环境变量名 `env_key`，不保存密钥；补丁在官方对话框补充：

- **API 密钥**：失焦或点官方「保存」时自动落盘 `~/.codex/provider-keys.json`（`{ "ENV": { "key": "...", "provider": "deepseek" } }`），只注入归属该供应商的 `process.env[env_key]`；不回显明文，「清除已保存密钥」只删本供应商条目。
- **模型列表**：每行一个模型名（支持逗号/空格分隔），按供应商存 `provider-models.json` 并生成 `catalog-<id>.json`；是当前供应商时自动指向 `model_catalog_json` 并热重启；清空则删除目录并回落内置目录。
- **查重**：同一 `env_key` 不能给两个供应商用——已被其他供应商使用或密钥归属他人时拦截提交（红字 20s、接口 409）。
- **切换同步**：文件监听 `model_provider` 变化后，在官方「重启 ChatGPT」之前同步 `model_catalog_json` 与密钥归属；删除供应商清理其密钥/模型/目录，改名（同 `env_key` 新 id）则迁移。

边界：

- `web_search` 走官方 MCP，第三方模型仍需保持账号登录。
- provider 在 `thread/start` 时绑定，换供应商要新开对话。
- 只支持 `wire_api = "responses"`（`chat` 会被 `codex.exe` 拒绝）。
- 推理流量由主进程拉起的 `codex.exe` 直连 `base_url`，不出现在 DevTools Network；若 `[network] proxy_bypass` 列了该域名则直连，不经过代理。

## 破甲提示词

设置 → 模型提供商与网关，副标题「将 ChatGPT 连接到模型提供商或网关。」下方有开关条：开启/关闭 + 版本下拉。预设来自 `prompt-presets/`（`manifest.json` + 6 个 `.md`：`gpt-5.6-sol-v45`、`gpt-6-astra-v2-rc1`、`gpt-6.1-sol-v1-rc2`、`gpt-6.2-astra-e3b16`、`gpt-6.2-sol-e3b17`、`gpt-6.2-astra-cyber-v1`）。切换后自动热重启模型服务（仅重启 `codex.exe`，提示条显示「已切换，模型服务已在后台热重启生效」）；关闭只删 `model_instructions_file`。提示词会覆盖官方系统提示词，属账号风险功能。提示词文件来源：MDX-Tom/gpt-instruct。

## 网络代理

上游忽略 `[network]` 段，`patch-proxy.js` 让一份配置驱动四层网络：

| 层 | 机制 | 覆盖 |
|---|---|---|
| Chromium | `appendSwitch('proxy-server')` | 主进程 + 渲染进程 |
| Session | `session.setProxy()` + `session-created` 钩子 | webview partition |
| DNS 守卫 | `--disable-quic` + DoH 映射 loopback | 强制回退系统 DNS |
| 子进程 | `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` | `codex.exe`（Rust）、shell 工具 |

```toml
# ~/.codex/config.toml
[network]
proxy_enabled = true
proxy_server = "127.0.0.1:10809"
proxy_protocol = "http"          # http | socks5 | socks5h | socks4
proxy_bypass = ["localhost", "127.0.0.1", "<local>"]
proxy_kill_doh = true            # 可选，默认 true
proxy_warmup = true              # 可选，默认 true
```

`proxy_bypass` 会整体写入 `NO_PROXY`，列出的域名直连；想让第三方模型流量也走代理，把对应域名从 `proxy_bypass` 移除即可。

## 遥测

| 链路 | 内容 | 关闭方式 |
|---|---|---|
| Rust `codex.exe` | 匿名用量、OTel 指标与 trace | `[analytics] enabled = false` + `[otel]` 关闭 |
| Electron / Chromium | Statsig、Sentry、Datadog、analytics-events、telemetry intake | `patch-telemetry.js` 按 `[analytics] enabled = false` 拦截 |

```toml
[analytics]
enabled = false

[otel]
exporter = "none"
trace_exporter = "none"
metrics_exporter = "none"
log_user_prompt = false
```

`ab.chatgpt.com/v1/initialize`（功能门控配置）与正常业务、本地 `127.0.0.1:8791` 请求会放行。仍会发出的是安装标识注册、会话接口等业务请求，不属于遥测。

## 构建

```bash
npm install
npm run sync          # 拉取上游包并解出 src/{platform}/
npm run patch:win     # 或 patch:mac
npm run build:win-x64
```

产物在 `out/`。

- 不要放在 `Downloads` 目录运行（Windows 受控文件夹访问会卡在「无法加载组织设置」）。
- 宿主是 `ChatGPT.exe`（asar 清单 hash 内嵌其中）；构建保留带清单的宿主并同步新 hash，缺失时直接失败。`prompt-presets/` 或清单缺失同样会使构建失败。
- 只读检查补丁命中：`node scripts/patch-all.js win --check`。

## 说明

- 与 OpenAI 无关，第三方修改版。
- `scripts/certs/` 为微软公开根 CA（仅公钥）；`scripts/STATSIG_GATES.md` 记录 gate 依据。
- AST 逻辑跨平台共用，目前仅 Windows x64 实测；Linux 补丁平台目录尚未适配。
- 查看本地归档聊天：`node tools/threads.js list --archived` / `unarchive <id前缀>`（需先关闭 Codex）。
- 改动记录与实测见 `docs/STATE.md`。
