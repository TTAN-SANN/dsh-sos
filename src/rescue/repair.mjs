import fs from 'node:fs';
import path from 'node:path';
import child_process from 'node:child_process';
import {
  fileExists,
  lstatSafe,
  statSafe,
  isValidProfileName,
  isPathInsideDir,
  migrateLegacyDoctorData,
  readTextSafe,
  readJsonSafe,
  writeFileAtomic,
  detectEnvironment,
  runCommandSafe,
  appendSosLog,
  removeCordisPatchEntries,
} from './env.mjs';
import { createSnapshot, listSnapshots } from './snapshot.mjs';

function resolveSafeProfileName(dshHome, requestedProfile, env) {
  const hasExplicit = requestedProfile !== undefined && requestedProfile !== null && String(requestedProfile) !== '';
  const candidate = hasExplicit ? String(requestedProfile) : String(env?.selectedProfile || '');
  if (!isValidProfileName(candidate)) {
    return {
      ok: false,
      error: `非法 Profile 名称 "${candidate}"（仅允许字母、数字、下划线、点与短横线，且不能以点或空格结尾）`,
    };
  }
  const profilesRoot = path.join(dshHome, 'profiles');
  const profileDir = path.join(profilesRoot, candidate);
  if (!isPathInsideDir(profilesRoot, profileDir, { followSymlinks: false })) {
    return { ok: false, error: `非法 Profile 路径 "${candidate}"` };
  }
  return { ok: true, profileName: candidate, profileDir };
}

function removeBrokenNodeModuleLinks(profileDir, bundleNames) {
  const nmRoot = path.join(profileDir, 'node_modules');
  const removedLinks = [];
  for (const raw of bundleNames) {
    const b = String(raw || '').trim();
    if (!b) continue;
    const nmPath = path.join(nmRoot, ...b.split('/'));
    if (!isPathInsideDir(nmRoot, nmPath, { followSymlinks: false })) continue;
    const ls = lstatSafe(nmPath);
    if (ls && ls.isSymbolicLink() && !fileExists(nmPath)) {
      try {
        fs.unlinkSync(nmPath);
        removedLinks.push(b);
      } catch { /* ignore */ }
    }
  }
  return removedLinks;
}

function isValidWorkspaceData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (!data.tables || typeof data.tables !== 'object' || Array.isArray(data.tables)) return false;
  if (!data.tables.workspaces || typeof data.tables.workspaces !== 'object' || Array.isArray(data.tables.workspaces)) return false;
  if (data.global !== undefined && (data.global === null || typeof data.global !== 'object' || Array.isArray(data.global))) return false;
  return true;
}

function getQuarantinePath(dshHome) {
  return path.join(dshHome, 'dsh-sos', 'quarantine.json');
}

function readQuarantine(dshHome) {
  const res = readJsonSafe(getQuarantinePath(dshHome));
  if (res.ok && res.data && typeof res.data === 'object') return res.data;
  return { items: {} };
}

function writeQuarantine(dshHome, data) {
  writeFileAtomic(getQuarantinePath(dshHome), JSON.stringify(data, null, 2) + '\n');
}

export function listQuarantinedPlugins(dshHome) {
  migrateLegacyDoctorData(dshHome);
  const q = readQuarantine(dshHome);
  return Object.values(q.items || {});
}

export function rollbackSnapshot(dshHome, snapshotId) {
  const snaps = listSnapshots(dshHome);
  const target = snapshotId
    ? snaps.find((s) => s.id === snapshotId)
    : snaps.find((s) => s.kind === 'pre-repair') || snaps[0];

  if (!target) {
    return { ok: false, error: snapshotId ? `未找到快照 ${snapshotId}` : '当前没有任何可回滚的快照' };
  }

  // Backup current state before rolling back, unless we're already rolling back to a pre-repair snapshot and caller skipped
  const restored = [];
  const snapFilesRoot = path.join(target.dir, 'files');
  for (const relKey of Object.keys(target.files || {})) {
    const src = path.join(snapFilesRoot, relKey);
    const dest = path.join(dshHome, relKey);
    if (!isPathInsideDir(snapFilesRoot, src) || !isPathInsideDir(dshHome, dest, { followSymlinks: false })) {
      continue;
    }
    if (!fileExists(src)) continue;
    const content = fs.readFileSync(src, 'utf8');
    writeFileAtomic(dest, content);
    restored.push(relKey);
  }

  return {
    ok: true,
    action: 'rollback_snapshot',
    snapshotId: target.id,
    restoredFiles: restored,
    message: `已回滚至快照 ${target.id}（共还原 ${restored.length} 个文件）。请重启 DSH 生效。`,
  };
}

