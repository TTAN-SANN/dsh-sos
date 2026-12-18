import path from 'node:path';
import {
  fileExists,
  readJsonSafe,
  readTextSafe,
  detectEnvironment,
  parseSemver,
  compareSemver,
  satisfiesRange,
  maskSensitive,
  appendSosLog,
} from './env.mjs';
import { listQuarantinedPlugins } from './repair.mjs';

const CORE_PEER_MAP = {
  '@deepseek-ai/cordis': 'cordis',
  '@deepseek-ai/schemastery': 'schemastery',
  '@deepseek-ai/dsh-base': 'dshBase',
  '@deepseek-ai/dsh-settings': 'dshSettings',
  '@deepseek-ai/dsh-client-runtime': 'dshClientRuntime',
  '@deepseek-ai/dsh-invariants': 'dshCore',
};

export function collectRuntimeCoreVersions(env) {
  const v = env.versions || {};
  const dshCore = v.desktopApp || v.desktopRuntime || v.dshBase || null;
  return {
    desktop: v.desktopApp || v.desktopRuntime || null,
    dshCore,
    cordis: v.cordis || null,
    schemastery: v.schemastery || null,
    dshBase: v.desktopApp || v.desktopRuntime || v.dshBase || null,
    dshSettings: v.desktopApp || v.desktopRuntime || v.dshSettings || null,
    dshClientRuntime: v.desktopApp || v.desktopRuntime || v.dshClientRuntime || null,
    cliDshBase: v.dshBase || null,
    node: process.version.replace(/^v/, ''),
  };
}

/**
 * Evaluates a plugin manifest (local or remote npm version) against current DSH core versions.
 * Returns 0-100 score + structured check details.
 */
export function scoreManifestCompatibility(manifest, coreVersions, flags = {}) {
  let score = 100;
  const checks = [];
  const reasons = [];

  if (!manifest || typeof manifest !== 'object') {
    return {
      score: 10,
      grade: 'incompatible',
      gradeLabel: '包信息异常',
      checks: [],
      reasons: ['无法读取插件 package.json'],
    };
  }

  const peers = manifest.peerDependencies || {};
  const peerMeta = manifest.peerDependenciesMeta || {};
  let checkedPeerCount = 0;

  for (const [peerPkg, reqRange] of Object.entries(peers)) {
    if (!peerPkg.startsWith('@deepseek-ai/')) continue;
    const isIndependentLib = peerPkg === '@deepseek-ai/cordis' || peerPkg === '@deepseek-ai/schemastery';
    const key = CORE_PEER_MAP[peerPkg] || 'dshCore';
    const actual = isIndependentLib ? (coreVersions[key] || null) : (coreVersions[key] || coreVersions.dshCore);
    const optional = Boolean(peerMeta[peerPkg]?.optional);
    checkedPeerCount++;

    if (!actual) {
      checks.push({ pkg: peerPkg, required: reqRange, actual: null, ok: true, unknown: true, optional });
      continue;
    }

    // For @deepseek-ai/dsh-* packages, accept match against either Desktop core version or CLI dsh-base
    let ok = satisfiesRange(actual, reqRange);
    if (!ok && peerPkg.startsWith('@deepseek-ai/dsh-') && coreVersions.cliDshBase) {
      ok = satisfiesRange(coreVersions.cliDshBase, reqRange);
    }

    checks.push({ pkg: peerPkg, required: reqRange, actual, ok, unknown: false, optional });

    if (!ok) {
      const isCordis = peerPkg === '@deepseek-ai/cordis';
      const penalty = optional ? 14 : (isCordis ? 40 : 30);
      score -= penalty;
      reasons.push(`${peerPkg} 要求 ${reqRange}，当前本机为 ${actual}${optional ? '（可选依赖）' : ''}`);
    }
  }

  // Check engines.node if declared
  if (manifest.engines?.node && coreVersions.node) {
    const nodeOk = satisfiesRange(coreVersions.node, manifest.engines.node);
    checks.push({ pkg: 'node', required: manifest.engines.node, actual: coreVersions.node, ok: nodeOk, unknown: false, optional: false });
    if (!nodeOk) {
      score -= 25;
      reasons.push(`Node 版本要求 ${manifest.engines.node}，当前为 ${coreVersions.node}`);
    }
  }

  // Soft hint if plugin injects internal web UI modules (slightly higher breakage sensitivity across major updates)
  const clientInject = Array.isArray(manifest.dsh?.client?.inject) ? manifest.dsh.client.inject : [];
  if (clientInject.length > 0 && checkedPeerCount === 0) {
    score -= 6;
    reasons.push(`注入 ${clientInject.length} 个前端 UI 服务且未声明核心版本范围`);
  }

  // Runtime crash / failure history signals (only for currently installed version)
  if (flags.crashSuspect) {
    score -= 40;
    reasons.push('近期崩溃日志直接提及该插件激活或加载异常');
  }
  if (flags.recentOpFailed) {
    score -= 10;
    reasons.push('近期插件安装/启停流水曾有失败记录');
  }
  if (manifest.deprecated) {
    score -= 20;
    reasons.push(`作者已标记废弃: ${String(manifest.deprecated).slice(0, 80)}`);
  }

  score = Math.max(0, Math.min(100, score));
  let grade = 'perfect';
  let gradeLabel = '完美适配';
  if (score < 45) {
    grade = 'incompatible';
    gradeLabel = '不适配';
  } else if (score < 72) {
    grade = 'risky';
    gradeLabel = '存在风险';
  } else if (score < 90) {
    grade = 'good';
    gradeLabel = '基本适配';
  }

  if (reasons.length === 0) {
    reasons.push(checkedPeerCount > 0 ? '所有声明的 DSH 核心依赖版本均完全匹配' : '轻量无严格核心版本冲突，适配性良好');
  }

  return { score, grade, gradeLabel, checks, reasons };
}

