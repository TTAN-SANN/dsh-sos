import fs from 'node:fs';
import path from 'node:path';
import {
  fileExists,
  lstatSafe,
  statSafe,
  readTextSafe,
  readJsonSafe,
  detectEnvironment,
  countSessionsInDir,
  inspectCordisPatchYaml,
  satisfiesRange,
  maskSensitive,
  runCommandSafe,
  appendSosLog,
} from './env.mjs';
import { diffWithLatestSnapshot } from './snapshot.mjs';

function makeIssue({
  id,
  category,
  severity, // 'critical' | 'warning' | 'info'
  title,
  summary,
  evidence = [],
  fixes = [],
}) {
  return { id, category, severity, title, summary, evidence, fixes };
}

function readRecentOperations(opsLogPath, limit = 30) {
  const res = readTextSafe(opsLogPath, 512 * 1024);
  if (!res.ok) return [];
  const lines = res.text.split(/\r?\n/).filter((l) => l.trim());
  const records = [];
  for (const line of lines.slice(-limit)) {
    try {
      const obj = JSON.parse(line);
      if (obj?.operation) records.push(obj.operation);
    } catch { /* ignore */ }
  }
  return records;
}

function resolveBundleDir(profileDir, sharedNodeModules, desktopNodeModules, pkgName) {
  const candidates = [
    { location: 'profile', dir: path.join(profileDir, 'node_modules', ...pkgName.split('/')) },
    { location: 'shared', dir: path.join(sharedNodeModules, ...pkgName.split('/')) },
  ];
  if (desktopNodeModules) {
    candidates.push({ location: 'desktop-app', dir: path.join(desktopNodeModules, ...pkgName.split('/')) });
  }
  for (const c of candidates) {
    const ls = lstatSafe(c.dir);
    if (!ls) continue;
    const targetStat = statSafe(c.dir);
    return {
      location: c.location,
      dir: c.dir,
      exists: Boolean(targetStat && targetStat.isDirectory()),
      isLink: ls.isSymbolicLink(),
      brokenLink: ls.isSymbolicLink() && !targetStat,
      linkTarget: ls.isSymbolicLink() ? safeReadlink(c.dir) : null,
    };
  }
  return { location: null, dir: candidates[0].dir, exists: false, isLink: false, brokenLink: false, linkTarget: null };
}

function safeReadlink(p) {
  try {
    return fs.readlinkSync(p);
  } catch {
    return null;
  }
}

/**
 * Runs the full deterministic local health check across all DSH failure modes:
 * 1. DSH_HOME drift / missing data ("内容全部消失")
 * 2. Storage & workspace.json integrity (BOM / corrupt JSON / orphaned sessions / backups)
 * 3. Crash logs & recent plugin operations correlation
 * 4. Profile config syntax & bundle integrity (dangling link:, broken junctions, missing entry/patch)
 * 5. Plugin version compatibility & provider conflicts
 * 6. Official update runtime integrity
 * 7. Snapshot diff & optional dry-run boot check
 */
