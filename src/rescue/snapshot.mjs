import fs from 'node:fs';
import path from 'node:path';
import {
  sha256,
  fileExists,
  isValidProfileName,
  migrateLegacyDoctorData,
  readTextSafe,
  readJsonSafe,
  writeFileAtomic,
  countSessionsInDir,
  detectEnvironment,
} from './env.mjs';

const MAX_SNAPSHOTS = 20;

export function getSnapshotsRoot(dshHome) {
  return path.join(dshHome, 'dsh-sos', 'snapshots');
}

function collectProfileFiles(dshHome, profileName) {
  if (!isValidProfileName(profileName)) return {};
  const profileDir = path.join(dshHome, 'profiles', profileName);
  const targets = [
    { key: `profiles/${profileName}/package.json`, fullPath: path.join(profileDir, 'package.json') },
    { key: `profiles/${profileName}/cordis.patch.yml`, fullPath: path.join(profileDir, 'cordis.patch.yml') },
    { key: `profiles/${profileName}/cordis.yml`, fullPath: path.join(profileDir, 'cordis.yml') },
  ];
  const files = {};
  for (const t of targets) {
    if (!fileExists(t.fullPath)) continue;
    const res = readTextSafe(t.fullPath, 2 * 1024 * 1024);
    if (res.ok) {
      files[t.key] = {
        content: res.text,
        sha256: sha256(res.text),
        size: res.size,
      };
    }
  }
  return files;
}

function collectStorageFiles(dshHome) {
  const targets = [
    { key: 'storages/workspace.json', fullPath: path.join(dshHome, 'storages', 'workspace.json') },
  ];
  const files = {};
  for (const t of targets) {
    if (!fileExists(t.fullPath)) continue;
    const res = readTextSafe(t.fullPath, 4 * 1024 * 1024);
    if (res.ok) {
      files[t.key] = {
        content: res.text,
        sha256: sha256(res.text),
        size: res.size,
      };
    }
  }
  return files;
}

export function listSnapshots(dshHome) {
  migrateLegacyDoctorData(dshHome);
  const root = getSnapshotsRoot(dshHome);
  if (!fileExists(root)) return [];
  const items = [];
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(root, entry.name, 'manifest.json');
      const m = readJsonSafe(manifestPath);
      if (m.ok && m.data) {
        items.push({
          ...m.data,
          dir: path.join(root, entry.name),
        });
      }
    }
  } catch { /* ignore */ }
  items.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
  return items;
}

/**
 * Creates a snapshot of key DSH profile & storage files.
 * Deduplicates `known-good` snapshots if identical to the latest `known-good` snapshot.
 */
