/* global TOKEN */
let state = { report: null, redactedReport: null, snapshots: [], quarantined: [], credInfo: null };
let convState = {
  loaded: false,
  items: [],
  counts: null,
  selectedId: null,
  detail: null,
  selectedIds: new Set(),
  viewMode: 'list',
  trash: { loaded: false, totalBytes: 0, items: [] },
  mdPreview: true,
};
let pluginState = { loaded: false, onlineChecked: false, loadingOnline: false, coreVersions: null, plugins: [], selectedForBatch: {} };
let bisectState = { active: false, state: null };

async function api(url, method = 'GET', body = null) {
  const opts = { method, headers: { 'X-SOS-Token': TOKEN } };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(url, opts);
  return await resp.json();
}

function toast(msg, ms = 4200) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function fmtTime(iso) {
  if (!iso) return '未知时间';
  try {
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
      + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  } catch {
    return iso;
  }
}

function activeProfile() {
  return document.getElementById('profileSelect').value || '';
}

async function refreshAll(dryRun = false) {
  const prof = activeProfile();
  const qs = new URLSearchParams();
  if (prof) qs.set('profile', prof);
  if (dryRun) qs.set('dryRun', '1');
  const data = await api('/api/overview?' + qs.toString());
  state = data;
  await loadBisectState(false);
  renderAll();
}

function renderAll() {
  const r = state.report;
  if (!r) return;

  const sel = document.getElementById('profileSelect');
  sel.innerHTML = (r.environment.profiles || []).map((p) =>
    `<option value="${esc(p.name)}"${p.name === r.environment.selectedProfile ? ' selected' : ''}>Profile: ${esc(p.name)} (${p.bundleCount}插件)</option>`
  ).join('');

  const ver = r.environment.versions || {};
  document.getElementById('envMeta').textContent =
    `DSH_HOME: ${r.environment.dshHomeMasked} · Desktop: ${ver.desktopApp || ver.desktopRuntime || '未知'} · cordis: ${ver.cordis || '未知'} · Node: ${r.environment.nodeVersion}`;

  const statusMap = {
    healthy: ['健康', '#16a34a'],
    warning: ['有警告', '#d97706'],
    critical: ['需急救', '#dc2626'],
  };
  const [stLabel, stColor] = statusMap[r.healthStatus] || ['未知', '#16a34a'];
  document.getElementById('statsRow').innerHTML = [
    ['总体状态', `<span style="color:${stColor}">${stLabel}</span>`, true],
    ['致命故障', `<span style="color:${r.summary.criticalCount ? '#dc2626' : '#16a34a'}">${r.summary.criticalCount}</span>`, false],
    ['提醒与警告', `${r.summary.warningCount} 警告 / ${r.summary.infoCount} 提示`, false],
    ['本地历史会话', `${r.summary.sessionCount} 个`, true],
  ].map(([k, v, hi]) =>
    `<div class="stat${hi ? ' highlight' : ''}"><div class="label">${k}</div><div class="val">${v}</div></div>`
  ).join('');

  const ci = state.credInfo || {};
  document.getElementById('credStatus').textContent = ci.found
    ? `✅ 已自动检测到本地模型凭证（来源：${ci.source}，密钥仅在本地直连模型，绝不展示或泄露）`
    : '⚠️ 未自动检测到本地 API Key，请在下方展开「自定义模型接口」填入 DeepSeek 或任意 OpenAI 兼容 Key。';

  renderDiag(r);
  loadPluginCompat(false);
  renderSnapshots();
  renderLogs(r);
}

// ==================== Diagnostics ====================
function renderDiag(r) {
  const el = document.getElementById('tab-diag');
  const bisectBanner = bisectState.active
    ? '<div class="card warning"><div class="row">'
      + `<div><strong>🧭 白屏插件二分排查正在进行中（第 ${esc(bisectState.state?.step || 1)} 步）</strong>`
      + '<div class="muted" style="margin-top:3px;">当前 Profile 有部分插件被临时禁用用于定位白屏元凶，请前往「🧩 插件隔离管理」继续反馈或一键还原。</div></div>'
      + '<button class="primary" data-action="goto-plugins-tab">前往二分排查向导 →</button>'
      + '</div></div>'
    : '';
  const checksHtml = bisectBanner + `<div class="card mint"><strong style="color:var(--text-deep);">基础巡检项</strong><div class="actions">`
    + (r.checks || []).map((c) => `<span class="pill ${c.ok ? 'healthy' : 'critical'}">${c.ok ? '✓ ' : '✗ '}${esc(c.name)}</span>`).join('')
    + '</div></div>';

  if (!r.issues || r.issues.length === 0) {
    el.innerHTML = checksHtml
      + '<div class="card ok"><h3 style="margin:0 0 6px;color:var(--text-deep);">🎉 未发现异常！</h3><p class="muted" style="margin:0;">当前 Profile 配置、插件包完整性、工作区与会话存储均正常。如果 DSH 仍然报错打不开，可切换到「🤖 轻量 AI 深度诊断」读取崩溃日志做深度分析。</p></div>';
    return;
  }

  const cards = r.issues.map((iss, idx) => {
    const ev = (iss.evidence && iss.evidence.length)
      ? `<div class="evidence">${esc(iss.evidence.join('\n'))}</div>`
      : '';
    const fixes = (iss.fixes && iss.fixes.length)
      ? '<div class="actions">' + iss.fixes.map((f, fi) =>
          `<button class="primary" data-action="run-issue-fix" data-issue-idx="${idx}" data-fix-idx="${fi}">🛠️ ${esc(f.label)}</button>`
        ).join('') + '</div>'
      : '';
    return `<div class="card ${esc(iss.severity)}">`
      + `<div class="row"><strong>${esc(iss.title)}</strong><span class="pill ${esc(iss.severity)}">${esc(iss.severity.toUpperCase())}</span></div>`
      + `<p style="margin:8px 0 0;">${esc(iss.summary)}</p>`
      + ev + fixes + '</div>';
  }).join('');

  el.innerHTML = checksHtml + cards;
}

// ==================== Conversation Manager ====================
function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return (n / 1048576).toFixed(2) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

function fmtInlineMd(raw) {
  const codeSlots = [];
  const withPlaceholders = String(raw || '').replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSlots.length;
    codeSlots.push('<code>' + esc(code) + '</code>');
    return '\x00INL' + idx + '\x00';
  });
  let html = esc(withPlaceholders);
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
    const cleanUrl = url.replace(/&amp;/g, '&');
    if (/^(https?:\/\/|mailto:)/i.test(cleanUrl)) {
      return '<a href="' + esc(cleanUrl) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
    }
    return m;
  });
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  html = html.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  return html.replace(/\x00INL(\d+)\x00/g, (_, i) => codeSlots[Number(i)] || '');
}

function renderMarkdownSafe(md) {
  const text = String(md || '').replace(/\r\n/g, '\n');
  const blocks = [];
  const fenced = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = blocks.length;
    const cls = lang ? ' class="lang-' + esc(lang) + '"' : '';
    blocks.push('<pre class="md-pre"><code' + cls + '>' + esc(code.replace(/\n$/, '')) + '</code></pre>');
    return '\n\x00BLK' + idx + '\x00\n';
  });

  const lines = fenced.split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }
    if (/^\x00BLK\d+\x00$/.test(trimmed)) {
      out.push(trimmed);
      i++;
      continue;
    }
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      out.push('<h' + lvl + '>' + fmtInlineMd(hMatch[2]) + '</h' + lvl + '>');
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push('<hr />');
      i++;
      continue;
    }
    if (/^>\s?/.test(trimmed)) {
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      out.push('<blockquote>' + qLines.map(fmtInlineMd).join('<br />') + '</blockquote>');
      continue;
    }
    // Table: header line with | followed by separator |---|
    if (trimmed.includes('|') && i + 1 < lines.length && /^\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1].trim())) {
      const parseCells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const headers = parseCells(lines[i]);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim().includes('|') && !/^\x00BLK\d+\x00$/.test(lines[i].trim())) {
        bodyRows.push(parseCells(lines[i]));
        i++;
      }
      const thead = '<thead><tr>' + headers.map((h) => '<th>' + fmtInlineMd(h) + '</th>').join('') + '</tr></thead>';
      const tbody = '<tbody>' + bodyRows.map((r) => '<tr>' + r.map((c) => '<td>' + fmtInlineMd(c) + '</td>').join('') + '</tr>').join('') + '</tbody>';
      out.push('<table>' + thead + tbody + '</table>');
      continue;
    }
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push('<li>' + fmtInlineMd(lines[i].trim().replace(/^[-*+]\s+/, '')) + '</li>');
        i++;
      }
      out.push('<ul>' + items.join('') + '</ul>');
      continue;
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push('<li>' + fmtInlineMd(lines[i].trim().replace(/^\d+\.\s+/, '')) + '</li>');
        i++;
      }
      out.push('<ol>' + items.join('') + '</ol>');
      continue;
    }
    const pLines = [];
    while (
      i < lines.length
      && lines[i].trim()
      && !/^\x00BLK\d+\x00$/.test(lines[i].trim())
      && !/^(#{1,4})\s+/.test(lines[i].trim())
      && !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim())
      && !/^>\s?/.test(lines[i].trim())
      && !/^[-*+]\s+/.test(lines[i].trim())
      && !/^\d+\.\s+/.test(lines[i].trim())
    ) {
      pLines.push(fmtInlineMd(lines[i]));
      i++;
    }
    out.push('<p>' + pLines.join('<br />') + '</p>');
  }

  return out.join('\n').replace(/\x00BLK(\d+)\x00/g, (_, idx) => blocks[Number(idx)] || '');
}

function fmtTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) return (num / 1000000).toFixed(1) + 'M tok';
  if (num >= 1000) return Math.round(num / 1000) + 'K tok';
  return num > 0 ? num + ' tok' : '';
}

function scoreColor(grade) {
  if (grade === 'excellent') return '#16a34a';
  if (grade === 'good') return '#0284c7';
  if (grade === 'long') return '#d97706';
  return '#dc2626';
}

function scoreBadgeHtml(health) {
  if (!health) return '';
  return `<span class="score-badge score-${esc(health.grade)}" title="${esc(health.advice || '')}">${esc(health.score)}分 · ${esc(health.gradeLabel)}</span>`;
}

function tagsHtml(tags) {
  return (tags || []).map((t) => `<span class="tag-pill">${esc(t.emoji)} ${esc(t.id)}</span>`).join('');
}

function statusBadgeHtml(st) {
  if (st === 'active') return '<span class="pill healthy">活跃</span>';
  if (st === 'archived') return '<span class="pill muted-pill">已归档</span>';
  return '<span class="pill warning">未挂载</span>';
}

function isZeroTurnItem(item) {
  return (Number(item?.turnsCount) || 0) === 0 && (Number(item?.lastTurn) || 0) === 0;
}

function updateConvBatchBar() {
  const total = convState.items.length;
  const selCount = convState.selectedIds.size;
  const zeroCount = convState.items.filter(isZeroTurnItem).length;
  const trashCount = (convState.trash.items || []).length;

  const btnAll = document.getElementById('btnConvSelectAll');
  const btnDel = document.getElementById('btnConvBatchDel');
  const btnZero = document.getElementById('btnConvCleanZero');
  const btnTrash = document.getElementById('btnToggleTrash');

  if (btnAll) {
    btnAll.disabled = total === 0;
    btnAll.textContent = (total > 0 && selCount === total) ? '☐ 取消全选' : `☑️ 全选当前列表 (${total})`;
  }
  if (btnDel) {
    btnDel.disabled = selCount === 0;
    btnDel.textContent = `🗑️ 批量删除所选 (${selCount})`;
  }
  if (btnZero) {
    btnZero.disabled = zeroCount === 0;
    btnZero.textContent = `🧹 清理 0 轮空会话 (${zeroCount})`;
  }
  if (btnTrash) {
    btnTrash.textContent = `♻️ 回收站 (${trashCount})`;
  }
}

async function loadConversations(keepSelection = true) {
  const q = document.getElementById('convSearch').value.trim();
  const status = document.getElementById('convStatus').value;
  const tag = document.getElementById('convTag').value;
  const sort = document.getElementById('convSort').value;
  const subagents = document.getElementById('convSubagents').checked ? '1' : '0';
  const qs = new URLSearchParams({ q, status, tag, sort, subagents });
  const data = await api('/api/sessions?' + qs.toString());
  if (!data.ok) {
    document.getElementById('convList').innerHTML = `<div class="card critical">加载对话失败：${esc(data.error)}</div>`;
    return;
  }
  convState.loaded = true;
  convState.items = data.items || [];
  convState.counts = data.counts || {};
  // Keep only selected IDs that are still in the visible list
  const visibleSet = new Set(convState.items.map((x) => x.id));
  for (const sid of [...convState.selectedIds]) {
    if (!visibleSet.has(sid)) convState.selectedIds.delete(sid);
  }
  document.getElementById('convCounts').textContent =
    `当前显示 ${convState.items.length} / 共 ${convState.counts.total || 0} 条（活跃 ${convState.counts.active || 0} · 归档 ${convState.counts.archived || 0} · 未挂载 ${convState.counts.unindexed || 0}）`;
  renderConversationList();

  if (!keepSelection || !convState.selectedId) {
    if (convState.items.length > 0) {
      selectConversation(convState.items[0].id);
    }
  }
}

function renderConversationList() {
  const el = document.getElementById('convList');
  if (!convState.items.length) {
    el.innerHTML = '<div class="card mint">没有符合筛选条件的本地对话。</div>';
    updateConvBatchBar();
    return;
  }
  el.innerHTML = convState.items.map((item) => {
    const selected = item.id === convState.selectedId ? ' selected' : '';
    const checked = convState.selectedIds.has(item.id);
    const checkedCls = checked ? ' checked' : '';
    const preview = item.lastResponsePreview || item.lastPrompt || '（暂无文字摘要，点击右侧读取原始记录）';
    const tokLabel = fmtTokens(item.health?.surfaceTokens);
    return `<div class="conv-item${selected}${checkedCls}" data-conv-id="${esc(item.id)}">`
      + '<div class="row" style="align-items:flex-start;gap:8px;margin-bottom:5px;">'
        + `<input type="checkbox" class="conv-cb" data-conv-cb="${esc(item.id)}"${checked ? ' checked' : ''} title="勾选加入批量删除" />`
        + `<div class="conv-title" style="margin:0;flex:1;">${item.pinned ? '📌 ' : ''}${esc(item.title)}</div>`
        + scoreBadgeHtml(item.health)
      + '</div>'
      + '<div class="conv-meta">'
        + tagsHtml(item.tags)
        + statusBadgeHtml(item.status)
        + `<span>第 ${esc(item.lastTurn || item.turnsCount || 0)} 轮</span>`
        + (tokLabel ? `<span>· ${esc(tokLabel)}</span>` : '')
        + `<span>· ${esc(fmtTime(item.updatedAt))}</span>`
      + '</div>'
      + `<div class="conv-preview">${esc(preview)}</div>`
      + '</div>';
  }).join('');
  updateConvBatchBar();
}

function renderConvDetail() {
  const detailEl = document.getElementById('convDetail');
  const s = convState.detail;
  if (!s) return;
  const listItem = convState.items.find((x) => x.id === s.id);
  const lt = s.latestTurn || {};
  const needMount = listItem && listItem.status !== 'active';
  const hInfo = s.health || { score: 100, grade: 'excellent', gradeLabel: '极佳', advice: '' };
  const tokLabel = fmtTokens(hInfo.surfaceTokens);

  const historyHtml = (s.turnHistory && s.turnHistory.length > 1)
    ? `<details><summary>📚 查看本对话全部轮次概览（共 ${s.turnHistory.length} 轮）</summary>`
      + s.turnHistory.slice().reverse().map((t) =>
          `<div class="history-item"><strong>第 ${esc(t.turn)} 轮 · 提问：</strong>${esc(t.prompt)}`
          + `<div class="muted" style="margin-top:4px;">回复摘要：${esc(t.responsePreview || '（无）')}</div></div>`
        ).join('')
      + '</details>'
    : '';

  const reasoningHtml = lt.reasoning
    ? `<details><summary>💭 查看该轮推理过程（Thinking）</summary><div class="evidence">${esc(lt.reasoning)}</div></details>`
    : '';

  const rawResp = lt.response || '';
  const responseBoxHtml = rawResp
    ? (convState.mdPreview
        ? `<div class="turn-response-box md-body">${renderMarkdownSafe(rawResp)}</div>`
        : `<div class="turn-response-box">${esc(rawResp)}</div>`)
    : '<div class="turn-response-box">（本轮暂无助手文本输出，可能仍在执行或仅包含工具调用）</div>';

  detailEl.innerHTML =
    '<div class="row">'
      + '<div>'
        + `<h2 style="margin:0;font-size:18px;color:var(--text-deep);">${esc(s.title)}</h2>`
        + '<div class="conv-meta" style="margin-top:6px;margin-bottom:0;">'
          + tagsHtml(s.tags)
          + `<span>共 ${esc(s.turnsCount)} 轮${s.stepsCount ? ' / ' + esc(s.stepsCount) + ' 步' : ''}</span>`
          + (s.model ? `<span>· ${esc(s.model)}</span>` : '')
          + (lt.time ? `<span>· ${esc(fmtTime(lt.time))}</span>` : '')
          + `<span class="pill info">${s.source === 'full-session-log' ? '完整原日志' : '缓存摘要'}</span>`
          + (s.zstdSupported === false && s.source !== 'full-session-log'
              ? '<span class="pill warning" title="Node 22.15+ 原生支持 zstd 解压">当前 Node 不支持 zstd，请用 DSH-SOS.bat 查看完整原文</span>'
              : '')
        + '</div>'
      + '</div>'
      + '<div class="actions" style="margin-top:0;">'
        + '<button class="primary" data-action="copy-latest">📋 复制最新输出</button>'
        + '<button data-action="export-md">💾 导出 .md</button>'
        + (needMount ? `<button class="success" data-action="mount-session" data-id="${esc(s.id)}">🩹 挂载回工作区</button>` : '')
        + `<button class="danger" data-action="delete-conv" data-id="${esc(s.id)}" data-title="${esc(s.title)}">🗑️ 删除对话</button>`
      + '</div>'
    + '</div>'
    + '<div class="health-strip">'
      + '<div>'
        + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">'
          + '<strong style="font-size:13px;color:var(--text-deep);">对话健康分</strong>'
          + scoreBadgeHtml(hInfo)
          + (tokLabel ? `<span class="muted">上下文占用约 ${esc(tokLabel)}${hInfo.contextPct ? ` (${esc(hInfo.contextPct)}%)` : ''}</span>` : '')
        + '</div>'
        + `<div class="muted" style="margin-top:3px;">${esc(hInfo.advice || '')}</div>`
      + '</div>'
      + `<div class="score-bar-track"><div class="score-bar-fill" style="width:${esc(hInfo.score)}%;background:${scoreColor(hInfo.grade)};"></div></div>`
    + '</div>'
    + '<div class="turn-prompt-box">'
      + `<div class="turn-label">👤 最新一轮提问（第 ${esc(lt.turn || s.turnsCount || 1)} 轮）</div>`
      + `<div style="white-space:pre-wrap;word-break:break-word;">${esc(lt.prompt || '（未记录到本轮用户文本提问）')}</div>`
    + '</div>'
    + '<div class="row" style="margin-top:14px;">'
      + '<div class="turn-label" style="margin:0;">🤖 最新一轮完整输出</div>'
      + '<div class="md-toggle-group">'
        + `<button class="md-toggle-btn${convState.mdPreview ? ' active' : ''}" data-action="set-md-mode" data-md="1">📝 Markdown 渲染</button>`
        + `<button class="md-toggle-btn${!convState.mdPreview ? ' active' : ''}" data-action="set-md-mode" data-md="0">📄 纯文本</button>`
      + '</div>'
    + '</div>'
    + responseBoxHtml
    + reasoningHtml
    + historyHtml;
}