export function executeRepair(dshHome, action, params = {}) {
  const finalize = (result) => {
    appendSosLog(dshHome, result?.ok ? 'INFO' : 'ERROR', `repair:end:${action}`, {
      ok: Boolean(result?.ok),
      message: result?.message || result?.error || '',
      outputTail: result?.output ? String(result.output).slice(-600) : undefined,
    });
    return result;
  };

  if (action === 'rollback_snapshot') {
    appendSosLog(dshHome, 'INFO', `repair:start:${action}`, { snapshotId: params.snapshotId || null });
    return finalize(rollbackSnapshot(dshHome, params.snapshotId));
  }

  const env = detectEnvironment({ dshHome, profile: params.profile });
  const profileCheck = resolveSafeProfileName(dshHome, params.profile, env);
  if (!profileCheck.ok) {
    appendSosLog(dshHome, 'ERROR', `repair:rejected:${action}`, { error: profileCheck.error });
    return finalize({ ok: false, error: profileCheck.error });
  }
  const { profileName, profileDir } = profileCheck;
  const pkgPath = path.join(profileDir, 'package.json');
  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  const wsPath = path.join(dshHome, 'storages', 'workspace.json');

  // Mandatory pre-repair snapshot before modifying anything
  const preSnap = createSnapshot(dshHome, {
    kind: 'pre-repair',
    profile: profileName,
    note: `Before repair action: ${action}`,
    force: true,
  });
  appendSosLog(dshHome, 'INFO', `repair:start:${action}`, { profile: profileName, snapshotId: preSnap.snapshot.id });

  try {
    const result = (() => {
    switch (action) {
      case 'disable_plugin': {
        const pluginName = String(params.pluginName || '').trim();
        if (!pluginName) return { ok: false, error: '缺少 pluginName 参数' };
        if (pluginName.startsWith('@deepseek-ai/')) {
          return { ok: false, error: `禁止隔离官方核心包 ${pluginName}` };
        }
        const pkgRes = readJsonSafe(pkgPath);
        if (!pkgRes.ok) return { ok: false, error: `无法读取 ${pkgPath}: ${pkgRes.parseError || pkgRes.error}` };
        const pkg = pkgRes.data;
        const bundles = Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [];
        const idx = bundles.indexOf(pluginName);
        if (idx === -1) {
          return { ok: true, changed: false, snapshotId: preSnap.snapshot.id, message: `插件 ${pluginName} 已不在启用列表中。` };
        }
        pkg.dsh.profile.bundles = bundles.filter((b) => b !== pluginName);
        writeFileAtomic(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

        // Record quarantine metadata so it can be restored cleanly later
        const q = readQuarantine(dshHome);
        q.items[pluginName] = {
          pluginName,
          profile: profileName,
          originalIndex: idx,
          depSpec: pkg.dependencies?.[pluginName] || null,
          quarantinedAt: new Date().toISOString(),
          snapshotId: preSnap.snapshot.id,
        };
        writeQuarantine(dshHome, q);

        return {
          ok: true,
          changed: true,
          action,
          snapshotId: preSnap.snapshot.id,
          message: `已将插件 "${pluginName}" 从 Profile "${profileName}" 的启动列表中安全隔离（源码与数据保留，随时可恢复或回滚）。请重启 DSH 测试。`,
        };
      }

      case 'reenable_plugin': {
        const pluginName = String(params.pluginName || '').trim();
        if (!pluginName) return { ok: false, error: '缺少 pluginName 参数' };
        const pkgRes = readJsonSafe(pkgPath);
        if (!pkgRes.ok) return { ok: false, error: `无法读取 ${pkgPath}` };
        const pkg = pkgRes.data;
        pkg.dsh = pkg.dsh || {};
        pkg.dsh.profile = pkg.dsh.profile || {};
        pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
        if (!pkg.dsh.profile.bundles.includes(pluginName)) {
          pkg.dsh.profile.bundles.push(pluginName);
          writeFileAtomic(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
        }
        const q = readQuarantine(dshHome);
        delete q.items[pluginName];
        writeQuarantine(dshHome, q);
        return {
          ok: true,
          changed: true,
          action,
          snapshotId: preSnap.snapshot.id,
          message: `已重新启用插件 "${pluginName}"。请重启 DSH 生效。`,
        };
      }

      case 'clean_broken_bundles': {
        const list = Array.isArray(params.bundles) ? params.bundles.filter((b) => !String(b).startsWith('@deepseek-ai/')) : [];
        if (list.length === 0) return { ok: false, error: '没有可清理的非核心损坏插件' };
        const pkgRes = readJsonSafe(pkgPath);
        if (!pkgRes.ok) return { ok: false, error: `无法读取 ${pkgPath}` };
        const pkg = pkgRes.data;
        const removeSet = new Set(list);

        if (Array.isArray(pkg.dsh?.profile?.bundles)) {
          pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => !removeSet.has(b));
        }
        if (pkg.dependencies && typeof pkg.dependencies === 'object') {
          for (const b of list) {
            if (b in pkg.dependencies) delete pkg.dependencies[b];
          }
        }
        writeFileAtomic(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

        // Remove ONLY broken symlink/junction inside profile/node_modules (never delete valid links or real target folders!)
        const removedLinks = removeBrokenNodeModuleLinks(profileDir, list);

        return {
          ok: true,
          changed: true,
          action,
          snapshotId: preSnap.snapshot.id,
          cleanedBundles: list,
          removedLinks,
          message: `已安全清理 ${list.length} 个悬空/损坏插件引用（${list.join('、')}），移除了 ${removedLinks.length} 个失效软链。修复前已自动备份快照 ${preSnap.snapshot.id}。`,
        };
      }

      case 'clean_broken_core_links': {
        // Safely removes ONLY broken symlinks/junctions for @deepseek-ai/* inside profile/node_modules
        // without touching package.json dsh.profile.bundles or real directories.
        const list = Array.isArray(params.bundles) ? params.bundles.map(String) : [];
        if (list.length === 0) return { ok: false, error: '没有指定需要清理的失效软链' };
        const removedLinks = removeBrokenNodeModuleLinks(profileDir, list);
        return {
          ok: true,
          changed: removedLinks.length > 0,
          action,
          snapshotId: preSnap.snapshot.id,
          removedLinks,
          message: removedLinks.length > 0
            ? `已清理 ${removedLinks.length} 条失效的旧版核心软链（${removedLinks.join('、')}），未改动任何配置与数据。`
            : '未发现需要清理的失效核心软链。',
        };
      }

      case 'strip_bom': {
        const targetFile = String(params.filePath || '').trim();
        if (!targetFile || !fileExists(targetFile)) {
          return { ok: false, error: '目标文件不存在' };
        }
        // Restrict edits strictly inside dshHome using path.relative (blocks prefix bypass like .dsh-evil and symlink escapes)
        const resolved = path.resolve(targetFile);
        if (!isPathInsideDir(dshHome, resolved)) {
          return { ok: false, error: '出于安全限制，只允许修复 DSH 主目录内的配置文件' };
        }
        const st = statSafe(resolved);
        if (!st || !st.isFile()) {
          return { ok: false, error: '目标不是普通文件，拒绝修改' };
        }
        const buf = fs.readFileSync(resolved);
        if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
          writeFileAtomic(resolved, buf.subarray(3).toString('utf8'));
          return {
            ok: true,
            changed: true,
            action,
            snapshotId: preSnap.snapshot.id,
            message: `已移除 ${path.basename(resolved)} 的 UTF-8 BOM 头。`,
          };
        }
        return { ok: true, changed: false, snapshotId: preSnap.snapshot.id, message: '该文件不包含 UTF-8 BOM，无需改动。' };
      }

      case 'restore_workspace_backup': {
        const backupPath = String(params.backupPath || '').trim();
        if (!backupPath) {
          return { ok: false, error: '缺少 backupPath 参数' };
        }
        const backupDir = path.join(dshHome, 'storages', '_backup');
        const resolvedBackup = path.isAbsolute(backupPath)
          ? path.resolve(backupPath)
          : path.resolve(backupDir, backupPath);
        if (!isPathInsideDir(backupDir, resolvedBackup)) {
          return { ok: false, error: '出于安全限制，只允许从 DSH 的 storages/_backup 目录还原 workspace.json 备份' };
        }
        if (!path.basename(resolvedBackup).startsWith('workspace.json')) {
          return { ok: false, error: '出于安全限制，备份文件名必须以 workspace.json 开头' };
        }
        const st = statSafe(resolvedBackup);
        if (!st || !st.isFile()) {
          return { ok: false, error: '指定的备份文件不存在' };
        }
        const check = readJsonSafe(resolvedBackup);
        if (!check.ok) {
          return { ok: false, error: `备份文件本身已损坏：${check.parseError || check.error}` };
        }
        if (!isValidWorkspaceData(check.data)) {
          return { ok: false, error: '备份文件不是有效的 DSH workspace.json 结构，已拒绝覆盖' };
        }
        writeFileAtomic(wsPath, JSON.stringify(check.data, null, 2) + '\n');
        return {
          ok: true,
          changed: true,
          action,
          snapshotId: preSnap.snapshot.id,
          message: `已从备份 ${path.basename(resolvedBackup)} 成功还原 workspace.json！请重启 DSH 查看恢复的工作区与历史会话。`,
        };
      }

      case 'rebuild_workspace_index': {
        const sessionsDir = path.join(dshHome, 'sessions');
        if (!fileExists(sessionsDir)) {
          return { ok: false, error: 'sessions 目录不存在，无法扫描会话' };
        }
        const foundIds = [];
        for (const bucket of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
          if (!bucket.isDirectory() || bucket.name === '_trash' || bucket.name.startsWith('.')) continue;
          const bDir = path.join(sessionsDir, bucket.name);
          for (const sub of fs.readdirSync(bDir, { withFileTypes: true })) {
            if (!sub.isDirectory()) continue;
            const norm = sub.name.startsWith('session-') ? sub.name : `session-${sub.name}`;
            foundIds.push({ id: norm, mtimeMs: lstatSafe(path.join(bDir, sub.name))?.mtimeMs || 0 });
          }
        }
        foundIds.sort((a, b) => b.mtimeMs - a.mtimeMs);

        const existingWs = readJsonSafe(wsPath);
        const ws = existingWs.ok && existingWs.data?.tables?.workspaces
          ? existingWs.data
          : {
              unit: { name: 'workspace', version: 2 },
              global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
              tables: { workspaces: {} },
            };

        const alreadyIndexed = new Set();
        for (const wid of ws.global?.workspaceIds || []) {
          for (const sid of ws.tables?.workspaces?.[wid]?.sessionIds || []) {
            alreadyIndexed.add(sid);
          }
        }

        const missing = foundIds.map((x) => x.id).filter((id) => !alreadyIndexed.has(id));
        if (missing.length === 0) {
          return { ok: true, changed: false, snapshotId: preSnap.snapshot.id, message: '所有磁盘会话都已在工作区索引中，无需重建。' };
        }

        let targetWid = (ws.global.workspaceIds || []).find((wid) => {
          const w = ws.tables.workspaces[wid];
          return w && w.path && w.path.length > 3 && fileExists(w.path);
        });
        if (!targetWid) {
          targetWid = 'recovered-workspace-default';
          const fallbackDir = params.workspacePath && fileExists(params.workspacePath)
            ? params.workspacePath
            : process.cwd();
          ws.global.workspaceIds = ws.global.workspaceIds || [];
          if (!ws.global.workspaceIds.includes(targetWid)) ws.global.workspaceIds.unshift(targetWid);
          ws.tables.workspaces[targetWid] = {
            path: fallbackDir,
            title: path.basename(fallbackDir) || 'Recovered Workspace',
            sessionIds: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
        }

        const targetWs = ws.tables.workspaces[targetWid];
        targetWs.sessionIds = [...missing, ...(targetWs.sessionIds || [])];
        targetWs.updatedAt = new Date().toISOString();
        writeFileAtomic(wsPath, JSON.stringify(ws, null, 2) + '\n');

        return {
          ok: true,
          changed: true,
          action,
          snapshotId: preSnap.snapshot.id,
          recoveredCount: missing.length,
          message: `已成功找回 ${missing.length} 个未索引的本地会话并重新挂载到工作区 "${targetWs.title || targetWs.path}"！请重启 DSH 查看。`,
        };
      }

      case 'fix_web_provider_conflict': {
        const cur = readTextSafe(patchPath);
        const text = cur.ok ? cur.text : '';
        if (/id:\s*web\b[\s\S]*?searchProvider/m.test(text)) {
          return { ok: true, changed: false, snapshotId: preSnap.snapshot.id, message: 'cordis.patch.yml 已包含 web provider 锁定配置。' };
        }
        const searchProvider = params.searchProvider || 'modsearch';
        const fetchProvider = params.fetchProvider || 'playwright';
        const snippet = [
          '',
          '# Added by dsh-sos to resolve WEB_PROVIDER_AMBIGUOUS',
          '- id: web',
          '  config:',
          `    searchProvider: ${searchProvider}`,
          `    fetchProvider: ${fetchProvider}`,
          '',
        ].join('\n');
        writeFileAtomic(patchPath, text.trimEnd() + '\n' + snippet);
        return {
          ok: true,
          changed: true,
          action,
          snapshotId: preSnap.snapshot.id,
          message: `已在 cordis.patch.yml 中锁定 web searchProvider=${searchProvider}, fetchProvider=${fetchProvider}。`,
        };
      }

      case 'clean_dead_patch_entries': {
        const entries = Array.isArray(params.entries) ? params.entries : [];
        if (entries.length === 0) {
          return { ok: false, error: '没有指定需要清理的残留死配置条目' };
        }
        const cur = readTextSafe(patchPath);
        if (!cur.ok) {
          return { ok: false, error: `无法读取 ${patchPath}` };
        }
        const cleaned = removeCordisPatchEntries(cur.text, entries);
        if (cleaned.removed.length === 0) {
          return {
            ok: true,
            changed: false,
            action,
            snapshotId: preSnap.snapshot.id,
            message: '未在 cordis.patch.yml 中找到匹配的残留死配置，无需改动。',
          };
        }
        writeFileAtomic(patchPath, cleaned.text);
        return {
          ok: true,
          changed: true,
          action,
          snapshotId: preSnap.snapshot.id,
          removedCount: cleaned.removed.length,
          removedIds: cleaned.removed.map((e) => e.id),
          message: `已安全清理 ${cleaned.removed.length} 条 cordis.patch.yml 残留死配置（${cleaned.removed.map((e) => e.id).join('、')}），已保留全部注释与其他配置并备份快照 ${preSnap.snapshot.id}。`,
        };
      }

      case 'reinstall_profile_deps': {
        const bundled = env.bundled;
        let cmdUsed = '';
        let res;
        if (bundled.bundledNode && bundled.bundledPnpmScript) {
          cmdUsed = `${bundled.bundledNode} ${bundled.bundledPnpmScript} install --prefer-offline`;
          res = runCommandSafe(bundled.bundledNode, [bundled.bundledPnpmScript, 'install', '--prefer-offline'], {
            cwd: profileDir,
            timeoutMs: 120000,
          });
        } else {
          const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
          cmdUsed = `${pnpmCmd} install --prefer-offline`;
          res = runCommandSafe(pnpmCmd, ['install', '--prefer-offline'], {
            cwd: profileDir,
            timeoutMs: 120000,
            shell: process.platform === 'win32',
          });
        }
        return {
          ok: res.ok,
          changed: res.ok,
          action,
          snapshotId: preSnap.snapshot.id,
          command: cmdUsed,
          exitCode: res.status,
          message: res.ok
            ? `已在 Profile "${profileName}" 完成 pnpm install 依赖修复！详细输出已写入「日志」页。`
            : `pnpm install 失败 (exit ${res.status}): ${(res.stderr || res.error || '').slice(-400)}`,
          output: (res.stdout + '\n' + res.stderr).trim().slice(-2000),
        };
      }

      case 'switch_plugin_version': {
        const pluginName = String(params.pluginName || '').trim();
        const targetVersion = String(params.targetVersion || '').trim();
        if (!pluginName || pluginName.startsWith('@deepseek-ai/')) {
          return { ok: false, error: '非法插件名或禁止直接改动官方核心包' };
        }
        if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(targetVersion)) {
          return { ok: false, error: `非法版本号格式: ${targetVersion}` };
        }
        const pkgRes = readJsonSafe(pkgPath);
        if (!pkgRes.ok) return { ok: false, error: `无法读取 ${pkgPath}` };

        const pkg = pkgRes.data;
        const oldSpec = pkg.dependencies?.[pluginName] || null;
        if (typeof oldSpec === 'string' && (oldSpec.startsWith('link:') || oldSpec.startsWith('file:')) && !params.allowOverwriteLocal) {
          return { ok: false, error: `插件 "${pluginName}" 是本地挂载 (${oldSpec})，不支持直接走 npm 切换版本。` };
        }

        pkg.dependencies = pkg.dependencies || {};
        pkg.dependencies[pluginName] = targetVersion;
        writeFileAtomic(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

        const bundled = env.bundled;
        let cmdUsed = '';
        let res;
        if (bundled.bundledNode && bundled.bundledPnpmScript) {
          cmdUsed = `${bundled.bundledNode} ${bundled.bundledPnpmScript} install`;
          res = runCommandSafe(bundled.bundledNode, [bundled.bundledPnpmScript, 'install'], {
            cwd: profileDir,
            timeoutMs: 120000,
          });
        } else {
          const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
          cmdUsed = `${pnpmCmd} install`;
          res = runCommandSafe(pnpmCmd, ['install'], {
            cwd: profileDir,
            timeoutMs: 120000,
            shell: process.platform === 'win32',
          });
        }

        if (!res.ok) {
          // Auto-rollback package.json so profile is never left broken
          rollbackSnapshot(dshHome, preSnap.snapshot.id);
          return {
            ok: false,
            changed: false,
            action,
            snapshotId: preSnap.snapshot.id,
            command: cmdUsed,
            exitCode: res.status,
            error: `切换 ${pluginName} 至 v${targetVersion} 失败，已自动回滚原配置！原因：${(res.stderr || res.error || '').slice(-350)}`,
            output: (res.stdout + '\n' + res.stderr).trim().slice(-2000),
          };
        }

        return {
          ok: true,
          changed: true,
          action,
          pluginName,
          fromVersion: oldSpec,
          targetVersion,
          snapshotId: preSnap.snapshot.id,
          command: cmdUsed,
          message: `已成功将插件 "${pluginName}" 切换至 v${targetVersion}（切换前已自动备份快照 ${preSnap.snapshot.id}）。请重启 DSH 生效！`,
          output: (res.stdout + '\n' + res.stderr).trim().slice(-2000),
        };
      }

      case 'batch_switch_plugin_versions': {
        const rawItems = Array.isArray(params.items) ? params.items : [];
        if (rawItems.length === 0) {
          return { ok: false, error: '请至少选择一个需要升级或回退的插件' };
        }
        const pkgRes = readJsonSafe(pkgPath);
        if (!pkgRes.ok) return { ok: false, error: `无法读取 ${pkgPath}` };

        const pkg = pkgRes.data;
        pkg.dependencies = pkg.dependencies || {};
        const applied = [];
        const skipped = [];

        for (const item of rawItems) {
          const pluginName = String(item?.pluginName || '').trim();
          const targetVersion = String(item?.targetVersion || '').trim();
          if (!pluginName || pluginName.startsWith('@deepseek-ai/')) {
            skipped.push(`${pluginName || '(空)'}: 禁止改动核心包`);
            continue;
          }
          if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(targetVersion)) {
            skipped.push(`${pluginName}: 非法版本号 ${targetVersion}`);
            continue;
          }
          const oldSpec = pkg.dependencies[pluginName] || null;
          if (typeof oldSpec === 'string' && (oldSpec.startsWith('link:') || oldSpec.startsWith('file:'))) {
            skipped.push(`${pluginName}: 本地挂载不走 npm 批量切换`);
            continue;
          }
          pkg.dependencies[pluginName] = targetVersion;
          applied.push({ pluginName, fromVersion: oldSpec, targetVersion });
        }

        if (applied.length === 0) {
          return { ok: false, error: `没有可执行的插件版本切换（${skipped.join('；')}）` };
        }

        writeFileAtomic(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

        const bundled = env.bundled;
        let cmdUsed = '';
        let res;
        if (bundled.bundledNode && bundled.bundledPnpmScript) {
          cmdUsed = `${bundled.bundledNode} ${bundled.bundledPnpmScript} install`;
          res = runCommandSafe(bundled.bundledNode, [bundled.bundledPnpmScript, 'install'], {
            cwd: profileDir,
            timeoutMs: 360000,
          });
        } else {
          const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
          cmdUsed = `${pnpmCmd} install`;
          res = runCommandSafe(pnpmCmd, ['install'], {
            cwd: profileDir,
            timeoutMs: 360000,
            shell: process.platform === 'win32',
          });
        }

        if (!res.ok) {
          rollbackSnapshot(dshHome, preSnap.snapshot.id);
          return {
            ok: false,
            changed: false,
            action,
            snapshotId: preSnap.snapshot.id,
            command: cmdUsed,
            exitCode: res.status,
            error: `批量切换 ${applied.length} 个插件失败，已整批自动回滚原配置！原因：${(res.stderr || res.error || '').slice(-350)}`,
            output: (res.stdout + '\n' + res.stderr).trim().slice(-2500),
          };
        }

        return {
          ok: true,
          changed: true,
          action,
          applied,
          skipped,
          snapshotId: preSnap.snapshot.id,
          command: cmdUsed,
          message: `已一键完成 ${applied.length} 个插件的版本切换（统一备份快照 ${preSnap.snapshot.id}）！请重启 DSH 生效。`,
          output: (res.stdout + '\n' + res.stderr).trim().slice(-2500),
        };
      }

      case 'write_safe_launch_script': {
        const targetHome = params.targetDshHome || dshHome;
        const targetProfile = profileName;
        const outDir = path.join(dshHome, 'dsh-sos');
        fs.mkdirSync(outDir, { recursive: true });
        if (process.platform === 'win32') {
          const batPath = path.join(outDir, 'launch-dsh-fixed-home.bat');
          const content = [
            '@echo off',
            'chcp 65001 >nul',
            `set "DSH_HOME=${targetHome}"`,
            `echo [dsh-sos] Using DSH_HOME=%DSH_HOME% (profile: ${targetProfile})`,
            `dsh --profile ${targetProfile}`,
            'if errorlevel 1 pause',
            '',
          ].join('\r\n');
          writeFileAtomic(batPath, content);
          return {
            ok: true,
            changed: true,
            action,
            snapshotId: preSnap.snapshot.id,
            scriptPath: batPath,
            message: `已生成锁定正确 DSH_HOME 的启动脚本：${batPath}`,
          };
        } else {
          const shPath = path.join(outDir, 'launch-dsh-fixed-home.sh');
          const content = [
            '#!/usr/bin/env bash',
            `export DSH_HOME=${JSON.stringify(targetHome)}`,
            `echo "[dsh-sos] Using DSH_HOME=$DSH_HOME (profile: ${targetProfile})"`,
            `exec dsh --profile ${JSON.stringify(targetProfile)}`,
            '',
          ].join('\n');
          writeFileAtomic(shPath, content);
          try { fs.chmodSync(shPath, 0o755); } catch { /* ignore */ }
          return {
            ok: true,
            changed: true,
            action,
            snapshotId: preSnap.snapshot.id,
            scriptPath: shPath,
            message: `已生成锁定正确 DSH_HOME 的启动脚本：${shPath}`,
          };
        }
      }

      default:
        return { ok: false, error: `未知的修复动作: ${action}` };
    }
    })();
    return finalize(result);
  } catch (err) {
    return finalize({
      ok: false,
      error: err?.message || String(err),
      snapshotId: preSnap.snapshot.id,
      message: `修复执行异常，已保留操作前快照 ${preSnap.snapshot.id} 供随时回滚。`,
    });
  }
}

function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g, '');
}

