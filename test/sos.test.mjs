import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  createSnapshot,
  listSnapshots,
  diffWithLatestSnapshot,
  listConversations,
  readLatestTurn,
  deleteConversation,
  batchDeleteConversations,
  listTrashConversations,
  restoreFromTrash,
  purgeTrash,
  runDiagnostics,
  executeRepair,
  executeRepairStream,
  listQuarantinedPlugins,
  parsePnpmProgressLine,
  getBisectState,
  startPluginBisect,
  stepPluginBisect,
  finishPluginBisect,
  rollbackSnapshot,
  evaluateInstalledPlugins,
  findBestCompatibleVersion,
  maskSensitive,
  redactCrashLogContent,
  readSosLog,
  migrateLegacyDoctorData,
  startWebServer,
} from '../lib/rescue/dsh-sos.mjs';
import { exportRescueKitToDir, syncRescueKits } from '../lib/index.js';

function createTempDshHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sos-test-'));
  const profileDir = path.join(root, 'profiles', 'desktop');
  const sharedNm = path.join(root, 'profiles', 'node_modules');
  fs.mkdirSync(path.join(profileDir, 'node_modules', 'good-plugin'), { recursive: true });
  fs.mkdirSync(path.join(sharedNm, '@deepseek-ai', 'dsh-base'), { recursive: true });
  fs.mkdirSync(path.join(sharedNm, '@deepseek-ai', 'cordis'), { recursive: true });
  fs.mkdirSync(path.join(root, 'storages'), { recursive: true });
  fs.mkdirSync(path.join(root, 'sessions', 'b1', 'session-1111'), { recursive: true });
  fs.mkdirSync(path.join(root, 'sessions', 'b1', 'session-2222'), { recursive: true });

  fs.writeFileSync(
    path.join(sharedNm, '@deepseek-ai', 'dsh-base', 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-base', version: '0.1.0-rc.8' }),
  );
  fs.writeFileSync(
    path.join(sharedNm, '@deepseek-ai', 'cordis', 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/cordis', version: '4.0.1' }),
  );
  fs.writeFileSync(
    path.join(profileDir, 'node_modules', 'good-plugin', 'package.json'),
    JSON.stringify({ name: 'good-plugin', version: '1.0.0', main: 'index.js' }),
  );
  fs.writeFileSync(
    path.join(profileDir, 'node_modules', 'good-plugin', 'index.js'),
    'export function apply() {}\n',
  );

  const wsDir = path.join(root, 'my-workspace');
  fs.mkdirSync(wsDir, { recursive: true });

  fs.writeFileSync(
    path.join(profileDir, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: { 'good-plugin': '1.0.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'good-plugin'] } },
    }, null, 2),
  );
  fs.writeFileSync(path.join(profileDir, 'cordis.yml'), '[]\n');
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), '- id: ui-theme\n  config:\n    preference: dark\n');
  fs.writeFileSync(
    path.join(root, 'storages', 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['ws-1'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: {
          'ws-1': { path: wsDir, title: 'my-workspace', sessionIds: ['session-1111', 'session-2222'] },
        },
      },
    }, null, 2),
  );

  return { root, profileDir, wsDir };
}