function collectCrashAndOpSignals(env) {
  const crashSuspects = new Set();
  const opFailed = new Set();

  for (const log of (env.crashLogs || []).slice(0, 5)) {
    const res = readTextSafe(log.path, 32768);
    if (!res.ok) continue;
    const wb = res.text.match(/Error:\s*web boot:\s*\d+\s*entry did not activate\s*\r?\n([^\r\n]+)/i);
    if (wb) crashSuspects.add(wb[1].split(':')[0].trim());
  }

  if (env.opsLogExists) {
    const res = readTextSafe(env.opsLogPath, 128 * 1024);
    if (res.ok) {
      for (const line of res.text.split(/\r?\n/).slice(-30)) {
        try {
          const op = JSON.parse(line)?.operation;
          if (op?.target && (op.application === 'failed' || op.errorCode) && op.errorCode !== 'already-installed') {
            opFailed.add(op.target);
          }
        } catch { /* ignore */ }
      }
    }
  }
  return { crashSuspects, opFailed };
}

function detectSourceType(depSpec) {
  const s = String(depSpec || '').trim();
  if (s.startsWith('link:')) return 'link';
  if (s.startsWith('file:')) return 'file';
  if (s.startsWith('git+') || s.startsWith('github:') || s.startsWith('http')) return 'git';
  return 'npm';
}

/**
 * Offline fast compatibility evaluation for all third-party plugins in the selected profile.
 */