/**
 * Parses pnpm append-only progress output lines into structured telemetry & progress percentage.
 */
export function parsePnpmProgressLine(rawLine) {
  const line = stripAnsi(rawLine).trim();
  if (!line) return null;

  const prog = line.match(/Progress:\s*resolved\s+(\d+),\s*reused\s+(\d+),\s*downloaded\s+(\d+),\s*added\s+(\d+)(?:,\s*(done))?/i);
  if (prog) {
    const resolved = Number(prog[1]) || 0;
    const reused = Number(prog[2]) || 0;
    const downloaded = Number(prog[3]) || 0;
    const added = Number(prog[4]) || 0;
    const done = Boolean(prog[5]);
    let percentHint = 32;
    if (done) {
      percentHint = 92;
    } else if (resolved > 0) {
      const ratio = Math.min(1, (reused + downloaded + added) / Math.max(1, resolved * 2));
      percentHint = Math.round(30 + ratio * 58);
    }
    return { resolved, reused, downloaded, added, done, percentHint };
  }

  if (/^Done in\s+[\d.]+/i.test(line)) {
    return { done: true, percentHint: 94 };
  }
  if (/^Packages:\s*[+-]\d+/i.test(line)) {
    return { percentHint: 76 };
  }
  if (/^Lockfile is up to date/i.test(line)) {
    return { percentHint: 60 };
  }
  return null;
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      child_process.spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch { /* ignore */ }
}

