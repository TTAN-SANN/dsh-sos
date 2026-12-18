# Security Policy

## 支持的版本

目前仅对最新的 `0.5.x` 版本提供安全修复支持：

| 版本 | 支持状态 |
| --- | --- |
| `0.5.x` | ✅ 支持 |
| `< 0.5.0`（旧 `dsh-doctor` / `dsh-rescue`） | ❌ 已停止维护，请升级至 `dsh-sos >= 0.5.0` |

## 安全设计原则

`dsh-sos` 的核心定位是“灾时安全急救”，因此遵循以下边界约束：

- **本地优先**：默认仅监听 `127.0.0.1` 随机端口，所有 `/api/*` 接口均强制校验单次随机生成的 `X-SOS-Token` CSRF 令牌。
- **严格路径边界**：Profile 名称、BOM 清理（`strip_bom`）、工作区备份还原（`restore_workspace_backup`）、快照回滚（`rollbackSnapshot`）与失效软链清理均通过 `path.relative` + 符号链接校验约束在 DSH 合法目录内。
- **操作前强制快照**：每次修改配置或工作区索引前都会自动创建可回滚的 `pre-repair` 快照。
- **脱敏传输**：轻量 AI 分析为按需手动触发，发送前会自动脱敏本机路径、API Key/密钥以及崩溃日志中常见的对话载荷字段，且不会主动读取或上传 `sessions/` 会话文件。

## 如何报告安全漏洞

如果你发现路径穿越、任意文件读写、命令注入、敏感信息泄露或其他安全问题，**请不要直接在公开 Issue 中披露漏洞细节**。

请通过以下任一方式私下报告：

1. **GitHub Security Advisories（推荐）**：访问仓库的 [Security → Advisories → Report a vulnerability](https://github.com/TTAN-SANN/dsh-sos/security/advisories/new) 提交私密报告。
2. 如果私密报告入口暂未开启，可先开一个简短的 Issue（仅注明“发现安全问题，请求私下联系”，**切勿贴出利用细节或敏感路径**），维护者会在 **72 小时内** 响应并安排私密沟通渠道。

提交报告时请尽量包含：
- 影响版本（如 `v0.5.0`）与操作系统 / Node.js 版本
- 复现步骤或最小 PoC
- 潜在影响范围与（可选）修复建议

感谢你帮助提升 DSH SOS 的安全性！