async function selectConversation(id) {
  convState.selectedId = id;
  renderConversationList();
  const detailEl = document.getElementById('convDetail');
  detailEl.innerHTML = '<div class="muted" style="padding:30px;text-align:center;">⏳ 正在解压读取该对话最新一轮完整输出...</div>';

  const res = await api('/api/session/latest?id=' + encodeURIComponent(id));
  if (!res.ok) {
    detailEl.innerHTML = `<div class="card critical">读取会话失败：${esc(res.error)}</div>`;
    return;
  }
  convState.detail = res.session;
  renderConvDetail();
}

async function copyLatestOutput() {
  const text = convState.detail?.latestTurn?.response || '';
  if (!text) return toast('⚠️ 当前轮次没有可复制的文本输出');
  try {
    await navigator.clipboard.writeText(text);
    toast('✅ 已复制最新一轮完整输出到剪贴板！');
  } catch {
    toast('⚠️ 浏览器限制剪贴板，请手动选中文本复制');
  }
}

function downloadLatestMd() {
  const s = convState.detail;
  if (!s) return;
  const lt = s.latestTurn || {};
  const md = [
    `# ${s.title}`,
    '',
    `- 会话 ID: \`${s.id}\``,
    `- 轮次: 第 ${lt.turn || s.turnsCount || 1} 轮`,
    ...(lt.time ? [`- 时间: ${lt.time}`] : []),
    '',
    '## 用户提问',
    '',
    lt.prompt || '',
    '',
    '## 助手输出',
    '',
    lt.response || '',
    '',
  ].join('\n');
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (s.title || s.id).replace(/[\\/:*?"<>|]/g, '_').slice(0, 40) + '-latest.md';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('💾 已导出最新一轮对话为 Markdown 文件');
}

async function mountSession(id) {
  if (!confirm('确认将该会话重新挂载回工作区列表？（会自动备份 workspace.json 快照）')) return;
  const res = await api('/api/session/mount', 'POST', { id });
  toast((res.ok ? '✅ ' : '❌ ') + (res.message || res.error), 5500);
  await loadConversations(true);
  await refreshAll(false);
}

async function deleteConv(id, title) {
  if (!confirm(`确认删除对话「${title || id}」？\n\n· 默认移入回收站 sessions/_trash（可随时找回）\n· 同步清理工作区索引与投影缓存\n· 删除前自动备份快照`)) return;
  let res = await api('/api/session/delete', 'POST', { id, hard: false, force: false });
  if (!res.ok && res.code === 'SESSION_ACTIVE') {
    if (confirm(`${res.error}\n\n是否仍要强制移入回收站？`)) {
      res = await api('/api/session/delete', 'POST', { id, hard: false, force: true });
    } else {
      return;
    }
  }
  toast((res.ok ? '✅ ' : '❌ ') + (res.message || res.error), 5500);
  if (res.ok) {
    const idx = convState.items.findIndex((x) => x.id === id);
    convState.items = convState.items.filter((x) => x.id !== id);
    if (convState.selectedId === id) {
      convState.selectedId = null;
      convState.detail = null;
      const next = convState.items[idx] || convState.items[idx - 1] || null;
      if (next) {
        await selectConversation(next.id);
      } else {
        document.getElementById('convDetail').innerHTML = '<div class="muted" style="text-align:center;padding:60px 16px;">该对话已删除，请选择其他对话。</div>';
      }
    }
    await loadConversations(true);
    await loadTrash(false);
    await refreshAll(false);
  }
}

async function runBatchDelete(ids, confirmMsg) {
  if (!ids || ids.length === 0) return toast('⚠️ 没有符合条件的对话可删除');
  if (!confirm(confirmMsg)) return;
  toast(`⏳ 正在备份快照并批量移入回收站（${ids.length} 条）...`);
  const res = await api('/api/sessions/batch-delete', 'POST', { ids, hard: false, force: false });
  toast((res.ok ? '✅ ' : '❌ ') + (res.message || res.error), 6000);
  if (res.deletedIds && res.deletedIds.length > 0) {
    const delSet = new Set(res.deletedIds);
    for (const id of res.deletedIds) convState.selectedIds.delete(id);
    if (convState.selectedId && delSet.has(convState.selectedId)) {
      convState.selectedId = null;
      convState.detail = null;
      document.getElementById('convDetail').innerHTML = '<div class="muted" style="text-align:center;padding:60px 16px;">所选对话已移入回收站，请选择其他对话。</div>';
    }
    await loadConversations(true);
    await loadTrash(false);
    await refreshAll(false);
  }
}

async function batchDeleteSelected() {
  const ids = [...convState.selectedIds];
  if (ids.length === 0) return toast('⚠️ 请先勾选要删除的对话');
  await runBatchDelete(
    ids,
    `确认将选中的 ${ids.length} 条对话批量移入回收站？\n\n· 自动拍 1 份 pre-repair 快照\n· 60 秒内正在写入的活跃对话会自动保护跳过\n· 随时可在「♻️ 回收站」中一键还原`,
  );
}

async function cleanZeroTurnSessions() {
  const zeros = convState.items.filter(isZeroTurnItem);
  if (zeros.length === 0) return toast('✅ 当前列表中没有 0 轮空会话');
  const sample = zeros.slice(0, 5).map((x) => `· ${x.title || x.id}`).join('\n');
  const more = zeros.length > 5 ? `\n... 等共 ${zeros.length} 条` : '';
  await runBatchDelete(
    zeros.map((x) => x.id),
    `确认一键清理当前列表中的 ${zeros.length} 条「0 轮空会话」？\n\n${sample}${more}\n\n· 默认移入回收站 _trash，随时可还原\n· 60 秒内新建/写入中的空会话会自动保护跳过`,
  );
}

async function loadTrash(render = true) {
  const res = await api('/api/sessions/trash');
  if (res.ok) {
    convState.trash = { loaded: true, totalBytes: res.totalBytes || 0, items: res.items || [] };
    updateConvBatchBar();
    if (render && convState.viewMode === 'trash') {
      renderTrashPanel();
    }
  }
}

function setConvViewMode(mode) {
  convState.viewMode = mode;
  const listView = document.getElementById('convListView');
  const trashPanel = document.getElementById('convTrashPanel');
  if (mode === 'trash') {
    listView.style.display = 'none';
    trashPanel.style.display = 'block';
    trashPanel.innerHTML = '<div class="card mint">⏳ 正在扫描回收站 sessions/_trash...</div>';
    loadTrash(true);
  } else {
    trashPanel.style.display = 'none';
    listView.style.display = 'block';
    updateConvBatchBar();
  }
}

function renderTrashPanel() {
  const el = document.getElementById('convTrashPanel');
  const items = convState.trash.items || [];
  const totalBytes = convState.trash.totalBytes || 0;

  let html = '<div class="card mint">'
    + '<div class="row">'
      + '<div>'
        + `<strong style="color:var(--text-deep);font-size:15px;">♻️ 对话回收站（sessions/_trash · 共 ${items.length} 条 · 占用 ${esc(fmtBytes(totalBytes))}）</strong>`
        + '<div class="muted" style="margin-top:4px;">这里存放通过 DSH SOS 软删除的对话，可一键还原并重新挂载回工作区，或彻底清除释放磁盘空间。</div>'
      + '</div>'
      + '<div class="actions" style="margin-top:0;">'
        + '<button data-action="close-trash-view">← 返回对话列表</button>'
        + '<button data-action="refresh-trash">🔄 刷新回收站</button>'
        + `<button class="danger" data-action="empty-trash"${items.length === 0 ? ' disabled' : ''}>🔥 清空回收站</button>`
      + '</div>'
    + '</div>'
    + '</div>';

  if (items.length === 0) {
    html += '<div class="card ok"><div class="muted" style="text-align:center;padding:36px 12px;">🎉 回收站是空的，没有待清理的对话。</div></div>';
    el.innerHTML = html;
    return;
  }

  html += items.map((item) =>
    '<div class="trash-card">'
      + '<div class="row">'
        + '<div style="flex:1;min-width:220px;">'
          + `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">`
            + `<strong style="color:var(--text-deep);">${esc(item.sessionId)}</strong>`
            + `<span class="pill muted-pill">${esc(fmtBytes(item.bytes))}</span>`
            + `<span class="muted">删除于 ${esc(fmtTime(item.deletedAt))}</span>`
          + '</div>'
          + (item.cwd ? `<div class="muted" style="margin-top:4px;font-size:12px;">原工作区：${esc(item.cwd)}</div>` : '')
          + (item.preview ? `<div class="conv-preview" style="margin-top:6px;">${esc(item.preview)}</div>` : '<div class="muted" style="margin-top:6px;font-size:12px;">（0 轮空会话或无文字预览）</div>')
        + '</div>'
        + '<div class="actions" style="margin-top:0;">'
          + `<button class="success" data-action="restore-trash" data-stamp="${esc(item.stamp)}" data-name="${esc(item.name)}">♻️ 还原回工作区</button>`
          + `<button class="danger" data-action="purge-trash-item" data-stamp="${esc(item.stamp)}" data-name="${esc(item.name)}">🔥 彻底删除</button>`
        + '</div>'
      + '</div>'
    + '</div>'
  ).join('');
  el.innerHTML = html;
}

async function restoreTrashItem(stamp, name) {
  if (!confirm(`确认从回收站还原对话「${name}」并重新挂载回工作区？\n\n（还原前会自动备份 workspace.json 快照）`)) return;
  const res = await api('/api/sessions/trash/restore', 'POST', { stamp, name });
  toast((res.ok ? '✅ ' : '❌ ') + (res.message || res.error), 5500);
  if (res.ok) {
    await loadTrash(true);
    await loadConversations(true);
    await refreshAll(false);
  }
}

async function purgeTrashItem(stamp, name) {
  if (!confirm(`⚠️ 警告：确认彻底删除「${name}」？\n\n彻底删除后无法再从回收站恢复！`)) return;
  const res = await api('/api/sessions/trash/purge', 'POST', { stamp, name });
  toast((res.ok ? '✅ ' : '❌ ') + (res.message || res.error), 5500);
  if (res.ok) {
    await loadTrash(true);
  }
}

async function emptyTrash() {
  const cnt = (convState.trash.items || []).length;
  if (cnt === 0) return;
  if (!confirm(`⚠️ 警告：确认彻底清空回收站中的全部 ${cnt} 条对话（共 ${fmtBytes(convState.trash.totalBytes)}）？\n\n清空后将永久释放磁盘空间，不可恢复！`)) return;
  const res = await api('/api/sessions/trash/purge', 'POST', { all: true });
  toast((res.ok ? '✅ ' : '❌ ') + (res.message || res.error), 5500);
  if (res.ok) {
    await loadTrash(true);
  }
}

// ==================== Plugins Compatibility & Quarantine ====================
function compatBadgeClass(grade) {
  if (grade === 'perfect') return 'score-excellent';
  if (grade === 'good') return 'score-good';
  if (grade === 'risky') return 'score-long';
  return 'score-overloaded';
}

async function loadPluginCompat(online = false) {
  if (online) {
    pluginState.loadingOnline = true;
    renderPlugins();
    toast('🔎 正在联网检测各插件与当前 DSH 最适配的版本（自动优选镜像源）...', 6000);
  }
  try {
    const qs = new URLSearchParams();
    if (activeProfile()) qs.set('profile', activeProfile());
    if (online) qs.set('online', '1');
    const data = await api('/api/plugins/compat?' + qs.toString());
    if (data.ok) {
      pluginState.loaded = true;
      pluginState.coreVersions = data.coreVersions || {};
      pluginState.plugins = data.plugins || [];
      if (online) {
        pluginState.onlineChecked = true;
        const nextSel = {};
        for (const p of pluginState.plugins) {
          if (p.canAutoSwitch && p.online?.ok && (p.online.recommendedAction === 'upgrade' || p.online.recommendedAction === 'downgrade')) {
            nextSel[p.name] = p.online.bestVersion;
          }
        }
        pluginState.selectedForBatch = nextSel;
        const actionable = Object.keys(nextSel).length;
        toast(`✅ 适配度联网评估完成！共发现 ${actionable} 个插件可升级或回退，已为你默认勾选，可直接一键批量升级。`, 5500);
      }
    } else if (online) {
      toast('❌ 联网评估失败：' + (data.error || '未知错误'), 5500);
    }
  } finally {
    pluginState.loadingOnline = false;
    renderPlugins();
  }
}

async function loadBisectState(rerender = true) {
  try {
    const res = await api('/api/bisect');
    if (res.ok) {
      bisectState = { active: Boolean(res.active), state: res.state || null };
    }
  } catch { /* ignore */ }
  if (rerender) {
    renderPlugins();
    if (state.report) renderDiag(state.report);
  }
}

async function startBisect() {
  const enabledCount = (pluginState.plugins || []).filter((p) => p.enabled).length;
  const est = Math.max(1, Math.ceil(Math.log2(Math.max(1, enabledCount))) + (enabledCount > 1 ? 1 : 0));
  if (!confirm(`启动「白屏插件二分法排查」？\n\n· 适合场景：体检全绿且无崩溃日志，但 DSH 打开依然白屏/卡死\n· 原理：自动对半暂时禁用第三方插件，只需重启测试最多约 ${est} 次即可精准锁定元凶\n· 安全保障：启动前自动拍快照，随时可一键完整还原全部插件，绝不删源码`)) return;
  const res = await api('/api/bisect/start', 'POST', { profile: activeProfile() });
  toast((res.ok ? '🧭 ' : '❌ ') + (res.message || res.error), 6000);
  if (res.ok) {
    bisectState = { active: true, state: res.state };
    await refreshAll(false);
  }
}

async function stepBisect(verdict) {
  const res = await api('/api/bisect/step', 'POST', { verdict });
  toast((res.ok ? '🧭 ' : '❌ ') + (res.message || res.error), 6000);
  if (res.ok) {
    bisectState = { active: true, state: res.state };
    await refreshAll(false);
  }
}

async function finishBisect(mode) {
  const msg = mode === 'quarantine-culprit'
    ? `确认仅隔离元凶插件「${bisectState.state?.culprit || ''}」，并自动恢复其余全部正常插件？`
    : '确认放弃本次二分排查并完整恢复原来的全部插件配置？';
  if (!confirm(msg)) return;
  const res = await api('/api/bisect/finish', 'POST', { mode });
  toast((res.ok ? '✅ ' : '❌ ') + (res.message || res.error), 6000);
  if (res.ok) {
    bisectState = { active: false, state: null };
    await refreshAll(false);
  }
}

function renderBisectWizardHtml() {
  if (!bisectState.active || !bisectState.state) return '';
  const b = bisectState.state;

  const historyHtml = (b.history && b.history.length > 0)
    ? `<details><summary>📜 查看已排查记录（共 ${b.history.length} 步）</summary><div class="evidence">`
      + b.history.map((h) =>
          `第 ${h.step} 步：暂时禁用 [${h.disabled.join(', ')}] -> 反馈：${h.verdict === 'fixed' ? '✅ 恢复正常（元凶在禁用组内）' : '❌ 依然异常（元凶在保留组内）'}`
        ).join('\n')
      + '</div></details>'
    : '';

  if (b.status === 'found' && b.culprit) {
    return '<div class="bisect-card">'
      + '<div class="row">'
        + '<div>'
          + `<strong style="color:var(--text-deep);font-size:15.5px;">🎯 白屏二分排查完成：已精准锁定元凶插件！</strong>`
          + `<div class="muted" style="margin-top:4px;">经过 ${esc(b.step)} 步排查，确认导致白屏/异常的元凶是：<strong style="color:#b91c1c;font-size:14px;">${esc(b.culprit)}</strong></div>`
        + '</div>'
        + `<span class="pill healthy">已定位元凶</span>`
      + '</div>'
      + '<div class="actions" style="margin-top:12px;">'
        + `<button class="primary" data-action="bisect-finish" data-mode="quarantine-culprit">🛡️ 仅隔离「${esc(b.culprit)}」并恢复其他 ${esc(Math.max(0, (b.allThirdParty?.length || 1) - 1))} 个插件</button>`
        + '<button data-action="bisect-finish" data-mode="abort-restore">↩️ 全部还原（不隔离）</button>'
      + '</div>'
      + historyHtml
      + '</div>';
  }

  if (b.status === 'inconclusive') {
    return '<div class="bisect-card is-warn">'
      + '<div class="row">'
        + '<div>'
          + '<strong style="color:#92400e;font-size:15px;">⚠️ 白屏二分排查结论：并非单个第三方插件导致</strong>'
          + '<div class="muted" style="margin-top:4px;">即使禁用了所有候选单个插件后 DSH 依然异常，说明问题大概率出在多插件组合冲突、官方核心运行时、Electron GPU 渲染或系统环境。</div>'
        + '</div>'
        + '<span class="pill warning">非单插件问题</span>'
      + '</div>'
      + '<div class="actions" style="margin-top:12px;">'
        + '<button class="primary" data-action="bisect-finish" data-mode="abort-restore">↩️ 一键恢复全部原有插件</button>'
      + '</div>'
      + historyHtml
      + '</div>';
  }

  const disabledBadges = (b.disabledNow || []).map((n) => `<span class="pill warning">⏸ ${esc(n)}</span>`).join('');
  return '<div class="bisect-card">'
    + '<div class="row">'
      + '<div>'
        + `<strong style="color:var(--text-deep);font-size:15.5px;">🧭 白屏插件二分法排查 · 第 ${esc(b.step)} 步（预计最多 ${esc(b.estimatedTotalSteps)} 步）</strong>`
        + `<div class="muted" style="margin-top:4px;">Profile: <strong>${esc(b.profile)}</strong> · 当前剩余嫌疑插件 <strong>${esc((b.candidates || []).length)}</strong> 个${b.verifyingSingle ? '（最终单插件验证步）' : ''} · 快照 ${esc(b.snapshotId)}</div>`
      + '</div>'
      + '<span class="pill info">排查进行中</span>'
    + '</div>'
    + '<div class="bisect-step-box">'
      + `<div style="font-size:13px;font-weight:700;color:var(--text-deep);">本步已为你暂时禁用以下 ${(b.disabledNow || []).length} 个插件（源码不动，其余插件保持启用）：</div>`
      + `<div class="bisect-plugin-list">${disabledBadges}</div>`
      + '<div style="margin-top:10px;font-size:13px;color:var(--text);">👉 <strong>现在请重启 DSH 测试能否正常打开</strong>，然后回到这里点击结果：</div>'
      + '<div class="actions" style="margin-top:10px;">'
        + '<button class="primary" data-action="bisect-step" data-verdict="fixed">✅ DSH 恢复正常了（不白屏了）</button>'
        + '<button class="danger" data-action="bisect-step" data-verdict="still-broken">❌ 依然白屏 / 打不开</button>'
        + '<button data-action="bisect-finish" data-mode="abort-restore">↩️ 放弃排查并全部还原</button>'
      + '</div>'
    + '</div>'
    + historyHtml
    + '</div>';
}

function renderPlugins() {
  const el = document.getElementById('tab-plugins');
  const cv = pluginState.coreVersions || {};
  const list = pluginState.plugins || [];
  const enabledList = list.filter((p) => p.enabled);
  const quarantinedList = list.filter((p) => !p.enabled || p.quarantined);

  const riskyCount = list.filter((p) => (p.compat?.score ?? 100) < 72).length;
  const switchablePlugins = list.filter((p) => p.canAutoSwitch && p.online?.ok && (p.online.recommendedAction === 'upgrade' || p.online.recommendedAction === 'downgrade'));
  const switchableCount = switchablePlugins.length;
  const selectedNames = Object.keys(pluginState.selectedForBatch || {}).filter((n) => switchablePlugins.some((p) => p.name === n));
  const selectedCount = selectedNames.length;
  const allSelected = switchableCount > 0 && selectedCount === switchableCount;

  let html = renderBisectWizardHtml()
    + '<div class="card mint">'
    + '<div class="row">'
      + '<div>'
        + '<strong style="color:var(--text-deep);font-size:15px;">🧩 插件版本适配度评估与管理</strong>'
        + '<div class="muted" style="margin-top:4px;">'
        + `当前 DSH 基准：Desktop <strong>${esc(cv.desktop || '未知')}</strong> · cordis <strong>${esc(cv.cordis || '未知')}</strong> · schemastery <strong>${esc(cv.schemastery || '未知')}</strong> · Node <strong>${esc(cv.node || '')}</strong>`
        + '</div>'
      + '</div>'
      + '<div class="actions" style="margin-top:0;">'
        + (!bisectState.active && enabledList.length > 0
            ? '<button data-action="bisect-start" title="无报错日志但打开白屏时，用二分法快速锁定问题插件">🧭 白屏二分排查</button>'
            : '')
        + (switchableCount > 0
            ? `<button data-action="toggle-batch-all">${allSelected ? '☐ 取消全选' : `☑️ 全选可升/回退 (${switchableCount})`}</button>`
              + `<button class="primary" data-action="run-batch-switch"${selectedCount === 0 ? ' disabled' : ''}>🚀 一键升级/回退所选 (${selectedCount} 个)</button>`
            : '')
        + `<button class="${switchableCount > 0 ? '' : 'primary'}" data-action="check-plugins-online"${pluginState.loadingOnline ? ' disabled' : ''}>`
        + (pluginState.loadingOnline ? '⏳ 正在联网匹配最适配版本...' : '🔎 联网检测最适配版本')
        + '</button>'
      + '</div>'
    + '</div>'
    + '<div class="actions" style="margin-top:10px;">'
      + `<span class="pill healthy">已启用 ${enabledList.length} 个</span>`
      + (riskyCount > 0 ? `<span class="pill warning">低适配/风险 ${riskyCount} 个</span>` : '<span class="pill healthy">无明显版本冲突</span>')
      + (pluginState.onlineChecked
          ? `<span class="pill info">可一键升/回退 ${switchableCount} 个（已勾选 ${selectedCount} 个）</span>`
          : '<span class="pill muted-pill">点击右侧按钮可联网计算每个插件最适配当前 DSH 的版本</span>')
    + '</div>'
    + '</div>';

  const renderCard = (p) => {
    const c = p.compat || { score: 100, grade: 'perfect', gradeLabel: '完美适配', reasons: [] };
    const on = p.online;
    const srcLabel = p.sourceType === 'npm' ? 'npm' : `本地 ${p.sourceType}`;
    let onlineHtml = '';
    let switchBtns = '';

    if (!p.canAutoSwitch) {
      onlineHtml = '<span class="pill muted-pill">本地开发挂载（不走 npm 自动切换）</span>';
    } else if (on && on.ok) {
      if (on.recommendedAction === 'upgrade') {
        onlineHtml = `<span class="pill healthy">推荐升级：v${esc(on.bestVersion)}（适配 ${esc(on.bestScore)}分）</span>`;
        switchBtns += `<button class="primary" data-action="switch-plugin-ver" data-plugin="${esc(p.name)}" data-version="${esc(on.bestVersion)}" data-dir="upgrade">⬆️ 一键升级至 v${esc(on.bestVersion)}</button>`;
      } else if (on.recommendedAction === 'downgrade') {
        onlineHtml = `<span class="pill warning">建议回退：v${esc(on.bestVersion)}（适配 ${esc(on.bestScore)}分，当前版偏新）</span>`;
        switchBtns += `<button class="primary" data-action="switch-plugin-ver" data-plugin="${esc(p.name)}" data-version="${esc(on.bestVersion)}" data-dir="downgrade">⬇️ 一键回退至 v${esc(on.bestVersion)}</button>`;
      } else {
        onlineHtml = `<span class="pill healthy">✅ ${esc(on.actionLabel || '当前已是最适配版本')}${on.latestVersion && on.latestVersion !== p.installedVersion ? `（npm最新 v${esc(on.latestVersion)}）` : ''}</span>`;
      }

      if (on.candidates && on.candidates.length > 1) {
        const selId = 'ver-sel-' + p.name.replace(/[^a-zA-Z0-9_-]/g, '_');
        switchBtns += `<select id="${esc(selId)}" style="padding:6px 8px;font-size:12px;">`
          + on.candidates.map((cand) =>
              `<option value="${esc(cand.version)}"${cand.version === on.bestVersion ? ' selected' : ''}>v${esc(cand.version)} (${esc(cand.score)}分·${esc(cand.gradeLabel)})${cand.isLatest ? ' [最新]' : ''}</option>`
            ).join('')
          + '</select>'
          + `<button data-action="switch-plugin-select" data-plugin="${esc(p.name)}" data-select-id="${esc(selId)}">切换版本</button>`;
      }
    } else if (on && !on.ok) {
      onlineHtml = `<span class="pill muted-pill">联网查询失败：${esc(on.error)}</span>`;
    }

    const toggleBtn = p.enabled
      ? `<button class="danger" data-action="disable-plugin" data-plugin="${esc(p.name)}">隔离</button>`
      : `<button class="success" data-action="reenable-plugin" data-profile="${esc(activeProfile())}" data-plugin="${esc(p.name)}">恢复启用</button>`;

    const peerDetails = (c.checks && c.checks.length > 0)
      ? `<details><summary>查看核心依赖匹配明细（${c.checks.length} 项）</summary><div class="evidence">`
        + c.checks.map((ck) => `${ck.ok ? '✓ ' : '✗ '}${ck.pkg}: 要求 ${ck.required} | 本机 ${ck.actual || '未知'}${ck.optional ? ' (可选)' : ''}`).join('\n')
        + '</div></details>'
      : '';

    const isBatchEligible = p.canAutoSwitch && on && on.ok && (on.recommendedAction === 'upgrade' || on.recommendedAction === 'downgrade');
    const isChecked = Boolean(isBatchEligible && pluginState.selectedForBatch?.[p.name]);
    const checkboxHtml = isBatchEligible
      ? `<input type="checkbox" class="batch-plugin-cb" data-batch-plugin="${esc(p.name)}" data-batch-version="${esc(on.bestVersion)}"${isChecked ? ' checked' : ''} style="width:17px;height:17px;accent-color:#16a34a;cursor:pointer;margin:0;" title="勾选加入一键批量升级/回退" />`
      : '';

    return `<div class="card ${c.score < 45 ? 'critical' : (c.score < 72 ? 'warning' : 'ok')}" style="margin-bottom:10px;padding:14px 16px;">`
      + '<div class="row">'
        + '<div>'
          + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">'
            + checkboxHtml
            + `<strong style="font-size:14.5px;color:var(--text-deep);">${esc(p.name)}</strong>`
            + `<span class="pill muted-pill">v${esc(p.installedVersion || '?')} · ${esc(srcLabel)}</span>`
            + `<span class="score-badge ${compatBadgeClass(c.grade)}">${esc(c.score)}分 · ${esc(c.gradeLabel)}</span>`
            + (!p.enabled ? '<span class="pill warning">已隔离</span>' : '')
          + '</div>'
          + `<div class="muted" style="margin-top:5px;">${esc((c.reasons || []).join('；'))}</div>`
          + (onlineHtml ? `<div style="margin-top:6px;">${onlineHtml}</div>` : '')
        + '</div>'
        + `<div class="actions" style="margin-top:0;">${switchBtns}${toggleBtn}</div>`
      + '</div>'
      + peerDetails
      + '</div>';
  };

  if (enabledList.length > 0) {
    html += enabledList.map(renderCard).join('');
  } else {
    html += '<div class="card"><p class="muted">当前 Profile 没有已启用的第三方插件。</p></div>';
  }

  if (quarantinedList.length > 0) {
    html += `<h3 style="margin:18px 0 10px;font-size:15px;color:var(--text-deep);">已隔离 / 未启用的插件（${quarantinedList.length} 个）</h3>`
      + quarantinedList.map(renderCard).join('');
  }
  el.innerHTML = html;
}

// ==================== Snapshots & Logs ====================
function renderSnapshots() {
  const el = document.getElementById('tab-snapshots');
  const list = state.snapshots || [];
  let html = `<div class="card mint"><div class="row"><div><strong style="color:var(--text-deep);">本地配置快照（共 ${list.length} 份）</strong>`
    + '<div class="muted">DSH 正常启动或每次急救修复前都会自动保存快照，支持随时一键回滚。</div></div>'
    + '<button class="primary" data-action="take-snapshot">📸 立即拍一份快照</button></div></div>';

  html += list.map((s) =>
    `<div class="card ${s.kind === 'known-good' ? 'ok' : 'info'}"><div class="row">`
    + `<div><strong>${esc(s.id)}</strong> <span class="pill ${s.kind === 'known-good' ? 'healthy' : 'info'}">${esc(s.kind)}</span>`
    + `<div class="muted">时间: ${esc((s.createdAt || '').slice(0, 19).replace('T', ' '))} · Profile: ${esc(s.profile)} · 会话数: ${esc(s.sessionCount)}${s.note ? ' · ' + esc(s.note) : ''}</div></div>`
    + `<button class="primary" data-action="rollback-snap" data-snap="${esc(s.id)}">↩️ 回滚到此快照</button>`
    + '</div></div>'
  ).join('') || '<div class="card"><p class="muted">暂无快照，点击右上角立即创建。</p></div>';
  el.innerHTML = html;
}

function renderLogs(r) {
  const el = document.getElementById('tab-logs');
  const logs = r.environment.recentCrashLogs || [];
  const sosLogCard = '<div class="card mint">'
    + '<div class="row">'
      + '<div><strong style="color:var(--text-deep);">🩺 DSH SOS 诊断与修复运行日志</strong>'
      + '<div class="muted">记录每次体检探测到的路径、桌面端版本、以及修复命令的执行输出（已自动脱敏）</div></div>'
      + '<div class="actions" style="margin-top:0;">'
        + '<button class="primary" data-action="refresh-sos-log">🔄 刷新运行日志</button>'
        + '<button data-action="copy-sos-log">📋 复制运行日志</button>'
      + '</div>'
    + '</div>'
    + '<pre class="logview" id="sosLogViewer" style="margin-top:12px;max-height:300px;">点击刷新或切换到本页自动加载...</pre>'
    + '</div>';

  const crashCard = logs.length === 0
    ? '<div class="card"><strong style="color:var(--text-deep);">💥 DSH 桌面端崩溃日志</strong><p class="muted" style="margin-top:8px;">未检测到 DSH 桌面端崩溃日志。</p></div>'
    : '<div class="card"><strong style="color:var(--text-deep);">💥 DSH 桌面端崩溃日志（点击查看脱敏内容）</strong><div class="actions">'
      + logs.map((l) => `<button data-action="view-log" data-log="${esc(l.name)}">📄 ${esc(l.name)}</button>`).join('')
      + '</div><pre class="logview" id="logViewer" style="margin-top:12px;">请选择上方日志文件查看...</pre></div>';

  el.innerHTML = sosLogCard + crashCard;
  loadSosLog();
}

async function loadSosLog() {
  const viewer = document.getElementById('sosLogViewer');
  if (!viewer) return;
  const res = await api('/api/sos-log');
  viewer.textContent = res.ok ? res.content : ('读取失败: ' + res.error);
  viewer.scrollTop = viewer.scrollHeight;
}

async function viewLog(name) {
  const viewer = document.getElementById('logViewer');
  viewer.textContent = '读取中...';
  const res = await api('/api/log?name=' + encodeURIComponent(name));
  viewer.textContent = res.ok ? res.content : ('读取失败: ' + res.error);
}

async function takeSnapshot() {
  const res = await api('/api/snapshot', 'POST', { profile: activeProfile(), note: 'Manual snapshot from Web UI' });
  toast(res.ok ? ('✅ 快照已保存: ' + res.snapshot.id) : ('❌ ' + res.error));
  await refreshAll();
}

// ==================== Live Streaming Repair Progress ====================
const STREAM_REPAIR_ACTIONS = new Set([
  'batch_switch_plugin_versions',
  'switch_plugin_version',
  'reinstall_profile_deps',
]);

let liveRepair = {
  visible: false,
  running: false,
  ok: null,
  title: '',
  phase: 'snapshot',
  percent: 0,
  statusText: '',
  stats: null,
  items: [],
  logs: [],
  startedAt: 0,
  elapsedSec: 0,
  abortController: null,
  timerId: null,
};

function liveRepairTitleFor(action, params) {
  if (action === 'batch_switch_plugin_versions') {
    const n = Array.isArray(params?.items) ? params.items.length : 0;
    return `🚀 批量升级 / 回退插件（${n} 个）`;
  }
  if (action === 'switch_plugin_version') {
    return `🔄 切换插件版本：${params?.pluginName || ''} → v${params?.targetVersion || ''}`;
  }
  if (action === 'reinstall_profile_deps') {
    return `📦 重新拉取 Profile 依赖（pnpm install）`;
  }
  return `🛠️ 执行修复：${action}`;
}

function renderLiveRepair() {
  const host = document.getElementById('liveRepairHost');
  if (!host) return;
  if (!liveRepair.visible) {
    host.style.display = 'none';
    host.innerHTML = '';
    return;
  }
  host.style.display = 'block';

  const phaseOrder = ['snapshot', 'manifest', 'install', 'done'];
  const curIdx = liveRepair.phase === 'verify'
    ? 3
    : liveRepair.phase === 'rollback'
      ? 3
      : Math.max(0, phaseOrder.indexOf(liveRepair.phase));

  const stages = [
    ['snapshot', '1. 备份快照'],
    ['manifest', '2. 写入配置'],
    ['install', '3. pnpm 实时安装'],
    ['done', liveRepair.phase === 'rollback' || liveRepair.ok === false ? '4. 自动回滚/结束' : '4. 完成'],
  ];

  const stageHtml = stages.map(([key, label], idx) => {
    let cls = 'live-stage-pill';
    if (!liveRepair.running && liveRepair.ok && idx <= 3) cls += ' passed';
    else if (idx < curIdx) cls += ' passed';
    else if (idx === curIdx) cls += ' active';
    return `<span class="${cls}">${label}</span>`;
  }).join('');

  const cardCls = 'live-repair-card'
    + (!liveRepair.running && liveRepair.ok === false ? ' is-error' : '')
    + (!liveRepair.running && liveRepair.ok === true ? ' is-done' : '');

  const barCls = 'live-progress-fill'
    + (liveRepair.running ? ' running' : (liveRepair.ok === false ? ' failed' : ''));

  const st = liveRepair.stats;
  const statsHtml = st && typeof st.resolved === 'number'
    ? '<div class="actions" style="margin-top:6px;">'
      + `<span class="pill info">已解析 ${esc(st.resolved)}</span>`
      + `<span class="pill healthy">复用缓存 ${esc(st.reused)}</span>`
      + `<span class="pill muted-pill">新下载 ${esc(st.downloaded)}</span>`
      + `<span class="pill info">已写入 ${esc(st.added)}</span>`
      + '</div>'
    : '';

  const itemsHtml = (liveRepair.items && liveRepair.items.length > 0)
    ? '<div class="live-items-chips">'
      + liveRepair.items.map((x) =>
          `<span class="tag-pill">${esc(x.pluginName)}: ${esc(x.fromVersion || '?')} → v${esc(x.targetVersion)}</span>`
        ).join('')
      + '</div>'
    : '';

  const badgeText = liveRepair.running
    ? `⏳ 进行中 · ${liveRepair.percent}% · 已耗时 ${liveRepair.elapsedSec}s`
    : (liveRepair.ok
        ? `✅ 已完成 · 共耗时 ${liveRepair.elapsedSec}s`
        : `❌ 未完成（已保护回滚） · 耗时 ${liveRepair.elapsedSec}s`);

  const badgeCls = liveRepair.running ? 'info' : (liveRepair.ok ? 'healthy' : 'critical');

  host.innerHTML = `<div class="${cardCls}">`
    + '<div class="row">'
      + '<div>'
        + `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">`
          + `<strong style="color:var(--text-deep);font-size:15px;">${esc(liveRepair.title)}</strong>`
          + `<span class="pill ${badgeCls}" id="liveRepairBadge">${esc(badgeText)}</span>`
        + '</div>'
        + `<div class="muted" id="liveRepairStatus" style="margin-top:4px;">${esc(liveRepair.statusText)}</div>`
      + '</div>'
      + '<div class="actions" style="margin-top:0;">'
        + (liveRepair.running
            ? '<button class="danger" data-action="cancel-live-repair">⏹ 取消并回滚</button>'
            : '<button data-action="copy-live-repair-log">📋 复制日志</button><button data-action="close-live-repair">✖️ 关闭</button>')
      + '</div>'
    + '</div>'
    + `<div class="live-stage-pills">${stageHtml}</div>`
    + `<div class="live-progress-track"><div class="${barCls}" id="liveRepairBar" style="width:${esc(liveRepair.percent)}%;"></div></div>`
    + statsHtml
    + itemsHtml
    + `<pre class="live-log-box" id="liveRepairLog">${esc(liveRepair.logs.join('\n') || '等待输出...')}</pre>`
    + '</div>';

  const logEl = document.getElementById('liveRepairLog');
  if (logEl) logEl.scrollTop = logEl.scrollHeight;
}

function appendLiveRepairLog(line) {
  liveRepair.logs.push(line);
  if (liveRepair.logs.length > 400) liveRepair.logs.shift();
  const logEl = document.getElementById('liveRepairLog');
  if (logEl) {
    logEl.textContent = liveRepair.logs.join('\n');
    logEl.scrollTop = logEl.scrollHeight;
  }
}

function stopLiveRepairTimer() {
  if (liveRepair.timerId) {
    clearInterval(liveRepair.timerId);
    liveRepair.timerId = null;
  }
}

async function doRepairStream(action, params = {}) {
  if (liveRepair.running) {
    toast('⏳ 当前已有安装/升级任务正在进行中，请等待完成或点击「取消并回滚」');
    return;
  }

  stopLiveRepairTimer();
  const ac = new AbortController();
  liveRepair = {
    visible: true,
    running: true,
    ok: null,
    title: liveRepairTitleFor(action, params),
    phase: 'snapshot',
    percent: 4,
    statusText: '正在建立本地实时日志流...',
    stats: null,
    items: Array.isArray(params?.items) ? params.items : [],
    logs: [],
    startedAt: Date.now(),
    elapsedSec: 0,
    abortController: ac,
    timerId: null,
  };
  renderLiveRepair();

  liveRepair.timerId = setInterval(() => {
    if (!liveRepair.running) return;
    liveRepair.elapsedSec = Math.floor((Date.now() - liveRepair.startedAt) / 1000);
    const badgeEl = document.getElementById('liveRepairBadge');
    if (badgeEl) {
      badgeEl.textContent = `⏳ 进行中 · ${liveRepair.percent}% · 已耗时 ${liveRepair.elapsedSec}s`;
    }
  }, 500);

  let finalResult = null;
  try {
    const resp = await fetch('/api/repair/stream', {
      method: 'POST',
      headers: {
        'X-SOS-Token': TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action, params }),
      signal: ac.signal,
    });

    if (!resp.ok || !resp.body) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`流式接口返回异常 (${resp.status}): ${errText.slice(0, 200)}`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        let ev;
        try { ev = JSON.parse(trimmed); } catch { continue; }

        if (ev.type === 'stage') {
          liveRepair.phase = ev.phase || liveRepair.phase;
          if (typeof ev.percent === 'number') liveRepair.percent = Math.max(liveRepair.percent, ev.percent);
          if (ev.message) liveRepair.statusText = ev.message;
          if (Array.isArray(ev.items) && ev.items.length > 0) liveRepair.items = ev.items;
          renderLiveRepair();
        } else if (ev.type === 'progress') {
          if (typeof ev.percent === 'number') liveRepair.percent = Math.max(liveRepair.percent, ev.percent);
          if (ev.stats) liveRepair.stats = ev.stats;
          if (ev.message) liveRepair.statusText = ev.message;
          renderLiveRepair();
        } else if (ev.type === 'log') {
          const prefix = ev.stream === 'stderr' ? '[stderr] ' : '';
          appendLiveRepairLog(prefix + (ev.line || ''));
        } else if (ev.type === 'done') {
          finalResult = ev.result || { ok: ev.ok };
          liveRepair.running = false;
          liveRepair.ok = Boolean(ev.ok);
          liveRepair.phase = ev.ok ? 'done' : 'rollback';
          liveRepair.percent = 100;
          liveRepair.elapsedSec = Math.floor((Date.now() - liveRepair.startedAt) / 1000);
          liveRepair.statusText = finalResult.message || finalResult.error || (ev.ok ? '执行完成' : '执行失败');
          if (liveRepair.statusText) appendLiveRepairLog((ev.ok ? '✅ ' : '❌ ') + liveRepair.statusText);
          stopLiveRepairTimer();
          renderLiveRepair();
        }
      }
    }
  } catch (err) {
    stopLiveRepairTimer();
    const isAbort = err?.name === 'AbortError';
    liveRepair.running = false;
    liveRepair.ok = false;
    liveRepair.phase = 'rollback';
    liveRepair.percent = 100;
    liveRepair.elapsedSec = Math.floor((Date.now() - liveRepair.startedAt) / 1000);
    liveRepair.statusText = isAbort
      ? '已取消安装，服务端正在自动回滚操作前快照（请稍候刷新确认）'
      : `流式连接中断：${err?.message || err}`;
    appendLiveRepairLog('⚠️ ' + liveRepair.statusText);
    renderLiveRepair();
  } finally {
    stopLiveRepairTimer();
    liveRepair.abortController = null;
    if (liveRepair.running) {
      liveRepair.running = false;
      liveRepair.ok = Boolean(finalResult?.ok);
      renderLiveRepair();
    }
  }

  if (finalResult) {
    toast((finalResult.ok ? '✅ ' : '❌ ') + (finalResult.message || finalResult.error || '完成'), 6500);
  }
  await refreshAll(false);
}

