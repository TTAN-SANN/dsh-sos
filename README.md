<div align="center">

<img src="https://raw.githubusercontent.com/TTAN-SANN/dsh-sos/main/docs/images/banner.jpg" alt="DSH SOS — Offline Rescue & Diagnostics for DeepSeek Harness" width="880" />

<br />

**简体中文** · [English](./README.en.md)

# 🆘 DSH SOS (`dsh-sos`)

**DeepSeek Harness (DSH) 零依赖离线急救中心 & 平时健康护航插件**

[![Version](https://img.shields.io/badge/version-v0.5.0-10b981?style=flat-square)](https://github.com/TTAN-SANN/dsh-sos/releases)
[![npm](https://img.shields.io/npm/v/dsh-sos?color=10b981&style=flat-square)](https://www.npmjs.com/package/dsh-sos)
[![CI](https://github.com/TTAN-SANN/dsh-sos/actions/workflows/ci.yml/badge.svg)](https://github.com/TTAN-SANN/dsh-sos/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D18.18.0-339933?style=flat-square)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-059669?style=flat-square)](#)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](./LICENSE)

**DSH 打不开、白屏卡死、插件冲突、历史对话“凭空消失”？**
无需启动 DSH、零外部依赖，双击打开本地可视化急救台：秒级体检、二分锁定元凶插件、一键安全修复与无损回滚。

<br />

<img src="https://raw.githubusercontent.com/TTAN-SANN/dsh-sos/main/docs/images/dashboard.jpg" alt="DSH SOS 可视化离线急救中心截图" width="880" />

</div>

---

## 1. 快速开始（5 秒急救）

当 DSH 已经**彻底打不开**时，不需要安装任何 npm 依赖：

1. 前往 [GitHub Releases](https://github.com/TTAN-SANN/dsh-sos/releases) 下载最新的 **`dsh-sos-v0.5.0.zip`** 并解压。
2. 启动可视化急救中心：
   - **Windows**：直接双击 **`DSH-SOS.bat`**（即使系统没装 Node.js，也会自动调用 DSH 内置运行时）。
   - **macOS / Linux**：终端运行 **`./dsh-sos.sh`**（或 `node dsh-sos.mjs`）。
3. 浏览器自动打开本地诊断台，点击 **「重新全面体检」** 即可查看故障原因与一键安全修复按钮。

---

## 2. 症状 → 怎么解决

| 你遇到的症状 | 常见根因 | DSH SOS 怎么帮你解决 |
| :--- | :--- | :--- |
| **装完插件后 DSH 报错打不开 / 无限白屏** | 悬空 `link:` / 失效 Junction、入口缺失、`web boot: N entry did not activate`、多插件隐性冲突 | 自动定位损坏插件并一键清理失效软链（绝不删源码）；疑难白屏可启动 **二分排查向导**，`O(log N)` 步锁定元凶并仅隔离它 |
| **打开后工作区与历史对话“全部消失”** | `DSH_HOME` 环境变量漂移、多 `.dsh` 目录分流、`workspace.json` 含 UTF-8 BOM 或 JSON 损坏、会话未挂载索引 | 检测多数据目录并生成锁定脚本；无损移除 BOM；从 `storages/_backup` 校验还原，或扫描 `sessions/` 磁盘文件一键重建索引 |
| **官方更新后缺文件 / 插件不兼容** | 更新后旧核心软链残留、依赖断链、插件 `peerDependencies` 版本错位、`cordis.patch.yml` 残留死配置 | 清理旧核心失效软链；调用内置 `pnpm` 实时流式补装依赖；联网评分并一键升级/回退至最适配版本；外科手术式清理残留死配置并保留全部注释 |
| **联网搜索/抓页工具冲突报错** | 安装了多个搜索或抓页插件触发 `WEB_PROVIDER_AMBIGUOUS` | 自动检出冲突插件，一键在 `cordis.patch.yml` 中锁定 `searchProvider` / `fetchProvider` |
| **对话记录太多、难检索或误删** | 历史会话分散在 zstd 压缩日志中，手动删目录容易破坏索引 | 内置多帧 zstd 原文预览、状态筛选、活跃写入保护、安全移入 `_trash` 回收站与一键还原 |
| **看不懂崩溃日志，不知道谁惹的祸** | 桌面端堆栈晦涩，关联不到具体插件或操作 | 一键拉起 **按需轻量 AI 深度诊断**（先脱敏后分析），给出通俗中文根因结论与白名单安全修复按钮 |

---

## 3. 核心功能一览

- **🩺 规则体检与一键修复**：覆盖 `DSH_HOME` 漂移、工作区存储、Profile 依赖、`cordis.patch.yml` 语法与死配置、插件版本兼容、崩溃日志关联、运行时完整性 7 大巡检项（离线、0 费用）。
- **🎯 白屏插件二分排查向导**：当崩溃日志无明确线索时，自动折半禁用第三方插件，几步即可精准定位元凶，收尾时仅隔离元凶并恢复其余全部正常插件。
- **🧩 插件兼容评分与批量版本切换**：离线评估 `peerDependencies` 兼容度，支持联网查询 npm 推荐最适配版本，提供实时 NDJSON 进度流与失败整批自动回滚。
- **💬 会话管理与安全回收站**：支持检索、筛选、查看最新一轮完整输出、重新挂载未索引会话，以及带活跃保护的软删除、回收站还原与清理。
- **🤖 按需轻量 AI 深度分析**：默认离线运行；仅在你主动点击时启动，自动读取本地 DeepSeek Key 或任意 OpenAI 兼容配置，输出结构化结论与白名单修复动作。
- **⏱️ 自动快照与一键回滚**：日常护航自动去重记录 **Last Known Good** 快照；所有修复动作执行前强制创建 `pre-repair` 快照，随时一键还原。

---

## 4. 双态架构（平时护航 + 灾时救急）

- **平时（DSH 宿主插件模式）**：零外部依赖、不注入易变的 DSH 前端 UI 服务，不会因为 DSH 升级阻塞 `web boot`。每次 DSH 启动后静默记录去重健康快照，并在活跃工作区自动同步最新的离线 `dsh-sos/` 急救包。
- **灾时（零依赖单文件离线模式）**：所有核心逻辑与前端页面被打包为单一离线文件 `dsh-sos.mjs`。哪怕 DSH 彻底崩掉、工作区断网、系统未装 Node，双击即可独立启动急救。

---

## 5. 安装方式

### 方式一：仅使用离线急救包（零配置，推荐应急使用）

从 [GitHub Releases](https://github.com/TTAN-SANN/dsh-sos/releases) 下载 `dsh-sos-v0.5.0.zip` 解压到任意位置，双击 `DSH-SOS.bat`（macOS / Linux 运行 `./dsh-sos.sh`）即可使用，也可以直接发给遇到故障的朋友救急。

如果系统已装 Node.js，也可以直接通过 `npx` 一行启动：

```bash
npx dsh-sos
```

### 方式二：通过 npm 安装为 DSH 平时护航插件

在 `C:\Users\<用户名>\.dsh\profiles\desktop\package.json`（macOS/Linux 为 `~/.dsh/profiles/desktop/package.json`）的 `dependencies` 中加入 `"dsh-sos": "^0.5.0"`，在 `dsh.profile.bundles` 中加入 `"dsh-sos"`，执行 `pnpm install` 后重启 DSH 即可。

### 方式三：本地开发版挂载

1. 克隆本仓库到本机目录：
   ```bash
   git clone https://github.com/TTAN-SANN/dsh-sos.git
   ```
2. 在 Profile 的 `package.json` 中使用 `link:` 指向本地目录：
   ```json
   "dependencies": {
     "dsh-sos": "link:<你的克隆路径>/dsh-sos"
   }
   ```
   > 将 `<你的克隆路径>/dsh-sos` 替换为你的实际目录，例如 Windows `link:C:/path/to/dsh-sos`，macOS / Linux `link:/path/to/dsh-sos`。
3. 在同一文件的 `dsh.profile.bundles` 数组中添加 `"dsh-sos"`，重启 DSH 即可生效。

---

## 6. 命令行用法（CLI）

```bash
# 启动本地可视化急救网页（默认）
node dsh-sos.mjs --web

# 终端运行本地规则体检（完全离线、0 费用）
node dsh-sos.mjs --diagnose

# 体检并附加 dsh --dump-config 干跑校验
node dsh-sos.mjs --diagnose --dry-run

# 体检并自动执行全部标记为安全的无损修复
node dsh-sos.mjs --auto-safe

# 启动轻量脱敏 AI Agent 深度分析
node dsh-sos.mjs --agent --symptom "更新官方版本后报错打不开"

# 快照管理：查看 / 手动拍摄 / 回滚最近一次修复前快照
node dsh-sos.mjs --snapshots
node dsh-sos.mjs --snapshot
node dsh-sos.mjs --rollback
```

常用通用选项：`--profile <name>`、`--dsh-home <path>`、`--port <num>`、`--no-open`、`--json`。

---

## 7. 可选配置与环境变量

### 插件配置（`cordis.patch.yml`）

```yaml
- id: dsh-sos
  name: dsh-sos
  config:
    autoSnapshot: true
    autoExportToWorkspace: true
    workspaceFolderName: dsh-sos
```

### 环境变量（可选）

| 变量名 | 说明 |
| :--- | :--- |
| `DSH_HOME` | 显式指定 DSH 主目录（默认 `~/.dsh`） |
| `DSH_SOS_API_KEY` / `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` | 轻量 AI 深度诊断使用的 API Key（未设置时自动尝试读取 `$DSH_HOME/.credentials.yaml`） |
| `DSH_SOS_BASE_URL` / `DSH_SOS_MODEL` | 自定义 OpenAI 兼容接口地址与模型名 |
| `DSH_SOS_REGISTRY` | 自定义插件兼容版本查询所用的 npm Registry |

---

## 8. 安全与隐私

安全边界与数据可逆性是 DSH SOS 的核心设计底线：

- **强制快照 & 绝不删源码**：每次修改配置、工作区索引或切换插件版本前都会自动创建可回滚的 `pre-repair` 快照；清理失效插件仅移除失效软链与配置引用，绝不删除真实插件源码目录或 `sessions/` 历史数据（会话删除默认移入 `_trash` 回收站并带活跃写入保护）。
- **本地隔离 & CSRF 防护**：Web 诊断台仅绑定 `127.0.0.1` 随机空闲端口，全部 `/api/*` 请求强制校验单次会话随机生成的 `X-SOS-Token` 令牌，防止跨站恶意调用。
- **严格路径边界校验**：
  - Profile 名称仅允许 `/^(?!.*[. ]$)[\w.-]+$/`，拦截 `../..`、斜杠、`.`/`..` 及 Windows 末尾点/空格路径变体。
  - `strip_bom`、`restore_workspace_backup`、`rollbackSnapshot` 与软链清理均采用 `path.relative` + `fs.realpathSync` 校验目录归属，阻断同级前缀目录绕过（如 `.dsh-evil`）与符号链接逃逸，且工作区还原会校验 JSON 结构合法性。
- **全链路日志留痕**：修复引擎全部成功、拒绝与异常分支统一写入 `$DSH_HOME/dsh-sos/sos.log`（自动脱敏与滚动截断）。
- **透明的 AI 脱敏机制**：
  - 基础体检与全部一键修复 **100% 离线运行，不产生任何外部网络请求**。
  - 仅在你手动触发「轻量 AI 深度分析」时才向外发送脱敏摘要；发送前自动对本机路径、API Key / Bearer Token 及崩溃日志中常见的会话消息行与对话载荷字段（`prompt`、`reasoning`、`messages`、长 `content` 等）做脱敏过滤，且**不会主动读取或上传 `sessions/` 会话文件**。
  - *诚实提示*：崩溃日志本身仍可能夹带少量非结构化的运行时上下文片段，高度敏感环境下建议先在「运行与崩溃日志」页查阅脱敏内容后再决定是否开启 AI 分析。

如发现任何安全隐患，请参阅 [SECURITY.md](./SECURITY.md) 通过私密通道报告。

---

## 9. 平台支持与测试状态

- **Windows**：已实机完整验证（DSH Desktop + CLI + 离线双击 `DSH-SOS.bat`）。
- **macOS / Linux**：核心功能已通过自动化测试（GitHub Actions 持续覆盖 Windows / Linux / macOS × Node 20 / 22 / 24），但暂未在真实 DSH macOS/Linux 客户端上实机验证（Beta），欢迎用户试用并[提交平台反馈 Issue](https://github.com/TTAN-SANN/dsh-sos/issues/new?template=platform_feedback.yml)反馈路径或脚本问题。

---

## 10. 从旧版 `dsh-doctor` / `dsh-rescue` 平滑升级

- **数据只读自动迁移**：首次启动 `dsh-sos` 时，会自动将 `$DSH_HOME/dsh-doctor/` 下的历史快照、插件隔离记录、二分排查状态与运行日志**仅复制合并**到 `$DSH_HOME/dsh-sos/`，绝不删除旧目录中的原文件。
- **工作区旧急救包自动退役**：同步新版 `dsh-sos/` 时会自动清理工作区旧 `dsh-rescue/` 目录里的旧版可执行脚本（避免误点旧版本），保留你自己的其他文件，并留下 `已迁移到_dsh-sos.txt` 提示文件。

---

## 11. 问题反馈与本地开发

- **提 Bug / 提建议**：欢迎使用 [GitHub Issues](https://github.com/TTAN-SANN/dsh-sos/issues/new/choose)（提交日志前请使用页面上的「📋 复制脱敏报告」）。
- **本地构建与测试**：
  ```bash
  npm run build   # 打包零依赖离线单文件 lib/rescue/dsh-sos.mjs
  npm test        # 构建并运行全部单元测试（16 项）
  ```

---

## 12. 开发与致谢

- **作者 / 维护者**：[TTAN-SANN](https://github.com/TTAN-SANN)
- **AI 辅助开发**：本项目在需求设计、代码实现、安全加固与测试编写过程中由 **Antigravity**（Google DeepMind AI 编程助手）辅助开发。
- **开源协议**：[MIT License](./LICENSE)
