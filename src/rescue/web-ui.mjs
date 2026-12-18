import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import child_process from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  detectEnvironment,
  detectLocalApiKey,
  readTextSafe,
  maskSensitive,
  redactCrashLogContent,
  readSosLog,
  redactDeep,
} from './env.mjs';
import { createSnapshot, listSnapshots } from './snapshot.mjs';
import {
  listConversations,
  readLatestTurn,
  mountSessionToWorkspace,
  deleteConversation,
  batchDeleteConversations,
  listTrashConversations,
  restoreFromTrash,
  purgeTrash,
} from './sessions.mjs';
import { runDiagnostics } from './diagnostics.mjs';
import {
  executeRepair,
  executeRepairStream,
  listQuarantinedPlugins,
  getBisectState,
  startPluginBisect,
  stepPluginBisect,
  finishPluginBisect,
} from './repair.mjs';
import { evaluateInstalledPlugins, checkAllPluginsOnline } from './compat.mjs';
import { runRescueAgent } from './agent.mjs';

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      child_process.spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      child_process.spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      child_process.spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch { /* ignore */ }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function loadUiAssets() {
  if (typeof globalThis.__DSH_SOS_UI_ASSETS__ === 'object' && globalThis.__DSH_SOS_UI_ASSETS__) {
    return globalThis.__DSH_SOS_UI_ASSETS__;
  }
  const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui');
  return {
    html: fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8'),
    css: fs.readFileSync(path.join(uiDir, 'style.css'), 'utf8'),
    js: fs.readFileSync(path.join(uiDir, 'app.js'), 'utf8'),
  };
}

function renderHtml(csrfToken) {
  const { html, css, js } = loadUiAssets();
  const safeJs = js.replace(/<\/script/gi, '<\\/script');
  return html
    .replace('/*__INLINE_STYLE__*/', () => css)
    .replace('/*__CSRF_TOKEN__*/', () => JSON.stringify(csrfToken))
    .replace('/*__INLINE_SCRIPT__*/', () => safeJs);
}

