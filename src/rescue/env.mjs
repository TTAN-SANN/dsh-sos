import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import child_process from 'node:child_process';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';

try { dns.setDefaultResultOrder('ipv4first'); } catch { /* ignore */ }

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function fileExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p);
  } catch {
    return false;
  }
}

export function lstatSafe(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

export function statSafe(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

const SAFE_PROFILE_NAME_RE = /^(?!.*[. ]$)[\w.-]+$/;

export function isValidProfileName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name === '.' || name === '..') return false;
  return SAFE_PROFILE_NAME_RE.test(name);
}

export function isPathInsideDir(parentDir, targetPath, { allowEqual = false, followSymlinks = true } = {}) {
  if (!parentDir || !targetPath) return false;
  const checkPair = (base, target) => {
    const rel = path.relative(base, target);
    if (rel === '') return Boolean(allowEqual);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
      return false;
    }
    if (path.isAbsolute(rel)) return false;
    return true;
  };

  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!checkPair(resolvedParent, resolvedTarget)) return false;

  if (followSymlinks) {
    try {
      const realParent = fs.realpathSync(resolvedParent);
      const realTarget = fs.realpathSync(resolvedTarget);
      if (!checkPair(realParent, realTarget)) return false;
    } catch {
      // If either path does not yet exist on disk, logical containment check above already ran
    }
  }
  return true;
}

export function hasUtf8Bom(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(3);
      const n = fs.readSync(fd, buf, 0, 3, 0);
      return n === 3 && buf.equals(UTF8_BOM);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function readTextSafe(filePath, maxBytes = 2 * 1024 * 1024) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { ok: false, error: 'Not a regular file' };
    const bom = hasUtf8Bom(filePath);
    let text;
    if (st.size > maxBytes) {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(maxBytes);
        fs.readSync(fd, buf, 0, maxBytes, Math.max(0, st.size - maxBytes));
        text = buf.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true, text: text.replace(/^\uFEFF/, ''), bom, truncated: true, size: st.size, mtimeMs: st.mtimeMs };
    }
    text = fs.readFileSync(filePath, 'utf8');
    return { ok: true, text: text.replace(/^\uFEFF/, ''), bom, truncated: false, size: st.size, mtimeMs: st.mtimeMs };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export function readJsonSafe(filePath) {
  const res = readTextSafe(filePath);
  if (!res.ok) return res;
  try {
    return { ok: true, data: JSON.parse(res.text), bom: res.bom, raw: res.text, size: res.size, mtimeMs: res.mtimeMs };
  } catch (err) {
    return { ok: false, parseError: err?.message || String(err), bom: res.bom, raw: res.text, size: res.size };
  }
}

export function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.dsh-sos-tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export function resolveDshHomePath(explicitPath) {
  if (explicitPath && String(explicitPath).trim()) {
    return path.resolve(expandTilde(String(explicitPath).trim()));
  }
  const envHome = process.env.DSH_HOME;
  if (envHome && envHome.trim()) {
    return path.resolve(expandTilde(envHome.trim()));
  }
  return path.join(os.homedir(), '.dsh');
}

export function expandTilde(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function getDesktopDataDirs() {
  const home = os.homedir();
  const dirs = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    dirs.push(
      path.join(appData, '@deepseek-ai', 'dsh-desktop'),
      path.join(appData, 'dsh-desktop'),
      path.join(appData, 'DSH Desktop'),
      path.join(localAppData, '@deepseek-ai', 'dsh-desktop'),
    );
  } else if (process.platform === 'darwin') {
    dirs.push(
      path.join(home, 'Library', 'Application Support', '@deepseek-ai', 'dsh-desktop'),
      path.join(home, 'Library', 'Application Support', 'dsh-desktop'),
      path.join(home, 'Library', 'Application Support', 'DSH Desktop'),
      path.join(home, 'Library', 'Logs', '@deepseek-ai', 'dsh-desktop'),
      path.join(home, 'Library', 'Logs', 'dsh-desktop'),
    );
  } else {
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    dirs.push(
      path.join(xdgConfig, '@deepseek-ai', 'dsh-desktop'),
      path.join(xdgConfig, 'dsh-desktop'),
      path.join(home, '.local', 'share', 'dsh-desktop'),
    );
  }
  return [...new Set(dirs)];
}