async function doRepair(action, params) {
  if (STREAM_REPAIR_ACTIONS.has(action)) {
    return doRepairStream(action, params);
  }
  toast('⏳ 正在备份快照并执行修复...');
  const res = await api('/api/repair', 'POST', { action, params });
  toast((res.ok ? '✅ ' : '❌ ') + (res.message || res.error || '完成'), 6000);
  await refreshAll();
}

async function runFixFromIssue(issueIdx, fixIdx) {
  const fix = state.report?.issues?.[issueIdx]?.fixes?.[fixIdx];
  if (!fix) return;
  if (!confirm(`确认执行修复动作？\n\n${fix.label}\n\n（执行前会自动创建可回滚快照，绝不删除用户数据）`)) return;
  await doRepair(fix.action, fix.params || {});
}

async function runAgentAction(idx) {
  const a = window.__lastAgentActions?.[idx];
  if (!a) return;
  if (!confirm(`确认执行 AI 推荐的安全修复动作？\n\n${a.label}\n原因：${a.reason || ''}\n\n（执行前会自动创建可回滚快照）`)) return;
  await doRepair(a.action, a.params || {});
}

// ==================== Event Wiring ====================
document.getElementById('btnRunAgent').onclick = async () => {
  const btn = document.getElementById('btnRunAgent');
  const out = document.getElementById('agentOutput');
  btn.disabled = true;
  btn.textContent = '⏳ 轻量 AI 正在分析日志与配置...';
  out.innerHTML = '<div class="card mint">🤖 轻量急救 Agent 已启动，正在按需读取脱敏日志并排查根因，通常耗时 5-15 秒...</div>';
  try {
    const res = await api('/api/agent', 'POST', {
      profile: activeProfile(),
      symptom: document.getElementById('symptomInput').value,
      baseUrl: document.getElementById('cfgBaseUrl').value,
      model: document.getElementById('cfgModel').value,
      apiKey: document.getElementById('cfgApiKey').value,
    });
    if (!res.ok) {
      out.innerHTML = `<div class="card critical"><strong>AI 诊断未完成</strong><p>${esc(res.error)}</p></div>`;
      return;
    }
    const a = res.analysis;
    window.__lastAgentActions = a.recommendedActions || [];
    const traceText = (res.trace || []).map((t) => `第 ${t.turn} 轮调用 ${t.tool}(${JSON.stringify(t.args)})`).join('\n');
    const actionBtns = (a.recommendedActions || []).map((act, i) =>
      `<button class="primary" data-action="run-agent-action" data-idx="${i}">🛠️ ${esc(act.label || act.action)}</button>`
    ).join('');
    const manualHtml = (a.manualSteps || []).length
      ? `<div style="margin-top:10px;"><strong>补充操作建议：</strong><ul>${a.manualSteps.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></div>`
      : '';

    out.innerHTML = '<div class="card ok">'
      + `<div class="row"><strong style="color:var(--text-deep);">根因定位：${esc(a.rootCause)}</strong>`
      + `<span class="pill healthy">置信度: ${esc(a.confidence)} · ${esc(res.model)} · ${res.totalTokens || 0} tokens</span></div>`
      + `<p style="white-space:pre-wrap;margin-top:10px;">${esc(a.explanation)}</p>`
      + (a.suspectPlugins?.length ? `<p class="muted">疑似相关插件：<strong>${esc(a.suspectPlugins.join('、'))}</strong></p>` : '')
      + (actionBtns ? `<div class="actions">${actionBtns}</div>` : '')
      + manualHtml
      + (traceText ? `<details><summary>🔍 查看 Agent 排查轨迹（共 ${res.turns} 轮）</summary><div class="evidence">${esc(traceText)}</div></details>` : '')
      + '</div>';
  } finally {
    btn.disabled = false;
    btn.textContent = '✨ 启动 AI 深度分析';
  }
};