export async function startWebServer(options = {}) {
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const port = Number(options.port) || 0;
  const baseDshHome = options.dshHome || undefined;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');

      if (url.pathname === '/' && req.method === 'GET') {
        const html = renderHtml(csrfToken);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }

      if (url.pathname.startsWith('/api/')) {
        if (req.headers['x-sos-token'] !== csrfToken) {
          return sendJson(res, 403, { ok: false, error: 'Forbidden: invalid session token' });
        }

        if (url.pathname === '/api/overview' && req.method === 'GET') {
          const profile = url.searchParams.get('profile') || options.profile || undefined;
          const dryRun = url.searchParams.get('dryRun') === '1';
          const report = runDiagnostics({ dshHome: baseDshHome, profile, dryRun });
          const dshHome = report.environment.dshHome;
          const snapshots = listSnapshots(dshHome);
          const quarantined = listQuarantinedPlugins(dshHome);
          const cred = detectLocalApiKey(dshHome);
          return sendJson(res, 200, {
            ok: true,
            report,
            redactedReport: redactDeep(report, dshHome),
            snapshots,
            quarantined,
            credInfo: { found: cred.found, source: cred.source, model: cred.model },
          });
        }

        if (url.pathname === '/api/sos-log' && req.method === 'GET') {
          const env = detectEnvironment({ dshHome: baseDshHome });
          return sendJson(res, 200, readSosLog(env.dshHome, 250));
        }

        if (url.pathname === '/api/plugins/compat' && req.method === 'GET') {
          const profile = url.searchParams.get('profile') || options.profile || undefined;
          const online = url.searchParams.get('online') === '1';
          const env = detectEnvironment({ dshHome: baseDshHome, profile });
          const result = online
            ? await checkAllPluginsOnline(env.dshHome, { profile: env.selectedProfile })
            : evaluateInstalledPlugins(env.dshHome, { profile: env.selectedProfile });
          return sendJson(res, 200, result);
        }

        if (url.pathname === '/api/bisect' && req.method === 'GET') {
          const env = detectEnvironment({ dshHome: baseDshHome });
          return sendJson(res, 200, getBisectState(env.dshHome));
        }

        if (url.pathname === '/api/bisect/start' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const env = detectEnvironment({ dshHome: baseDshHome, profile: body.profile });
          const result = startPluginBisect(env.dshHome, { profile: body.profile || env.selectedProfile });
          return sendJson(res, result.ok ? 200 : 400, result);
        }

        if (url.pathname === '/api/bisect/step' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const env = detectEnvironment({ dshHome: baseDshHome });
          const result = stepPluginBisect(env.dshHome, { verdict: body.verdict });
          return sendJson(res, result.ok ? 200 : 400, result);
        }

        if (url.pathname === '/api/bisect/finish' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const env = detectEnvironment({ dshHome: baseDshHome });
          const result = finishPluginBisect(env.dshHome, { mode: body.mode });
          return sendJson(res, result.ok ? 200 : 400, result);
        }

        if (url.pathname === '/api/sessions' && req.method === 'GET') {
          const env = detectEnvironment({ dshHome: baseDshHome });
          const q = url.searchParams.get('q') || '';
          const status = url.searchParams.get('status') || 'all';
          const tag = url.searchParams.get('tag') || 'all';
          const sort = url.searchParams.get('sort') || 'recent';
          const includeSubagents = url.searchParams.get('subagents') === '1';
          const limit = Number(url.searchParams.get('limit')) || 120;
          const result = listConversations(env.dshHome, { q, status, tag, sort, includeSubagents, limit });
          return sendJson(res, 200, result);
        }

        if (url.pathname === '/api/session/latest' && req.method === 'GET') {
          const id = url.searchParams.get('id') || '';
          const env = detectEnvironment({ dshHome: baseDshHome });
          const result = readLatestTurn(env.dshHome, id);
          return sendJson(res, result.ok ? 200 : 400, result);
        }

        if (url.pathname === '/api/session/mount' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const env = detectEnvironment({ dshHome: baseDshHome });
          const result = mountSessionToWorkspace(env.dshHome, body.id);
          return sendJson(res, result.ok ? 200 : 400, result);
        }

        if (url.pathname === '/api/session/delete' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const env = detectEnvironment({ dshHome: baseDshHome });
          const result = deleteConversation(env.dshHome, body.id, {
            hard: body.hard === true,
            force: body.force === true,
          });
          return sendJson(res, result.ok ? 200 : 400, result);
        }

        if (url.pathname === '/api/sessions/batch-delete' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const env = detectEnvironment({ dshHome: baseDshHome });
          const result = batchDeleteConversations(env.dshHome, body.ids, {
            hard: body.hard === true,
            force: body.force === true,
          });
          return sendJson(res, result.ok ? 200 : 400, result);
        }

        if (url.pathname === '/api/sessions/trash' && req.method === 'GET') {
          const env = detectEnvironment({ dshHome: baseDshHome });
          return sendJson(res, 200, listTrashConversations(env.dshHome));
        }

        if (url.pathname === '/api/sessions/trash/restore' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const env = detectEnvironment({ dshHome: baseDshHome });
          const result = restoreFromTrash(env.dshHome, { stamp: body.stamp, name: body.name });
          return sendJson(res, result.ok ? 200 : 400, result);
        }

        if (url.pathname === '/api/sessions/trash/purge' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const env = detectEnvironment({ dshHome: baseDshHome });
          const result = purgeTrash(env.dshHome, { stamp: body.stamp, name: body.name, all: body.all === true });
          return sendJson(res, result.ok ? 200 : 400, result);
        }

        if (url.pathname === '/api/log' && req.method === 'GET') {
          const name = url.searchParams.get('name') || '';
          const env = detectEnvironment({ dshHome: baseDshHome });
          const target = env.crashLogs.find((l) => l.name === name);
          if (!target) return sendJson(res, 404, { ok: false, error: '找不到该日志文件' });
          const r = readTextSafe(target.path, 128 * 1024);
          if (!r.ok) return sendJson(res, 500, { ok: false, error: r.error });
          return sendJson(res, 200, { ok: true, content: redactCrashLogContent(r.text, env.dshHome) });
        }

        if (url.pathname === '/api/snapshot' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const env = detectEnvironment({ dshHome: baseDshHome, profile: body.profile });
          const r = createSnapshot(env.dshHome, {
            kind: 'manual',
            profile: body.profile || env.selectedProfile,
            note: body.note || 'Manual snapshot',
            force: true,
          });
          return sendJson(res, 200, r);
        }

        if (url.pathname === '/api/repair' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const env = detectEnvironment({ dshHome: baseDshHome, profile: body.params?.profile });
          const r = executeRepair(env.dshHome, body.action, body.params || {});
          return sendJson(res, 200, r);
        }

        if (url.pathname === '/api/repair/stream' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const env = detectEnvironment({ dshHome: baseDshHome, profile: body.params?.profile });
          res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-cache, no-store',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });
          const ac = new AbortController();
          let ended = false;
          res.on('close', () => {
            if (!ended) ac.abort();
          });
          const sendEvent = (ev) => {
            if (ended || res.writableEnded) return;
            try { res.write(JSON.stringify(ev) + '\n'); } catch { /* ignore */ }
          };
          await executeRepairStream(env.dshHome, body.action, body.params || {}, {
            signal: ac.signal,
            onEvent: sendEvent,
          });
          ended = true;
          if (!res.writableEnded) res.end();
          return;
        }

        if (url.pathname === '/api/agent' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const r = await runRescueAgent({
            dshHome: baseDshHome,
            profile: body.profile,
            symptom: body.symptom,
            baseUrl: body.baseUrl,
            model: body.model,
            apiKey: body.apiKey,
          });
          return sendJson(res, 200, r);
        }
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/`;
  process.stdout.write(`\n🆘 DSH SOS 可视化急救中心已启动：${url}\n`);
  process.stdout.write('   提示：按 Ctrl+C 可关闭服务。\n\n');

  if (!options.noOpen) {
    openBrowser(url);
  }
  return { server, url, port: addr.port };
}