test('healthy DSH home passes diagnostics and deduplicates known-good snapshots', () => {
  const { root } = createTempDshHome();
  try {
    const report = runDiagnostics({ dshHome: root, profile: 'desktop', isolated: true });
    assert.equal(report.healthStatus, 'healthy');
    assert.equal(report.summary.criticalCount, 0);
    assert.equal(report.summary.sessionCount, 2);

    const s1 = createSnapshot(root, { kind: 'known-good', profile: 'desktop' });
    const s2 = createSnapshot(root, { kind: 'known-good', profile: 'desktop' });
    assert.equal(s1.deduplicated, false);
    assert.equal(s2.deduplicated, true);
    assert.equal(listSnapshots(root).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('detects and repairs broken dangling plugin bundle with snapshot rollback', () => {
  const { root, profileDir } = createTempDshHome();
  try {
    createSnapshot(root, { kind: 'known-good', profile: 'desktop' });

    const pkgPath = path.join(profileDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.dependencies['broken-plugin'] = 'link:D:/nonexistent/broken-plugin';
    pkg.dsh.profile.bundles.push('broken-plugin');
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));

    const diff = diffWithLatestSnapshot(root, 'desktop');
    assert.equal(diff.hasBaseline, true);
    assert.equal(diff.changes.length > 0, true);

    const report = runDiagnostics({ dshHome: root, profile: 'desktop', isolated: true });
    assert.equal(report.healthStatus, 'critical');
    const brokenIssue = report.issues.find((i) => i.id === 'broken-plugin-bundles');
    assert.ok(brokenIssue);

    const fixRes = executeRepair(root, 'clean_broken_bundles', { profile: 'desktop', bundles: ['broken-plugin'] });
    assert.equal(fixRes.ok, true);

    const after = runDiagnostics({ dshHome: root, profile: 'desktop', isolated: true });
    assert.equal(after.healthStatus, 'healthy');

    const dis = executeRepair(root, 'disable_plugin', { profile: 'desktop', pluginName: 'good-plugin' });
    assert.equal(dis.ok, true);
    const afterDis = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    assert.equal(afterDis.dsh.profile.bundles.includes('good-plugin'), false);

    const reen = executeRepair(root, 'reenable_plugin', { profile: 'desktop', pluginName: 'good-plugin' });
    assert.equal(reen.ok, true);
    const afterReen = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    assert.equal(afterReen.dsh.profile.bundles.includes('good-plugin'), true);

    const rb = rollbackSnapshot(root, fixRes.snapshotId);
    assert.equal(rb.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('detects UTF-8 BOM and vanished sessions in workspace.json and recovers them', () => {
  const { root } = createTempDshHome();
  try {
    const wsPath = path.join(root, 'storages', 'workspace.json');
    const emptyWs = JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: {} },
    });
    fs.writeFileSync(wsPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(emptyWs, 'utf8')]));

    const report = runDiagnostics({ dshHome: root, profile: 'desktop', isolated: true });
    assert.equal(report.healthStatus, 'critical');
    assert.ok(report.issues.find((i) => i.id === 'workspace-json-bom'));
    assert.ok(report.issues.find((i) => i.id === 'workspace-sessions-unindexed'));

    const bomFix = executeRepair(root, 'strip_bom', { filePath: wsPath });
    assert.equal(bomFix.ok, true);

    const rebuild = executeRepair(root, 'rebuild_workspace_index', {});
    assert.equal(rebuild.ok, true);
    assert.equal(rebuild.recoveredCount, 2);

    const after = runDiagnostics({ dshHome: root, profile: 'desktop', isolated: true });
    assert.equal(after.healthStatus, 'healthy');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('maskSensitive redacts secrets and home paths; workspace exporter creates standalone kit', () => {
  const { root, wsDir } = createTempDshHome();
  try {
    const masked = maskSensitive('api_key=sk-1234567890abcdef1234 path=' + root + '\\profiles', root);
    assert.equal(masked.includes('sk-1234567890abcdef1234'), false);
    assert.equal(masked.includes('$DSH_HOME'), true);

    const synced = syncRescueKits(root, { workspaceFolderName: 'dsh-sos' });
    assert.equal(synced.length >= 2, true);
    assert.equal(fs.existsSync(path.join(wsDir, 'dsh-sos', 'dsh-sos.mjs')), true);
    assert.equal(fs.existsSync(path.join(wsDir, 'dsh-sos', 'DSH-SOS.bat')), true);
    assert.equal(fs.existsSync(path.join(wsDir, 'dsh-sos', 'dsh-sos.sh')), true);

    const exp = exportRescueKitToDir(path.join(wsDir, 'dsh-sos'));
    assert.equal(exp.updated.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local Web UI server serves dashboard and enforces CSRF session token', async () => {
  const { root } = createTempDshHome();
  const { server, url } = await startWebServer({ dshHome: root, profile: 'desktop', noOpen: true });
  try {
    const htmlResp = await fetch(url);
    assert.equal(htmlResp.status, 200);
    const html = await htmlResp.text();
    const m = html.match(/const TOKEN = "([a-f0-9]+)"/);
    assert.ok(m, 'CSRF token embedded in HTML');

    const forbidden = await fetch(url + 'api/overview');
    assert.equal(forbidden.status, 403);

    const okResp = await fetch(url + 'api/overview', { headers: { 'X-SOS-Token': m[1] } });
    assert.equal(okResp.status, 200);
    const data = await okResp.json();
    assert.equal(data.ok, true);
    assert.ok(data.report);
    assert.equal(JSON.stringify(data.redactedReport).includes(root), false, 'redactedReport must not contain raw dshHome path');

    const logResp = await fetch(url + 'api/sos-log', { headers: { 'X-SOS-Token': m[1] } });
    assert.equal(logResp.status, 200);
    const logData = await logResp.json();
    assert.equal(logData.ok, true);

    const sessResp = await fetch(url + 'api/sessions', { headers: { 'X-SOS-Token': m[1] } });
    assert.equal(sessResp.status, 200);
    const sessData = await sessResp.json();
    assert.equal(sessData.ok, true);
    assert.equal(sessData.items.length, 2);

    const trashResp = await fetch(url + 'api/sessions/trash', { headers: { 'X-SOS-Token': m[1] } });
    assert.equal(trashResp.status, 200);
    const trashData = await trashResp.json();
    assert.equal(trashData.ok, true);
    assert.ok(Array.isArray(trashData.items));
  } finally {
    server.close();
    server.closeAllConnections?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('decodes multi-frame zstd session log to extract full latest turn output', () => {
  const { root } = createTempDshHome();
  try {
    const sDir = path.join(root, 'sessions', 'b1', 'session-1111');
    const f1 = JSON.stringify({ type: 'user/message', seq: 1, time: 1797498652400, data: { content: [{ type: 'text', text: '第一轮问题' }] } }) + '\n';
    const f2 = JSON.stringify({ type: 'assistant/message', seq: 2, time: 1797498655000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第一轮回复' }] } } }) + '\n';
    const f3 = JSON.stringify({ type: 'user/message', seq: 3, time: 1797498660000, data: { content: [{ type: 'text', text: '帮我检查状态' }] } }) + '\n';
    const f4 = JSON.stringify({ type: 'assistant/message', seq: 4, time: 1797498670000, data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'Checking...' }, { type: 'text', text: '这是最新一轮的完整输出内容，不会被截断！' }] } } }) + '\n';

    if (typeof zlib.zstdCompressSync === 'function') {
      const multiFrame = Buffer.concat([
        zlib.zstdCompressSync(Buffer.from(f1, 'utf8')),
        zlib.zstdCompressSync(Buffer.from(f2, 'utf8')),
        zlib.zstdCompressSync(Buffer.from(f3, 'utf8')),
        zlib.zstdCompressSync(Buffer.from(f4, 'utf8')),
      ]);
      fs.writeFileSync(path.join(sDir, 'session.v4.jsonl.zstd'), multiFrame);
    } else {
      fs.writeFileSync(path.join(sDir, 'session.jsonl'), f1 + f2 + f3 + f4, 'utf8');
    }

    const list = listConversations(root, {});
    assert.equal(list.ok, true);
    assert.equal(list.items.length, 2);

    const detail = readLatestTurn(root, 'session-1111');
    assert.equal(detail.ok, true);
    assert.equal(detail.session.latestTurn.turn, 2);
    assert.equal(detail.session.latestTurn.prompt, '帮我检查状态');
    assert.equal(detail.session.latestTurn.response, '这是最新一轮的完整输出内容，不会被截断！');
    assert.equal(detail.session.latestTurn.reasoning, 'Checking...');
    assert.equal(typeof detail.session.health.score, 'number');
    assert.ok(Array.isArray(detail.session.tags) && detail.session.tags.length >= 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('deleteConversation protects active writes and cleanly moves session to _trash + strips index', () => {
  const { root } = createTempDshHome();
  try {
    const sDir = path.join(root, 'sessions', 'b1', 'session-2222');
    const projDir = path.join(root, 'storages', 'session_projcache', 'sessions');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(sDir, 'session.jsonl'), '{"type":"session"}\n');
    fs.writeFileSync(path.join(projDir, 'session-2222.json'), '{"version":7}');

    const blocked = deleteConversation(root, 'session-2222', { force: false });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'SESSION_ACTIVE');

    const deleted = deleteConversation(root, 'session-2222', { hard: false, force: true });
    assert.equal(deleted.ok, true);
    assert.equal(fs.existsSync(sDir), false);
    assert.equal(fs.existsSync(deleted.trashPath), true);
    assert.equal(fs.existsSync(path.join(projDir, 'session-2222.json')), false);

    const ws = JSON.parse(fs.readFileSync(path.join(root, 'storages', 'workspace.json'), 'utf8'));
    assert.equal(ws.tables.workspaces['ws-1'].sessionIds.includes('session-2222'), false);
    assert.equal(ws.tables.workspaces['ws-1'].sessionIds.includes('session-1111'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pure DSH Desktop 0.3.x install without profiles/node_modules does not false-positive core bundles', () => {
  const { root, profileDir } = createTempDshHome();
  try {
    fs.rmSync(path.join(root, 'profiles', 'node_modules'), { recursive: true, force: true });
    const rtDir = path.join(root, 'dsh-runtimes', 'dsh-primary-runtime');
    const rtNodeDir = path.join(rtDir, 'dependencies', 'node', 'bin');
    const rtPnpmDir = path.join(rtDir, 'dependencies', 'pnpm', 'bin');
    fs.mkdirSync(rtNodeDir, { recursive: true });
    fs.mkdirSync(rtPnpmDir, { recursive: true });
    fs.writeFileSync(path.join(rtDir, 'runtime.json'), JSON.stringify({ desktopVersion: '0.3.0-rc.2' }));
    fs.writeFileSync(path.join(rtNodeDir, process.platform === 'win32' ? 'node.exe' : 'node'), '');
    fs.writeFileSync(path.join(rtPnpmDir, 'pnpm.cjs'), '');

    const pkgPath = path.join(profileDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.dsh.profile.bundles = [
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
      '@deepseek-ai/dsh-desktop-host',
      'good-plugin',
    ];
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));

    const report = runDiagnostics({ dshHome: root, profile: 'desktop', isolated: true });
    assert.equal(report.healthStatus, 'healthy');
    assert.equal(report.summary.brokenBundles, 0);
    assert.equal(report.issues.find((i) => i.id === 'broken-core-bundles'), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('plugin compatibility scorer detects mismatches and recommends downgrade or upgrade to best version', async () => {
  const coreVersions = {
    desktop: '0.2.2-rc.1',
    dshCore: '0.2.2-rc.1',
    cordis: '4.1.0',
    schemastery: '3.19.0',
    dshBase: '0.2.2-rc.1',
    dshSettings: '0.2.2-rc.1',
    dshClientRuntime: '0.2.2-rc.1',
    cliDshBase: '0.1.0-rc.8',
    node: '24.21.0',
  };

  const mockPackument = {
    'dist-tags': { latest: '2.0.0' },
    time: { '1.0.0': '2026-09-01T00:00:00Z', '1.2.0': '2026-10-15T00:00:00Z', '2.0.0': '2026-12-01T00:00:00Z' },
    versions: {
      '1.0.0': { name: 'demo-plugin', version: '1.0.0', peerDependencies: { '@deepseek-ai/cordis': '^4.0.0' } },
      '1.2.0': { name: 'demo-plugin', version: '1.2.0', peerDependencies: { '@deepseek-ai/cordis': '^4.0.1' } },
      '2.0.0': { name: 'demo-plugin', version: '2.0.0', peerDependencies: { '@deepseek-ai/cordis': '^5.0.0' } },
    },
  };

  const down = await findBestCompatibleVersion('demo-plugin', '2.0.0', coreVersions, { packument: mockPackument });
  assert.equal(down.ok, true);
  assert.equal(down.bestVersion, '1.2.0');
  assert.equal(down.bestScore, 100);
  assert.equal(down.recommendedAction, 'downgrade');

  const up = await findBestCompatibleVersion('demo-plugin', '1.0.0', coreVersions, { packument: mockPackument });
  assert.equal(up.ok, true);
  assert.equal(up.bestVersion, '1.2.0');
  assert.equal(up.recommendedAction, 'upgrade');

  const { root } = createTempDshHome();
  try {
    const evalRes = evaluateInstalledPlugins(root, { profile: 'desktop', isolated: true });
    assert.equal(evalRes.ok, true);
    assert.equal(evalRes.plugins.length, 1);
    assert.equal(evalRes.plugins[0].name, 'good-plugin');
    assert.equal(evalRes.plugins[0].compat.score, 100);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('batchDeleteConversations, listTrashConversations, restoreFromTrash and purgeTrash work end-to-end', () => {
  const { root } = createTempDshHome();
  try {
    const s1 = path.join(root, 'sessions', 'b1', 'session-1111');
    const s2 = path.join(root, 'sessions', 'b1', 'session-2222');
    const f1 = path.join(s1, 'session.jsonl');
    const f2 = path.join(s2, 'session.jsonl');
    fs.writeFileSync(f1, '{"type":"session","cwd":"D:/demo"}\n{"type":"user/message","data":{"content":[{"type":"text","text":"测试恢复内容"}]}}\n');
    fs.writeFileSync(f2, '{"type":"session","cwd":"D:/demo"}\n');

    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(f1, oldTime, oldTime);
    fs.utimesSync(s1, oldTime, oldTime);

    const batch = batchDeleteConversations(root, ['session-1111', 'session-2222'], { force: false });
    assert.equal(batch.ok, true);
    assert.deepEqual(batch.deletedIds, ['session-1111']);
    assert.deepEqual(batch.skippedActive, ['session-2222']);
    assert.equal(fs.existsSync(s1), false);
    assert.equal(fs.existsSync(s2), true);

    const trash1 = listTrashConversations(root);
    assert.equal(trash1.ok, true);
    assert.equal(trash1.items.length, 1);
    assert.equal(trash1.items[0].sessionId, 'session-1111');
    assert.equal(trash1.items[0].preview.includes('测试恢复内容'), true);

    const restored = restoreFromTrash(root, { stamp: trash1.items[0].stamp, name: trash1.items[0].name });
    assert.equal(restored.ok, true);
    assert.equal(listTrashConversations(root).items.length, 0);
    const wsAfterRestore = JSON.parse(fs.readFileSync(path.join(root, 'storages', 'workspace.json'), 'utf8'));
    const allWsIds = Object.values(wsAfterRestore.tables.workspaces).flatMap((w) => w.sessionIds || []);
    assert.equal(allWsIds.includes('session-1111'), true);

    const batch2 = batchDeleteConversations(root, ['session-1111', 'session-2222'], { force: true });
    assert.equal(batch2.ok, true);
    assert.equal(batch2.deletedCount, 2);

    const trash2 = listTrashConversations(root);
    assert.equal(trash2.items.length, 2);

    const singlePurge = purgeTrash(root, { stamp: trash2.items[0].stamp, name: trash2.items[0].name });
    assert.equal(singlePurge.ok, true);
    assert.equal(listTrashConversations(root).items.length, 1);

    const emptyRes = purgeTrash(root, { all: true });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.purgedCount, 1);
    assert.equal(listTrashConversations(root).items.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parsePnpmProgressLine and POST /api/repair/stream emit real-time NDJSON progress events', async () => {
  const p1 = parsePnpmProgressLine('\x1b[32mProgress: resolved 40, reused 25, downloaded 10, added 8\x1b[0m');
  assert.equal(p1.resolved, 40);
  assert.equal(p1.reused, 25);
  assert.equal(p1.downloaded, 10);
  assert.equal(p1.added, 8);
  assert.equal(p1.done, false);
  assert.equal(p1.percentHint >= 30 && p1.percentHint <= 90, true);

  const p2 = parsePnpmProgressLine('Progress: resolved 40, reused 25, downloaded 15, added 15, done');
  assert.equal(p2.done, true);
  assert.equal(p2.percentHint, 92);

  const { root } = createTempDshHome();
  const { server, url } = await startWebServer({ dshHome: root, profile: 'desktop', noOpen: true });
  try {
    const html = await (await fetch(url)).text();
    const tok = html.match(/const TOKEN = "([a-f0-9]+)"/)?.[1];
    assert.ok(tok);

    // Direct programmatic executeRepairStream with non-pnpm action emits stage + done
    const directEvents = [];
    const directRes = await executeRepairStream(root, 'disable_plugin', { profile: 'desktop', pluginName: 'good-plugin' }, {
      onEvent: (ev) => directEvents.push(ev),
    });
    assert.equal(directRes.ok, true);
    assert.equal(directEvents.some((e) => e.type === 'stage'), true);
    assert.equal(directEvents[directEvents.length - 1].type, 'done');

    // HTTP POST /api/repair/stream NDJSON streaming test (re-enabling good-plugin)
    const streamResp = await fetch(url + 'api/repair/stream', {
      method: 'POST',
      headers: { 'X-SOS-Token': tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reenable_plugin', params: { profile: 'desktop', pluginName: 'good-plugin' } }),
    });
    assert.equal(streamResp.status, 200);
    assert.equal(streamResp.headers.get('content-type').includes('application/x-ndjson'), true);
    const bodyText = await streamResp.text();
    const parsed = bodyText.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(parsed.length >= 2, true);
    assert.equal(parsed[parsed.length - 1].type, 'done');
    assert.equal(parsed[parsed.length - 1].ok, true);

    // Validation failure on batch_switch_plugin_versions streams snapshot + done(ok=false) cleanly
    const badStream = await fetch(url + 'api/repair/stream', {
      method: 'POST',
      headers: { 'X-SOS-Token': tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'batch_switch_plugin_versions', params: { profile: 'desktop', items: [] } }),
    });
    assert.equal(badStream.status, 200);
    const badEvents = (await badStream.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(badEvents.some((e) => e.type === 'stage' && e.phase === 'snapshot'), true);
    assert.equal(badEvents[badEvents.length - 1].type, 'done');
    assert.equal(badEvents[badEvents.length - 1].ok, false);
  } finally {
    server.close();
    server.closeAllConnections?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('detects and surgically cleans dead uninstalled plugin entries in cordis.patch.yml without false positives', () => {
  const { root, profileDir } = createTempDshHome();
  try {
    const patchPath = path.join(profileDir, 'cordis.patch.yml');
    const yamlContent = [
      '# Top header comment must stay',
      '- id: ui-theme',
      '  name: "@deepseek-ai/dsh-client-ui-theme"',
      '  config:',
      '    preference: dark',
      '- id: good-cfg',
      '  name: good-plugin',
      '  config:',
      '    enabled: true',
      '# Comment before web must stay',
      '- id: web',
      '  config:',
      '    searchProvider: modsearch',
      '- id: stale-plugin-cfg',
      '  name: removed-ghost-plugin',
      '  config:',
      '    foo: bar',
      '- insert:',
      '    - id: ghost-insert',
      '      name: another-removed-plugin/sub',
      '      config:',
      '        x: 1',
      '',
    ].join('\n');
    fs.writeFileSync(patchPath, yamlContent, 'utf8');

    const report = runDiagnostics({ dshHome: root, profile: 'desktop', isolated: true });
    const deadIssue = report.issues.find((i) => i.id === 'cordis-patch-dead-entries');
    assert.ok(deadIssue, 'should detect dead patch entries');
    assert.equal(deadIssue.evidence.length, 2);
    assert.equal(deadIssue.evidence.some((e) => e.includes('removed-ghost-plugin')), true);
    assert.equal(deadIssue.evidence.some((e) => e.includes('another-removed-plugin')), true);
    // Must NOT flag official @deepseek-ai/*, name-less `web`, or installed `good-plugin`
    assert.equal(deadIssue.evidence.some((e) => e.includes('ui-theme') || e.includes('good-plugin') || e.includes('id="web"')), false);

    const fix = deadIssue.fixes[0];
    assert.equal(fix.action, 'clean_dead_patch_entries');
    const res = executeRepair(root, fix.action, fix.params);
    assert.equal(res.ok, true);
    assert.equal(res.removedCount, 2);

    const afterText = fs.readFileSync(patchPath, 'utf8');
    assert.equal(afterText.includes('# Top header comment must stay'), true);
    assert.equal(afterText.includes('# Comment before web must stay'), true);
    assert.equal(afterText.includes('good-plugin'), true);
    assert.equal(afterText.includes('ui-theme'), true);
    assert.equal(afterText.includes('removed-ghost-plugin'), false);
    assert.equal(afterText.includes('another-removed-plugin'), false);
    assert.equal(afterText.includes('- insert:'), false, 'empty insert header should be cleaned too');

    const afterReport = runDiagnostics({ dshHome: root, profile: 'desktop', isolated: true });
    assert.equal(afterReport.healthStatus, 'healthy');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('plugin bisect wizard isolates culprit in O(log N) steps, quarantines only culprit, and handles inconclusive cleanly', () => {
  const { root, profileDir } = createTempDshHome();
  try {
    const pkgPath = path.join(profileDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const fivePlugins = ['plug-1', 'plug-2', 'plug-3', 'plug-4', 'plug-5'];
    for (const p of fivePlugins) {
      const pDir = path.join(profileDir, 'node_modules', p);
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(path.join(pDir, 'package.json'), JSON.stringify({ name: p, version: '1.0.0', main: 'index.js' }));
      fs.writeFileSync(path.join(pDir, 'index.js'), 'export function apply() {}\n');
      pkg.dependencies[p] = '1.0.0';
    }
    pkg.dsh.profile.bundles = ['@deepseek-ai/dsh-base', ...fivePlugins];
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));

    // Scenario A: culprit is plug-5 (the very last plugin -> exercises still-broken + final single verification!)
    const s0 = startPluginBisect(root, { profile: 'desktop' });
    assert.equal(s0.ok, true);
    assert.equal(getBisectState(root).active, true);
    assert.equal(s0.state.disabledNow.length, 3); // [plug-1, plug-2, plug-3]

    // plug-5 is still enabled -> still-broken
    const s1 = stepPluginBisect(root, { verdict: 'still-broken' });
    assert.equal(s1.state.candidates.length, 2); // [plug-4, plug-5]
    assert.deepEqual(s1.state.disabledNow, ['plug-4']);

    // plug-5 is still enabled -> still-broken -> enters single verification for plug-5
    const s2 = stepPluginBisect(root, { verdict: 'still-broken' });
    assert.equal(s2.state.verifyingSingle, true);
    assert.deepEqual(s2.state.disabledNow, ['plug-5']);

    // Now plug-5 is disabled -> fixed!
    const s3 = stepPluginBisect(root, { verdict: 'fixed' });
    assert.equal(s3.state.status, 'found');
    assert.equal(s3.state.culprit, 'plug-5');

    // Quarantine culprit and restore all 4 innocent plugins
    const fin = finishPluginBisect(root, { mode: 'quarantine-culprit' });
    assert.equal(fin.ok, true);
    assert.equal(getBisectState(root).active, false);
    const afterPkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    assert.deepEqual(afterPkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'plug-1', 'plug-2', 'plug-3', 'plug-4']);

    // Scenario B: non-plugin issue (always still-broken -> inconclusive -> abort-restore restores all 4)
    const b0 = startPluginBisect(root, { profile: 'desktop' });
    assert.equal(b0.ok, true);
    stepPluginBisect(root, { verdict: 'still-broken' });
    stepPluginBisect(root, { verdict: 'still-broken' });
    const bEnd = stepPluginBisect(root, { verdict: 'still-broken' });
    assert.equal(bEnd.state.status, 'inconclusive');

    const restored = finishPluginBisect(root, { mode: 'abort-restore' });
    assert.equal(restored.ok, true);
    assert.equal(getBisectState(root).active, false);
    const restoredPkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    assert.deepEqual(restoredPkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'plug-1', 'plug-2', 'plug-3', 'plug-4']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('security hardening: rejects invalid profile names, strip_bom prefix bypass, arbitrary workspace backups, and preserves valid symlinks in clean_broken_bundles', async () => {
  const { root, profileDir, wsDir } = createTempDshHome();
  const evilSiblingDir = `${root}-evil`;
  const evilBackupSiblingDir = path.join(root, 'storages', '_backup-evil');
  const linkTargetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sos-link-target-'));
  try {
    // 1. Profile name validation blocks directory traversal and Windows trailing dot/space tricks
    for (const badProfile of ['../..', '../../outside', 'desktop/sub', 'desktop\\sub', '.', '..', '...', 'desktop.', 'desktop ', 'bad name', 'desktop;whoami']) {
      const r1 = executeRepair(root, 'disable_plugin', { profile: badProfile, pluginName: 'good-plugin' });
      assert.equal(r1.ok, false, `executeRepair should reject profile=${badProfile}`);

      const streamEvents = [];
      const r2 = await executeRepairStream(root, 'reinstall_profile_deps', { profile: badProfile }, {
        onEvent: (ev) => streamEvents.push(ev),
      });
      assert.equal(r2.ok, false, `executeRepairStream should reject profile=${badProfile}`);
      assert.equal(streamEvents[streamEvents.length - 1]?.type, 'done');
      assert.equal(streamEvents[streamEvents.length - 1]?.ok, false);

      const r3 = startPluginBisect(root, { profile: badProfile });
      assert.equal(r3.ok, false, `startPluginBisect should reject profile=${badProfile}`);
    }
    assert.equal(listSnapshots(root).length, 0, 'rejected invalid profile requests must not create snapshots');

    // 2. strip_bom rejects sibling prefix bypass (<dshHome>-evil) and traversal paths
    fs.mkdirSync(evilSiblingDir, { recursive: true });
    const evilBomPath = path.join(evilSiblingDir, 'config.json');
    const bomPayload = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"keepBom":true}\n', 'utf8')]);
    fs.writeFileSync(evilBomPath, bomPayload);

    const bomBypass = executeRepair(root, 'strip_bom', { filePath: evilBomPath });
    assert.equal(bomBypass.ok, false, 'strip_bom must block sibling prefix directory');
    assert.deepEqual(fs.readFileSync(evilBomPath), bomPayload, 'external file must remain untouched');

    const bomTraversal = executeRepair(root, 'strip_bom', {
      filePath: path.join(root, '..', path.basename(evilSiblingDir), 'config.json'),
    });
    assert.equal(bomTraversal.ok, false, 'strip_bom must block .. traversal');

    // 3. restore_workspace_backup restricts path to storages/_backup/workspace.json* and validates workspace schema
    const wsPath = path.join(root, 'storages', 'workspace.json');
    const originalWsRaw = fs.readFileSync(wsPath, 'utf8');

    // 3a. Arbitrary external JSON file
    const outsideJson = path.join(evilSiblingDir, 'workspace.json.bak');
    fs.writeFileSync(outsideJson, originalWsRaw, 'utf8');
    const rOutside = executeRepair(root, 'restore_workspace_backup', { backupPath: outsideJson });
    assert.equal(rOutside.ok, false, 'must reject backup outside storages/_backup');

    // 3b. Sibling prefix dir storages/_backup-evil
    fs.mkdirSync(evilBackupSiblingDir, { recursive: true });
    const siblingBackupJson = path.join(evilBackupSiblingDir, 'workspace.json.bak');
    fs.writeFileSync(siblingBackupJson, originalWsRaw, 'utf8');
    const rSiblingBackup = executeRepair(root, 'restore_workspace_backup', { backupPath: siblingBackupJson });
    assert.equal(rSiblingBackup.ok, false, 'must reject storages/_backup-evil prefix bypass');

    // 3c. JSON inside dshHome but not in storages/_backup
    const rPkgJson = executeRepair(root, 'restore_workspace_backup', {
      backupPath: path.join(profileDir, 'package.json'),
    });
    assert.equal(rPkgJson.ok, false, 'must reject non-backup JSON inside dshHome');

    // 3d. File inside storages/_backup with wrong filename prefix
    const backupDir = path.join(root, 'storages', '_backup');
    fs.mkdirSync(backupDir, { recursive: true });
    const wrongNameBackup = path.join(backupDir, 'other.json');
    fs.writeFileSync(wrongNameBackup, originalWsRaw, 'utf8');
    const rWrongName = executeRepair(root, 'restore_workspace_backup', { backupPath: wrongNameBackup });
    assert.equal(rWrongName.ok, false, 'must reject backup filename not starting with workspace.json');

    // 3e. File inside storages/_backup with right name but non-workspace JSON schema
    const badSchemaBackup = path.join(backupDir, 'workspace.json.fake');
    fs.writeFileSync(badSchemaBackup, JSON.stringify({ notWorkspace: true }), 'utf8');
    const rBadSchema = executeRepair(root, 'restore_workspace_backup', { backupPath: badSchemaBackup });
    assert.equal(rBadSchema.ok, false, 'must reject JSON that lacks workspace.json structure');

    // 3f. Legitimate workspace backup inside storages/_backup succeeds
    const goodBackup = path.join(backupDir, 'workspace.json.2026-12-18.bak');
    const restoredContent = {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['ws-restored'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: {
          'ws-restored': { path: wsDir, title: 'restored-ws', sessionIds: ['session-1111'] },
        },
      },
    };
    fs.writeFileSync(goodBackup, JSON.stringify(restoredContent, null, 2), 'utf8');
    const rGoodBackup = executeRepair(root, 'restore_workspace_backup', { backupPath: goodBackup });
    assert.equal(rGoodBackup.ok, true, 'legitimate backup in storages/_backup should restore');
    const wsAfter = JSON.parse(fs.readFileSync(wsPath, 'utf8'));
    assert.deepEqual(wsAfter.global.workspaceIds, ['ws-restored']);

    // 4. clean_broken_bundles and clean_broken_core_links only remove BROKEN symlinks, preserving valid symlinks
    const nmDir = path.join(profileDir, 'node_modules');
    const validPluginLink = path.join(nmDir, 'valid-linked-plugin');
    const deadPluginLink = path.join(nmDir, 'dead-linked-plugin');
    const coreScopeDir = path.join(nmDir, '@deepseek-ai');
    fs.mkdirSync(coreScopeDir, { recursive: true });
    const validCoreLink = path.join(coreScopeDir, 'valid-core');
    const deadCoreLink = path.join(coreScopeDir, 'dead-core');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const nonexistentTarget = path.join(os.tmpdir(), `dsh-sos-nonexistent-${Date.now()}`);
    fs.symlinkSync(linkTargetDir, validPluginLink, linkType);
    fs.symlinkSync(nonexistentTarget, deadPluginLink, linkType);
    fs.symlinkSync(linkTargetDir, validCoreLink, linkType);
    fs.symlinkSync(nonexistentTarget, deadCoreLink, linkType);

    const pkgPath = path.join(profileDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.dsh.profile.bundles.push('valid-linked-plugin', 'dead-linked-plugin');
    pkg.dependencies['valid-linked-plugin'] = `link:${linkTargetDir}`;
    pkg.dependencies['dead-linked-plugin'] = `link:${nonexistentTarget}`;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));

    const cleanRes = executeRepair(root, 'clean_broken_bundles', {
      profile: 'desktop',
      bundles: ['valid-linked-plugin', 'dead-linked-plugin'],
    });
    assert.equal(cleanRes.ok, true);
    assert.deepEqual(cleanRes.removedLinks, ['dead-linked-plugin']);
    assert.equal(fs.lstatSync(validPluginLink).isSymbolicLink(), true, 'valid symlink must NOT be unlinked');
    assert.throws(() => fs.lstatSync(deadPluginLink), 'broken symlink must be unlinked');

    const cleanCoreRes = executeRepair(root, 'clean_broken_core_links', {
      profile: 'desktop',
      bundles: ['@deepseek-ai/valid-core', '@deepseek-ai/dead-core'],
    });
    assert.equal(cleanCoreRes.ok, true);
    assert.deepEqual(cleanCoreRes.removedLinks, ['@deepseek-ai/dead-core']);
    assert.equal(fs.lstatSync(validCoreLink).isSymbolicLink(), true, 'valid core symlink must NOT be unlinked');
    assert.throws(() => fs.lstatSync(deadCoreLink), 'broken core symlink must be unlinked');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(evilSiblingDir, { recursive: true, force: true });
    fs.rmSync(linkTargetDir, { recursive: true, force: true });
  }
});

test('executeRepair logs all failure branches to sos.log and redactCrashLogContent scrubs chat fragments', () => {
  const { root } = createTempDshHome();
  try {
    assert.equal(executeRepair(root, 'disable_plugin', { profile: 'desktop' }).ok, false);
    assert.equal(executeRepair(root, 'disable_plugin', { profile: 'desktop', pluginName: '@deepseek-ai/dsh-base' }).ok, false);
    assert.equal(executeRepair(root, 'strip_bom', { filePath: path.join(root, 'no-such.json') }).ok, false);
    assert.equal(executeRepair(root, 'restore_workspace_backup', { backupPath: path.join(root, 'outside.json') }).ok, false);
    assert.equal(executeRepair(root, 'unknown_fake_action', { profile: 'desktop' }).ok, false);
    assert.equal(executeRepair(root, 'disable_plugin', { profile: '../evil', pluginName: 'good-plugin' }).ok, false);

    const logRes = readSosLog(root, 200);
    assert.equal(logRes.ok, true);
    assert.equal(logRes.content.includes('[ERROR] repair:end:disable_plugin'), true);
    assert.equal(logRes.content.includes('[ERROR] repair:end:strip_bom'), true);
    assert.equal(logRes.content.includes('[ERROR] repair:end:restore_workspace_backup'), true);
    assert.equal(logRes.content.includes('[ERROR] repair:end:unknown_fake_action'), true);
    assert.equal(logRes.content.includes('[ERROR] repair:rejected:disable_plugin'), true);

    const sampleCrashLog = [
      'Error: web boot: 1 entry did not activate',
      'bad-plugin: timeout at ' + root + '\\profiles\\desktop',
      '{"type":"user/message","data":{"content":[{"type":"text","text":"高度机密合同条款内容"}]}}',
      'RPC dump: {"prompt":"请不要泄露我的银行卡号","model":"deepseek-chat"}',
      'Payload: {"role":"assistant","content":"这是一段超过十六个字符的私人对话回复内容不应该被发出去"}',
      'History: {"messages":[{"role":"user","content":"秘密聊天记录"}]}',
    ].join('\n');

    const redacted = redactCrashLogContent(sampleCrashLog, root);
    assert.equal(redacted.includes('Error: web boot: 1 entry did not activate'), true, 'diagnostic error preserved');
    assert.equal(redacted.includes('$DSH_HOME'), true, 'path masked');
    assert.equal(redacted.includes('高度机密合同条款内容'), false, 'session message line scrubbed');
    assert.equal(redacted.includes('请不要泄露我的银行卡号'), false, 'prompt scrubbed');
    assert.equal(redacted.includes('私人对话回复内容'), false, 'long content scrubbed');
    assert.equal(redacted.includes('秘密聊天记录'), false, 'messages array scrubbed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('migrates legacy dsh-doctor snapshots/quarantine (copy-only) and retires legacy workspace dsh-rescue scripts safely', () => {
  const { root, wsDir } = createTempDshHome();
  try {
    // Seed legacy $DSH_HOME/dsh-doctor/ data
    const legacyDir = path.join(root, 'dsh-doctor');
    const snapId = '2026-12-17T10-00-00-000Z-known-good';
    const legacySnapDir = path.join(legacyDir, 'snapshots', snapId);
    fs.mkdirSync(path.join(legacySnapDir, 'files', 'storages'), { recursive: true });
    fs.writeFileSync(
      path.join(legacySnapDir, 'manifest.json'),
      JSON.stringify({
        id: snapId,
        kind: 'known-good',
        createdAt: '2026-12-17T10:00:00.000Z',
        createdAtMs: 1797501600000,
        profile: 'desktop',
        files: { 'storages/workspace.json': { sha256: 'abc', size: 10 } },
      }, null, 2),
    );
    fs.writeFileSync(
      path.join(legacySnapDir, 'files', 'storages', 'workspace.json'),
      JSON.stringify({ unit: { name: 'workspace', version: 2 }, global: { workspaceIds: ['legacy-ws'] }, tables: { workspaces: {} } }),
    );
    fs.writeFileSync(
      path.join(legacyDir, 'quarantine.json'),
      JSON.stringify({
        items: {
          'old-quarantined-plugin': {
            pluginName: 'old-quarantined-plugin',
            profile: 'desktop',
            quarantinedAt: '2026-12-17T10:00:00.000Z',
          },
        },
      }, null, 2),
    );
    fs.writeFileSync(path.join(legacyDir, 'doctor.log'), '[2026-12-17T10:00:00.000Z] [INFO] legacy-entry\n', 'utf8');

    // Trigger automatic migration via listSnapshots
    const snaps = listSnapshots(root);
    assert.equal(snaps.length, 1);
    assert.equal(snaps[0].id, snapId);

    const quarantined = listQuarantinedPlugins(root);
    assert.equal(quarantined.some((q) => q.pluginName === 'old-quarantined-plugin'), true);

    const logRes = readSosLog(root, 100);
    assert.equal(logRes.content.includes('legacy-entry'), true);
    assert.equal(logRes.content.includes('migrate:from-dsh-doctor'), true);

    // Legacy dsh-doctor/ files MUST remain untouched (copy-only)
    assert.equal(fs.existsSync(path.join(legacyDir, 'quarantine.json')), true);
    assert.equal(fs.existsSync(path.join(legacySnapDir, 'manifest.json')), true);
    assert.equal(fs.existsSync(path.join(legacyDir, 'doctor.log')), true);

    // Subsequent calls are idempotent
    const second = migrateLegacyDoctorData(root);
    assert.equal(second.migrated, false);

    // Seed legacy workspace dsh-rescue/ folder with old scripts + a user note
    const legacyWsKit = path.join(wsDir, 'dsh-rescue');
    fs.mkdirSync(legacyWsKit, { recursive: true });
    fs.writeFileSync(path.join(legacyWsKit, 'dsh-doctor.mjs'), '// old v0.4\n');
    fs.writeFileSync(path.join(legacyWsKit, 'DSH诊断.bat'), '@echo off\n');
    fs.writeFileSync(path.join(legacyWsKit, 'dsh-rescue.sh'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(legacyWsKit, '使用说明.txt'), 'old guide\n');
    fs.writeFileSync(path.join(legacyWsKit, 'my-notes.txt'), 'keep my personal file\n');

    const syncRes = syncRescueKits(root);
    assert.equal(syncRes.some((r) => r.retiredLegacy && r.retiredLegacy.removed.includes('dsh-doctor.mjs')), true);
    assert.equal(fs.existsSync(path.join(wsDir, 'dsh-sos', 'dsh-sos.mjs')), true);
    assert.equal(fs.existsSync(path.join(wsDir, 'dsh-sos', 'DSH-SOS.bat')), true);
    assert.equal(fs.existsSync(path.join(legacyWsKit, 'dsh-doctor.mjs')), false, 'old vulnerable script must be removed');
    assert.equal(fs.existsSync(path.join(legacyWsKit, 'DSH诊断.bat')), false, 'old bat launcher must be removed');
    assert.equal(fs.existsSync(path.join(legacyWsKit, 'dsh-rescue.sh')), false, 'old sh launcher must be removed');
    assert.equal(fs.existsSync(path.join(legacyWsKit, '已迁移到_dsh-sos.txt')), true, 'migration notice must be written');
    assert.equal(fs.existsSync(path.join(legacyWsKit, 'my-notes.txt')), true, 'unrelated user files must be preserved');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
