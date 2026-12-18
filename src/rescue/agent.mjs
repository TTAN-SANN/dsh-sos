import fs from 'node:fs';
import path from 'node:path';
import {
  fileExists,
  isValidProfileName,
  isPathInsideDir,
  readTextSafe,
  detectEnvironment,
  detectLocalApiKey,
  maskSensitive,
  redactCrashLogContent,
} from './env.mjs';
import { runDiagnostics } from './diagnostics.mjs';

const ALLOWED_REPAIR_ACTIONS = new Set([
  'disable_plugin',
  'reenable_plugin',
  'clean_broken_bundles',
  'strip_bom',
  'restore_workspace_backup',
  'rebuild_workspace_index',
  'fix_web_provider_conflict',
  'reinstall_profile_deps',
  'rollback_snapshot',
  'write_safe_launch_script',
]);

const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_crash_log',
      description: '读取指定 DSH 桌面端崩溃日志的末尾脱敏内容（默认最新 100 行）。',
      parameters: {
        type: 'object',
        properties: {
          filename: { type: 'string', description: '日志文件名，例如 crash-2026-12-10T15-33-31-136Z-host.log；留空则读取最新一条' },
          tailLines: { type: 'number', description: '读取末尾行数，最大 150' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_profile_config',
      description: '读取指定 Profile 的 package.json、cordis.patch.yml 或 cordis.yml（已脱敏）。',
      parameters: {
        type: 'object',
        properties: {
          profile: { type: 'string', description: 'Profile 名称，如 desktop' },
          file: { type: 'string', enum: ['package.json', 'cordis.patch.yml', 'cordis.yml'] },
        },
        required: ['file'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_plugin_manifest',
      description: '读取某个已安装插件的 package.json 和 cordis.patch.yml 以检查版本兼容或冲突。',
      parameters: {
        type: 'object',
        properties: {
          profile: { type: 'string', description: 'Profile 名称，如 desktop' },
          pluginName: { type: 'string', description: '插件包名，如 dsh-whale-widget' },
        },
        required: ['pluginName'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_recent_operations',
      description: '读取 DSH 桌面端最近的插件安装/启用/移除操作流水 operations.jsonl。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '返回最近多少条记录，最大 40' },
        },
      },
    },
  },
];

function executeAgentTool(name, args, env) {
  const profile = args?.profile !== undefined && args?.profile !== null && String(args.profile) !== ''
    ? String(args.profile)
    : env.selectedProfile;
  if (name === 'read_crash_log') {
    const target = args?.filename
      ? env.crashLogs.find((l) => l.name === args.filename)
      : env.crashLogs[0];
    if (!target) return '未找到匹配的崩溃日志文件。';
    const res = readTextSafe(target.path, 64 * 1024);
    if (!res.ok) return `读取失败: ${res.error}`;
    const maxLines = Math.min(Math.max(Number(args?.tailLines) || 100, 10), 150);
    const lines = res.text.split(/\r?\n/).slice(-maxLines).join('\n');
    return `[${target.name}]\n${redactCrashLogContent(lines, env.dshHome).slice(0, 6000)}`;
  }

  if (name === 'read_profile_config') {
    if (!isValidProfileName(profile)) return '非法 Profile 名称。';
    const allowed = new Set(['package.json', 'cordis.patch.yml', 'cordis.yml']);
    if (!allowed.has(args?.file)) return '不允许读取该文件。';
    const fp = path.join(env.dshHome, 'profiles', profile, args.file);
    const res = readTextSafe(fp, 64 * 1024);
    if (!res.ok) return `无法读取 ${args.file}: ${res.error}`;
    return maskSensitive(res.text, env.dshHome).slice(0, 6000);
  }

  if (name === 'read_plugin_manifest') {
    if (!isValidProfileName(profile)) return '非法 Profile 名称。';
    const pkgName = String(args?.pluginName || '').trim();
    if (!pkgName || pkgName.includes('..')) return '非法插件名。';
    const profileNmRoot = path.join(env.dshHome, 'profiles', profile, 'node_modules');
    const p1 = path.join(profileNmRoot, ...pkgName.split('/'));
    const p2 = path.join(env.sharedNodeModules, ...pkgName.split('/'));
    const dir = (isPathInsideDir(profileNmRoot, p1, { followSymlinks: false }) && fileExists(p1))
      ? p1
      : ((isPathInsideDir(env.sharedNodeModules, p2, { followSymlinks: false }) && fileExists(p2)) ? p2 : null);
    if (!dir) return `未在 node_modules 中找到插件 ${pkgName}。`;
    const pkg = readTextSafe(path.join(dir, 'package.json'), 32 * 1024);
    const patch = readTextSafe(path.join(dir, 'cordis.patch.yml'), 16 * 1024);
    return [
      `=== ${pkgName}/package.json ===`,
      pkg.ok ? maskSensitive(pkg.text, env.dshHome).slice(0, 3500) : `(缺失: ${pkg.error})`,
      patch.ok ? `\n=== ${pkgName}/cordis.patch.yml ===\n${maskSensitive(patch.text, env.dshHome).slice(0, 1500)}` : '',
    ].join('\n');
  }

  if (name === 'read_recent_operations') {
    if (!env.opsLogExists) return '未找到 operations.jsonl。';
    const res = readTextSafe(env.opsLogPath, 128 * 1024);
    if (!res.ok) return `读取失败: ${res.error}`;
    const limit = Math.min(Math.max(Number(args?.limit) || 25, 5), 40);
    const lines = res.text.split(/\r?\n/).filter(Boolean).slice(-limit).join('\n');
    return maskSensitive(lines, env.dshHome).slice(0, 5000);
  }

  return `未知工具: ${name}`;
}

function buildSystemPrompt() {
  return [
    '你是 DSH SOS（DeepSeek Harness 轻量急救分析专家）。',
    '你的任务是根据脱敏后的本地体检报告、崩溃日志、插件配置与变更记录，快速准确判断 DSH 报错打不开、插件冲突、官方更新缺文件或历史内容消失的真正原因，并给出通俗易懂的中文解释和最安全的修复建议。',
    '规则：',
    '1. 尽量少调用工具（最多 3-4 次），精准读取关键日志或配置即可，保持极低占用。',
    '2. 你只能推荐以下白名单内的安全修复动作（action 字段必须完全匹配）：',
    '   - disable_plugin: params { profile, pluginName } （安全隔离单个疑似崩溃/不适配的非核心插件）',
    '   - clean_broken_bundles: params { profile, bundles: [name...] } （清理悬空/未安装的损坏插件引用）',
    '   - strip_bom: params { filePath } （移除配置文件 UTF-8 BOM）',
    '   - restore_workspace_backup: params { backupPath } （从备份恢复 workspace.json）',
    '   - rebuild_workspace_index: params {} （扫描磁盘 sessions 目录重建工作区索引）',
    '   - fix_web_provider_conflict: params { profile, searchProvider, fetchProvider } （解决 WEB_PROVIDER_AMBIGUOUS）',
    '   - reinstall_profile_deps: params { profile } （在 profile 目录重新执行 pnpm install）',
    '   - rollback_snapshot: params { snapshotId } （回滚到指定正常快照）',
    '   - write_safe_launch_script: params { targetDshHome, profile } （生成锁定正确 DSH_HOME 的启动脚本）',
    '3. 严禁建议删除用户 sessions/ 数据或删除官方 @deepseek-ai/* 核心包。',
    '4. 最终回复请输出严格的 JSON（不要包裹多余废话，可以用 ```json 代码块），结构如下：',
    '{',
    '  "rootCause": "一句话根因总结",',
    '  "confidence": "high|medium|low",',
    '  "explanation": "面向普通用户的清晰中文说明（解释为什么发生、数据安不安全）",',
    '  "suspectPlugins": ["可选，疑似冲突或不适配的插件名"],',
    '  "recommendedActions": [',
    '    { "action": "白名单动作名", "label": "按钮显示文案", "params": {}, "reason": "为什么建议执行" }',
    '  ],',
    '  "manualSteps": ["若需要用户手动操作的补充步骤，如重启 DSH Desktop"]',
    '}',
  ].join('\n');
}

function extractStructuredResult(content) {
  const raw = String(content || '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object') {
      const actions = Array.isArray(parsed.recommendedActions)
        ? parsed.recommendedActions.filter((a) => a && ALLOWED_REPAIR_ACTIONS.has(a.action))
        : [];
      return {
        rootCause: String(parsed.rootCause || '已完成 AI 分析'),
        confidence: ['high', 'medium', 'low'].includes(parsed.confidence) ? parsed.confidence : 'medium',
        explanation: String(parsed.explanation || raw),
        suspectPlugins: Array.isArray(parsed.suspectPlugins) ? parsed.suspectPlugins.map(String) : [],
        recommendedActions: actions,
        manualSteps: Array.isArray(parsed.manualSteps) ? parsed.manualSteps.map(String) : [],
      };
    }
  } catch { /* fallback below */ }
  return {
    rootCause: 'AI 诊断完成',
    confidence: 'medium',
    explanation: raw || '模型未返回详细文本。',
    suspectPlugins: [],
    recommendedActions: [],
    manualSteps: [],
  };
}

export async function runRescueAgent(options = {}) {
  const env = detectEnvironment(options);
  const detected = detectLocalApiKey(env.dshHome);

  const apiKey = (options.apiKey && String(options.apiKey).trim()) || detected.apiKey;
  const baseUrl = ((options.baseUrl && String(options.baseUrl).trim()) || detected.baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const model = (options.model && String(options.model).trim()) || detected.model || 'deepseek-chat';

  if (!apiKey) {
    return {
      ok: false,
      error: '未检测到可用的 API Key。请设置环境变量 DEEPSEEK_API_KEY / DSH_SOS_API_KEY，或在页面中填入兼容 OpenAI 格式的 API Key。',
      credentialSource: null,
    };
  }

  const report = options.report || runDiagnostics(options);
  const compactReport = {
    healthStatus: report.healthStatus,
    summary: report.summary,
    environment: {
      platform: report.environment.platform,
      nodeVersion: report.environment.nodeVersion,
      selectedProfile: report.environment.selectedProfile,
      profiles: report.environment.profiles,
      versions: report.environment.versions,
      recentCrashLogs: report.environment.recentCrashLogs,
      dshHomeCount: report.environment.allDshHomes.length,
    },
    issues: report.issues.map((i) => ({
      id: i.id,
      severity: i.severity,
      title: i.title,
      summary: maskSensitive(i.summary, env.dshHome),
      evidence: (i.evidence || []).slice(0, 6).map((e) => maskSensitive(e, env.dshHome)),
    })),
    snapshotDiff: report.snapshotDiff?.hasBaseline
      ? {
          baselineId: report.snapshotDiff.baseline.id,
          sessionDelta: report.snapshotDiff.sessionDelta,
          changes: report.snapshotDiff.changes,
        }
      : { hasBaseline: false },
  };

  const userSymptom = options.symptom ? `\n用户补充的现象描述：${String(options.symptom).trim()}\n` : '';
  const messages = [
    { role: 'system', content: buildSystemPrompt() },
    {
      role: 'user',
      content: `请基于以下脱敏后的本地诊断摘要进行分析，如有需要请调用工具读取具体崩溃日志或配置后再给出结论。${userSymptom}\n\`\`\`json\n${JSON.stringify(compactReport, null, 2)}\n\`\`\``,
    },
  ];

  const trace = [];
  const maxTurns = 5;
  let totalTokens = 0;

  for (let turn = 1; turn <= maxTurns; turn++) {
    const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    const body = {
      model,
      messages,
      tools: AGENT_TOOLS,
      tool_choice: turn === maxTurns ? 'none' : 'auto',
      temperature: 0.2,
      max_tokens: 1400,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    let json;
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await resp.text();
      if (!resp.ok) {
        return {
          ok: false,
          error: `模型接口请求失败 (HTTP ${resp.status}): ${maskSensitive(text.slice(0, 300), env.dshHome)}`,
          trace,
          model,
          credentialSource: options.apiKey ? 'manual' : detected.source,
        };
      }
      json = JSON.parse(text);
    } catch (err) {
      return {
        ok: false,
        error: `网络或请求超时: ${err?.message || String(err)}`,
        trace,
        model,
        credentialSource: options.apiKey ? 'manual' : detected.source,
      };
    } finally {
      clearTimeout(timer);
    }

    if (json?.usage?.total_tokens) totalTokens += json.usage.total_tokens;
    const msg = json?.choices?.[0]?.message;
    if (!msg) {
      return { ok: false, error: '模型返回为空', trace, model };
    }

    messages.push(msg);

    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      for (const tc of msg.tool_calls) {
        const fnName = tc.function?.name;
        let parsedArgs = {};
        try {
          parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch { /* ignore */ }
        trace.push({ turn, tool: fnName, args: parsedArgs });
        const toolResult = executeAgentTool(fnName, parsedArgs, env);
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: toolResult,
        });
      }
      continue;
    }

    const analysis = extractStructuredResult(msg.content);
    return {
      ok: true,
      model,
      credentialSource: options.apiKey ? 'manual' : detected.source,
      turns: turn,
      totalTokens,
      trace,
      analysis,
    };
  }

  return {
    ok: false,
    error: '轻量 Agent 达到最大轮数仍未收敛',
    trace,
    model,
  };
}
