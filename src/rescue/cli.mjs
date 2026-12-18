import {
  detectEnvironment,
} from './env.mjs';
import { createSnapshot, listSnapshots } from './snapshot.mjs';
import { runDiagnostics } from './diagnostics.mjs';
import { executeRepair, rollbackSnapshot } from './repair.mjs';
import { runRescueAgent } from './agent.mjs';
import { startWebServer } from './web-ui.mjs';

function parseArgs(argv) {
  const opts = {
    mode: 'web',
    json: false,
    dryRun: false,
    noOpen: false,
    autoSafe: false,
    profile: undefined,
    dshHome: undefined,
    port: 0,
    symptom: '',
    snapshotId: undefined,
    fixAction: undefined,
    pluginName: undefined,
    apiKey: undefined,
    baseUrl: undefined,
    model: undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.mode = 'help';
    else if (a === '--web') opts.mode = 'web';
    else if (a === '--diagnose' || a === '--cli' || a === '--check') opts.mode = 'diagnose';
    else if (a === '--agent') opts.mode = 'agent';
    else if (a === '--snapshot') opts.mode = 'snapshot';
    else if (a === '--snapshots') opts.mode = 'snapshots';
    else if (a === '--rollback') {
      opts.mode = 'rollback';
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) opts.snapshotId = argv[++i];
    } else if (a === '--fix') {
      opts.mode = 'fix';
      opts.fixAction = argv[++i];
    } else if (a === '--auto-safe') {
      opts.mode = 'diagnose';
      opts.autoSafe = true;
    } else if (a === '--json') opts.json = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--no-open') opts.noOpen = true;
    else if (a === '--profile') opts.profile = argv[++i];
    else if (a === '--dsh-home') opts.dshHome = argv[++i];
    else if (a === '--port') opts.port = Number(argv[++i]) || 0;
    else if (a === '--symptom') opts.symptom = argv[++i] || '';
    else if (a === '--plugin') opts.pluginName = argv[++i];
    else if (a === '--api-key') opts.apiKey = argv[++i];
    else if (a === '--base-url') opts.baseUrl = argv[++i];
    else if (a === '--model') opts.model = argv[++i];
  }
  return opts;
}

function printHelp() {
  process.stdout.write([
    'DSH SOS — DSH 离线体检与一键急救工具',
    '',
    '用法:',
    '  node dsh-sos.mjs [选项]',
    '',
    '模式:',
    '  (默认 / --web)         启动本地可视化急救网页并自动打开浏览器',
    '  --diagnose             在终端运行本地规则体检并输出诊断报告',
    '  --auto-safe            运行体检并自动执行所有标记为安全的无损修复',
    '  --agent                先体检，再启动轻量 AI Agent 深度分析日志与配置',
    '  --snapshot             手动拍一份当前配置与工作区快照',
    '  --snapshots            列出所有可用快照',
    '  --rollback [id]        回滚到指定快照（省略 id 则回滚最近一次修复前快照）',
    '  --fix <action>         执行指定修复动作（配合 --plugin 等参数）',
    '',
    '通用选项:',
    '  --profile <name>       指定 DSH Profile（默认自动识别主力 desktop）',
    '  --dsh-home <path>      指定 DSH_HOME 目录',
    '  --dry-run              附加运行 dsh --dump-config 干跑校验',
    '  --json                 以 JSON 格式输出',
    '  --port <num>           指定 Web UI 监听端口（默认随机空闲端口）',
    '  --no-open              启动 Web UI 但不自动打开浏览器',
    '  --symptom <text>       为 AI 诊断补充故障现象描述',
    '  --model <name>         自定义 AI 模型名（默认 deepseek-chat）',
    '  --base-url <url>       自定义 OpenAI 兼容 API Base URL',
    '  --api-key <key>        手动指定 API Key',
    '',
  ].join('\n'));
}

function printReportCli(report) {
  const icon = report.healthStatus === 'healthy' ? '✅' : (report.healthStatus === 'warning' ? '⚠️' : '🚨');
  process.stdout.write(`\n${icon} DSH SOS 本地体检结果：${report.healthStatus.toUpperCase()}\n`);
  process.stdout.write(`   DSH_HOME : ${report.environment.dshHomeMasked}\n`);
  process.stdout.write(`   Profile  : ${report.environment.selectedProfile} (共 ${report.summary.totalBundles} 个插件，${report.summary.brokenBundles} 个损坏)\n`);
  process.stdout.write(`   会话数量 : ${report.summary.sessionCount} 个\n`);
  process.stdout.write(`   版本信息 : Desktop=${report.environment.versions.desktopRuntime || '?'} / dsh-base=${report.environment.versions.dshBase || '?'} / cordis=${report.environment.versions.cordis || '?'}\n\n`);

  for (const c of report.checks) {
    process.stdout.write(`   ${c.ok ? '[OK]' : '[!!]'} ${c.name}\n`);
  }

  if (report.issues.length === 0) {
    process.stdout.write('\n未发现明显配置/插件/数据损坏。\n');
    return;
  }

  process.stdout.write('\n--- 发现的问题 ---\n');
  for (const iss of report.issues) {
    process.stdout.write(`\n[${iss.severity.toUpperCase()}] ${iss.title}\n`);
    process.stdout.write(`  ${iss.summary}\n`);
    for (const ev of iss.evidence || []) {
      process.stdout.write(`    · ${ev}\n`);
    }
    for (const f of iss.fixes || []) {
      process.stdout.write(`    -> 可选修复 (${f.action}): ${f.label}\n`);
    }
  }
  process.stdout.write('\n');
}

