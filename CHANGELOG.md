# Changelog

All notable changes to **dsh-sos** will be documented in this file.

## [0.5.0] - 2026-12-18

### Rebranding
- 项目正式更名为 **DSH SOS (`dsh-sos`)**，统一 CLI、离线急救包（`dsh-sos.mjs` / `DSH-SOS.bat` / `dsh-sos.sh`）、数据目录（`$DSH_HOME/dsh-sos/`）与插件配置。

### Security & Hardening
- **严格校验 Profile 名称**：仅允许 `/^(?!.*[. ]$)[\w.-]+$/`，拦截 `../..`、`/`、`\`、`.`、`..` 及 Windows 末尾点/空格路径变体，覆盖修复引擎、流式修复、白屏二分排查、AI Agent 工具与快照模块。
- **修复 `strip_bom` 目录前缀绕过漏洞**：改用基于 `path.relative` + `fs.realpathSync` 的 `isPathInsideDir` 判定，彻底拦截 `.dsh-evil` 同级前缀目录与符号链接逃逸。
- **加固 `restore_workspace_backup`**：限制备份路径必须位于 `$DSH_HOME/storages/_backup` 且文件名以 `workspace.json` 开头，并校验 JSON 符合 DSH `workspace.json` 结构，防止任意 JSON 覆盖工作区索引。
- **加固快照回滚 (`rollbackSnapshot`)**：逐一校验还原源路径与目标路径边界，防止伪造快照清单向 DSH 目录外写入文件。
- **统一失效软链清理逻辑**：抽取 `removeBrokenNodeModuleLinks`，使 `clean_broken_bundles` 与 `clean_broken_core_links` 统一仅清理真正失效的软链/Junction，绝不误删有效软链。

### Reliability & Privacy
- **完整修复日志落盘**：重构 `executeRepair` 全部成功与失败分支统一走 `finalize` 写入 `sos.log`，补全异常与拒绝记录。
- **崩溃日志对话内容脱敏层**：新增 `redactCrashLogContent`，在路径与密钥脱敏之上自动过滤崩溃日志中常见的会话消息行与对话载荷字段，并修正 README 与使用说明中的隐私表述。

### Docs & Distribution
- 更新 `README.md` 本地挂载路径与 GitHub 安装说明，补充 CI 与自动发版工作流。
- 同步构建零依赖离线急救包 `dsh-sos-v0.5.0.zip`（15/15 单元测试通过）。

## [0.4.x] - 2026-12-17

- 新增白屏插件二分排查向导（`O(log N)` 精准锁定元凶插件并仅隔离元凶）。
- 新增 `cordis.patch.yml` 已卸载插件残留死配置检测与无损外科清理。
- 新增 `POST /api/repair/stream` 实时 NDJSON 进度流与批量插件版本切换。
- 新增会话回收站（批量删除、回收站恢复、彻底清空）及多帧 zstd 会话日志解码。
- 新增插件版本兼容性评分与联网最佳适配版本推荐。