export function runDiagnostics(options = {}) {
  const startedAt = new Date().toISOString();
  const env = detectEnvironment(options);
  const profileName = env.selectedProfile;
  const profileDir = path.join(env.dshHome, 'profiles', profileName);
  const pkgPath = path.join(profileDir, 'package.json');
  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  const wsPath = path.join(env.dshHome, 'storages', 'workspace.json');
  const projCachePath = path.join(env.dshHome, 'storages', 'session_projcache.json');

  const issues = [];
  const checks = [];
  const brokenBundles = [];
  const crashSuspects = new Set();

  // ========== 1. DSH_HOME & Multi-Home Drift Check ("内容全部消失") ==========
  const activeSessions = countSessionsInDir(env.dshHome);
  const richerHomes = env.allDshHomes.filter(
    (h) => !h.isActive && h.sessionCount > Math.max(activeSessions.count, 0),
  );
  if (richerHomes.length > 0) {
    richerHomes.sort((a, b) => b.sessionCount - a.sessionCount);
    const best = richerHomes[0];
    issues.push(makeIssue({
      id: 'dsh-home-drift',
      category: 'data',
      severity: 'critical',
      title: '检测到 DSH 数据目录漂移（可能导致「内容全部消失」）',
      summary: `当前生效的 DSH_HOME (${maskSensitive(env.dshHome, env.dshHome)}) 只有 ${activeSessions.count} 个会话，但本机另一个目录 (${maskSensitive(best.path, env.dshHome)}) 中存有 ${best.sessionCount} 个历史会话！`,
      evidence: [
        `环境变量 DSH_HOME = ${env.envDshHome ? maskSensitive(env.envDshHome, env.dshHome) : '(未设置)'}`,
        `当前目录会话数: ${activeSessions.count}`,
        `另一候选目录: ${best.path}（会话数 ${best.sessionCount}，Profile: ${best.profiles.join(', ') || '无'}）`,
        env.cliShim?.hasCustomShim ? `注意：dsh CLI 启动脚本 (${env.cliShim.path}) 包含自定义 DSH_HOME shim 逻辑` : null,
      ].filter(Boolean),
      fixes: [
        {
          action: 'write_safe_launch_script',
          label: `生成指向正确数据目录 (${path.basename(path.dirname(best.path))}/${path.basename(best.path)}) 的安全启动脚本`,
          params: { targetDshHome: best.path, profile: best.profiles[0] || 'desktop' },
          safe: true,
        },
      ],
    }));
  } else if (!env.dshHomeExists) {
    issues.push(makeIssue({
      id: 'dsh-home-missing',
      category: 'data',
      severity: 'critical',
      title: 'DSH 主目录不存在',
      summary: `未找到 DSH 主目录 ${env.dshHome}，请确认 DSH 是否已初始化或环境变量 DSH_HOME 是否填错。`,
      evidence: [`DSH_HOME = ${env.envDshHome || '(默认 ~/.dsh)'}`],
      fixes: [],
    }));
  }
  checks.push({ name: 'DSH_HOME 与多数据目录检测', ok: richerHomes.length === 0 && env.dshHomeExists });

  // ========== 2. Storage & Workspace.json Integrity ("内容全部消失") ==========
  let wsOk = true;
  const backupDir = path.join(env.dshHome, 'storages', '_backup');
  const wsBackups = [];
  if (fileExists(backupDir)) {
    try {
      for (const f of fs.readdirSync(backupDir)) {
        if (f.startsWith('workspace.json')) {
          const full = path.join(backupDir, f);
          const st = statSafe(full);
          if (st && st.size > 20) wsBackups.push({ name: f, path: full, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
      wsBackups.sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch { /* ignore */ }
  }

  if (fileExists(wsPath)) {
    const wsRes = readJsonSafe(wsPath);
    if (!wsRes.ok) {
      wsOk = false;
      const fixes = [];
      if (wsRes.bom) {
        fixes.push({
          action: 'strip_bom',
          label: '移除 workspace.json 里的 UTF-8 BOM 头',
          params: { filePath: wsPath },
          safe: true,
        });
      }
      if (wsBackups.length > 0) {
        fixes.push({
          action: 'restore_workspace_backup',
          label: `从最近备份恢复 workspace.json (${wsBackups[0].name})`,
          params: { backupPath: wsBackups[0].path },
          safe: true,
        });
      }
      fixes.push({
        action: 'rebuild_workspace_index',
        label: '扫描本地 sessions 目录重建 workspace.json 索引',
        params: {},
        safe: true,
      });
      issues.push(makeIssue({
        id: 'workspace-json-corrupt',
        category: 'data',
        severity: 'critical',
        title: 'workspace.json 损坏，导致侧边栏工作区与会话无法显示',
        summary: `解析 storages/workspace.json 失败：${wsRes.parseError || wsRes.error}${wsRes.bom ? '（检测到 UTF-8 BOM 头！）' : ''}`,
        evidence: [
          `文件大小: ${wsRes.size ?? 0} bytes`,
          wsRes.bom ? '存在 UTF-8 BOM (EF BB BF)' : '无 BOM',
          `可用备份数: ${wsBackups.length}`,
        ],
        fixes,
      }));
    } else {
      if (wsRes.bom) {
        issues.push(makeIssue({
          id: 'workspace-json-bom',
          category: 'data',
          severity: 'warning',
          title: 'workspace.json 包含 UTF-8 BOM 字节头',
          summary: '部分工具在 Windows 下写入带 BOM 的 JSON，可能导致部分 DSH 模块或脚本解析失败。',
          evidence: [`文件路径: ${maskSensitive(wsPath, env.dshHome)}`],
          fixes: [{
            action: 'strip_bom',
            label: '移除 workspace.json 的 UTF-8 BOM',
            params: { filePath: wsPath },
            safe: true,
          }],
        }));
      }
      // Check if workspace.json is empty / missing sessions while disk has sessions!
      const wsIds = wsRes.data?.global?.workspaceIds || [];
      let indexedSessionCount = 0;
      const missingWsPaths = [];
      for (const wid of wsIds) {
        const w = wsRes.data?.tables?.workspaces?.[wid];
        if (!w) continue;
        indexedSessionCount += Array.isArray(w.sessionIds) ? w.sessionIds.length : 0;
        if (w.path && !fileExists(w.path)) {
          missingWsPaths.push(w.path);
        }
      }
      if (activeSessions.count > 0 && (wsIds.length === 0 || indexedSessionCount === 0)) {
        wsOk = false;
        const fixes = [];
        if (wsBackups.length > 0) {
          fixes.push({
            action: 'restore_workspace_backup',
            label: `从备份恢复工作区与会话列表 (${wsBackups[0].name})`,
            params: { backupPath: wsBackups[0].path },
            safe: true,
          });
        }
        fixes.push({
          action: 'rebuild_workspace_index',
          label: `从磁盘找回全部 ${activeSessions.count} 个本地会话并写回工作区`,
          params: {},
          safe: true,
        });
        issues.push(makeIssue({
          id: 'workspace-sessions-unindexed',
          category: 'data',
          severity: 'critical',
          title: '本地历史会话仍在磁盘上，但未挂载到当前工作区列表',
          summary: `磁盘 sessions/ 目录中共有 ${activeSessions.count} 个会话文件，但 workspace.json 中当前索引为 ${indexedSessionCount} 个（这就是打开后看起来「内容全部消失」的常见原因）。`,
          evidence: [
            `磁盘会话数: ${activeSessions.count}`,
            `workspace.json 工作区数: ${wsIds.length}，索引会话数: ${indexedSessionCount}`,
          ],
          fixes,
        }));
      }
      if (missingWsPaths.length > 0) {
        issues.push(makeIssue({
          id: 'workspace-paths-missing',
          category: 'data',
          severity: 'info',
          title: '部分工作区目录在磁盘上已不存在',
          summary: `以下工作区路径已移动或删除：${missingWsPaths.map((p) => maskSensitive(p, env.dshHome)).join(', ')}`,
          evidence: missingWsPaths.map((p) => maskSensitive(p, env.dshHome)),
          fixes: [],
        }));
      }
    }
  } else if (activeSessions.count > 0) {
    wsOk = false;
    issues.push(makeIssue({
      id: 'workspace-json-missing',
      category: 'data',
      severity: 'critical',
      title: 'storages/workspace.json 丢失，但本地会话数据完好',
      summary: `sessions/ 目录有 ${activeSessions.count} 个会话，但 workspace.json 不存在，导致界面看不到历史记录。`,
      evidence: [`磁盘会话数: ${activeSessions.count}`, `可用备份数: ${wsBackups.length}`],
      fixes: [
        ...(wsBackups.length > 0 ? [{
          action: 'restore_workspace_backup',
          label: `从备份恢复 workspace.json (${wsBackups[0].name})`,
          params: { backupPath: wsBackups[0].path },
          safe: true,
        }] : []),
        {
          action: 'rebuild_workspace_index',
          label: '扫描本地 sessions 目录重建 workspace.json',
          params: {},
          safe: true,
        },
      ],
    }));
  }

  // Also check session_projcache.json for BOM or corruption
  if (fileExists(projCachePath)) {
    const pc = readJsonSafe(projCachePath);
    if (!pc.ok) {
      issues.push(makeIssue({
        id: 'projcache-corrupt',
        category: 'data',
        severity: 'warning',
        title: '会话投影缓存 session_projcache.json 损坏',
        summary: `解析失败：${pc.parseError || pc.error}。可能会导致会话标题或列表加载异常。`,
        evidence: [`文件: ${maskSensitive(projCachePath, env.dshHome)}`],
        fixes: pc.bom ? [{
          action: 'strip_bom',
          label: '移除 session_projcache.json 的 UTF-8 BOM',
          params: { filePath: projCachePath },
          safe: true,
        }] : [],
      }));
    }
  }
  checks.push({ name: '工作区与历史会话存储完整性', ok: wsOk });

  // ========== 3. Profile Config Syntax & Bundle Integrity ==========
  let pkgValid = true;
  let bundlesOk = true;
  const pkgRes = readJsonSafe(pkgPath);
  const installedBundleMeta = [];

  if (!fileExists(pkgPath)) {
    pkgValid = false;
    issues.push(makeIssue({
      id: 'profile-pkg-missing',
      category: 'config',
      severity: 'critical',
      title: `Profile "${profileName}" 缺少 package.json`,
      summary: `未找到 ${maskSensitive(pkgPath, env.dshHome)}，DSH 无法加载该 profile。`,
      evidence: [],
      fixes: [],
    }));
  } else if (!pkgRes.ok) {
    pkgValid = false;
    issues.push(makeIssue({
      id: 'profile-pkg-corrupt',
      category: 'config',
      severity: 'critical',
      title: `Profile "${profileName}" 的 package.json 语法损坏`,
      summary: `JSON 解析失败：${pkgRes.parseError || pkgRes.error}`,
      evidence: [pkgRes.bom ? '存在 UTF-8 BOM' : 'JSON 语法错误'],
      fixes: pkgRes.bom ? [{
        action: 'strip_bom',
        label: '移除 package.json 的 UTF-8 BOM',
        params: { filePath: pkgPath },
        safe: true,
      }] : [],
    }));
  } else {
    if (pkgRes.bom) {
      issues.push(makeIssue({
        id: 'profile-pkg-bom',
        category: 'config',
        severity: 'warning',
        title: `Profile "${profileName}" 的 package.json 含 UTF-8 BOM`,
        summary: '建议移除 BOM 以防 pnpm / Cordis 解析异常。',
        evidence: [maskSensitive(pkgPath, env.dshHome)],
        fixes: [{ action: 'strip_bom', label: '移除 package.json BOM', params: { filePath: pkgPath }, safe: true }],
      }));
    }

    const bundles = Array.isArray(pkgRes.data?.dsh?.profile?.bundles) ? pkgRes.data.dsh.profile.bundles : [];
    const deps = pkgRes.data?.dependencies || {};
    const desktopNodeModules = env.desktopApp?.nodeModulesDir || null;
    const isDesktopManaged = Boolean(
      env.desktopApp
      || env.bundled?.runtimeInfo?.desktopVersion
      || env.bundled?.runtimeExists,
    );

    // Verify every bundle in dsh.profile.bundles
    for (const bName of bundles) {
      if (typeof bName !== 'string' || !bName.trim()) continue;
      const isCore = bName.startsWith('@deepseek-ai/');
      const resolved = resolveBundleDir(profileDir, env.sharedNodeModules, desktopNodeModules, bName);
      const depSpec = deps[bName] || null;

      if (!resolved.exists) {
        // In DSH Desktop (0.2.x / 0.3.x+), official @deepseek-ai/* core bundles live inside
        // the Desktop app (app.asar or resources/app) rather than profiles/desktop/node_modules.
        const isExplicitBrokenLocalDep = typeof depSpec === 'string' && (depSpec.startsWith('link:') || depSpec.startsWith('file:'));
        if (isCore && isDesktopManaged && !isExplicitBrokenLocalDep) {
          installedBundleMeta.push({
            name: bName,
            isCore: true,
            version: env.versions.desktopApp || env.versions.desktopRuntime || 'bundled',
            dir: env.desktopApp?.appDir || env.bundled?.runtimeDir || null,
            peerDependencies: {},
            clientInject: [],
            patchPath: null,
            depSpec: env.desktopApp?.mode === 'asar' ? 'bundled:app.asar' : 'bundled:desktop-runtime',
          });
          continue;
        }
        bundlesOk = false;
        brokenBundles.push({ name: bName, reason: resolved.brokenLink ? 'broken-link' : 'not-installed', depSpec, linkTarget: resolved.linkTarget });
        continue;
      }

      const bPkgPath = path.join(resolved.dir, 'package.json');
      const bPkg = readJsonSafe(bPkgPath);
      if (!bPkg.ok) {
        bundlesOk = false;
        brokenBundles.push({ name: bName, reason: 'missing-or-invalid-package-json', depSpec, dir: resolved.dir });
        continue;
      }

      // Check declared main entry
      const mainRel = bPkg.data?.main || 'index.js';
      const mainPath = path.join(resolved.dir, mainRel);
      const mainMissing = bPkg.data?.main && !fileExists(mainPath);

      // Check declared dsh.bundle.patch
      const patchRel = bPkg.data?.dsh?.bundle?.patch;
      const bPatchPath = patchRel ? path.join(resolved.dir, patchRel) : null;
      const bPatchMissing = Boolean(bPatchPath && !fileExists(bPatchPath));

      if (mainMissing || bPatchMissing) {
        bundlesOk = false;
        brokenBundles.push({
          name: bName,
          reason: mainMissing ? `missing-main (${mainRel})` : `missing-patch (${patchRel})`,
          depSpec,
          dir: resolved.dir,
        });
        continue;
      }

      // Check local link:/file: target validity
      if (typeof depSpec === 'string' && (depSpec.startsWith('link:') || depSpec.startsWith('file:'))) {
        const rawTarget = depSpec.slice(5);
        const absTarget = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(profileDir, rawTarget);
        if (!fileExists(absTarget)) {
          bundlesOk = false;
          brokenBundles.push({ name: bName, reason: `dangling-${depSpec.slice(0, 4)}-target`, depSpec });
          continue;
        }
      }

      installedBundleMeta.push({
        name: bName,
        isCore,
        version: bPkg.data?.version || null,
        dir: resolved.dir,
        peerDependencies: bPkg.data?.peerDependencies || {},
        peerDependenciesMeta: bPkg.data?.peerDependenciesMeta || {},
        clientInject: bPkg.data?.dsh?.client?.inject || [],
        patchPath: bPatchPath,
        depSpec,
      });
    }

    if (brokenBundles.length > 0) {
      const nonCoreBroken = brokenBundles.filter((b) => !b.name.startsWith('@deepseek-ai/'));
      const coreBroken = brokenBundles.filter((b) => b.name.startsWith('@deepseek-ai/'));
      if (nonCoreBroken.length > 0) {
        issues.push(makeIssue({
          id: 'broken-plugin-bundles',
          category: 'plugin',
          severity: 'critical',
          title: `发现 ${nonCoreBroken.length} 个损坏或悬空的插件引用（会直接导致 DSH 无法启动）`,
          summary: `以下插件在 dsh.profile.bundles 中启用，但实际包缺失、软链失效或入口文件不存在：${nonCoreBroken.map((b) => b.name).join('、')}`,
          evidence: nonCoreBroken.map((b) => `${b.name} -> ${b.reason}${b.depSpec ? ` (${maskSensitive(b.depSpec, env.dshHome)})` : ''}`),
          fixes: [
            {
              action: 'clean_broken_bundles',
              label: `一键安全清理这 ${nonCoreBroken.length} 个损坏插件引用（自动备份，不删源码）`,
              params: { profile: profileName, bundles: nonCoreBroken.map((b) => b.name) },
              safe: true,
            },
            {
              action: 'reinstall_profile_deps',
              label: '尝试运行 pnpm install 重新拉取依赖（适合官方更新缺文件场景）',
              params: { profile: profileName },
              safe: true,
            },
          ],
        }));
      }
      if (coreBroken.length > 0) {
        const allBrokenLinks = coreBroken.every((b) => b.reason === 'broken-link');
        const hasDesktop = Boolean(env.desktopApp || env.bundled?.runtimeExists);
        if (allBrokenLinks) {
          issues.push(makeIssue({
            id: 'version-skew-core-links',
            category: 'update',
            severity: 'warning',
            title: `【版本错位/升级残留】检测到 ${coreBroken.length} 条失效的官方核心包软链 (${coreBroken.map((b) => b.name).join('、')})`,
            summary: hasDesktop
              ? '问题类型：DSH 版本升级或安装目录迁移后遗留的旧软链（非数据损坏）。影响大小：【较小】当前桌面端通常会直接加载新版内置核心，一般不影响正常启动；清理失效软链即可消除提示。'
              : '问题类型：旧版 DSH 核心软链指向的原安装目录已移动或删除（版本路径错位）。影响大小：【视启动情况而定】若当前 DSH 仍可正常打开则影响较小（仅历史残留）；若打不开则影响较大，建议直接覆盖安装最新版官方 DSH Desktop。',
            evidence: coreBroken.map((b) =>
              `${b.name} -> 失效软链 (原指向: ${b.linkTarget ? maskSensitive(b.linkTarget, env.dshHome) : '已不存在'})`,
            ),
            fixes: [
              {
                action: 'clean_broken_core_links',
                label: '仅清理这几条失效软链（保留配置声明，不删任何数据）',
                params: { profile: profileName, bundles: coreBroken.map((b) => b.name) },
                safe: true,
              },
            ],
          }));
        } else {
          issues.push(makeIssue({
            id: 'broken-core-bundles',
            category: 'update',
            severity: 'critical',
            title: `【版本文件缺失】核心官方包缺失 (${coreBroken.map((b) => b.name).join('、')})`,
            summary: '问题类型：官方版本更新中断或未完整拉取核心文件。影响大小：【较大】可能导致 DSH 无法启动，建议先尝试补装依赖或覆盖安装最新版官方安装包。',
            evidence: coreBroken.map((b) =>
              `${b.name} -> ${b.reason}${b.linkTarget ? ` (指向: ${maskSensitive(b.linkTarget, env.dshHome)})` : ''}`,
            ),
            fixes: [{
              action: 'reinstall_profile_deps',
              label: '使用内置 pnpm 重新安装该 Profile 依赖',
              params: { profile: profileName },
              safe: true,
            }],
          }));
        }
      }
    }
  }
  checks.push({ name: 'Profile 配置与插件包完整性', ok: pkgValid && bundlesOk });

  // ========== 4. cordis.patch.yml Syntax & Duplicate IDs ==========
  let patchOk = true;
  let patchText = '';
  if (fileExists(patchPath)) {
    const pRes = readTextSafe(patchPath);
    if (pRes.ok) {
      patchText = pRes.text;
      if (pRes.bom) {
        issues.push(makeIssue({
          id: 'cordis-patch-bom',
          category: 'config',
          severity: 'warning',
          title: 'cordis.patch.yml 包含 UTF-8 BOM',
          summary: 'YAML 文件带 BOM 可能导致部分解析器在第一行报错。',
          evidence: [maskSensitive(patchPath, env.dshHome)],
          fixes: [{ action: 'strip_bom', label: '移除 cordis.patch.yml BOM', params: { filePath: patchPath }, safe: true }],
        }));
      }
      const yamlCheck = inspectCordisPatchYaml(pRes.text);
      if (!yamlCheck.valid) {
        patchOk = false;
        issues.push(makeIssue({
          id: 'cordis-patch-syntax',
          category: 'config',
          severity: 'critical',
          title: 'cordis.patch.yml 存在 YAML 格式错误',
          summary: `检测到 ${yamlCheck.issues.length} 处可能的语法问题，会导致 DSH 启动配置解析失败。`,
          evidence: yamlCheck.issues.map((x) => `第 ${x.line} 行: ${x.message}`),
          fixes: [],
        }));
      } else if (yamlCheck.issues.length > 0) {
        issues.push(makeIssue({
          id: 'cordis-patch-warnings',
          category: 'config',
          severity: 'warning',
          title: 'cordis.patch.yml 存在重复配置项警告',
          summary: '重复的顶层 patch id 可能导致后面的配置静默覆盖前面的配置。',
          evidence: yamlCheck.issues.map((x) => `第 ${x.line} 行: ${x.message}`),
          fixes: [],
        }));
      }

      // Cross-check cordis.patch.yml entries against enabled bundles / dependencies / quarantine
      if (pkgRes.ok && pkgRes.data && yamlCheck.entries.length > 0) {
        const enabledSet = new Set(
          Array.isArray(pkgRes.data?.dsh?.profile?.bundles) ? pkgRes.data.dsh.profile.bundles : [],
        );
        const depsSet = new Set(Object.keys(pkgRes.data?.dependencies || {}));
        const qRes = readJsonSafe(path.join(env.dshHome, 'dsh-sos', 'quarantine.json'));
        const quarantinedSet = new Set(Object.keys(qRes.ok && qRes.data?.items ? qRes.data.items : {}));

        const deadEntries = [];
        const disabledEntries = [];

        for (const entry of yamlCheck.entries) {
          if (!entry.pkgName) continue;
          if (entry.pkgName.startsWith('@deepseek-ai/')) continue; // official core modules
          if (enabledSet.has(entry.pkgName)) continue;

          if (quarantinedSet.has(entry.pkgName) || depsSet.has(entry.pkgName)) {
            disabledEntries.push(entry);
          } else {
            deadEntries.push(entry);
          }
        }

        if (deadEntries.length > 0) {
          patchOk = false;
          issues.push(makeIssue({
            id: 'cordis-patch-dead-entries',
            category: 'config',
            severity: 'warning',
            title: `cordis.patch.yml 存在 ${deadEntries.length} 条已卸载插件的残留死配置`,
            summary: '这些配置块指向的插件已不在当前 Profile 的依赖和启用列表中。残留死配置可能在启动或插件重载时触发未知配置校验报错，甚至引起静默白屏。',
            evidence: deadEntries.map((e) =>
              `第 ${e.line}-${e.endLine} 行: id="${e.id}" -> 指向未安装插件 "${e.pkgName}"${e.isInsertItem ? ' (insert 项)' : ''}`,
            ),
            fixes: [{
              action: 'clean_dead_patch_entries',
              label: `一键安全清理这 ${deadEntries.length} 条残留死配置（保留注释与其他配置）`,
              params: {
                profile: profileName,
                entries: deadEntries.map((e) => ({ id: e.id, line: e.line, pkgName: e.pkgName })),
              },
              safe: true,
            }],
          }));
        }

        if (disabledEntries.length > 0) {
          issues.push(makeIssue({
            id: 'cordis-patch-disabled-entries',
            category: 'config',
            severity: 'info',
            title: `cordis.patch.yml 中保留了 ${disabledEntries.length} 条已隔离/未启用插件的配置`,
            summary: '对应插件当前处于隔离或未启用状态，已为你保留其配置以便后续恢复启用；如确认不再使用，卸载插件后即可清理。',
            evidence: disabledEntries.map((e) => `第 ${e.line} 行: id="${e.id}" -> "${e.pkgName}" (已隔离/未启用)`),
            fixes: [],
          }));
        }
      }
    }
  }
  checks.push({ name: 'cordis.patch.yml 语法与残留配置检查', ok: patchOk });

  // ========== 5. Plugin Compatibility & Conflict Checks ==========
  let compatOk = true;
  const requiredPeerMismatches = [];
  const optionalPeerMismatches = [];
  const dshCoreVer = env.versions.desktopApp || env.versions.desktopRuntime || env.versions.dshBase;

  for (const b of installedBundleMeta) {
    if (b.isCore) continue;
    const peers = b.peerDependencies || {};
    const peerMeta = b.peerDependenciesMeta || {};
    if (peers['@deepseek-ai/cordis'] && env.versions.cordis) {
      if (!satisfiesRange(env.versions.cordis, peers['@deepseek-ai/cordis'])) {
        const isOpt = Boolean(peerMeta['@deepseek-ai/cordis']?.optional);
        const line = `${b.name}@${b.version} 要求 @deepseek-ai/cordis ${peers['@deepseek-ai/cordis']}，当前为 ${env.versions.cordis}${isOpt ? '（可选依赖）' : '（必需依赖）'}`;
        if (isOpt) optionalPeerMismatches.push(line);
        else requiredPeerMismatches.push(line);
      }
    }
    if (peers['@deepseek-ai/dsh-base'] && dshCoreVer) {
      if (!satisfiesRange(dshCoreVer, peers['@deepseek-ai/dsh-base'])) {
        const isOpt = Boolean(peerMeta['@deepseek-ai/dsh-base']?.optional);
        const line = `${b.name}@${b.version} 要求 @deepseek-ai/dsh-base ${peers['@deepseek-ai/dsh-base']}，当前为 ${dshCoreVer}${isOpt ? '（可选依赖）' : '（必需依赖）'}`;
        if (isOpt) optionalPeerMismatches.push(line);
        else requiredPeerMismatches.push(line);
      }
    }
  }
  if (requiredPeerMismatches.length > 0) {
    compatOk = false;
    issues.push(makeIssue({
      id: 'plugin-peer-mismatch',
      category: 'plugin',
      severity: 'warning',
      title: `【版本错位】${requiredPeerMismatches.length} 项插件与当前 DSH 核心版本不匹配`,
      summary: '问题类型：插件版本落后或超前于当前 DSH 核心版本（必需依赖错位）。影响大小：【中等～较大】可能导致对应插件无法加载、报错或卡白屏，建议到「🧩 插件隔离管理」联网一键升级或回退至最适配版本。',
      evidence: requiredPeerMismatches,
      fixes: [],
    }));
  }
  if (optionalPeerMismatches.length > 0) {
    issues.push(makeIssue({
      id: 'plugin-optional-peer-skew',
      category: 'plugin',
      severity: 'info',
      title: `【版本声明滞后】${optionalPeerMismatches.length} 项插件的可选依赖范围尚未覆盖当前版本`,
      summary: '问题类型：插件可选 peerDependencies 声明略微滞后于最新 DSH 版本。影响大小：【较小】通常不影响实际运行，可忽略或待插件发布新版后在「🧩 插件隔离管理」升级。',
      evidence: optionalPeerMismatches,
      fixes: [],
    }));
  }

  // Detect multiple web search / fetch plugins without explicit patch pin
  const webSearchPlugins = installedBundleMeta.filter((b) =>
    /modsearch|web-fetch|playwright|search/i.test(b.name) && !b.isCore,
  );
  const hasWebPin = /id:\s*web\b[\s\S]*?(searchProvider|fetchProvider)/m.test(patchText);
  if (webSearchPlugins.length >= 2 && !hasWebPin) {
    issues.push(makeIssue({
      id: 'web-provider-conflict-risk',
      category: 'plugin',
      severity: 'warning',
      title: '检测到多个联网搜索/抓页插件，可能触发 WEB_PROVIDER_AMBIGUOUS 冲突',
      summary: `同时安装了 ${webSearchPlugins.map((b) => b.name).join('、')}，但 cordis.patch.yml 中未锁定 searchProvider / fetchProvider。`,
      evidence: webSearchPlugins.map((b) => `${b.name}@${b.version}`),
      fixes: [{
        action: 'fix_web_provider_conflict',
        label: '在 cordis.patch.yml 中锁定 searchProvider / fetchProvider',
        params: { profile: profileName },
        safe: true,
      }],
    }));
  }
  checks.push({ name: '插件版本兼容与冲突检查', ok: compatOk });

  // ========== 6. Crash Logs & Plugin Operations Correlation ==========
  let recentCrashFound = false;
  const recentOps = readRecentOperations(env.opsLogPath, 30);
  const failedOps = recentOps.filter((op) => op.application === 'failed' || op.errorCode);
  const crashFindings = [];

  for (const log of env.crashLogs.slice(0, 5)) {
    const res = readTextSafe(log.path, 64 * 1024);
    if (!res.ok) continue;
    const text = res.text;
    const ageHours = (Date.now() - log.mtimeMs) / 3600000;
    const isRecent = ageHours <= 72; // within 3 days
    if (isRecent) recentCrashFound = true;

    // Pattern A: web boot: N entry did not activate
    const webBootMatch = text.match(/Error:\s*web boot:\s*(\d+)\s*entry did not activate\s*\r?\n([^\r\n]+)/i);
    if (webBootMatch) {
      const stuckEntry = webBootMatch[2].split(':')[0].trim();
      crashSuspects.add(stuckEntry);
      crashFindings.push({
        log: log.name,
        time: new Date(log.mtimeMs).toISOString(),
        isRecent,
        kind: 'web-boot-hang',
        suspect: stuckEntry,
        detail: `浏览器端插件 "${stuckEntry}" 未能激活 (web boot: ${webBootMatch[1]} entry did not activate)`,
      });
      continue;
    }

    // Pattern B: ERR_MODULE_NOT_FOUND / Cannot find package / bundle package is not installed
    const modNotFound = text.match(/(?:ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)|bundle ([^\s:]+): bundle package is not installed)[^\r\n]*/i);
    if (modNotFound) {
      const suspect = modNotFound[1] || (modNotFound[0].match(/['"]([^'"]+)['"]/)?.[1] || null);
      if (suspect) crashSuspects.add(suspect);
      crashFindings.push({
        log: log.name,
        time: new Date(log.mtimeMs).toISOString(),
        isRecent,
        kind: 'missing-module',
        suspect,
        detail: maskSensitive(modNotFound[0].slice(0, 220), env.dshHome),
      });
      continue;
    }

    // Pattern C: desktop host exited / Web RPC failed
    const hostExit = text.match(/Error:\s*(dsh desktop host exited[^\r\n]*|desktop welcome:\s*Web RPC failed[^\r\n]*)/i);
    if (hostExit) {
      crashFindings.push({
        log: log.name,
        time: new Date(log.mtimeMs).toISOString(),
        isRecent,
        kind: 'host-crash',
        suspect: null,
        detail: maskSensitive(hostExit[1].slice(0, 220), env.dshHome),
      });
    }
  }

  if (crashFindings.length > 0) {
    const installedNames = new Set(installedBundleMeta.map((b) => b.name));
    const activeSuspects = [...crashSuspects].filter((s) => installedNames.has(s) && !s.startsWith('@deepseek-ai/'));
    const hasRecent = crashFindings.some((c) => c.isRecent);
    issues.push(makeIssue({
      id: 'crash-logs-detected',
      category: 'logs',
      severity: hasRecent ? 'warning' : 'info',
      title: hasRecent
        ? `近 72 小时内记录到 ${crashFindings.filter((c) => c.isRecent).length} 次 DSH 崩溃日志`
        : `检测到 ${crashFindings.length} 条历史崩溃日志（均超过 72 小时）`,
      summary: activeSuspects.length > 0
        ? `日志指向仍处于启用状态的疑似问题插件：${activeSuspects.join('、')}`
        : `最新崩溃特征：${crashFindings[0].detail}`,
      evidence: crashFindings.map((c) => `[${c.log}] ${c.detail}`),
      fixes: activeSuspects.map((s) => ({
        action: 'disable_plugin',
        label: `安全隔离疑似导致崩溃的插件 "${s}"（可随时恢复）`,
        params: { profile: profileName, pluginName: s },
        safe: true,
      })),
    }));
  }

  if (failedOps.length > 0) {
    const latestFail = failedOps[failedOps.length - 1];
    issues.push(makeIssue({
      id: 'recent-failed-plugin-op',
      category: 'logs',
      severity: 'info',
      title: `插件操作记录中存在失败记录（最近：${latestFail.target || latestFail.reason}）`,
      summary: `operations.jsonl 记录到 ${failedOps.length} 次失败的插件安装/启停操作，可作为排障线索。`,
      evidence: failedOps.slice(-5).map((op) => `${op.time || ''} ${op.reason} ${op.target || '(unknown)'} -> ${op.errorCode || op.application}`),
      fixes: [],
    }));
  }
  checks.push({ name: '崩溃日志与插件变更时间线分析', ok: !recentCrashFound });

  // ========== 7. Official Update Runtime Integrity ==========
  let runtimeOk = true;
  if (env.bundled.runtimeExists && (!env.bundled.bundledNode || !env.bundled.bundledPnpmScript)) {
    runtimeOk = false;
    issues.push(makeIssue({
      id: 'runtime-incomplete',
      category: 'update',
      severity: 'warning',
      title: '【版本更新不完整】DSH 内置运行时 dsh-primary-runtime 文件缺失',
      summary: '问题类型：官方更新后未完整解压内置 Node 或 pnpm 运行时。影响大小：【中等～较大】会导致无法安装/更新插件或桌面端启动异常，建议重新运行官方安装包覆盖修复。',
      evidence: [
        `runtime.json: ${env.bundled.runtimeInfo ? env.bundled.runtimeInfo.desktopVersion : '缺失'}`,
        `内置 node: ${env.bundled.bundledNode ? '正常' : '缺失'}`,
        `内置 pnpm: ${env.bundled.bundledPnpmScript ? '正常' : '缺失'}`,
      ],
      fixes: [],
    }));
  }
  if (env.versions.desktopApp && env.versions.desktopRuntime && env.versions.desktopApp !== env.versions.desktopRuntime) {
    issues.push(makeIssue({
      id: 'desktop-runtime-version-skew',
      category: 'update',
      severity: 'info',
      title: `【版本错位提示】桌面主程序 (${env.versions.desktopApp}) 与本地缓存运行时 (${env.versions.desktopRuntime}) 版本不同步`,
      summary: '问题类型：刚升级 DSH Desktop 后，本地 dsh-primary-runtime 尚未重新初始化。影响大小：【较小】通常打开一次新版 DSH Desktop 后会自动同步，一般不影响正常使用；如遇异常重启一次桌面端即可。',
      evidence: [
        `桌面主程序版本: ${env.versions.desktopApp}`,
        `本地缓存运行时版本: ${env.versions.desktopRuntime}`,
      ],
      fixes: [],
    }));
  }
  checks.push({ name: '官方桌面端运行时完整性', ok: runtimeOk });

  // ========== 8. Profile Selection Mismatch Check ==========
  if (env.profiles.length > 1) {
    const emptyProfiles = env.profiles.filter((p) => p.bundleCount <= 3 && p.name !== 'web');
    const richProfiles = env.profiles.filter((p) => p.bundleCount > 3);
    if (emptyProfiles.length > 0 && richProfiles.length > 0) {
      issues.push(makeIssue({
        id: 'multiple-profiles-notice',
        category: 'config',
        severity: 'info',
        title: `本机存在多个 Profile（${env.profiles.map((p) => `${p.name}:${p.bundleCount}插件`).join(' / ')}）`,
        summary: `若打开后发现插件不见了，请确认启动的是主力 Profile "${richProfiles[0].name}"，而非空/默认 Profile "${emptyProfiles[0].name}"。`,
        evidence: env.profiles.map((p) => `${p.name}: ${p.bundleCount} bundles`),
        fixes: [],
      }));
    }
  }

  // ========== 9. Snapshot Diff ==========
  const snapshotDiff = diffWithLatestSnapshot(env.dshHome, profileName);
  if (snapshotDiff.hasBaseline && snapshotDiff.changes.length > 0) {
    issues.push(makeIssue({
      id: 'snapshot-diff-detected',
      category: 'config',
      severity: 'info',
      title: `与上次正常快照 (${snapshotDiff.baseline.id}) 相比存在配置变更`,
      summary: `变更涉及 ${snapshotDiff.changes.map((c) => c.file).join('、')}。如果当前无法打开，可直接回滚到该正常快照。`,
      evidence: snapshotDiff.changes.map((c) => JSON.stringify(c).slice(0, 240)),
      fixes: [{
        action: 'rollback_snapshot',
        label: `一键回滚到上次正常快照 (${snapshotDiff.baseline.createdAt.slice(0, 19).replace('T', ' ')})`,
        params: { snapshotId: snapshotDiff.baseline.id },
        safe: true,
      }],
    }));
  }

  // ========== 10. Optional Dry-Run Config Dump ==========
  let dryRun = null;
  if (options.dryRun) {
    const whichCmd = process.platform === 'win32' ? 'where' : 'which';
    const cliCheck = runCommandSafe(whichCmd, ['dsh'], { timeoutMs: 4000 });
    if (!cliCheck.ok) {
      dryRun = {
        ok: true,
        skipped: true,
        reason: '本机未安装全局 dsh CLI（纯桌面端用户无需 CLI 干跑校验）',
      };
      issues.push(makeIssue({
        id: 'dsh-dry-run-skipped',
        category: 'config',
        severity: 'info',
        title: '已跳过 CLI 干跑校验（本机未安装全局 dsh CLI）',
        summary: '你使用的是纯 DSH 桌面端，未安装全局命令行版 dsh，这属于正常情况，直接看上方本地体检结果即可。',
        evidence: [],
        fixes: [],
      }));
      checks.push({ name: 'DSH 配置树干跑校验 (--dump-config)', ok: true });
    } else {
      const cmd = process.platform === 'win32' ? 'dsh.cmd' : 'dsh';
      const r = runCommandSafe(cmd, ['--profile', profileName, '--dump-config'], {
        timeoutMs: 12000,
        shell: process.platform === 'win32',
      });
      dryRun = {
        ok: r.ok,
        status: r.status,
        error: r.error,
        stderr: maskSensitive((r.stderr || '').slice(-1500), env.dshHome),
      };
      if (!r.ok && r.stderr && !/not recognized|ENOENT|不是内部或外部命令/i.test(r.stderr + (r.error || ''))) {
        issues.push(makeIssue({
          id: 'dsh-dry-run-failed',
          category: 'config',
          severity: 'critical',
          title: `dsh --profile ${profileName} --dump-config 干跑启动校验失败`,
          summary: 'DSH 配置加载器在干跑阶段就抛出了错误，说明当前 Profile 无法正常启动。',
          evidence: [dryRun.stderr.slice(0, 500)],
          fixes: [],
        }));
      }
      checks.push({ name: 'DSH 配置树干跑校验 (--dump-config)', ok: dryRun.ok });
    }
  }

  const criticalCount = issues.filter((i) => i.severity === 'critical').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const healthStatus = criticalCount > 0 ? 'critical' : (warningCount > 0 ? 'warning' : 'healthy');

  if (!options.isolated) {
    appendSosLog(env.dshHome, healthStatus === 'critical' ? 'WARN' : 'INFO', 'diagnose', {
      profile: profileName,
      status: healthStatus,
      desktopApp: env.desktopApp ? `${env.desktopApp.mode}@${env.desktopApp.version || '?'} (${env.desktopApp.source})` : 'not-detected',
      desktopRuntime: env.versions.desktopRuntime,
      bundles: installedBundleMeta.length + brokenBundles.length,
      broken: brokenBundles.length,
      sessions: activeSessions.count,
      issues: issues.map((i) => `${i.severity}:${i.id}`),
    });
  }

  return {
    startedAt,
    healthStatus,
    summary: {
      criticalCount,
      warningCount,
      infoCount: issues.filter((i) => i.severity === 'info').length,
      totalBundles: installedBundleMeta.length + brokenBundles.length,
      brokenBundles: brokenBundles.length,
      sessionCount: activeSessions.count,
    },
    environment: {
      platform: env.platform,
      arch: env.arch,
      nodeVersion: env.nodeVersion,
      dshHome: env.dshHome,
      dshHomeMasked: maskSensitive(env.dshHome, env.dshHome),
      envDshHome: env.envDshHome,
      selectedProfile: profileName,
      profiles: env.profiles.map((p) => ({ name: p.name, bundleCount: p.bundleCount, pkgValid: p.pkgValid })),
      versions: env.versions,
      allDshHomes: env.allDshHomes,
      crashLogCount: env.crashLogs.length,
      recentCrashLogs: env.crashLogs.slice(0, 8).map((l) => ({
        name: l.name,
        size: l.size,
        time: new Date(l.mtimeMs).toISOString(),
      })),
    },
    installedBundles: installedBundleMeta.map((b) => ({
      name: b.name,
      version: b.version,
      isCore: b.isCore,
      depSpec: b.depSpec ? maskSensitive(b.depSpec, env.dshHome) : null,
    })),
    checks,
    issues,
    snapshotDiff,
    dryRun,
  };
}