function runCommandStreaming(cmd, args, { cwd, timeoutMs = 360000, shell = false, onLine, signal } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const child = child_process.spawn(cmd, args, {
      cwd,
      shell,
      windowsHide: true,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', CI: 'true' },
    });

    const buffers = { stdout: '', stderr: '' };
    const flushStream = (streamName, chunk) => {
      const text = chunk.toString('utf8');
      if (streamName === 'stdout') {
        stdout = (stdout + text).slice(-12000);
      } else {
        stderr = (stderr + text).slice(-12000);
      }
      buffers[streamName] += text;
      const parts = buffers[streamName].split(/[\r\n]+/);
      buffers[streamName] = parts.pop() || '';
      for (const raw of parts) {
        const clean = stripAnsi(raw).trimEnd();
        if (clean.trim()) {
          try { onLine?.(clean, streamName); } catch { /* ignore */ }
        }
      }
    };

    child.stdout?.on('data', (c) => flushStream('stdout', c));
    child.stderr?.on('data', (c) => flushStream('stderr', c));

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      for (const s of ['stdout', 'stderr']) {
        const tail = stripAnsi(buffers[s]).trim();
        if (tail) {
          try { onLine?.(tail, s); } catch { /* ignore */ }
        }
      }
      resolve(res);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      finish({
        ok: false,
        timedOut: true,
        status: -1,
        stdout,
        stderr,
        error: `命令执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`,
      });
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
      finish({
        ok: false,
        aborted: true,
        status: -1,
        stdout,
        stderr,
        error: '已由用户手动取消安装',
      });
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err) => {
      finish({ ok: false, status: -1, stdout, stderr, error: err?.message || String(err) });
    });

    child.on('close', (code) => {
      finish({
        ok: code === 0 && !timedOut && !aborted,
        timedOut,
        aborted,
        status: code ?? -1,
        stdout,
        stderr,
        error: code === 0 ? null : `进程退出码 ${code}`,
      });
    });
  });
}