document.getElementById('btnScan').onclick = () => refreshAll(false).then(() => toast('✅ 体检完成'));
document.getElementById('btnDryRun').onclick = () => {
  toast('⏳ 正在干跑校验 DSH 配置...');
  refreshAll(true).then(() => toast('✅ 干跑校验完成'));
};
document.getElementById('profileSelect').onchange = () => refreshAll(false);
document.getElementById('btnCopyReport').onclick = async () => {
  const txt = JSON.stringify(state.redactedReport || state.report, null, 2);
  try {
    await navigator.clipboard.writeText(txt);
    toast('📋 已复制完全脱敏的诊断报告到剪贴板！');
  } catch {
    toast('⚠️ 浏览器限制剪贴板，请直接查看页面报告');
  }
};

let searchDebounce = null;
document.getElementById('convSearch').oninput = () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => loadConversations(true), 220);
};
document.getElementById('convStatus').onchange = () => loadConversations(false);
document.getElementById('convTag').onchange = () => loadConversations(false);
document.getElementById('convSort').onchange = () => loadConversations(false);
document.getElementById('convSubagents').onchange = () => loadConversations(false);
document.getElementById('btnRefreshConv').onclick = () => loadConversations(true).then(() => toast('✅ 对话列表已刷新'));

document.addEventListener('click', (e) => {
  if (e.target.closest('.conv-cb')) return;
  const convCard = e.target.closest('[data-conv-id]');
  if (convCard) {
    selectConversation(convCard.dataset.convId);
    return;
  }
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const act = btn.dataset.action;

  if (act === 'run-issue-fix') runFixFromIssue(Number(btn.dataset.issueIdx), Number(btn.dataset.fixIdx));
  else if (act === 'run-agent-action') runAgentAction(Number(btn.dataset.idx));
  else if (act === 'copy-latest') copyLatestOutput();
  else if (act === 'export-md') downloadLatestMd();
  else if (act === 'mount-session') mountSession(btn.dataset.id);
  else if (act === 'delete-conv') deleteConv(btn.dataset.id, btn.dataset.title);
  else if (act === 'set-md-mode') {
    convState.mdPreview = btn.dataset.md === '1';
    renderConvDetail();
  } else if (act === 'conv-select-all') {
    if (convState.items.length > 0 && convState.selectedIds.size === convState.items.length) {
      convState.selectedIds.clear();
    } else {
      convState.selectedIds = new Set(convState.items.map((x) => x.id));
    }
    renderConversationList();
  } else if (act === 'conv-batch-delete') batchDeleteSelected();
  else if (act === 'conv-clean-zero') cleanZeroTurnSessions();
  else if (act === 'open-trash-view') setConvViewMode('trash');
  else if (act === 'close-trash-view') setConvViewMode('list');
  else if (act === 'refresh-trash') loadTrash(true).then(() => toast('✅ 回收站已刷新'));
  else if (act === 'restore-trash') restoreTrashItem(btn.dataset.stamp, btn.dataset.name);
  else if (act === 'purge-trash-item') purgeTrashItem(btn.dataset.stamp, btn.dataset.name);
  else if (act === 'empty-trash') emptyTrash();
  else if (act === 'disable-plugin') doRepair('disable_plugin', { profile: activeProfile(), pluginName: btn.dataset.plugin });
  else if (act === 'reenable-plugin') doRepair('reenable_plugin', { profile: btn.dataset.profile, pluginName: btn.dataset.plugin });
  else if (act === 'bisect-start') startBisect();
  else if (act === 'bisect-step') stepBisect(btn.dataset.verdict);
  else if (act === 'bisect-finish') finishBisect(btn.dataset.mode);
  else if (act === 'goto-plugins-tab') {
    document.querySelector('.tab[data-tab="plugins"]')?.click();
  }
  else if (act === 'check-plugins-online') loadPluginCompat(true);
  else if (act === 'toggle-batch-all') {
    const eligible = (pluginState.plugins || []).filter((p) => p.canAutoSwitch && p.online?.ok && (p.online.recommendedAction === 'upgrade' || p.online.recommendedAction === 'downgrade'));
    const curSelCount = eligible.filter((p) => pluginState.selectedForBatch?.[p.name]).length;
    if (curSelCount === eligible.length) {
      pluginState.selectedForBatch = {};
    } else {
      const next = {};
      for (const p of eligible) next[p.name] = p.online.bestVersion;
      pluginState.selectedForBatch = next;
    }
    renderPlugins();
  } else if (act === 'run-batch-switch') {
    const eligible = (pluginState.plugins || []).filter((p) => p.canAutoSwitch && p.online?.ok && pluginState.selectedForBatch?.[p.name]);
    if (eligible.length === 0) return toast('⚠️ 请先勾选至少一个插件');
    const items = eligible.map((p) => {
      const selEl = document.getElementById('ver-sel-' + p.name.replace(/[^a-zA-Z0-9_-]/g, '_'));
      const targetVer = (selEl && selEl.value) || pluginState.selectedForBatch[p.name];
      return { pluginName: p.name, fromVersion: p.installedVersion || '?', targetVersion: targetVer };
    });
    const summaryLines = items.map((x) => `· ${x.pluginName}: v${x.fromVersion} -> v${x.targetVersion}`).join('\n');
    if (confirm(`确认一键批量升级/回退以下 ${items.length} 个插件？\n\n${summaryLines}\n\n· 只跑一次 pnpm install，速度更快\n· 执行前自动拍一份完整快照，失败将整批自动回滚`)) {
      pluginState.selectedForBatch = {};
      doRepair('batch_switch_plugin_versions', {
        profile: activeProfile(),
        items: items.map(({ pluginName, targetVersion }) => ({ pluginName, targetVersion })),
      });
    }
  } else if (act === 'switch-plugin-ver') {
    const pName = btn.dataset.plugin;
    const ver = btn.dataset.version;
    const dirLabel = btn.dataset.dir === 'downgrade' ? '回退' : '升级';
    if (confirm(`确认将插件 "${pName}" ${dirLabel}至最适配版本 v${ver}？\n\n· 执行前自动创建快照，若安装失败会自动回滚原版本\n· 完成后重启 DSH 生效`)) {
      doRepair('switch_plugin_version', { profile: activeProfile(), pluginName: pName, targetVersion: ver });
    }
  } else if (act === 'switch-plugin-select') {
    const pName = btn.dataset.plugin;
    const sel = document.getElementById(btn.dataset.selectId);
    const ver = sel ? sel.value : '';
    if (ver && confirm(`确认将插件 "${pName}" 切换至 v${ver}？\n\n（执行前自动创建快照，失败会自动回滚）`)) {
      doRepair('switch_plugin_version', { profile: activeProfile(), pluginName: pName, targetVersion: ver });
    }
  } else if (act === 'take-snapshot') takeSnapshot();
  else if (act === 'rollback-snap') doRepair('rollback_snapshot', { snapshotId: btn.dataset.snap });
  else if (act === 'view-log') viewLog(btn.dataset.log);
  else if (act === 'refresh-sos-log') loadSosLog().then(() => toast('✅ 运行日志已刷新'));
  else if (act === 'cancel-live-repair') {
    if (liveRepair.running && liveRepair.abortController && confirm('确认取消正在进行的安装并自动回滚到操作前配置？')) {
      liveRepair.abortController.abort();
      toast('⏹ 正在中止 pnpm 并自动回滚原配置...');
    }
  } else if (act === 'close-live-repair') {
    if (!liveRepair.running) {
      liveRepair.visible = false;
      renderLiveRepair();
    }
  } else if (act === 'copy-live-repair-log') {
    navigator.clipboard.writeText(liveRepair.logs.join('\n')).then(() => toast('📋 已复制实时安装日志到剪贴板')).catch(() => toast('⚠️ 复制失败'));
  } else if (act === 'copy-sos-log') {
    const txt = document.getElementById('sosLogViewer')?.textContent || '';
    navigator.clipboard.writeText(txt).then(() => toast('📋 已复制运行日志到剪贴板')).catch(() => toast('⚠️ 复制失败'));
  }
});

document.addEventListener('change', (e) => {
  const convCb = e.target.closest('.conv-cb');
  if (convCb) {
    const id = convCb.dataset.convCb;
    if (convCb.checked) convState.selectedIds.add(id);
    else convState.selectedIds.delete(id);
    const card = convCb.closest('.conv-item');
    if (card) card.classList.toggle('checked', convCb.checked);
    updateConvBatchBar();
    return;
  }
  const cb = e.target.closest('.batch-plugin-cb');
  if (!cb) return;
  const name = cb.dataset.batchPlugin;
  const ver = cb.dataset.batchVersion;
  if (cb.checked) {
    pluginState.selectedForBatch[name] = ver;
  } else {
    delete pluginState.selectedForBatch[name];
  }
  renderPlugins();
});

document.querySelectorAll('.tab').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
    if (btn.dataset.tab === 'sessions' && !convState.loaded) {
      loadConversations(false);
      loadTrash(false);
    }
  };
});

refreshAll(false);