export function createSnapshot(dshHome, options = {}) {
  const kind = options.kind || 'manual'; // 'known-good' | 'pre-repair' | 'manual'
  const note = options.note || '';
  const env = detectEnvironment({ dshHome, profile: options.profile });
  const profileNames = options.allProfiles
    ? env.profiles.map((p) => p.name)
    : [env.selectedProfile];

  const files = { ...collectStorageFiles(dshHome) };
  for (const pname of profileNames) {
    Object.assign(files, collectProfileFiles(dshHome, pname));
  }

  const fingerprintSource = Object.keys(files)
    .sort()
    .map((k) => `${k}:${files[k].sha256}`)
    .join('\n');
  const fingerprint = sha256(fingerprintSource);

  // Deduplicate known-good snapshots when nothing changed
  if (kind === 'known-good' && !options.force) {
    const existing = listSnapshots(dshHome).filter((s) => s.kind === 'known-good');
    if (existing[0] && existing[0].fingerprint === fingerprint) {
      return { ok: true, deduplicated: true, snapshot: existing[0] };
    }
  }

  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const id = `${stamp}-${kind}`;
  const snapDir = path.join(getSnapshotsRoot(dshHome), id);
  fs.mkdirSync(snapDir, { recursive: true });

  const fileIndex = {};
  for (const [relKey, info] of Object.entries(files)) {
    const dest = path.join(snapDir, 'files', relKey);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, info.content, 'utf8');
    fileIndex[relKey] = { sha256: info.sha256, size: info.size };
  }

  const sessions = countSessionsInDir(dshHome);
  const manifest = {
    id,
    kind,
    note,
    createdAt: now.toISOString(),
    createdAtMs: now.getTime(),
    profile: env.selectedProfile,
    profilesCaptured: profileNames,
    dshHome,
    versions: env.versions,
    sessionCount: sessions.count,
    fingerprint,
    files: fileIndex,
  };
  writeFileAtomic(path.join(snapDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  // Prune old snapshots beyond MAX_SNAPSHOTS (always keep at least 3 known-good & 3 pre-repair)
  pruneSnapshots(dshHome);

  return { ok: true, deduplicated: false, snapshot: { ...manifest, dir: snapDir } };
}

function pruneSnapshots(dshHome) {
  const all = listSnapshots(dshHome);
  if (all.length <= MAX_SNAPSHOTS) return;
  const keep = new Set();
  const byKind = { 'known-good': 0, 'pre-repair': 0, manual: 0 };
  for (const s of all) {
    if (keep.size < MAX_SNAPSHOTS) {
      keep.add(s.id);
      byKind[s.kind] = (byKind[s.kind] || 0) + 1;
    } else if ((s.kind === 'known-good' || s.kind === 'pre-repair') && (byKind[s.kind] || 0) < 3) {
      keep.add(s.id);
      byKind[s.kind] = (byKind[s.kind] || 0) + 1;
    }
  }
  for (const s of all) {
    if (!keep.has(s.id)) {
      try { fs.rmSync(s.dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

export function diffWithLatestSnapshot(dshHome, profileName) {
  if (!isValidProfileName(profileName)) {
    return { hasBaseline: false, baseline: null, changes: [] };
  }
  const snapshots = listSnapshots(dshHome);
  const baseline = snapshots.find((s) => s.kind === 'known-good') || snapshots[0];
  if (!baseline) {
    return { hasBaseline: false, baseline: null, changes: [] };
  }

  const changes = [];
  const pkgKey = `profiles/${profileName}/package.json`;
  const patchKey = `profiles/${profileName}/cordis.patch.yml`;
  const wsKey = 'storages/workspace.json';

  // Compare package.json bundles & deps
  const snapPkgPath = path.join(baseline.dir, 'files', pkgKey);
  const curPkgPath = path.join(dshHome, pkgKey);
  const snapPkg = readJsonSafe(snapPkgPath);
  const curPkg = readJsonSafe(curPkgPath);

  if (snapPkg.ok && curPkg.ok) {
    const oldBundles = new Set(snapPkg.data?.dsh?.profile?.bundles || []);
    const newBundles = new Set(curPkg.data?.dsh?.profile?.bundles || []);
    const addedBundles = [...newBundles].filter((x) => !oldBundles.has(x));
    const removedBundles = [...oldBundles].filter((x) => !newBundles.has(x));

    const oldDeps = snapPkg.data?.dependencies || {};
    const newDeps = curPkg.data?.dependencies || {};
    const changedDeps = [];
    for (const k of new Set([...Object.keys(oldDeps), ...Object.keys(newDeps)])) {
      if (oldDeps[k] !== newDeps[k]) {
        changedDeps.push({ pkg: k, before: oldDeps[k] || null, after: newDeps[k] || null });
      }
    }

    if (addedBundles.length || removedBundles.length || changedDeps.length) {
      changes.push({
        file: pkgKey,
        addedBundles,
        removedBundles,
        changedDeps,
      });
    }
  } else if (snapPkg.ok && !curPkg.ok) {
    changes.push({ file: pkgKey, status: 'corrupted_or_missing', error: curPkg.parseError || curPkg.error });
  }

  // Compare cordis.patch.yml
  const snapPatch = readTextSafe(path.join(baseline.dir, 'files', patchKey));
  const curPatch = readTextSafe(path.join(dshHome, patchKey));
  if (snapPatch.ok && curPatch.ok && sha256(snapPatch.text) !== sha256(curPatch.text)) {
    const oldLines = snapPatch.text.split(/\r?\n/);
    const newLines = curPatch.text.split(/\r?\n/);
    const oldSet = new Set(oldLines);
    const newSet = new Set(newLines);
    changes.push({
      file: patchKey,
      addedLines: newLines.filter((l) => l.trim() && !oldSet.has(l)).slice(0, 30),
      removedLines: oldLines.filter((l) => l.trim() && !newSet.has(l)).slice(0, 30),
    });
  }

  // Compare workspace.json
  const snapWs = readJsonSafe(path.join(baseline.dir, 'files', wsKey));
  const curWs = readJsonSafe(path.join(dshHome, wsKey));
  if (snapWs.ok && curWs.ok) {
    const oldWsCount = (snapWs.data?.global?.workspaceIds || []).length;
    const newWsCount = (curWs.data?.global?.workspaceIds || []).length;
    const countSessionsInWs = (ws) => {
      let total = 0;
      for (const id of ws?.global?.workspaceIds || []) {
        total += (ws?.tables?.workspaces?.[id]?.sessionIds || []).length;
      }
      return total;
    };
    const oldWsSessions = countSessionsInWs(snapWs.data);
    const newWsSessions = countSessionsInWs(curWs.data);
    if (oldWsCount !== newWsCount || oldWsSessions !== newWsSessions) {
      changes.push({
        file: wsKey,
        workspacesBefore: oldWsCount,
        workspacesAfter: newWsCount,
        sessionsIndexedBefore: oldWsSessions,
        sessionsIndexedAfter: newWsSessions,
      });
    }
  } else if (snapWs.ok && !curWs.ok) {
    changes.push({ file: wsKey, status: 'corrupted_or_missing', error: curWs.parseError || curWs.error });
  }

  const currentSessionCount = countSessionsInDir(dshHome).count;
  const sessionDelta = currentSessionCount - (baseline.sessionCount || 0);

  return {
    hasBaseline: true,
    baseline: {
      id: baseline.id,
      kind: baseline.kind,
      createdAt: baseline.createdAt,
      versions: baseline.versions,
      sessionCount: baseline.sessionCount,
    },
    currentSessionCount,
    sessionDelta,
    changes,
  };
}