export async function runCli(argv = []) {
  const opts = parseArgs(argv);

  if (opts.mode === 'help') {
    printHelp();
    return;
  }

  if (opts.mode === 'web') {
    await startWebServer({
      dshHome: opts.dshHome,
      profile: opts.profile,
      port: opts.port,
      noOpen: opts.noOpen,
    });
    return;
  }

  const env = detectEnvironment({ dshHome: opts.dshHome, profile: opts.profile });

  if (opts.mode === 'snapshot') {
    const res = createSnapshot(env.dshHome, {
      kind: 'manual',
      profile: env.selectedProfile,
      note: 'CLI manual snapshot',
      force: true,
    });
    if (opts.json) process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    else process.stdout.write(`✅ 快照已保存: ${res.snapshot.id}\n`);
    return;
  }

  if (opts.mode === 'snapshots') {
    const snaps = listSnapshots(env.dshHome);
    if (opts.json) {
      process.stdout.write(JSON.stringify(snaps, null, 2) + '\n');
    } else if (snaps.length === 0) {
      process.stdout.write('暂无快照。\n');
    } else {
      for (const s of snaps) {
        process.stdout.write(`${s.id}  [${s.kind}]  profile=${s.profile}  sessions=${s.sessionCount}  ${s.note || ''}\n`);
      }
    }
    return;
  }

  if (opts.mode === 'rollback') {
    const res = rollbackSnapshot(env.dshHome, opts.snapshotId);
    if (opts.json) process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    else process.stdout.write(`${res.ok ? '✅' : '❌'} ${res.message || res.error}\n`);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (opts.mode === 'fix') {
    const res = executeRepair(env.dshHome, opts.fixAction, {
      profile: env.selectedProfile,
      pluginName: opts.pluginName,
      snapshotId: opts.snapshotId,
    });
    if (opts.json) process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    else process.stdout.write(`${res.ok ? '✅' : '❌'} ${res.message || res.error}\n`);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (opts.mode === 'diagnose') {
    const report = runDiagnostics({
      dshHome: opts.dshHome,
      profile: opts.profile,
      dryRun: opts.dryRun,
    });
    const autoResults = [];
    if (opts.autoSafe) {
      for (const iss of report.issues) {
        if (iss.severity !== 'critical' && iss.severity !== 'warning') continue;
        const firstSafe = (iss.fixes || []).find((f) => f.safe);
        if (firstSafe) {
          autoResults.push(executeRepair(env.dshHome, firstSafe.action, firstSafe.params || {}));
        }
      }
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify(opts.autoSafe ? { report, autoResults } : report, null, 2) + '\n');
    } else {
      printReportCli(report);
      for (const r of autoResults) {
        process.stdout.write(`🛠️ 自动修复: ${r.ok ? '✅' : '❌'} ${r.message || r.error}\n`);
      }
    }
    return;
  }

  if (opts.mode === 'agent') {
    const report = runDiagnostics({ dshHome: opts.dshHome, profile: opts.profile, dryRun: opts.dryRun });
    if (!opts.json) {
      printReportCli(report);
      process.stdout.write('🤖 正在启动轻量急救 Agent 进行深度分析...\n');
    }
    const res = await runRescueAgent({
      dshHome: opts.dshHome,
      profile: opts.profile,
      report,
      symptom: opts.symptom,
      apiKey: opts.apiKey,
      baseUrl: opts.baseUrl,
      model: opts.model,
    });
    if (opts.json) {
      process.stdout.write(JSON.stringify({ report, agent: res }, null, 2) + '\n');
    } else if (!res.ok) {
      process.stdout.write(`❌ AI 诊断失败: ${res.error}\n`);
      process.exitCode = 1;
    } else {
      const a = res.analysis;
      process.stdout.write(`\n✨ AI 根因结论 (${a.confidence}, ${res.model}, ${res.totalTokens || 0} tokens)：\n   ${a.rootCause}\n\n`);
      process.stdout.write(`${a.explanation}\n`);
      if (a.recommendedActions?.length) {
        process.stdout.write('\n推荐安全修复动作：\n');
        for (const act of a.recommendedActions) {
          process.stdout.write(`  - [${act.action}] ${act.label} (${act.reason || ''})\n`);
        }
      }
      if (a.manualSteps?.length) {
        process.stdout.write('\n补充步骤：\n');
        for (const s of a.manualSteps) process.stdout.write(`  - ${s}\n`);
      }
      process.stdout.write('\n');
    }
  }
}
