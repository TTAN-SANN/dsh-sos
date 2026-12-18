# dsh-sos · DSH SOS

高兼容性的 DeepSeek Harness (DSH) 健康护航插件 + 独立离线急救工具。

专为解决 DSH 日常使用中最痛的三大问题而设计：
1. **插件不适配 / 冲突导致打不开**：悬空 `link:` / 空目录 / 坏 junction、`web boot: N entry did not activate`、`WEB_PROVIDER_AMBIGUOUS`、`peerDependencies` 版本不匹配、YAML 语法错误；内置白屏插件二分排查向导（`O(log N)` 锁定元凶）。
2. **官方更新后缺文件 / 依赖断链打不开**：检测 `dsh-primary-runtime` 与 profile 依赖完整性，支持调用内置 `pnpm` 一键补装依赖、联网匹配最佳插件版本或回滚上次正常配置。
3. **打开后内容全部消失**：检测 `DSH_HOME` 路径漂移、多 `.dsh` 目录分流、Profile 选错、`storages/workspace.json` UTF-8 BOM / JSON 损坏，并支持从 `_backup` 恢复或扫描磁盘 `sessions/` 目录重建索引。

## 核心特点

- **极高版本适配性**：零外部 npm 依赖、不强耦合 DSH 内部前端 UI 服务，不会因为 DSH 升级而阻塞 `web boot`。
- **双态架构（平时护航 + 灾时独立救急）**：
  - 平时每次 DSH 启动后自动记录去重的 **Last Known Good** 配置快照，并在你的工作区下自动同步 `dsh-sos/` 独立急救包。
  - 当 DSH 彻底打不开时，直接双击工作区里的 `dsh-sos/DSH-SOS.bat`（macOS/Linux 运行 `./dsh-sos.sh`），即使系统没装 Node 也能自动调用 DSH 内置运行时启动。
- **规则优先 + 按需轻量 AI 深度分析**：
  - 先用本地确定性引擎秒级体检（离线、0 费用）。
  - 遇到疑难崩溃时，可一键拉起低占用急救 Agent（默认自动读取本地 DeepSeek Key 或环境变量，也支持手动填写任意 OpenAI 兼容模型；发送前会对本机路径、API Key/密钥及崩溃日志中常见的对话内容字段做脱敏过滤，且不会主动读取或上传 `sessions/` 历史会话文件；但崩溃日志本身仍可能夹带少量运行时上下文片段，敏感场景建议先查阅脱敏日志后再开启 AI 分析），给出通俗中文根因分析与白名单安全修复按钮。
- **安全可回滚**：所有修复操作执行前都会强制自动创建 `pre-repair` 快照，绝不删除历史 `sessions/` 数据，随时可一键回滚。

## 平台支持与测试状态

- **Windows**：已实机完整验证（DSH Desktop + CLI + 离线双击 `DSH-SOS.bat`）。
- **macOS / Linux**：核心功能已通过自动化测试，但暂未在真实 DSH macOS/Linux 客户端上实机验证（Beta），欢迎用户试用并提 Issue 反馈路径或脚本问题。

## 安装方式

### 方式一：通过 DSH CLI / Profile 挂载本地版

在 `C:\Users\<用户名>\.dsh\profiles\desktop\package.json` 的 `dependencies` 与 `dsh.profile.bundles` 中加入：

```json
"dependencies": {
  "dsh-sos": "link:<你的克隆路径>/dsh-sos"
}
```

（将 `<你的克隆路径>/dsh-sos` 替换为你本机实际克隆或解压的目录，例如 Windows `link:C:/path/to/dsh-sos`，macOS / Linux `link:/path/to/dsh-sos`。）

并在 `dsh.profile.bundles` 中添加 `"dsh-sos"`。

### 方式二：直接下载离线急救包（适合已经打不开 DSH 的场景）

从 [GitHub Releases](https://github.com/TTAN-SANN/dsh-sos/releases) 下载最新 `dsh-sos-v*.zip` 解压，或直接把工作区里生成的 `dsh-sos/` 目录发给朋友，Windows 双击 `DSH-SOS.bat`（macOS/Linux 运行 `./dsh-sos.sh`）即可在浏览器里打开可视化急救中心！

## 命令行用法

```bash
# 打开可视化急救网页（默认）
node dsh-sos.mjs --web

# 终端体检（离线、0 费用）
node dsh-sos.mjs --diagnose

# 体检并附带 dsh --dump-config 干跑校验
node dsh-sos.mjs --diagnose --dry-run

# 启动轻量 AI Agent 深度分析
node dsh-sos.mjs --agent --symptom "更新完官方版本后报错打不开"

# 查看/创建/回滚快照
node dsh-sos.mjs --snapshots
node dsh-sos.mjs --snapshot
node dsh-sos.mjs --rollback
```

## 可选插件配置（`cordis.patch.yml`）

```yaml
- id: dsh-sos
  name: dsh-sos
  config:
    autoSnapshot: true
    autoExportToWorkspace: true
    workspaceFolderName: dsh-sos
```

## 开发与致谢

- **作者 / 维护者**：[TTAN-SANN](https://github.com/TTAN-SANN)
- **AI 辅助开发**：本项目在需求设计、代码实现、安全加固与测试编写过程中由 **Antigravity**（Google DeepMind AI 编程助手）辅助开发。
- 开源协议：[MIT License](./LICENSE)