export function evaluateInstalledPlugins(dshHome, options = {}) {
  const env = detectEnvironment({ dshHome, profile: options.profile, isolated: options.isolated });
  const profileName = env.selectedProfile;
  const profileDir = path.join(env.dshHome, 'profiles', profileName);
  const pkgRes = readJsonSafe(path.join(profileDir, 'package.json'));
  const coreVersions = collectRuntimeCoreVersions(env);

  if (!pkgRes.ok) {
    return { ok: false, error: `无法读取 Profile "${profileName}" 的 package.json`, coreVersions, plugins: [] };
  }

  const bundles = Array.isArray(pkgRes.data?.dsh?.profile?.bundles) ? pkgRes.data.dsh.profile.bundles : [];
  const deps = pkgRes.data?.dependencies || {};
  const quarantined = listQuarantinedPlugins(env.dshHome);
  const quarantinedSet = new Set(quarantined.map((q) => q.pluginName));
  const { crashSuspects, opFailed } = collectCrashAndOpSignals(env);

  const allPluginNames = new Set([
    ...bundles.filter((b) => typeof b === 'string' && !b.startsWith('@deepseek-ai/')),
    ...Object.keys(deps).filter((d) => !d.startsWith('@deepseek-ai/')),
  ]);

  const plugins = [];
  for (const name of allPluginNames) {
    const depSpec = deps[name] || null;
    const sourceType = detectSourceType(depSpec);
    const enabled = bundles.includes(name);
    const isQuarantined = quarantinedSet.has(name);

    const nmDir = path.join(profileDir, 'node_modules', ...name.split('/'));
    const sharedDir = path.join(env.sharedNodeModules, ...name.split('/'));
    const actualDir = fileExists(path.join(nmDir, 'package.json'))
      ? nmDir
      : (fileExists(path.join(sharedDir, 'package.json')) ? sharedDir : null);

    const pPkg = actualDir ? readJsonSafe(path.join(actualDir, 'package.json')) : { ok: false };
    const installedVersion = pPkg.ok ? (pPkg.data?.version || null) : null;
    const compat = pPkg.ok
      ? scoreManifestCompatibility(pPkg.data, coreVersions, {
          crashSuspect: crashSuspects.has(name),
          recentOpFailed: opFailed.has(name),
        })
      : {
          score: 0,
          grade: 'incompatible',
          gradeLabel: '未安装/损坏',
          checks: [],
          reasons: ['node_modules 中找不到该插件的 package.json'],
        };

    plugins.push({
      name,
      enabled,
      quarantined: isQuarantined,
      installedVersion,
      depSpec: depSpec ? maskSensitive(depSpec, env.dshHome) : null,
      sourceType,
      canAutoSwitch: sourceType === 'npm',
      description: pPkg.ok ? String(pPkg.data?.description || '').slice(0, 120) : '',
      compat,
      online: null, // filled when online check runs
    });
  }

  // Sort lowest score first so risky/incompatible plugins surface at the top!
  plugins.sort((a, b) => (a.compat.score - b.compat.score) || a.name.localeCompare(b.name));

  return {
    ok: true,
    profile: profileName,
    coreVersions,
    plugins,
  };
}

function getRegistryCandidates() {
  const list = [];
  const customReg = (process.env.DSH_SOS_REGISTRY || process.env.DSH_DOCTOR_REGISTRY || '').trim();
  if (customReg) {
    list.push(customReg.replace(/\/+$/, ''));
  }
  // Prefer npmmirror first in CN environments, fall back to official npmjs
  list.push('https://registry.npmmirror.com', 'https://registry.npmjs.org');
  return [...new Set(list)];
}

