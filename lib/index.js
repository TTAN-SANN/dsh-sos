// dsh-sos DSH host plugin (Cordis)
// 设计原则：零外部依赖、无强耦合 UI 注入、全链路 try/catch 保护，确保跨 DSH 版本高兼容且永不拖垮启动。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  DSH_SOS_VERSION,
  createSnapshot,
  listSnapshots,
  runDiagnostics,
} from './rescue/dsh-sos.mjs';

export const name = 'dsh-sos';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STANDALONE_SRC = path.join(PACKAGE_ROOT, 'lib', 'rescue', 'dsh-sos.mjs');
const API_PREFIX = '/dsh-sos/api';

function resolveDshHome() {
  const envHome = process.env.DSH_HOME;
  if (envHome && envHome.trim()) return path.resolve(envHome.trim());
  return path.join(os.homedir(), '.dsh');
}

function sha256FileOrText(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function writeIfChanged(destPath, content, isExecutable = false) {
  try {
    if (fs.existsSync(destPath)) {
      const existing = fs.readFileSync(destPath, 'utf8');
      if (sha256FileOrText(existing) === sha256FileOrText(content)) {
        return false;
      }
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, content, 'utf8');
    if (isExecutable && process.platform !== 'win32') {
      try { fs.chmodSync(destPath, 0o755); } catch { /* ignore */ }
    }
    return true;
  } catch {
    return false;
  }
}

function buildWindowsLauncher() {
  return [
    '@echo off',
    'setlocal EnableExtensions',
    'chcp 65001 >nul',
    'title DSH SOS - 离线急救中心',
    '',
    'set "SCRIPT=%~dp0dsh-sos.mjs"',
    'if not exist "%SCRIPT%" (',
    '  echo [dsh-sos] 错误：同目录下未找到 dsh-sos.mjs',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'set "NODE_EXE="',
    'if defined DSH_HOME (',
    '  if exist "%DSH_HOME%\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin\\node.exe" (',
    '    set "NODE_EXE=%DSH_HOME%\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin\\node.exe"',
    '  )',
    ')',
    'if not defined NODE_EXE (',
    '  if exist "%USERPROFILE%\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin\\node.exe" (',
    '    set "NODE_EXE=%USERPROFILE%\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin\\node.exe"',
    '  )',
    ')',
    'if not defined NODE_EXE (',
    '  for /f "delims=" %%I in (\'where node 2^>nul\') do (',
    '    if not defined NODE_EXE set "NODE_EXE=%%I"',
    '  )',
    ')',
    '',
    'if not defined NODE_EXE (',
    '  echo [dsh-sos] 未找到 Node.js，也未找到 DSH 内置运行时。请安装 Node.js 18+ 后重试。',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'echo [dsh-sos] 使用 Node: %NODE_EXE%',
    'if "%~1"=="" (',
    '  "%NODE_EXE%" "%SCRIPT%" --web',
    ') else (',
    '  "%NODE_EXE%" "%SCRIPT%" %*',
    ')',
    'if errorlevel 1 (',
    '  echo.',
    '  echo [dsh-sos] 运行异常退出，请查看上方提示。',
    '  pause',
    ')',
    '',
  ].join('\r\n');
}

function buildUnixLauncher() {
  return [
    '#!/usr/bin/env bash',
    'set -e',
    'DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    'SCRIPT="$DIR/dsh-sos.mjs"',
    '',
    'NODE_BIN=""',
    'if [ -n "${DSH_HOME:-}" ] && [ -x "$DSH_HOME/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node" ]; then',
    '  NODE_BIN="$DSH_HOME/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node"',
    'elif [ -x "$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node" ]; then',
    '  NODE_BIN="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node"',
    'elif command -v node >/dev/null 2>&1; then',
    '  NODE_BIN="$(command -v node)"',
    'fi',
    '',
    'if [ -z "$NODE_BIN" ]; then',
    '  echo "[dsh-sos] 未找到 Node.js，也未找到 DSH 内置运行时。请安装 Node.js 18+ 后重试。" >&2',
    '  exit 1',
    'fi',
    '',
    'if [ "$#" -eq 0 ]; then',
    '  exec "$NODE_BIN" "$SCRIPT" --web',
    'else',
    '  exec "$NODE_BIN" "$SCRIPT" "$@"',
    'fi',
    '',
  ].join('\n');
}

function buildGuideText() {
  return [
    `DSH SOS 离线急救包 (v${DSH_SOS_VERSION})`,
    '========================================',
    '',
    '当 DeepSeek Harness (DSH) 出现以下情况时，即使 DSH 完全打不开，也可以直接运行本工具急救：',
    '  1. 装了不适配或冲突的插件，报错打不开 / 白屏卡死',
    '  2. 官方版本更新后缺少文件、依赖损坏或运行报错',
    '  3. 打开后发现工作区或历史对话全部消失',
    '',
    '【快速使用】',
    '  - Windows：直接双击「DSH-SOS.bat」，会自动在浏览器打开可视化急救页面。',
    '  - macOS / Linux：终端执行 ./dsh-sos.sh（或 node dsh-sos.mjs）。',
    '',
    '【常用命令行】',
    '  node dsh-sos.mjs --diagnose        终端运行本地体检（离线、0 费用）',
    '  node dsh-sos.mjs --agent           启动轻量脱敏 AI 深度分析崩溃日志',
    '  node dsh-sos.mjs --snapshots       查看所有可用快照',
    '  node dsh-sos.mjs --rollback        一键回滚到最近一次安全快照',
    '',
    '【安全承诺】',
    '  - 零外部依赖，可连同本文件夹直接发给朋友救急。',
    '  - 任何修复执行前都会自动备份快照，绝不删除你的历史对话 sessions 数据。',
    '  - 调用轻量 AI 分析前会自动对本机路径、密钥及日志中常见对话字段做脱敏过滤，不会主动读取或上传 sessions/ 会话文件（崩溃日志本身仍可能包含少量运行时上下文，敏感场景建议先查阅日志）。',
    '',
  ].join('\n');
}

function isBareDriveOrRoot(dirPath) {
  const norm = path.resolve(dirPath);
  return norm === path.parse(norm).root;
}

function discoverActiveWorkspaces(dshHome, config = {}) {
  const dirs = new Set();
  if (Array.isArray(config.workspaceDirs)) {
    for (const d of config.workspaceDirs) {
      if (typeof d === 'string' && d.trim()) dirs.add(path.resolve(d.trim()));
    }
  }
  const wsFile = path.join(dshHome, 'storages', 'workspace.json');
  try {
    if (fs.existsSync(wsFile)) {
      const raw = fs.readFileSync(wsFile, 'utf8').replace(/^\uFEFF/, '');
      const ws = JSON.parse(raw);
      const workspaces = ws?.tables?.workspaces || {};
      for (const item of Object.values(workspaces)) {
        if (item?.path && typeof item.path === 'string') {
          const resolved = path.resolve(item.path);
          if (!isBareDriveOrRoot(resolved) && fs.existsSync(resolved)) {
            dirs.add(resolved);
          }
        }
      }
    }
  } catch { /* ignore */ }
  return [...dirs];
}

export function exportRescueKitToDir(targetDir) {
  if (!fs.existsSync(STANDALONE_SRC)) {
    return { ok: false, targetDir, error: 'standalone bundle missing' };
  }
  const standaloneCode = fs.readFileSync(STANDALONE_SRC, 'utf8');
  const updated = [];
  if (writeIfChanged(path.join(targetDir, 'dsh-sos.mjs'), standaloneCode, true)) {
    updated.push('dsh-sos.mjs');
  }
  if (writeIfChanged(path.join(targetDir, 'DSH-SOS.bat'), buildWindowsLauncher(), false)) {
    updated.push('DSH-SOS.bat');
  }
  // Remove legacy launcher filenames if present from older versions
  for (const legacy of ['DSH急救.bat', 'DSH诊断.bat', 'dsh-doctor.mjs', 'dsh-rescue.sh']) {
    const legacyPath = path.join(targetDir, legacy);
    if (fs.existsSync(legacyPath)) {
      try { fs.unlinkSync(legacyPath); } catch { /* ignore */ }
    }
  }
  if (writeIfChanged(path.join(targetDir, 'dsh-sos.sh'), buildUnixLauncher(), true)) {
    updated.push('dsh-sos.sh');
  }
  if (writeIfChanged(path.join(targetDir, '使用说明.txt'), buildGuideText(), false)) {
    updated.push('使用说明.txt');
  }
  return { ok: true, targetDir, updated };
}

const LEGACY_RESCUE_FILES = ['dsh-doctor.mjs', 'DSH诊断.bat', 'DSH急救.bat', 'dsh-rescue.sh'];

function retireLegacyRescueDir(wsDir, activeSubfolder) {
  if (!wsDir || activeSubfolder === 'dsh-rescue') return null;
  const legacyDir = path.join(wsDir, 'dsh-rescue');
  try {
    if (!fs.existsSync(legacyDir) || !fs.statSync(legacyDir).isDirectory()) return null;
    const hasLegacyArtifacts = LEGACY_RESCUE_FILES.some((f) => fs.existsSync(path.join(legacyDir, f)));
    if (!hasLegacyArtifacts) return null;

    const removed = [];
    for (const f of [...LEGACY_RESCUE_FILES, '使用说明.txt']) {
      const p = path.join(legacyDir, f);
      if (fs.existsSync(p)) {
        try {
          fs.unlinkSync(p);
          removed.push(f);
        } catch { /* ignore */ }
      }
    }

    const noticeName = `已迁移到_${activeSubfolder}.txt`;
    const noticeText = [
      `DSH Doctor (dsh-rescue) 已正式升级并更名为 DSH SOS (${activeSubfolder})！`,
      '',
      '为避免误运行旧版本离线脚本，本目录中的旧版 dsh-doctor 脚本已自动移除。',
      `请改用同级目录「${activeSubfolder}」中的新版急救工具：`,
      `  - Windows：双击 ${activeSubfolder}\\DSH-SOS.bat`,
      `  - macOS / Linux：运行 ./${activeSubfolder}/dsh-sos.sh`,
      '',
      '本提示文件夹（dsh-rescue）已无用处，可随时安全删除。',
      '',
    ].join('\n');
    writeIfChanged(path.join(legacyDir, noticeName), noticeText, false);
    return { legacyDir, removed, noticeFile: noticeName };
  } catch {
    return null;
  }
}

export function syncRescueKits(dshHome, config = {}) {
  const subfolder = (typeof config.workspaceFolderName === 'string' && config.workspaceFolderName.trim())
    ? config.workspaceFolderName.trim()
    : 'dsh-sos';
  const results = [];

  // Always keep a copy in $DSH_HOME/dsh-sos/rescue
  results.push(exportRescueKitToDir(path.join(dshHome, 'dsh-sos', 'rescue')));

  // Deploy into every active workspace and retire legacy `dsh-rescue/` folders
  if (config.autoExportToWorkspace !== false) {
    const workspaces = discoverActiveWorkspaces(dshHome, config);
    for (const wsDir of workspaces) {
      const res = exportRescueKitToDir(path.join(wsDir, subfolder));
      const retired = retireLegacyRescueDir(wsDir, subfolder);
      if (retired) res.retiredLegacy = retired;
      results.push(res);
    }
  }
  return results;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

export function apply(root, config = {}) {
  const dshHome = resolveDshHome();
  let lastSync = [];
  let lastSnapshot = null;

  // Non-blocking startup guard: take Last-Known-Good snapshot + sync standalone rescue kit to workspaces
  const bootTimer = setTimeout(() => {
    try {
      if (config.autoSnapshot !== false) {
        lastSnapshot = createSnapshot(dshHome, {
          kind: 'known-good',
          allProfiles: true,
          note: `Auto known-good snapshot on DSH boot (dsh-sos v${DSH_SOS_VERSION})`,
        });
      }
    } catch { /* never break DSH boot */ }

    try {
      lastSync = syncRescueKits(dshHome, config);
    } catch { /* never break DSH boot */ }
  }, 1500);

  if (typeof bootTimer.unref === 'function') bootTimer.unref();

  try {
    root.effect?.(() => () => clearTimeout(bootTimer));
  } catch { /* ignore */ }

  // Optional webServer integration — completely skipped in headless / TUI profiles
  try {
    if (typeof root.inject === 'function') {
      root.inject(['webServer'], (ctx) => {
        try {
          const webServer = ctx.get?.('webServer') || ctx.webServer;
          if (!webServer || typeof webServer.register !== 'function') return;

          ctx.effect(() => webServer.register({
            kind: 'prefix',
            path: API_PREFIX,
            handler: async (req, res) => {
              try {
                const url = new URL(req.url ?? '/', 'http://localhost');
                const route = url.pathname.slice(API_PREFIX.length) || '/';

                if (route === '/status' && req.method === 'GET') {
                  return sendJson(res, 200, {
                    ok: true,
                    version: DSH_SOS_VERSION,
                    dshHome,
                    snapshotsCount: listSnapshots(dshHome).length,
                    lastSnapshot: lastSnapshot?.snapshot?.id || null,
                    syncedTargets: lastSync.map((r) => ({ targetDir: r.targetDir, ok: r.ok })),
                  });
                }

                if (route === '/diagnose' && req.method === 'GET') {
                  const profile = url.searchParams.get('profile') || undefined;
                  const report = runDiagnostics({ dshHome, profile });
                  return sendJson(res, 200, { ok: true, report });
                }

                if (route === '/snapshot' && req.method === 'POST') {
                  const snap = createSnapshot(dshHome, {
                    kind: 'manual',
                    allProfiles: true,
                    note: 'Triggered via DSH webServer API',
                    force: true,
                  });
                  return sendJson(res, 200, snap);
                }

                if (route === '/sync' && req.method === 'POST') {
                  lastSync = syncRescueKits(dshHome, config);
                  return sendJson(res, 200, { ok: true, results: lastSync });
                }

                return sendJson(res, 404, { ok: false, error: 'Not found' });
              } catch (err) {
                return sendJson(res, 500, { ok: false, error: err?.message || String(err) });
              }
            },
          }));
        } catch { /* never crash webServer scope */ }
      });
    }
  } catch { /* ignore */ }
}

export default { name, apply };