export function countSessionsInDir(dshHome) {
  const sessionsDir = path.join(dshHome, 'sessions');
  if (!fileExists(sessionsDir)) return { count: 0, buckets: 0, latestMtimeMs: 0, sampleIds: [] };
  let count = 0;
  let buckets = 0;
  let latestMtimeMs = 0;
  const sampleIds = [];
  try {
    for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === '_trash' || entry.name.startsWith('.')) continue;
      buckets++;
      const bucketPath = path.join(sessionsDir, entry.name);
      try {
        for (const sub of fs.readdirSync(bucketPath, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue;
          count++;
          if (sampleIds.length < 20) sampleIds.push(sub.name);
          const st = statSafe(path.join(bucketPath, sub.name));
          if (st && st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return { count, buckets, latestMtimeMs, sampleIds };
}

export function discoverDshHomes(activeDshHome, options = {}) {
  const home = os.homedir();
  const candidates = new Set([path.resolve(activeDshHome)]);
  if (!options.isolated) {
    candidates.add(path.join(home, '.dsh'));
    if (process.env.DSH_HOME && process.env.DSH_HOME.trim()) {
      candidates.add(path.resolve(expandTilde(process.env.DSH_HOME.trim())));
    }
    if (process.platform === 'win32') {
      const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
      const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      candidates.add(path.join(appData, 'npm', '.dsh'));
      candidates.add(path.join(appData, '.dsh'));
      candidates.add(path.join(localAppData, '.dsh'));
    }
    // Also check parent directories of cwd for portable `.dsh`
    try {
      const cwd = process.cwd();
      candidates.add(path.join(cwd, '.dsh'));
      candidates.add(path.join(path.dirname(cwd), '.dsh'));
    } catch { /* ignore */ }
  }

  const results = [];
  for (const dir of candidates) {
    if (!fileExists(dir)) continue;
    const st = statSafe(dir);
    if (!st || !st.isDirectory()) continue;
    const sessions = countSessionsInDir(dir);
    const hasProfiles = fileExists(path.join(dir, 'profiles'));
    const hasWorkspace = fileExists(path.join(dir, 'storages', 'workspace.json'));
    const hasCredentials = fileExists(path.join(dir, '.credentials.yaml'));
    const profiles = [];
    if (hasProfiles) {
      try {
        for (const e of fs.readdirSync(path.join(dir, 'profiles'), { withFileTypes: true })) {
          if (e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')) {
            if (fileExists(path.join(dir, 'profiles', e.name, 'package.json'))) {
              profiles.push(e.name);
            }
          }
        }
      } catch { /* ignore */ }
    }
    results.push({
      path: dir,
      isActive: path.resolve(dir).toLowerCase() === path.resolve(activeDshHome).toLowerCase(),
      isDefault: path.resolve(dir).toLowerCase() === path.resolve(path.join(home, '.dsh')).toLowerCase(),
      sessionCount: sessions.count,
      latestSessionMtimeMs: sessions.latestMtimeMs,
      hasProfiles,
      profiles,
      hasWorkspace,
      hasCredentials,
    });
  }
  return results;
}

export function findBundledTools(dshHome) {
  const runtimeDir = path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime');
  const runtimeJson = readJsonSafe(path.join(runtimeDir, 'runtime.json'));
  const nodeBin = process.platform === 'win32'
    ? path.join(runtimeDir, 'dependencies', 'node', 'bin', 'node.exe')
    : path.join(runtimeDir, 'dependencies', 'node', 'bin', 'node');
  const pnpmScript = path.join(runtimeDir, 'dependencies', 'pnpm', 'bin', 'pnpm.cjs');
  const pnpmMjs = path.join(runtimeDir, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs');

  return {
    runtimeDir,
    runtimeExists: fileExists(runtimeDir),
    runtimeInfo: runtimeJson.ok ? runtimeJson.data : null,
    bundledNode: fileExists(nodeBin) ? nodeBin : null,
    bundledPnpmScript: fileExists(pnpmScript) ? pnpmScript : (fileExists(pnpmMjs) ? pnpmMjs : null),
  };
}

export function detectProfiles(dshHome) {
  const profilesRoot = path.join(dshHome, 'profiles');
  if (!fileExists(profilesRoot)) return [];
  const profiles = [];
  try {
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const dir = path.join(profilesRoot, entry.name);
      const pkgPath = path.join(dir, 'package.json');
      const patchPath = path.join(dir, 'cordis.patch.yml');
      const cordisYmlPath = path.join(dir, 'cordis.yml');
      if (!fileExists(pkgPath) && !fileExists(cordisYmlPath)) continue;
      const pkg = readJsonSafe(pkgPath);
      const bundles = pkg.ok && Array.isArray(pkg.data?.dsh?.profile?.bundles)
        ? pkg.data.dsh.profile.bundles
        : [];
      profiles.push({
        name: entry.name,
        dir,
        pkgPath,
        patchPath,
        cordisYmlPath,
        pkgValid: pkg.ok,
        bundleCount: bundles.length,
        hasPatch: fileExists(patchPath),
        mtimeMs: Math.max(statSafe(pkgPath)?.mtimeMs || 0, statSafe(patchPath)?.mtimeMs || 0),
      });
    }
  } catch { /* ignore */ }
  // Prefer `desktop`, then `web`, then highest bundleCount
  profiles.sort((a, b) => {
    if (a.name === 'desktop') return -1;
    if (b.name === 'desktop') return 1;
    if (b.bundleCount !== a.bundleCount) return b.bundleCount - a.bundleCount;
    return b.mtimeMs - a.mtimeMs;
  });
  return profiles;
}

function queryWindowsDesktopInstall() {
  if (process.platform !== 'win32') return null;
  const regKeys = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  const searchTerms = ['DeepSeek Harness', 'DSH Desktop', 'dsh-desktop'];
  for (const term of searchTerms) {
    for (const rootKey of regKeys) {
      const r = runCommandSafe('reg', ['query', rootKey, '/s', '/f', term, '/d'], { timeoutMs: 4000 });
      if (!r.ok || !r.stdout) continue;
      const keyMatch = r.stdout.match(/^(HKEY_[^\r\n]+)/m);
      if (!keyMatch) continue;
      const subKey = keyMatch[1].trim();
      const detail = runCommandSafe('reg', ['query', subKey], { timeoutMs: 3000 });
      if (!detail.ok || !detail.stdout) continue;
      const locMatch = detail.stdout.match(/InstallLocation\s+REG_SZ\s+([^\r\n]+)/i);
      const verMatch = detail.stdout.match(/DisplayVersion\s+REG_SZ\s+([^\r\n]+)/i);
      const iconMatch = detail.stdout.match(/DisplayIcon\s+REG_SZ\s+["']?([^"',\r\n]+)/i);
      const installDir = (locMatch && locMatch[1].trim())
        || (iconMatch ? path.dirname(iconMatch[1].trim()) : null);
      if (installDir && fileExists(installDir)) {
        return {
          installDir,
          version: verMatch ? verMatch[1].trim() : null,
          source: 'windows-registry',
        };
      }
    }
  }
  return null;
}

export function readFileFromAsar(asarPath, relPath) {
  try {
    if (!asarPath || !fileExists(asarPath)) return null;
    const fd = fs.openSync(asarPath, 'r');
    try {
      const hdr = Buffer.alloc(16);
      if (fs.readSync(fd, hdr, 0, 16, 0) < 16) return null;
      const picklePayloadSize = hdr.readUInt32LE(4);
      const jsonSize = hdr.readUInt32LE(12);
      if (jsonSize <= 0 || jsonSize > 32 * 1024 * 1024) return null;
      const dataOffset = 8 + picklePayloadSize;
      const jsonBuf = Buffer.alloc(jsonSize);
      fs.readSync(fd, jsonBuf, 0, jsonSize, 16);
      const tree = JSON.parse(jsonBuf.toString('utf8'));
      let node = tree;
      for (const seg of relPath.split('/').filter(Boolean)) {
        node = node?.files?.[seg];
        if (!node) return null;
      }
      if (!node || typeof node.size !== 'number' || node.offset === undefined || node.size > 2 * 1024 * 1024) return null;
      const out = Buffer.alloc(node.size);
      fs.readSync(fd, out, 0, node.size, dataOffset + Number(node.offset));
      return out.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function detectDesktopAppInfo(crashLogs) {
  const candidates = []; // { dir, versionHint, source }

  // 1. Windows Registry uninstall entry (works even with 0 crash logs & custom install drive)
  const regInfo = queryWindowsDesktopInstall();
  if (regInfo) {
    candidates.push({
      resourcesDir: path.join(regInfo.installDir, 'resources'),
      versionHint: regInfo.version,
      source: regInfo.source,
    });
  }

  // 2. Infer from recent crash logs (e.g. file:///D:/DSH/resources/app/lib/main.js)
  for (const log of (crashLogs || []).slice(0, 5)) {
    const res = readTextSafe(log.path, 16384);
    if (!res.ok) continue;
    const m = res.text.match(/file:\/\/\/([A-Za-z]:\/[^)\s'"]+?\/resources)\/app(?:\.asar)?\//i)
      || res.text.match(/file:\/\/(\/[^)\s'"]+?\/resources)\/app(?:\.asar)?\//i);
    if (m && m[1]) {
      candidates.push({
        resourcesDir: decodeURIComponent(m[1]),
        versionHint: null,
        source: 'crash-log',
      });
    }
  }

  // 3. Common OS install paths
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    for (const p of [
      path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources'),
      path.join(localAppData, 'Programs', 'dsh-desktop', 'resources'),
      path.join(localAppData, 'Programs', 'DSH Desktop', 'resources'),
      'C:\\Program Files\\DeepSeek Harness\\resources',
      'C:\\Program Files\\DSH Desktop\\resources',
      'D:\\DSH\\resources',
    ]) {
      candidates.push({ resourcesDir: p, versionHint: null, source: 'default-path' });
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      { resourcesDir: '/Applications/DeepSeek Harness.app/Contents/Resources', versionHint: null, source: 'default-path' },
      { resourcesDir: '/Applications/DSH Desktop.app/Contents/Resources', versionHint: null, source: 'default-path' },
    );
  } else {
    candidates.push(
      { resourcesDir: '/opt/DeepSeek Harness/resources', versionHint: null, source: 'default-path' },
      { resourcesDir: '/opt/dsh-desktop/resources', versionHint: null, source: 'default-path' },
    );
  }

  for (const c of candidates) {
    const unpackedApp = path.join(c.resourcesDir, 'app');
    const unpackedPkg = path.join(unpackedApp, 'package.json');
    if (fileExists(unpackedPkg)) {
      const pkg = readJsonSafe(unpackedPkg);
      return {
        mode: 'unpacked',
        resourcesDir: c.resourcesDir,
        appDir: unpackedApp,
        nodeModulesDir: path.join(unpackedApp, 'node_modules'),
        version: (pkg.ok && pkg.data?.version) || c.versionHint || null,
        source: c.source,
      };
    }
    const asarFile = path.join(c.resourcesDir, 'app.asar');
    if (fileExists(asarFile)) {
      const unpackedNm = path.join(c.resourcesDir, 'app.asar.unpacked', 'node_modules');
      let asarVersion = c.versionHint || null;
      const asarPkgTxt = readFileFromAsar(asarFile, 'package.json');
      if (asarPkgTxt) {
        try { asarVersion = JSON.parse(asarPkgTxt)?.version || asarVersion; } catch { /* ignore */ }
      }
      return {
        mode: 'asar',
        resourcesDir: c.resourcesDir,
        appDir: asarFile,
        asarPath: asarFile,
        nodeModulesDir: fileExists(unpackedNm) ? unpackedNm : null,
        version: asarVersion,
        source: c.source,
      };
    }
  }
  return null;
}

export function getSosLogPath(dshHome) {
  return path.join(dshHome, 'dsh-sos', 'sos.log');
}

export function appendSosLog(dshHome, level, event, details = '') {
  try {
    if (!dshHome || !fileExists(dshHome)) return;
    const logPath = getSosLogPath(dshHome);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    // Rotate if > 512 KB
    const st = statSafe(logPath);
    if (st && st.size > 512 * 1024) {
      const content = fs.readFileSync(logPath, 'utf8');
      fs.writeFileSync(logPath, content.slice(-256 * 1024), 'utf8');
    }
    const stamp = new Date().toISOString();
    const detailText = typeof details === 'string'
      ? details
      : JSON.stringify(details);
    const safeLine = `[${stamp}] [${String(level || 'INFO').toUpperCase()}] ${event}${detailText ? ' | ' + maskSensitive(detailText, dshHome) : ''}\n`;
    fs.appendFileSync(logPath, safeLine, 'utf8');
  } catch { /* never break callers */ }
}

export function readSosLog(dshHome, maxLines = 200) {
  const logPath = getSosLogPath(dshHome);
  if (!fileExists(logPath)) return { ok: true, content: '（暂无 DSH SOS 运行日志，执行体检或修复后会自动记录在此）', path: maskSensitive(logPath, dshHome) };
  const res = readTextSafe(logPath, 256 * 1024);
  if (!res.ok) return { ok: false, error: res.error };
  const lines = res.text.split(/\r?\n/);
  const tail = lines.slice(-maxLines).join('\n').trim();
  return { ok: true, content: maskSensitive(tail, dshHome), path: maskSensitive(logPath, dshHome) };
}

const __migratedDshHomes = new Set();

/**
 * One-time, copy-only migration from legacy `$DSH_HOME/dsh-doctor/` to `$DSH_HOME/dsh-sos/`.
 * Never deletes or modifies anything inside the legacy `dsh-doctor/` directory.
 */
export function migrateLegacyDoctorData(dshHome) {
  try {
    if (!dshHome || !fileExists(dshHome)) return { migrated: false };
    const resolvedHome = path.resolve(dshHome);
    if (__migratedDshHomes.has(resolvedHome)) return { migrated: false, cached: true };

    const legacyDir = path.join(resolvedHome, 'dsh-doctor');
    const newDir = path.join(resolvedHome, 'dsh-sos');
    const markerPath = path.join(newDir, '.migrated-from-dsh-doctor');

    if (fileExists(markerPath)) {
      __migratedDshHomes.add(resolvedHome);
      return { migrated: false, alreadyMigrated: true };
    }
    if (!fileExists(legacyDir)) {
      return { migrated: false, noLegacy: true };
    }

    fs.mkdirSync(newDir, { recursive: true });
    let copiedSnapshots = 0;
    let mergedQuarantine = 0;
    let copiedBisect = false;
    let copiedLog = false;

    // 1. Copy snapshots (skip any snapshot ID already present in dsh-sos/snapshots)
    const legacySnaps = path.join(legacyDir, 'snapshots');
    const newSnaps = path.join(newDir, 'snapshots');
    if (fileExists(legacySnaps)) {
      fs.mkdirSync(newSnaps, { recursive: true });
      for (const entry of fs.readdirSync(legacySnaps, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const src = path.join(legacySnaps, entry.name);
        const dest = path.join(newSnaps, entry.name);
        if (fileExists(dest)) continue;
        try {
          fs.cpSync(src, dest, { recursive: true, errorOnExist: false });
          copiedSnapshots++;
        } catch { /* ignore individual copy error */ }
      }
    }

    // 2. Merge quarantine.json (existing entries in dsh-sos take precedence)
    const legacyQPath = path.join(legacyDir, 'quarantine.json');
    const newQPath = path.join(newDir, 'quarantine.json');
    if (fileExists(legacyQPath)) {
      const legacyQ = readJsonSafe(legacyQPath);
      if (legacyQ.ok && legacyQ.data?.items && typeof legacyQ.data.items === 'object') {
        const curQ = fileExists(newQPath) ? readJsonSafe(newQPath) : { ok: false };
        const curItems = curQ.ok && curQ.data?.items && typeof curQ.data.items === 'object'
          ? curQ.data.items
          : {};
        const mergedItems = { ...legacyQ.data.items, ...curItems };
        mergedQuarantine = Object.keys(mergedItems).length - Object.keys(curItems).length;
        if (mergedQuarantine > 0 || !fileExists(newQPath)) {
          writeFileAtomic(newQPath, JSON.stringify({ items: mergedItems }, null, 2) + '\n');
        }
      }
    }

    // 3. Copy bisect.json if none exists yet in dsh-sos
    const legacyBisect = path.join(legacyDir, 'bisect.json');
    const newBisect = path.join(newDir, 'bisect.json');
    if (fileExists(legacyBisect) && !fileExists(newBisect)) {
      try {
        fs.copyFileSync(legacyBisect, newBisect);
        copiedBisect = true;
      } catch { /* ignore */ }
    }

    // 4. Copy doctor.log as initial sos.log if sos.log does not exist yet
    const legacyLog = path.join(legacyDir, 'doctor.log');
    const newLog = path.join(newDir, 'sos.log');
    if (fileExists(legacyLog) && !fileExists(newLog)) {
      try {
        fs.copyFileSync(legacyLog, newLog);
        copiedLog = true;
      } catch { /* ignore */ }
    }

    const summary = {
      migratedAt: new Date().toISOString(),
      copiedSnapshots,
      mergedQuarantine,
      copiedBisect,
      copiedLog,
    };
    writeFileAtomic(markerPath, JSON.stringify(summary, null, 2) + '\n');
    __migratedDshHomes.add(resolvedHome);

    if (copiedSnapshots > 0 || mergedQuarantine > 0 || copiedBisect || copiedLog) {
      appendSosLog(resolvedHome, 'INFO', 'migrate:from-dsh-doctor', summary);
    }
    return { migrated: true, ...summary };
  } catch {
    return { migrated: false };
  }
}

export function redactDeep(value, dshHome) {
  if (typeof value === 'string') return maskSensitive(value, dshHome);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, dshHome));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'dshHome' && typeof v === 'string') {
        out[k] = '$DSH_HOME';
      } else {
        out[k] = redactDeep(v, dshHome);
      }
    }
    return out;
  }
  return value;
}

export function detectEnvironment(options = {}) {
  const isolated = Boolean(options.isolated);
  const dshHome = resolveDshHomePath(options.dshHome);
  migrateLegacyDoctorData(dshHome);
  const desktopDataDir = options.desktopDataDir
    || (isolated ? path.join(dshHome, '_desktop_data') : (getDesktopDataDirs().find((d) => fileExists(d)) || getDesktopDataDirs()[0]));
  const logsDir = path.join(desktopDataDir, 'logs');
  const opsLogPath = path.join(desktopDataDir, 'plugin-operations', 'operations.jsonl');
  const profiles = detectProfiles(dshHome);
  const requestedProfile = typeof options.profile === 'string' ? options.profile : '';
  const selectedProfile = requestedProfile && isValidProfileName(requestedProfile)
    ? (profiles.find((p) => p.name === requestedProfile)?.name || requestedProfile)
    : (profiles[0]?.name || 'desktop');

  const crashLogs = [];
  if (fileExists(logsDir)) {
    try {
      for (const f of fs.readdirSync(logsDir)) {
        if (!f.endsWith('.log')) continue;
        const full = path.join(logsDir, f);
        const st = statSafe(full);
        if (!st || !st.isFile()) continue;
        crashLogs.push({ name: f, path: full, size: st.size, mtimeMs: st.mtimeMs });
      }
      crashLogs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch { /* ignore */ }
  }

  // Check if global `dsh` shim exists and inspect for DSH_HOME override
  let cliShim = null;
  if (!isolated) {
    try {
      if (process.platform === 'win32') {
        const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
        const ps1 = path.join(appData, 'npm', 'dsh.ps1');
        if (fileExists(ps1)) {
          const txt = readTextSafe(ps1, 32768);
          cliShim = {
            path: ps1,
            hasCustomShim: txt.ok && /DSH_HOME/i.test(txt.text),
          };
        }
      }
    } catch { /* ignore */ }
  }

  const desktopApp = isolated ? null : detectDesktopAppInfo(crashLogs);
  const sharedNodeModules = path.join(dshHome, 'profiles', 'node_modules');
  const profileNodeModules = path.join(dshHome, 'profiles', selectedProfile, 'node_modules');

  const pickPkgVersion = (pkgSubPath) => {
    // 1. Direct unpacked desktop app node_modules
    if (desktopApp?.nodeModulesDir) {
      const r = readJsonSafe(path.join(desktopApp.nodeModulesDir, ...pkgSubPath, 'package.json'));
      if (r.ok && r.data?.version) return r.data.version;
    }
    // 2. Direct read inside Electron app.asar (fast header lookup, works on 0.3.0+)
    if (desktopApp?.asarPath) {
      const rel = `node_modules/${pkgSubPath.join('/')}/package.json`;
      const txt = readFileFromAsar(desktopApp.asarPath, rel);
      if (txt) {
        try {
          const parsed = JSON.parse(txt);
          if (parsed?.version) return parsed.version;
        } catch { /* ignore */ }
      }
    }
    // 3. Profile or shared node_modules
    for (const loc of [
      path.join(profileNodeModules, ...pkgSubPath),
      path.join(sharedNodeModules, ...pkgSubPath),
    ]) {
      const r = readJsonSafe(path.join(loc, 'package.json'));
      if (r.ok && r.data?.version) return r.data.version;
    }
    return null;
  };

  const bundled = findBundledTools(dshHome);

  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    envDshHome: process.env.DSH_HOME || null,
    dshHome,
    dshHomeExists: fileExists(dshHome),
    allDshHomes: discoverDshHomes(dshHome, { isolated }),
    desktopDataDir,
    desktopDataDirExists: fileExists(desktopDataDir),
    desktopApp,
    desktopAppDir: desktopApp?.appDir || null,
    logsDir,
    crashLogs: crashLogs.slice(0, 20),
    opsLogPath,
    opsLogExists: fileExists(opsLogPath),
    profiles,
    selectedProfile,
    sharedNodeModules,
    versions: {
      desktopApp: desktopApp?.version || null,
      desktopAppMode: desktopApp?.mode || null,
      desktopRuntime: bundled.runtimeInfo?.desktopVersion || null,
      dshBase: pickPkgVersion(['@deepseek-ai', 'dsh-base']),
      dshSettings: pickPkgVersion(['@deepseek-ai', 'dsh-settings']),
      dshClientRuntime: pickPkgVersion(['@deepseek-ai', 'dsh-client-runtime']),
      cordis: pickPkgVersion(['@deepseek-ai', 'cordis']),
      schemastery: pickPkgVersion(['@deepseek-ai', 'schemastery']),
    },
    bundled,
    cliShim,
    sosDataDir: path.join(dshHome, 'dsh-sos'),
  };
}

/**
 * Redacts user paths, API keys, tokens, and secrets before showing in reports or sending to AI Agent.
 */
export function maskSensitive(input, dshHome) {
  let text = String(input ?? '');
  try {
    if (dshHome) {
      text = text.split(dshHome).join('$DSH_HOME');
      text = text.split(dshHome.replace(/\\/g, '/')).join('$DSH_HOME');
    }
    const home = os.homedir();
    if (home) {
      text = text.split(home).join('$HOME');
      text = text.split(home.replace(/\\/g, '/')).join('$HOME');
    }
    // Mask Windows/Unix user paths
    text = text.replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, '$HOME');
    text = text.replace(/\/(Users|home)\/[^/\s"'`]+/g, '$HOME');
    // Mask common API keys / Bearer tokens / secrets
    text = text.replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, 'sk-***REDACTED***');
    text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, '$1***REDACTED***');
    text = text.replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*["']?[A-Za-z0-9._-]{10,}["']?/gi, '$1: ***REDACTED***');
  } catch { /* ignore */ }
  return text;
}

/**
 * Extra redaction layer for crash logs before displaying or sending to AI Agent:
 * applies maskSensitive (paths/keys/secrets) plus scrubs embedded chat/session payload fragments.
 */
export function redactCrashLogContent(input, dshHome) {
  let text = maskSensitive(input, dshHome);
  try {
    // 1. Scrub entire JSONL lines representing DSH user/assistant session messages
    text = text
      .split(/\r?\n/)
      .map((line) => (/"type"\s*:\s*"(?:user|assistant)\/message"/.test(line)
        ? '[REDACTED_SESSION_MESSAGE_LINE]'
        : line))
      .join('\n');

    // 2. Scrub structured chat/prompt payload fields in embedded JSON snippets
    text = text.replace(
      /("(?:prompt|reasoning|reasoning_content|systemPrompt|userMessage|assistantMessage|messages|chatHistory)"\s*:\s*)("(?:\\.|[^"\\])*"|\[[\s\S]{0,2000}?\])/gi,
      '$1"[REDACTED_CHAT_CONTENT]"',
    );

    // 3. Scrub JSON `"content": "..."` (long prose) or multimodal content arrays
    text = text.replace(
      /("content"\s*:\s*)("(?:\\.|[^"\\]){16,}"|\[\s*\{\s*"type"\s*:\s*"(?:text|reasoning|image_url)"[\s\S]{0,2000}?\])/g,
      '$1"[REDACTED_CHAT_CONTENT]"',
    );
  } catch { /* ignore */ }
  return text;
}

/**
 * Minimal, dependency-free reader for DeepSeek API key from env or $DSH_HOME/.credentials.yaml.
 * NEVER logs or exposes the returned key.
 */
export function detectLocalApiKey(dshHome) {
  const sosKey = (process.env.DSH_SOS_API_KEY || process.env.DSH_DOCTOR_API_KEY || '').trim();
  const sosBaseUrl = process.env.DSH_SOS_BASE_URL || process.env.DSH_DOCTOR_BASE_URL;
  const sosModel = process.env.DSH_SOS_MODEL || process.env.DSH_DOCTOR_MODEL;
  if (sosKey) {
    return {
      found: true,
      source: process.env.DSH_SOS_API_KEY ? 'env:DSH_SOS_API_KEY' : 'env:DSH_DOCTOR_API_KEY',
      apiKey: sosKey,
      baseUrl: sosBaseUrl || 'https://api.deepseek.com/v1',
      model: sosModel || 'deepseek-chat',
    };
  }
  if (process.env.DEEPSEEK_API_KEY && process.env.DEEPSEEK_API_KEY.trim()) {
    return {
      found: true,
      source: 'env:DEEPSEEK_API_KEY',
      apiKey: process.env.DEEPSEEK_API_KEY.trim(),
      baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
      model: sosModel || 'deepseek-chat',
    };
  }
  if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim()) {
    return {
      found: true,
      source: 'env:OPENAI_API_KEY',
      apiKey: process.env.OPENAI_API_KEY.trim(),
      baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      model: sosModel || 'gpt-4o-mini',
    };
  }

  // Parse $DSH_HOME/.credentials.yaml without external yaml library
  const credPath = path.join(dshHome, '.credentials.yaml');
  const res = readTextSafe(credPath, 512 * 1024);
  if (res.ok) {
    const lines = res.text.split(/\r?\n/);
    let deepseekRefVal = null;
    for (const line of lines) {
      const m = line.match(/^\s*DEEPSEEK_API_KEY\s*:\s*['"]?([^'"\r\n#]+?)['"]?\s*$/);
      if (m && m[1]) {
        deepseekRefVal = m[1].trim();
        break;
      }
    }
    if (deepseekRefVal) {
      // Case 1: refs.DEEPSEEK_API_KEY directly stores the API key (e.g. sk-...)
      if (/^sk-[A-Za-z0-9_-]{12,}$/.test(deepseekRefVal)) {
        return {
          found: true,
          source: 'dsh:.credentials.yaml (refs.DEEPSEEK_API_KEY)',
          apiKey: deepseekRefVal,
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
        };
      }
      // Case 2: refs.DEEPSEEK_API_KEY points to a record under records:
      let inRecord = false;
      let recordIndent = -1;
      for (const line of lines) {
        const refMatch = line.match(/^(\s*)['"]?([^:'"\r\n]+)['"]?\s*:\s*$/);
        if (refMatch) {
          const indent = refMatch[1].length;
          const key = refMatch[2].trim();
          if (key === deepseekRefVal) {
            inRecord = true;
            recordIndent = indent;
            continue;
          } else if (inRecord && indent <= recordIndent) {
            inRecord = false;
          }
        }
        if (inRecord) {
          const sec = line.match(/^\s*(?:secret|apiKey|token)\s*:\s*['"]?([^'"\r\n]+?)['"]?\s*$/);
          if (sec && sec[1] && sec[1].trim().length >= 8) {
            return {
              found: true,
              source: 'dsh:.credentials.yaml (DEEPSEEK_API_KEY)',
              apiKey: sec[1].trim(),
              baseUrl: 'https://api.deepseek.com/v1',
              model: 'deepseek-chat',
            };
          }
        }
      }
    }
    // Fallback: look for a literal sk- secret in a deepseek block
    const direct = res.text.match(/secret\s*:\s*['"]?(sk-[A-Za-z0-9_-]{16,})['"]?/);
    if (direct) {
      return {
        found: true,
        source: 'dsh:.credentials.yaml',
        apiKey: direct[1],
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
      };
    }
  }
  return {
    found: false,
    source: null,
    apiKey: null,
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  };
}

export function runCommandSafe(cmd, args, options = {}) {
  try {
    const res = child_process.spawnSync(cmd, args, {
      encoding: 'utf8',
      timeout: options.timeoutMs || 15000,
      cwd: options.cwd,
      env: options.env || process.env,
      windowsHide: true,
      shell: Boolean(options.shell),
    });
    return {
      ok: res.status === 0 && !res.error,
      status: res.status,
      stdout: res.stdout || '',
      stderr: res.stderr || '',
      error: res.error ? res.error.message : null,
      timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT'),
    };
  } catch (err) {
    return { ok: false, status: -1, stdout: '', stderr: '', error: err?.message || String(err) };
  }
}

export function extractPackageRoot(name) {
  const s = String(name || '').trim();
  if (!s) return null;
  if (s.startsWith('@')) {
    const parts = s.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : s;
  }
  return s.split('/')[0];
}

/**
 * Lightweight structural validator for DSH cordis.patch.yml (without external YAML dependency).
 * Checks common fatal YAML errors: tabs for indentation, unclosed quotes, broken list markers,
 * duplicate top-level ids, and extracts `id` / `name` / `pkgName` / `disabled` / exact line ranges.
 */
export function inspectCordisPatchYaml(text) {
  const issues = [];
  const entries = [];
  const lines = String(text ?? '').split(/\r?\n/);
  let currentEntry = null;
  let currentInsertLine = null;
  const seenIds = new Map();

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Leading tab indentation is illegal in YAML
    if (/^\t/.test(raw) || /^ +\t/.test(raw)) {
      issues.push({ line: lineNo, message: 'YAML 缩进包含 Tab 制表符（必须使用空格）' });
    }

    // Check unbalanced quotes on single-line scalar values (outside comments)
    const withoutComment = raw.replace(/\s+#.*$/, '');
    const singleQuotes = (withoutComment.match(/'/g) || []).length;
    const doubleQuotes = (withoutComment.match(/"/g) || []).length;
    if (singleQuotes % 2 !== 0 && !withoutComment.includes('"')) {
      issues.push({ line: lineNo, message: '可能存在未闭合的单引号' });
    }
    if (doubleQuotes % 2 !== 0 && !withoutComment.includes("'")) {
      issues.push({ line: lineNo, message: '可能存在未闭合的双引号' });
    }

    const indent = raw.match(/^(\s*)/)[1].length;

    // Track top-level `- insert:` container
    if (indent === 0 && /^-\s+insert\s*:\s*$/.test(trimmed)) {
      currentEntry = null;
      currentInsertLine = lineNo;
      continue;
    }
    if (indent === 0 && trimmed.startsWith('-')) {
      currentInsertLine = null;
    }

    // Extract top-level / insert item id & name
    const idMatch = raw.match(/^(\s*)-\s+id\s*:\s*['"]?([^'"#\s]+)['"]?/);
    if (idMatch) {
      const id = idMatch[2];
      currentEntry = {
        id,
        indent,
        line: lineNo,
        endLine: lineNo,
        name: null,
        pkgName: null,
        disabled: false,
        isInsertItem: indent > 0 && currentInsertLine !== null,
        insertHeaderLine: indent > 0 ? currentInsertLine : null,
      };
      entries.push(currentEntry);
      if (indent === 0) {
        if (seenIds.has(id)) {
          issues.push({
            line: lineNo,
            severity: 'warn',
            message: `顶层 patch id "${id}" 重复出现（第 ${seenIds.get(id)} 行与第 ${lineNo} 行）`,
          });
        } else {
          seenIds.set(id, lineNo);
        }
      }
      continue;
    }

    if (currentEntry) {
      if (indent <= currentEntry.indent) {
        currentEntry = null;
      } else {
        currentEntry.endLine = lineNo;
        const nameMatch = raw.match(/^\s+name\s*:\s*['"]?([^'"#\s]+)['"]?/);
        if (nameMatch && !currentEntry.name && indent <= currentEntry.indent + 4) {
          currentEntry.name = nameMatch[1];
          currentEntry.pkgName = extractPackageRoot(nameMatch[1]);
        }
        const disMatch = raw.match(/^\s+disabled\s*:\s*(true|false)/i);
        if (disMatch && indent <= currentEntry.indent + 4) {
          currentEntry.disabled = disMatch[1].toLowerCase() === 'true';
        }
      }
    }
  }

  return {
    valid: issues.filter((x) => x.severity !== 'warn').length === 0,
    issues,
    entries,
  };
}

/**
 * Surgically removes specified patch entries from cordis.patch.yml while preserving
 * all comments, blank lines, and untouched entries.
 */
export function removeCordisPatchEntries(text, targetIdsOrSpecs) {
  const specs = Array.isArray(targetIdsOrSpecs) ? targetIdsOrSpecs : [];
  if (specs.length === 0) return { text: String(text ?? ''), removed: [] };

  const parsed = inspectCordisPatchYaml(text);
  const lines = String(text ?? '').split(/\r?\n/);
  const removeLineIndices = new Set();
  const removed = [];
  const removedByInsertHeader = new Map();

  for (const entry of parsed.entries) {
    const matched = specs.some((sp) => {
      if (typeof sp === 'string') return sp === entry.id || sp === entry.pkgName;
      if (sp && typeof sp === 'object') {
        if (sp.line && sp.id) return sp.line === entry.line && sp.id === entry.id;
        if (sp.id) return sp.id === entry.id;
        if (sp.pkgName) return sp.pkgName === entry.pkgName;
      }
      return false;
    });
    if (!matched) continue;
    for (let ln = entry.line; ln <= entry.endLine; ln++) {
      removeLineIndices.add(ln - 1);
    }
    removed.push(entry);
    if (entry.isInsertItem && entry.insertHeaderLine) {
      removedByInsertHeader.set(
        entry.insertHeaderLine,
        (removedByInsertHeader.get(entry.insertHeaderLine) || 0) + 1,
      );
    }
  }

  // If all items under a `- insert:` header were removed, remove that empty header line too
  for (const [headerLine, removedCnt] of removedByInsertHeader.entries()) {
    const totalUnderHeader = parsed.entries.filter((e) => e.insertHeaderLine === headerLine).length;
    if (removedCnt >= totalUnderHeader) {
      removeLineIndices.add(headerLine - 1);
    }
  }

  const kept = lines.filter((_, idx) => !removeLineIndices.has(idx));
  const remainingContent = kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  const hasAnyListItem = kept.some((l) => /^\s*-\s+/.test(l));
  const finalText = hasAnyListItem
    ? (remainingContent + '\n')
    : (remainingContent ? remainingContent + '\n[]\n' : '[]\n');

  return { text: finalText, removed };
}

/**
 * Simple semver range compatibility check (handles ^, ~, >=, exact, || unions).
 * Zero external dependency.
 */
export function parseSemver(v) {
  const m = String(v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9.-]+))?/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || '' };
}

export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.pre && b.pre) return 1;
  if (a.pre && !b.pre) return -1;
  return a.pre.localeCompare(b.pre);
}

export function satisfiesRange(versionStr, rangeStr) {
  const ver = parseSemver(versionStr);
  if (!ver) return true; // Unknown format: don't false-positive
  const range = String(rangeStr || '').trim();
  if (!range || range === '*' || range === 'latest') return true;

  const branches = range.split('||').map((s) => s.trim()).filter(Boolean);
  for (const branch of branches) {
    const tokens = branch.split(/\s+/).filter(Boolean);
    let ok = true;
    for (const tok of tokens) {
      if (tok.startsWith('^')) {
        const base = parseSemver(tok.slice(1));
        if (!base) continue;
        if (compareSemver(ver, base) < 0) { ok = false; break; }
        if (base.major > 0 && ver.major !== base.major) { ok = false; break; }
        if (base.major === 0 && base.minor > 0 && (ver.major !== 0 || ver.minor !== base.minor)) { ok = false; break; }
        if (base.major === 0 && base.minor === 0 && (ver.major !== 0 || ver.minor !== 0 || ver.patch !== base.patch)) { ok = false; break; }
      } else if (tok.startsWith('~')) {
        const base = parseSemver(tok.slice(1));
        if (!base) continue;
        if (compareSemver(ver, base) < 0) { ok = false; break; }
        if (ver.major !== base.major || ver.minor !== base.minor) { ok = false; break; }
      } else if (tok.startsWith('>=')) {
        const base = parseSemver(tok.slice(2));
        if (base && compareSemver(ver, base) < 0) { ok = false; break; }
      } else if (tok.startsWith('>')) {
        const base = parseSemver(tok.slice(1));
        if (base && compareSemver(ver, base) <= 0) { ok = false; break; }
      } else if (tok.startsWith('<=')) {
        const base = parseSemver(tok.slice(2));
        if (base && compareSemver(ver, base) > 0) { ok = false; break; }
      } else if (tok.startsWith('<')) {
        const base = parseSemver(tok.slice(1));
        if (base && compareSemver(ver, base) >= 0) { ok = false; break; }
      } else {
        const base = parseSemver(tok);
        if (base && compareSemver(ver, base) !== 0) { ok = false; break; }
      }
    }
    if (ok) return true;
  }
  return false;
}