function buildPnpmInvocation(env, extraArgs) {
  const bundled = env.bundled || {};
  if (bundled.bundledNode && bundled.bundledPnpmScript) {
    return {
      cmd: bundled.bundledNode,
      args: [bundled.bundledPnpmScript, ...extraArgs],
      shell: false,
      label: `pnpm ${extraArgs.join(' ')}`,
    };
  }
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  return {
    cmd: pnpmCmd,
    args: extraArgs,
    shell: process.platform === 'win32',
    label: `${pnpmCmd} ${extraArgs.join(' ')}`,
  };
}

/**
 * Streaming version of executeRepair: emits real-time stage/progress/log events
 * for long-running pnpm installs (batch_switch_plugin_versions, switch_plugin_version, reinstall_profile_deps).
 */
export async function executeRepairStream(dshHome, action, params = {}, options = {}) {
  const emit = (ev) => {
    try { options.onEvent?.({ ts: Date.now(), ...ev }); } catch { /* ignore */ }
  };
  const signal = options.signal;

  const STREAM_ACTIONS = new Set([
    'batch_switch_plugin_versions',
    'switch_plugin_version',
    'reinstall_profile_deps',
  ]);

  if (!STREAM_ACTIONS.has(action)) {
    emit({ type: 'stage', phase: 'run', percent: 25, message: `正在执行修复动作 ${action}...` });
    const res = executeRepair(dshHome, action, params);
    emit({ type: 'done', ok: Boolean(res.ok), percent: 100, result: res });
    return res;
  }

  const env = detectEnvironment({ dshHome, profile: params.profile });
  const profileCheck = resolveSafeProfileName(dshHome, params.profile, env);
  if (!profileCheck.ok) {
    const errRes = { ok: false, error: profileCheck.error };
    appendSosLog(dshHome, 'ERROR', `repair:stream-end:${action}`, { ok: false, message: profileCheck.error });
    emit({ type: 'done', ok: false, percent: 100, result: errRes });
    return errRes;
  }
  const { profileName, profileDir } = profileCheck;
  const pkgPath = path.join(profileDir, 'package.json');

  emit({ type: 'stage', phase: 'snapshot', percent: 8, message: '正在创建操作前可回滚快照 (pre-repair)...' });
  const preSnap = createSnapshot(dshHome, {
    kind: 'pre-repair',
    profile: profileName,
    note: `Before streaming repair action: ${action}`,
    force: true,
  });
  appendSosLog(dshHome, 'INFO', `repair:stream-start:${action}`, { profile: profileName, snapshotId: preSnap.snapshot.id });
  emit({ type: 'log', stream: 'system', line: `✅ 已自动备份快照：${preSnap.snapshot.id}` });

  const finalize = (result) => {
    appendSosLog(dshHome, result.ok ? 'INFO' : 'ERROR', `repair:stream-end:${action}`, {
      ok: result.ok,
      message: result.message || result.error || '',
      outputTail: result.output ? String(result.output).slice(-600) : undefined,
    });
    emit({ type: 'done', ok: Boolean(result.ok), percent: 100, result });
    return result;
  };

  try {
    let applied = [];
    let skipped = [];
    let singlePlugin = null;
    let pnpmArgs = ['install'];
    let timeoutMs = 360000;

    if (action === 'reinstall_profile_deps') {
      pnpmArgs = ['install', '--prefer-offline'];
      timeoutMs = 180000;
      emit({ type: 'stage', phase: 'manifest', percent: 18, message: `准备重新拉取 Profile "${profileName}" 依赖...` });
    } else if (action === 'switch_plugin_version') {
      const pluginName = String(params.pluginName || '').trim();
      const targetVersion = String(params.targetVersion || '').trim();
      if (!pluginName || pluginName.startsWith('@deepseek-ai/')) {
        return finalize({ ok: false, error: '非法插件名或禁止直接改动官方核心包' });
      }
      if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(targetVersion)) {
        return finalize({ ok: false, error: `非法版本号格式: ${targetVersion}` });
      }
      const pkgRes = readJsonSafe(pkgPath);
      if (!pkgRes.ok) return finalize({ ok: false, error: `无法读取 ${pkgPath}` });
      const pkg = pkgRes.data;
      const oldSpec = pkg.dependencies?.[pluginName] || null;
      if (typeof oldSpec === 'string' && (oldSpec.startsWith('link:') || oldSpec.startsWith('file:')) && !params.allowOverwriteLocal) {
        return finalize({ ok: false, error: `插件 "${pluginName}" 是本地挂载 (${oldSpec})，不支持直接走 npm 切换版本。` });
      }
      pkg.dependencies = pkg.dependencies || {};
      pkg.dependencies[pluginName] = targetVersion;
      writeFileAtomic(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
      singlePlugin = { pluginName, fromVersion: oldSpec, targetVersion };
      applied = [singlePlugin];
      timeoutMs = 180000;
      emit({
        type: 'stage',
        phase: 'manifest',
        percent: 20,
        items: applied,
        message: `已更新 package.json：${pluginName} (${oldSpec || '?'} → v${targetVersion})`,
      });
      emit({ type: 'log', stream: 'system', line: `📝 package.json 已写入：${pluginName}: ${oldSpec || '?'} -> ${targetVersion}` });
    } else if (action === 'batch_switch_plugin_versions') {
      const rawItems = Array.isArray(params.items) ? params.items : [];
      if (rawItems.length === 0) {
        return finalize({ ok: false, error: '请至少选择一个需要升级或回退的插件' });
      }
      const pkgRes = readJsonSafe(pkgPath);
      if (!pkgRes.ok) return finalize({ ok: false, error: `无法读取 ${pkgPath}` });
      const pkg = pkgRes.data;
      pkg.dependencies = pkg.dependencies || {};

      for (const item of rawItems) {
        const pluginName = String(item?.pluginName || '').trim();
        const targetVersion = String(item?.targetVersion || '').trim();
        if (!pluginName || pluginName.startsWith('@deepseek-ai/')) {
          skipped.push(`${pluginName || '(空)'}: 禁止改动核心包`);
          continue;
        }
        if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(targetVersion)) {
          skipped.push(`${pluginName}: 非法版本号 ${targetVersion}`);
          continue;
        }
        const oldSpec = pkg.dependencies[pluginName] || null;
        if (typeof oldSpec === 'string' && (oldSpec.startsWith('link:') || oldSpec.startsWith('file:'))) {
          skipped.push(`${pluginName}: 本地挂载不走 npm 批量切换`);
          continue;
        }
        pkg.dependencies[pluginName] = targetVersion;
        applied.push({ pluginName, fromVersion: oldSpec, targetVersion });
      }

      if (applied.length === 0) {
        return finalize({ ok: false, error: `没有可执行的插件版本切换（${skipped.join('；')}）` });
      }

      writeFileAtomic(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
      emit({
        type: 'stage',
        phase: 'manifest',
        percent: 20,
        items: applied,
        message: `已将 ${applied.length} 个插件的目标版本写入 package.json`,
      });
      for (const a of applied) {
        emit({ type: 'log', stream: 'system', line: `📝 ${a.pluginName}: ${a.fromVersion || '?'} -> ${a.targetVersion}` });
      }
    }

    const inv = buildPnpmInvocation(env, pnpmArgs);
    emit({
      type: 'stage',
      phase: 'install',
      percent: 26,
      message: `正在运行 ${inv.label}，实时拉取依赖中...`,
    });
    emit({ type: 'log', stream: 'system', line: `▶ ${inv.label} (cwd: profiles/${profileName})` });

    let currentPercent = 26;
    const res = await runCommandStreaming(inv.cmd, inv.args, {
      cwd: profileDir,
      timeoutMs,
      shell: inv.shell,
      signal,
      onLine: (line, stream) => {
        emit({ type: 'log', stream, line });
        const parsed = parsePnpmProgressLine(line);
        if (parsed) {
          currentPercent = Math.max(currentPercent, parsed.percentHint || currentPercent);
          const statsMsg = typeof parsed.resolved === 'number'
            ? `已解析 ${parsed.resolved} · 复用 ${parsed.reused} · 下载 ${parsed.downloaded} · 新增 ${parsed.added}${parsed.done ? '（拉取完成）' : ''}`
            : line;
          emit({
            type: 'progress',
            phase: 'install',
            percent: currentPercent,
            stats: parsed,
            message: statsMsg,
          });
        }
      },
    });

    if (!res.ok) {
      const shouldRollback = action === 'switch_plugin_version' || action === 'batch_switch_plugin_versions';
      if (shouldRollback) {
        emit({ type: 'stage', phase: 'rollback', percent: 95, message: '安装未成功，正在自动回滚原配置...' });
        rollbackSnapshot(dshHome, preSnap.snapshot.id);
        emit({ type: 'log', stream: 'system', line: `↩️ 已自动回滚至操作前快照 ${preSnap.snapshot.id}` });
      }
      const tailReason = (res.stderr || res.error || '').trim().slice(-350);
      const errMsg = action === 'batch_switch_plugin_versions'
        ? `批量切换 ${applied.length} 个插件失败${res.aborted ? '（已手动取消）' : ''}，已整批自动回滚原配置！${tailReason ? '原因：' + tailReason : ''}`
        : action === 'switch_plugin_version'
          ? `切换 ${singlePlugin.pluginName} 至 v${singlePlugin.targetVersion} 失败${res.aborted ? '（已手动取消）' : ''}，已自动回滚原配置！${tailReason ? '原因：' + tailReason : ''}`
          : `pnpm install 失败 (exit ${res.status}): ${tailReason}`;

      return finalize({
        ok: false,
        changed: false,
        aborted: Boolean(res.aborted),
        action,
        snapshotId: preSnap.snapshot.id,
        command: inv.label,
        exitCode: res.status,
        error: errMsg,
        output: (res.stdout + '\n' + res.stderr).trim().slice(-2500),
      });
    }

    emit({ type: 'stage', phase: 'verify', percent: 96, message: '安装完成，正在更新插件状态...' });
    const okMsg = action === 'batch_switch_plugin_versions'
      ? `已一键完成 ${applied.length} 个插件的版本切换（统一备份快照 ${preSnap.snapshot.id}）！请重启 DSH 生效。`
      : action === 'switch_plugin_version'
        ? `已成功将插件 "${singlePlugin.pluginName}" 切换至 v${singlePlugin.targetVersion}（快照 ${preSnap.snapshot.id}）。请重启 DSH 生效！`
        : `已在 Profile "${profileName}" 完成 pnpm install 依赖修复！`;

    return finalize({
      ok: true,
      changed: true,
      action,
      applied,
      skipped,
      ...(singlePlugin || {}),
      snapshotId: preSnap.snapshot.id,
      command: inv.label,
      message: okMsg,
      output: (res.stdout + '\n' + res.stderr).trim().slice(-2500),
    });
  } catch (err) {
    if (action === 'switch_plugin_version' || action === 'batch_switch_plugin_versions') {
      try { rollbackSnapshot(dshHome, preSnap.snapshot.id); } catch { /* ignore */ }
    }
    return finalize({
      ok: false,
      error: err?.message || String(err),
      snapshotId: preSnap.snapshot.id,
      message: `修复执行异常，已保留操作前快照 ${preSnap.snapshot.id} 供随时回滚。`,
    });
  }
}