async function fetchPackument(pkgName, registries = getRegistryCandidates()) {
  const encoded = encodeURIComponent(pkgName).replace(/^%40/, '@');
  let lastErr = '';
  for (const reg of registries) {
    const url = `${reg}/${encoded}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (resp.status === 404) {
        lastErr = `404 (${reg})`;
        continue;
      }
      if (!resp.ok) {
        lastErr = `HTTP ${resp.status} (${reg})`;
        continue;
      }
      const data = await resp.json();
      if (data && data.versions && typeof data.versions === 'object') {
        return { ok: true, registry: reg, data };
      }
    } catch (err) {
      lastErr = err?.message || String(err);
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: lastErr || '无法连接 npm 源' };
}

/**
 * Queries npm registry for a single package and finds the best-matching version for current DSH.
 */
export async function findBestCompatibleVersion(pkgName, currentVersion, coreVersions, options = {}) {
  const packRes = options.packument
    ? { ok: true, registry: 'mock', data: options.packument }
    : await fetchPackument(pkgName, options.registries);

  if (!packRes.ok) {
    return { ok: false, error: packRes.error };
  }

  const data = packRes.data;
  const times = data.time || {};
  const latestTag = data['dist-tags']?.latest || null;

  const allVersions = Object.entries(data.versions || {})
    .map(([ver, manifest]) => ({ ver, parsed: parseSemver(ver), manifest }))
    .filter((x) => x.parsed !== null)
    .filter((x) => !(x.parsed.major === 0 && x.parsed.minor === 0 && x.parsed.patch === 0 && x.parsed.pre));

  // Sort newest semver first
  allVersions.sort((a, b) => compareSemver(b.parsed, a.parsed));

  // Evaluate latest 60 versions (plenty to cover major/minor compatibility history)
  const evaluated = allVersions.slice(0, 60).map((item) => {
    const evalRes = scoreManifestCompatibility(item.manifest, coreVersions);
    const isPre = Boolean(item.parsed.pre);
    return {
      version: item.ver,
      isPre,
      isLatest: item.ver === latestTag,
      publishedAt: times[item.ver] || null,
      score: evalRes.score,
      grade: evalRes.grade,
      gradeLabel: evalRes.gradeLabel,
      reasons: evalRes.reasons,
      checks: evalRes.checks,
    };
  });

  if (evaluated.length === 0) {
    return { ok: false, error: '未找到可用的发布版本' };
  }

  // Pick best version: highest compatibility score -> prefer stable over prerelease -> newest semver
  const ranked = [...evaluated].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.isPre !== b.isPre) return a.isPre ? 1 : -1;
    return compareSemver(parseSemver(b.version), parseSemver(a.version));
  });

  const best = ranked[0];
  const curParsed = parseSemver(currentVersion);
  const bestParsed = parseSemver(best.version);

  let recommendedAction = 'optimal';
  let actionLabel = '当前已是最适配版本';
  if (curParsed && bestParsed) {
    const cmp = compareSemver(bestParsed, curParsed);
    if (cmp > 0) {
      recommendedAction = 'upgrade';
      actionLabel = `可升级至最适配版 v${best.version}`;
    } else if (cmp < 0) {
      recommendedAction = 'downgrade';
      actionLabel = `建议回退至最适配版 v${best.version}`;
    } else if (best.score < 72) {
      recommendedAction = 'best-available';
      actionLabel = '当前已是已知最高适配版本';
    }
  } else if (best.version !== currentVersion) {
    recommendedAction = 'upgrade';
    actionLabel = `切换至最适配版 v${best.version}`;
  }

  // Build concise candidate list (best + latest + recent top versions, deduped, max 8)
  const seen = new Set();
  const candidates = [];
  for (const c of [best, ...evaluated]) {
    if (seen.has(c.version)) continue;
    seen.add(c.version);
    candidates.push({
      version: c.version,
      score: c.score,
      grade: c.grade,
      gradeLabel: c.gradeLabel,
      isLatest: c.isLatest,
      publishedAt: c.publishedAt,
      reason: c.reasons[0] || '',
    });
    if (candidates.length >= 8) break;
  }

  return {
    ok: true,
    registry: packRes.registry,
    latestVersion: latestTag || evaluated[0].version,
    bestVersion: best.version,
    bestScore: best.score,
    bestGrade: best.grade,
    bestGradeLabel: best.gradeLabel,
    bestReason: best.reasons[0] || '',
    recommendedAction,
    actionLabel,
    candidates,
  };
}

/**
 * Concurrently evaluates all npm plugins in a profile against online registry to recommend upgrades/downgrades.
 */
export async function checkAllPluginsOnline(dshHome, options = {}) {
  const base = evaluateInstalledPlugins(dshHome, options);
  if (!base.ok) return base;

  const targets = base.plugins.filter((p) => p.canAutoSwitch);
  const concurrency = 5;
  let cursor = 0;

  async function worker() {
    while (cursor < targets.length) {
      const p = targets[cursor++];
      p.online = await findBestCompatibleVersion(p.name, p.installedVersion, base.coreVersions, options);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));

  // Re-sort: actionable mismatches (downgrade/upgrade with low local score) first, then upgrades, then optimal
  const priorityOf = (p) => {
    if (p.compat.score < 72) return 0;
    if (p.online?.ok && p.online.recommendedAction === 'downgrade') return 1;
    if (p.online?.ok && p.online.recommendedAction === 'upgrade') return 2;
    return 3;
  };
  base.plugins.sort((a, b) => (priorityOf(a) - priorityOf(b)) || (a.compat.score - b.compat.score) || a.name.localeCompare(b.name));

  if (!options.isolated) {
    appendSosLog(dshHome, 'INFO', 'compat:online-check', {
      profile: base.profile,
      checked: targets.length,
      upgradable: targets.filter((p) => p.online?.recommendedAction === 'upgrade').length,
      downgradable: targets.filter((p) => p.online?.recommendedAction === 'downgrade').length,
    });
  }

  return base;
}