// ==================== Binary Search Plugin Bisect Wizard ====================
function getBisectPath(dshHome) {
  return path.join(dshHome, 'dsh-sos', 'bisect.json');
}

function readBisectFile(dshHome) {
  const res = readJsonSafe(getBisectPath(dshHome));
  if (res.ok && res.data && res.data.active) return res.data;
  return null;
}

function writeBisectFile(dshHome, data) {
  writeFileAtomic(getBisectPath(dshHome), JSON.stringify(data, null, 2) + '\n');
}

function removeBisectFile(dshHome) {
  try {
    const p = getBisectPath(dshHome);
    if (fileExists(p)) fs.unlinkSync(p);
  } catch { /* ignore */ }
}

function applyBundlesToProfile(dshHome, profileName, originalBundles, disabledSet) {
  if (!isValidProfileName(profileName)) {
    return { ok: false, error: `非法 Profile 名称 "${profileName}"` };
  }
  const pkgPath = path.join(dshHome, 'profiles', profileName, 'package.json');
  const pkgRes = readJsonSafe(pkgPath);
  if (!pkgRes.ok) return { ok: false, error: `无法读取 ${pkgPath}` };
  const pkg = pkgRes.data;
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  pkg.dsh.profile.bundles = originalBundles.filter((b) => !disabledSet.has(b));
  writeFileAtomic(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  return { ok: true, enabledBundles: pkg.dsh.profile.bundles };
}

export function getBisectState(dshHome) {
  const state = readBisectFile(dshHome);
  if (!state) return { ok: true, active: false, state: null };
  return { ok: true, active: true, state };
}

export function startPluginBisect(dshHome, options = {}) {
  const existing = readBisectFile(dshHome);
  if (existing) {
    return { ok: true, active: true, resumed: true, state: existing, message: '已有进行中的白屏二分排查会话，已为你恢复当前进度。' };
  }

  const env = detectEnvironment({ dshHome, profile: options.profile });
  const profileCheck = resolveSafeProfileName(dshHome, options.profile, env);
  if (!profileCheck.ok) return { ok: false, error: profileCheck.error };
  const { profileName, profileDir } = profileCheck;
  const pkgPath = path.join(profileDir, 'package.json');
  const pkgRes = readJsonSafe(pkgPath);
  if (!pkgRes.ok) return { ok: false, error: `无法读取 Profile "${profileName}" 的 package.json` };

  const originalBundles = Array.isArray(pkgRes.data?.dsh?.profile?.bundles)
    ? [...pkgRes.data.dsh.profile.bundles]
    : [];
  const coreBundles = originalBundles.filter((b) => String(b).startsWith('@deepseek-ai/'));
  const allThirdParty = originalBundles.filter((b) => !String(b).startsWith('@deepseek-ai/'));

  if (allThirdParty.length === 0) {
    return { ok: false, error: '当前 Profile 没有已启用的第三方插件，白屏原因不在第三方插件，无需进行二分排查。' };
  }

  const preSnap = createSnapshot(dshHome, {
    kind: 'pre-repair',
    profile: profileName,
    note: `Before plugin bisect (${allThirdParty.length} third-party plugins)`,
    force: true,
  });

  const verifyingSingle = allThirdParty.length === 1;
  const mid = verifyingSingle ? 1 : Math.ceil(allThirdParty.length / 2);
  const disabledNow = allThirdParty.slice(0, mid);
  const otherHalf = allThirdParty.slice(mid);

  const applied = applyBundlesToProfile(dshHome, profileName, originalBundles, new Set(disabledNow));
  if (!applied.ok) return applied;

  const estimatedTotalSteps = Math.max(1, Math.ceil(Math.log2(allThirdParty.length)) + (allThirdParty.length > 1 ? 1 : 0));
  const state = {
    active: true,
    status: 'testing',
    profile: profileName,
    startedAt: new Date().toISOString(),
    snapshotId: preSnap.snapshot.id,
    originalBundles,
    coreBundles,
    allThirdParty,
    candidates: [...allThirdParty],
    disabledNow,
    otherHalf,
    enabledNow: allThirdParty.filter((p) => !disabledNow.includes(p)),
    verifyingSingle,
    step: 1,
    estimatedTotalSteps,
    history: [],
    culprit: null,
  };

  writeBisectFile(dshHome, state);
  appendSosLog(dshHome, 'INFO', 'bisect:start', {
    profile: profileName,
    totalPlugins: allThirdParty.length,
    step1Disabled: disabledNow.length,
    snapshotId: preSnap.snapshot.id,
  });

  return {
    ok: true,
    active: true,
    state,
    message: `已启动白屏二分排查（共 ${allThirdParty.length} 个第三方插件，预计最多 ${estimatedTotalSteps} 步）。第 1 步已暂时禁用 ${disabledNow.length} 个插件，请重启 DSH 后反馈是否恢复正常。`,
  };
}

export function stepPluginBisect(dshHome, { verdict } = {}) {
  if (verdict !== 'fixed' && verdict !== 'still-broken') {
    return { ok: false, error: '无效的排查反馈，请选择 fixed 或 still-broken' };
  }
  const state = readBisectFile(dshHome);
  if (!state) return { ok: false, error: '当前没有进行中的二分排查会话' };
  if (state.status !== 'testing') {
    return { ok: true, active: true, state, message: '本次二分排查已有结论，请选择收尾动作。' };
  }

  state.history.push({
    step: state.step,
    disabled: [...state.disabledNow],
    verdict,
    time: new Date().toISOString(),
  });

  if (state.verifyingSingle) {
    if (verdict === 'fixed') {
      state.status = 'found';
      state.culprit = state.disabledNow[0];
      state.candidates = [state.culprit];
    } else {
      state.status = 'inconclusive';
      state.culprit = null;
      state.candidates = [];
    }
    writeBisectFile(dshHome, state);
    appendSosLog(dshHome, 'INFO', 'bisect:verdict-final', { status: state.status, culprit: state.culprit, steps: state.step });
    return {
      ok: true,
      active: true,
      state,
      message: state.status === 'found'
        ? `🎯 已精准锁定元凶插件：${state.culprit}！点击下方按钮即可仅隔离它并恢复其余全部插件。`
        : '⚠️ 所有候选插件单独禁用后依然异常，说明白屏大概率不是单个第三方插件引起（可能是多插件组合冲突、核心运行时或 GPU 渲染异常）。建议一键全部还原。',
    };
  }

  const nextCandidates = verdict === 'fixed' ? [...state.disabledNow] : [...state.otherHalf];

  if (nextCandidates.length === 1) {
    if (verdict === 'fixed') {
      // Disabling this single plugin literally just fixed DSH -> confirmed culprit!
      state.status = 'found';
      state.culprit = nextCandidates[0];
      state.candidates = nextCandidates;
      writeBisectFile(dshHome, state);
      appendSosLog(dshHome, 'INFO', 'bisect:found', { culprit: state.culprit, steps: state.step });
      return {
        ok: true,
        active: true,
        state,
        message: `🎯 仅用 ${state.step} 步就精准锁定了元凶插件：${state.culprit}！`,
      };
    }
    // Never verified disabling nextCandidates[0] yet -> do 1 verification step
    state.step += 1;
    state.candidates = nextCandidates;
    state.verifyingSingle = true;
    state.disabledNow = [...nextCandidates];
    state.otherHalf = [];
    state.enabledNow = state.allThirdParty.filter((p) => !state.disabledNow.includes(p));
    const applied = applyBundlesToProfile(dshHome, state.profile, state.originalBundles, new Set(state.disabledNow));
    if (!applied.ok) return applied;
    writeBisectFile(dshHome, state);
    return {
      ok: true,
      active: true,
      state,
      message: `已缩小至最后 1 个嫌疑插件「${nextCandidates[0]}」，现已单独禁用它做最终验证。请重启 DSH 后反馈结果。`,
    };
  }

  // Continue binary split
  const mid = Math.ceil(nextCandidates.length / 2);
  state.step += 1;
  state.candidates = nextCandidates;
  state.verifyingSingle = false;
  state.disabledNow = nextCandidates.slice(0, mid);
  state.otherHalf = nextCandidates.slice(mid);
  state.enabledNow = state.allThirdParty.filter((p) => !state.disabledNow.includes(p));

  const applied = applyBundlesToProfile(dshHome, state.profile, state.originalBundles, new Set(state.disabledNow));
  if (!applied.ok) return applied;
  writeBisectFile(dshHome, state);
  appendSosLog(dshHome, 'INFO', 'bisect:step', {
    step: state.step,
    remainingCandidates: nextCandidates.length,
    disabledNow: state.disabledNow.length,
  });

  return {
    ok: true,
    active: true,
    state,
    message: `嫌疑范围已缩小至 ${nextCandidates.length} 个插件！第 ${state.step} 步已暂时禁用其中 ${state.disabledNow.length} 个，请重启 DSH 后继续反馈。`,
  };
}

export function finishPluginBisect(dshHome, { mode = 'abort-restore' } = {}) {
  const state = readBisectFile(dshHome);
  if (!state) return { ok: false, error: '当前没有进行中的二分排查会话' };

  if (mode === 'quarantine-culprit' && state.culprit) {
    const culprit = state.culprit;
    const applied = applyBundlesToProfile(dshHome, state.profile, state.originalBundles, new Set([culprit]));
    if (!applied.ok) return applied;

    const pkgPath = path.join(dshHome, 'profiles', state.profile, 'package.json');
    const pkgRes = readJsonSafe(pkgPath);
    const q = readQuarantine(dshHome);
    q.items[culprit] = {
      pluginName: culprit,
      profile: state.profile,
      originalIndex: state.originalBundles.indexOf(culprit),
      depSpec: pkgRes.ok ? (pkgRes.data?.dependencies?.[culprit] || null) : null,
      quarantinedAt: new Date().toISOString(),
      snapshotId: state.snapshotId,
      reason: 'bisect-culprit',
    };
    writeQuarantine(dshHome, q);
    removeBisectFile(dshHome);
    appendSosLog(dshHome, 'INFO', 'bisect:finish-quarantine', { culprit, restoredCount: state.allThirdParty.length - 1 });

    return {
      ok: true,
      mode: 'quarantine-culprit',
      culprit,
      snapshotId: state.snapshotId,
      message: `✅ 已仅隔离元凶插件「${culprit}」，并自动恢复其余 ${Math.max(0, state.allThirdParty.length - 1)} 个正常插件！请重启 DSH 享受正常环境。`,
    };
  }

  // Abort and restore exact original bundle list
  const applied = applyBundlesToProfile(dshHome, state.profile, state.originalBundles, new Set());
  if (!applied.ok) return applied;
  removeBisectFile(dshHome);
  appendSosLog(dshHome, 'INFO', 'bisect:finish-restore', { profile: state.profile });

  return {
    ok: true,
    mode: 'abort-restore',
    snapshotId: state.snapshotId,
    message: `↩️ 已结束二分排查并完整恢复原来的全部 ${state.allThirdParty.length} 个插件配置。`,
  };
}
