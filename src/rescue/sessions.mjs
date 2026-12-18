import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  fileExists,
  statSafe,
  readJsonSafe,
  writeFileAtomic,
} from './env.mjs';
import { createSnapshot } from './snapshot.mjs';

function normalizeSessionId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.replace(/\.json$/i, '');
}

function isSubagentId(id, projRecord) {
  if (/^(mnemon-run|subagent|agent-team|worker)-/i.test(id)) return true;
  if (projRecord?.rows?.subagent?.val && Object.keys(projRecord.rows.subagent.val).length > 0) return true;
  return false;
}

function extractTextFromParts(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim();
}

function extractReasoningFromParts(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((p) => p && (p.type === 'reasoning' || p.type === 'thinking') && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim();
}

function isInjectedSystemText(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (/^MNEMON RUNTIME MEMORY SNAPSHOT\b/i.test(s)) return true;
  if (/^<runtime-memory-file\b/i.test(s)) return true;
  if (/^<system-reminder\b/i.test(s)) return true;
  if (/^\[system\b/i.test(s) && s.includes('RUNTIME MEMORY')) return true;
  return false;
}

/**
 * Computes a 0-100 health/fluency score based on conversation length & context heaviness.
 * Longer conversations with heavier context tokens are slower and more prone to hallucination -> lower score.
 */
function computeLengthScore({ turnsCount = 0, stepsCount = 0, surfaceTokens = 0, contextWindow = 1048576, fileBytes = 0 }) {
  const effectiveTokens = surfaceTokens > 0
    ? surfaceTokens
    : (fileBytes > 0 ? Math.round((fileBytes / 1024) * 55) : 0);

  if (turnsCount <= 0 && effectiveTokens < 2000) {
    return {
      score: 100,
      grade: 'excellent',
      gradeLabel: '极佳',
      advice: '新会话或极短对话，响应最快、幻觉风险最低',
      surfaceTokens: effectiveTokens,
      contextPct: contextWindow > 0 ? Math.min(100, Math.round((effectiveTokens / contextWindow) * 100)) : 0,
    };
  }

  // Context token penalty: up to 48 pts (reaches full penalty around 160K surface tokens)
  const tokenPenalty = Math.min(48, Math.round((effectiveTokens / 160000) * 48));
  // Turn count penalty: up to 34 pts (starts deducting gently after turn 2)
  const turnPenalty = Math.min(34, Math.round(Math.max(0, turnsCount - 2) * 1.15));
  // Tool/reasoning step penalty: up to 18 pts (deducts after 8 steps)
  const stepPenalty = Math.min(18, Math.round(Math.max(0, stepsCount - 8) * 0.22));

  const score = Math.max(5, Math.min(100, 100 - tokenPenalty - turnPenalty - stepPenalty));
  let grade = 'excellent';
  let gradeLabel = '极佳';
  let advice = '上下文清爽，响应快、幻觉风险低';
  if (score < 40) {
    grade = 'overloaded';
    gradeLabel = '过长';
    advice = '上下文极重，速度较慢且幻觉/遗忘风险较高，建议总结后新开对话';
  } else if (score < 65) {
    grade = 'long';
    gradeLabel = '偏长';
    advice = '对话偏长，响应会逐步变慢，建议适时压缩或新开对话';
  } else if (score < 85) {
    grade = 'good';
    gradeLabel = '良好';
    advice = '长度适中，速度与准确度表现稳定';
  }

  return {
    score,
    grade,
    gradeLabel,
    advice,
    surfaceTokens: effectiveTokens,
    contextPct: contextWindow > 0 ? Math.min(100, Math.round((effectiveTokens / contextWindow) * 100)) : 0,
  };
}

const TAG_RULES = [
  {
    id: '角色扮演',
    emoji: '🎭',
    keywords: [
      '角色卡', '角色扮演', '人设', '设定集', '世界观', 'oc', '台词', '口癖', '小剧场',
      '猫娘', '扮演', '立绘', '角色', '酒馆', 'sillytavern', 'persona', 'anchor', '剧情',
      '白毛', '少女', '女仆', '魅魔', '病娇', '互动对话', '语c',
    ],
  },
  {
    id: '项目',
    emoji: '🛠️',
    keywords: [
      '插件', '代码', '脚本', '报错', '修复', '构建', '开发', '前端', '后端', '重构',
      '接口', '函数', '组件', '测试', '编译', '打包', 'bug', 'git', 'npm', 'pnpm',
      'node', 'python', 'typescript', 'react', 'electron', 'cordis', 'dsh-', 'mcp',
      'api', 'github', '项目', '源码', '部署', '工程', 'app', '逆向', 'fork',
    ],
  },
  {
    id: '检索查询',
    emoji: '🔍',
    keywords: [
      '检索', '查询', '问询', '查一下', '帮我查', '搜索', '调研', '盘点', '汇总', '对比',
      '区别', '是什么', '怎么样', '有没有', '推荐', '排名', '价格', '官网', '资料',
      '分析一下', '统计', '列表', '清单', '查找', '信息',
    ],
  },
  {
    id: '学习',
    emoji: '📚',
    keywords: [
      '课程', '课件', '作业', 'ppt', '知识点', '刷课', '智慧树', '超星', '职教', '题目',
      '习题', '考试', '公式', '定理', '复习', '化学', '物理', '数学', '英语', '政治',
      '形势与政策', '长征', '三视图', '左视图', '制图', '教学', '演讲', '论文', '笔记',
      '教程', '原理', '图表绘制',
    ],
  },
  {
    id: '创作',
    emoji: '🎨',
    keywords: [
      '文案', '写作', '海报', '生图', '绘图', '画图', '配色', '视觉风格', '风格', '排版',
      '设计', '图片', '壁纸', '封面', '视频', '分镜', '歌词', '故事', '小说', 'seedream',
      'midjourney', '画一个', '生成图', '图标', 'logo', '美学', '创意',
    ],
  },
  {
    id: '运维',
    emoji: '⚙️',
    keywords: [
      '安装', '环境', '配置', '端口', '许可', '服务', '启动', '重启', '清理', '权限',
      '防火墙', '代理', 'clash', 'solidworks', 'flexnet', 'lmgrd', 'uac', '注册表',
      '驱动', 'u盘', '硬盘', '备份', '同步', '迁移', '目录', '路径', '弹窗', '重复文件',
    ],
  },
];

/**
 * Classifies a conversation into 1-2 content tags based on title, prompts, and response previews.
 */
function classifyConversationTags({ title = '', prompts = [], responses = [] }) {
  const titleLower = String(title || '').toLowerCase();
  const promptText = prompts.filter((p) => !isInjectedSystemText(p)).slice(0, 8).join(' ').toLowerCase();
  const respText = responses.slice(0, 5).join(' ').toLowerCase();

  const scores = [];
  for (const rule of TAG_RULES) {
    let pts = 0;
    for (const kw of rule.keywords) {
      if (titleLower.includes(kw)) pts += 4;
      if (promptText.includes(kw)) pts += 2;
      if (respText.includes(kw)) pts += 1;
    }
    if (pts > 0) scores.push({ id: rule.id, emoji: rule.emoji, pts });
  }

  scores.sort((a, b) => b.pts - a.pts);
  if (scores.length === 0) {
    return [{ id: '聊天', emoji: '💬' }];
  }
  const primary = scores[0];
  const result = [{ id: primary.id, emoji: primary.emoji }];
  if (scores[1] && scores[1].pts >= Math.max(3, primary.pts * 0.55)) {
    result.push({ id: scores[1].id, emoji: scores[1].emoji });
  }
  return result;
}

function scanSessionDirs(dshHome) {
  const sessionsRoot = path.join(dshHome, 'sessions');
  const map = new Map();
  if (!fileExists(sessionsRoot)) return map;
  try {
    for (const bucket of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!bucket.isDirectory() || bucket.name === '_trash' || bucket.name.startsWith('.')) continue;
      const bucketDir = path.join(sessionsRoot, bucket.name);
      try {
        for (const sub of fs.readdirSync(bucketDir, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue;
          const dir = path.join(bucketDir, sub.name);
          const id = sub.name;
          let mtimeMs = statSafe(dir)?.mtimeMs || 0;
          let dataFile = null;
          let fileBytes = 0;
          try {
            const files = fs.readdirSync(dir);
            const zstd = files.find((f) => f.endsWith('.jsonl.zstd'));
            const jsonl = files.find((f) => f.endsWith('.jsonl'));
            const chosen = zstd || jsonl;
            if (chosen) {
              dataFile = path.join(dir, chosen);
              const fst = statSafe(dataFile);
              mtimeMs = Math.max(mtimeMs, fst?.mtimeMs || 0);
              fileBytes = fst?.size || 0;
            }
          } catch { /* ignore */ }
          map.set(id, { id, dir, bucket: bucket.name, mtimeMs, dataFile, fileBytes });
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return map;
}

/**
 * Reads storages/workspace.json to classify sessions as active / archived / pinned / unindexed.
 */
function readWorkspaceSessionIndex(dshHome) {
  const wsPath = path.join(dshHome, 'storages', 'workspace.json');
  const res = readJsonSafe(wsPath);
  const activeMap = new Map(); // sessionId -> { workspaceId, workspaceTitle, workspacePath }
  const archivedSet = new Set();
  const pinnedSet = new Set();

  if (res.ok && res.data) {
    for (const sid of res.data?.global?.archivedSessionIds || []) archivedSet.add(sid);
    for (const sid of res.data?.global?.pinnedSessionIds || []) pinnedSet.add(sid);
    const workspaces = res.data?.tables?.workspaces || {};
    for (const [wid, ws] of Object.entries(workspaces)) {
      for (const sid of ws?.sessionIds || []) {
        activeMap.set(sid, {
          workspaceId: wid,
          workspaceTitle: ws.title || path.basename(ws.path || '') || wid,
          workspacePath: ws.path || '',
        });
      }
    }
  }
  return { activeMap, archivedSet, pinnedSet };
}

/**
 * Lists local DSH conversations with metadata and latest turn preview.
 * Fast: reads from session_projcache/sessions/*.json + merges disk session dirs.
 */
export function listConversations(dshHome, options = {}) {
  const { activeMap, archivedSet, pinnedSet } = readWorkspaceSessionIndex(dshHome);
  const diskMap = scanSessionDirs(dshHome);
  const projDir = path.join(dshHome, 'storages', 'session_projcache', 'sessions');
  const projFiles = new Map();

  if (fileExists(projDir)) {
    try {
      for (const f of fs.readdirSync(projDir)) {
        if (!f.endsWith('.json')) continue;
        const id = normalizeSessionId(f);
        projFiles.set(id, path.join(projDir, f));
      }
    } catch { /* ignore */ }
  }

  const allIds = new Set([...diskMap.keys(), ...projFiles.keys()]);
  const items = [];

  for (const id of allIds) {
    const disk = diskMap.get(id) || null;
    const projPath = projFiles.get(id) || null;
    const proj = projPath ? readJsonSafe(projPath) : { ok: false };
    const rec = proj.ok ? proj.data?.record : null;
    const rows = rec?.rows || {};

    const subagent = isSubagentId(id, rec);
    const turnsArr = Array.isArray(rows?.turnOutline?.val?.turns) ? rows.turnOutline.val.turns : [];
    const lastTurnObj = turnsArr.length > 0 ? turnsArr[turnsArr.length - 1] : null;
    const turnsCount = Number(rows?.sessionStats?.val?.turns) || turnsArr.length || 0;
    const stepsCount = Number(rows?.sessionStats?.val?.steps) || 0;
    const surfaceTokens = Number(rows?.contextPressure?.val?.surfaceTokens)
      || Number(rows?.contextPressure?.val?.pressureTokens)
      || 0;
    const contextWindow = Number(rows?.contextPressure?.val?.contextWindow) || 1048576;

    const title = (typeof rows?.title?.val === 'string' && rows.title.val.trim())
      ? rows.title.val.trim()
      : (lastTurnObj?.prompt ? String(lastTurnObj.prompt).slice(0, 48) : id);

    const cwd = rows?.workingDirectory?.val || rec?.identity?.cwd || '';
    const modelInfo = rows?.modelSelection?.val?.lastUsed || null;
    const model = modelInfo?.model || '';

    const wsMeta = activeMap.get(id) || activeMap.get('session-' + id.replace(/^session-/, '')) || null;
    const isArchived = archivedSet.has(id) || archivedSet.has('session-' + id.replace(/^session-/, ''));
    const isPinned = pinnedSet.has(id) || pinnedSet.has('session-' + id.replace(/^session-/, ''));
    const status = isArchived ? 'archived' : (wsMeta ? 'active' : 'unindexed');

    const updatedAtMs = Math.max(
      Number(rows?.timeContext?.val?.lastMessageTime) || 0,
      Number(rows?.sessionListMetadata?.val?.lastPromptAt) || 0,
      disk?.mtimeMs || 0,
      proj.ok ? (proj.mtimeMs || 0) : 0,
      Number(rec?.identity?.createdAt) || 0,
    );

    const health = computeLengthScore({
      turnsCount,
      stepsCount,
      surfaceTokens,
      contextWindow,
      fileBytes: disk?.fileBytes || 0,
    });

    const tags = classifyConversationTags({
      title,
      prompts: turnsArr.map((t) => String(t.prompt || '')),
      responses: turnsArr.map((t) => String(t.response || '')),
    });

    items.push({
      id,
      title,
      cwd,
      workspaceTitle: wsMeta?.workspaceTitle || (cwd ? path.basename(cwd) : ''),
      status,
      pinned: isPinned,
      isSubagent: subagent,
      turnsCount,
      stepsCount,
      model,
      updatedAtMs,
      updatedAt: updatedAtMs ? new Date(updatedAtMs).toISOString() : '',
      lastTurn: lastTurnObj?.turn || turnsCount || 0,
      lastPrompt: lastTurnObj?.prompt ? String(lastTurnObj.prompt) : '',
      lastResponsePreview: lastTurnObj?.response ? String(lastTurnObj.response) : '',
      hasDiskFile: Boolean(disk?.dataFile),
      health,
      tags,
    });
  }

  const includeSubagents = Boolean(options.includeSubagents);
  const statusFilter = options.status || 'all';
  const tagFilter = String(options.tag || 'all').trim();
  const sortBy = String(options.sort || 'recent').trim();
  const query = String(options.q || '').trim().toLowerCase();

  let filtered = items.filter((item) => {
    if (!includeSubagents && item.isSubagent) return false;
    if (statusFilter !== 'all' && item.status !== statusFilter) return false;
    if (tagFilter && tagFilter !== 'all' && !(item.tags || []).some((t) => t.id === tagFilter)) return false;
    if (query) {
      const tagStr = (item.tags || []).map((t) => t.id).join(' ');
      const hay = `${item.title} ${tagStr} ${item.lastPrompt} ${item.lastResponsePreview} ${item.id}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (sortBy === 'score-asc') {
      return (a.health?.score ?? 100) - (b.health?.score ?? 100) || (b.turnsCount - a.turnsCount);
    }
    if (sortBy === 'score-desc') {
      return (b.health?.score ?? 100) - (a.health?.score ?? 100) || ((b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    }
    if (sortBy === 'turns-desc') {
      return (b.turnsCount - a.turnsCount) || ((b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    }
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
  });

  const limit = Math.min(Math.max(Number(options.limit) || 120, 10), 500);
  const totalMatching = filtered.length;
  filtered = filtered.slice(0, limit);

  const visiblePool = items.filter((x) => includeSubagents || !x.isSubagent);
  const tagCounts = {};
  for (const it of visiblePool) {
    for (const t of it.tags || []) {
      tagCounts[t.id] = (tagCounts[t.id] || 0) + 1;
    }
  }

  const counts = {
    total: visiblePool.length,
    active: visiblePool.filter((x) => x.status === 'active').length,
    archived: visiblePool.filter((x) => x.status === 'archived').length,
    unindexed: visiblePool.filter((x) => x.status === 'unindexed').length,
    subagents: items.filter((x) => x.isSubagent).length,
    tagCounts,
  };

  return {
    ok: true,
    counts,
    totalMatching,
    items: filtered,
  };
}

/**
 * Decodes events from the tail of a multi-frame `.jsonl.zstd` or plain `.jsonl` session file
 * to extract the FULL untruncated latest turn (user prompt + assistant final response).
 */
function extractLatestTurnFromFile(dataFile) {
  if (!dataFile || !fileExists(dataFile)) return null;

  const events = [];
  if (dataFile.endsWith('.zstd')) {
    if (typeof zlib.zstdDecompressSync !== 'function') return null;
    const buf = fs.readFileSync(dataFile);
    // Find all zstd frame magic headers: 28 B5 2F FD
    const offsets = [];
    for (let i = 0; i <= buf.length - 4; i++) {
      if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) {
        offsets.push(i);
      }
    }
    // Read frames from end backwards, stopping once we have both the latest assistant text & the turn's user prompt
    let foundAssistant = false;
    let foundUser = false;
    const maxFrames = Math.min(offsets.length, 60);
    const tailEvents = [];
    for (let k = 0; k < maxFrames; k++) {
      const idx = offsets.length - 1 - k;
      const start = offsets[idx];
      const end = idx + 1 < offsets.length ? offsets[idx + 1] : buf.length;
      try {
        const text = zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8');
        const frameEvts = [];
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line);
            frameEvts.push(ev);
            if (ev.type === 'assistant/message') {
              const t = extractTextFromParts(ev.data?.message?.content);
              if (t) foundAssistant = true;
            }
            if (ev.type === 'user/message' && foundAssistant) {
              const ut = extractTextFromParts(ev.data?.content || ev.data?.message?.content);
              const isRealUser = (!ev.data?.source?.kind || ev.data.source.kind === 'user') && !isInjectedSystemText(ut);
              if (isRealUser) foundUser = true;
            }
          } catch { /* ignore bad line */ }
        }
        tailEvents.unshift(...frameEvts);
        if (foundAssistant && foundUser) break;
      } catch { /* skip unreadable frame */ }
    }
    events.push(...tailEvents);
  } else {
    // Plain .jsonl fallback
    const raw = fs.readFileSync(dataFile, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean).slice(-200);
    for (const line of lines) {
      try { events.push(JSON.parse(line)); } catch { /* ignore */ }
    }
  }

  let latestAssistant = null;
  let latestAssistantIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.type === 'assistant/message') {
      const text = extractTextFromParts(ev.data?.message?.content);
      if (text) {
        latestAssistant = {
          turn: ev.data?.turn || null,
          step: ev.data?.step || null,
          time: ev.time || null,
          text,
          reasoning: extractReasoningFromParts(ev.data?.message?.content),
        };
        latestAssistantIdx = i;
        break;
      }
    }
  }

  let matchedUser = null;
  const searchEnd = latestAssistantIdx >= 0 ? latestAssistantIdx : events.length - 1;
  // Pass 1: prefer real user message (skip mnemon runtime memory injections)
  for (let i = searchEnd; i >= 0; i--) {
    const ev = events[i];
    if (ev.type === 'user/message') {
      const text = extractTextFromParts(ev.data?.content || ev.data?.message?.content);
      const isRealUser = (!ev.data?.source?.kind || ev.data.source.kind === 'user') && !isInjectedSystemText(text);
      if (text && isRealUser) {
        matchedUser = { text, time: ev.time || null };
        break;
      }
    }
  }
  // Pass 2: fallback if only non-standard user/message exists
  if (!matchedUser) {
    for (let i = searchEnd; i >= 0; i--) {
      const ev = events[i];
      if (ev.type === 'user/message') {
        const text = extractTextFromParts(ev.data?.content || ev.data?.message?.content);
        if (text && !isInjectedSystemText(text)) {
          matchedUser = { text, time: ev.time || null };
          break;
        }
      }
    }
  }

  if (!latestAssistant && !matchedUser) return null;
  return {
    turn: latestAssistant?.turn || null,
    time: latestAssistant?.time || matchedUser?.time || null,
    prompt: matchedUser?.text || '',
    response: latestAssistant?.text || '',
    reasoning: latestAssistant?.reasoning || '',
  };
}

/**
 * Reads full latest-turn details for a single conversation by ID.
 */
export function readLatestTurn(dshHome, rawSessionId) {
  const sessionId = normalizeSessionId(rawSessionId);
  if (!sessionId || sessionId.includes('..') || sessionId.includes('/') || sessionId.includes('\\')) {
    return { ok: false, error: '非法的会话 ID' };
  }

  const diskMap = scanSessionDirs(dshHome);
  const disk = diskMap.get(sessionId)
    || diskMap.get('session-' + sessionId.replace(/^session-/, ''))
    || diskMap.get(sessionId.replace(/^session-/, ''))
    || null;

  const projPath = path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
  const proj = fileExists(projPath) ? readJsonSafe(projPath) : { ok: false };
  const rec = proj.ok ? proj.data?.record : null;
  const rows = rec?.rows || {};

  const turnOutline = Array.isArray(rows?.turnOutline?.val?.turns) ? rows.turnOutline.val.turns : [];
  const lastOutline = turnOutline.length > 0 ? turnOutline[turnOutline.length - 1] : null;
  const decoded = disk?.dataFile ? extractLatestTurnFromFile(disk.dataFile) : null;

  const title = (typeof rows?.title?.val === 'string' && rows.title.val.trim())
    ? rows.title.val.trim()
    : (decoded?.prompt?.slice(0, 48) || lastOutline?.prompt?.slice(0, 48) || sessionId);

  const model = rows?.modelSelection?.val?.lastUsed?.model || '';
  const cwd = rows?.workingDirectory?.val || rec?.identity?.cwd || '';
  const turnsCount = Number(rows?.sessionStats?.val?.turns) || turnOutline.length || (decoded?.turn || 0);
  const stepsCount = Number(rows?.sessionStats?.val?.steps) || 0;
  const surfaceTokens = Number(rows?.contextPressure?.val?.surfaceTokens)
    || Number(rows?.contextPressure?.val?.pressureTokens)
    || 0;
  const contextWindow = Number(rows?.contextPressure?.val?.contextWindow) || 1048576;

  const health = computeLengthScore({
    turnsCount,
    stepsCount,
    surfaceTokens,
    contextWindow,
    fileBytes: disk?.fileBytes || 0,
  });

  const tags = classifyConversationTags({
    title,
    prompts: [...turnOutline.map((t) => String(t.prompt || '')), decoded?.prompt || ''],
    responses: [...turnOutline.map((t) => String(t.response || '')), decoded?.response || ''],
  });

  return {
    ok: true,
    session: {
      id: sessionId,
      title,
      cwd,
      model,
      turnsCount,
      stepsCount,
      health,
      tags,
      zstdSupported: typeof zlib.zstdDecompressSync === 'function',
      source: decoded?.response ? 'full-session-log' : 'projcache-preview',
      latestTurn: {
        turn: decoded?.turn || lastOutline?.turn || turnsCount || 1,
        time: decoded?.time ? new Date(decoded.time).toISOString() : '',
        prompt: (decoded?.prompt && !isInjectedSystemText(decoded.prompt))
          ? decoded.prompt
          : (lastOutline?.prompt || ''),
        response: decoded?.response || lastOutline?.response || '',
        reasoning: decoded?.reasoning || '',
      },
      turnHistory: turnOutline.map((t) => ({
        turn: t.turn,
        prompt: String(t.prompt || ''),
        responsePreview: String(t.response || ''),
      })),
    },
  };
}

/**
 * Safely mounts a single unindexed session back into storages/workspace.json (with pre-repair snapshot).
 */
export function mountSessionToWorkspace(dshHome, rawSessionId) {
  const sessionId = normalizeSessionId(rawSessionId);
  if (!sessionId) return { ok: false, error: '缺少会话 ID' };
  const normId = sessionId.startsWith('session-') ? sessionId : `session-${sessionId}`;

  const preSnap = createSnapshot(dshHome, {
    kind: 'pre-repair',
    note: `Before mounting session ${normId}`,
    force: true,
  });

  const wsPath = path.join(dshHome, 'storages', 'workspace.json');
  const existing = readJsonSafe(wsPath);
  const ws = existing.ok && existing.data?.tables?.workspaces
    ? existing.data
    : {
        unit: { name: 'workspace', version: 2 },
        global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
        tables: { workspaces: {} },
      };

  let targetWid = (ws.global.workspaceIds || []).find((wid) => {
    const w = ws.tables.workspaces[wid];
    return w && w.path && w.path.length > 3 && fileExists(w.path);
  });
  if (!targetWid) {
    targetWid = 'recovered-workspace-default';
    ws.global.workspaceIds = ws.global.workspaceIds || [];
    if (!ws.global.workspaceIds.includes(targetWid)) ws.global.workspaceIds.unshift(targetWid);
    ws.tables.workspaces[targetWid] = {
      path: process.cwd(),
      title: path.basename(process.cwd()) || 'Recovered',
      sessionIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  const targetWs = ws.tables.workspaces[targetWid];
  targetWs.sessionIds = Array.isArray(targetWs.sessionIds) ? targetWs.sessionIds : [];
  if (!targetWs.sessionIds.includes(normId)) {
    targetWs.sessionIds.unshift(normId);
  }
  if (Array.isArray(ws.global.archivedSessionIds)) {
    ws.global.archivedSessionIds = ws.global.archivedSessionIds.filter((x) => x !== normId);
  }
  targetWs.updatedAt = new Date().toISOString();
  writeFileAtomic(wsPath, JSON.stringify(ws, null, 2) + '\n');

  return {
    ok: true,
    snapshotId: preSnap.snapshot.id,
    message: `已将会话 ${normId} 重新挂载到工作区 "${targetWs.title || targetWs.path}"！请重启 DSH 查看。`,
  };
}

/**
 * Safely deletes a conversation from disk (trash by default, or hard delete),
 * workspace.json, session_projcache/sessions/<id>.json, and legacy session_projcache.json.
 */
export function deleteConversation(dshHome, rawSessionId, options = {}) {
  const hard = Boolean(options.hard);
  const force = Boolean(options.force);
  const sessionId = normalizeSessionId(rawSessionId);
  if (!sessionId || sessionId.includes('..') || sessionId.includes('/') || sessionId.includes('\\')) {
    return { ok: false, error: '非法的会话 ID' };
  }

  const bare = sessionId.replace(/^session-/, '');
  const idVariants = new Set([sessionId, bare, `session-${bare}`]);

  const diskMap = scanSessionDirs(dshHome);
  let disk = null;
  for (const cand of idVariants) {
    if (diskMap.has(cand)) {
      disk = diskMap.get(cand);
      break;
    }
  }

  // Protect actively writing sessions (< 60s since last write)
  if (disk && disk.mtimeMs) {
    const idleSec = (Date.now() - disk.mtimeMs) / 1000;
    if (idleSec < 60 && !force) {
      return {
        ok: false,
        code: 'SESSION_ACTIVE',
        error: `该对话 ${Math.max(1, Math.round(idleSec))} 秒前仍在写入，可能正在运行实时任务。为防损坏日志已拦截删除；如确认要删，请勾选强制删除或稍后再试。`,
      };
    }
  }

  const projDir = path.join(dshHome, 'storages', 'session_projcache', 'sessions');
  const projPaths = [...idVariants]
    .map((v) => path.join(projDir, `${v}.json`))
    .filter((p) => fileExists(p));

  if (!disk && projPaths.length === 0) {
    return { ok: false, error: '磁盘与缓存中都找不到该对话，可能已被删除。' };
  }

  // Backup workspace.json before modifying
  const preSnap = createSnapshot(dshHome, {
    kind: 'pre-repair',
    note: `Before deleting session ${sessionId} (${hard ? 'hard' : 'trash'})`,
    force: true,
  });

  // Compute freed bytes and remove/trash disk dir
  let bytes = 0;
  let trashPath = null;
  if (disk && fileExists(disk.dir)) {
    try {
      for (const f of fs.readdirSync(disk.dir)) {
        const st = statSafe(path.join(disk.dir, f));
        if (st) bytes += st.size;
      }
    } catch { /* ignore */ }

    if (hard) {
      fs.rmSync(disk.dir, { recursive: true, force: true });
    } else {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const trashDest = path.join(dshHome, 'sessions', '_trash', stamp, path.basename(disk.dir));
      fs.mkdirSync(path.dirname(trashDest), { recursive: true });
      fs.renameSync(disk.dir, trashDest);
      trashPath = trashDest;
    }
  }

  // Remove per-session projcache json files
  for (const pp of projPaths) {
    try { fs.unlinkSync(pp); } catch { /* ignore */ }
  }

  // Strip references from storages/workspace.json
  let refsRemoved = 0;
  const wsPath = path.join(dshHome, 'storages', 'workspace.json');
  const wsRes = readJsonSafe(wsPath);
  if (wsRes.ok && wsRes.data) {
    const ws = wsRes.data;
    let wsChanged = false;
    for (const wid of ws.global?.workspaceIds || []) {
      const w = ws.tables?.workspaces?.[wid];
      if (Array.isArray(w?.sessionIds)) {
        const next = w.sessionIds.filter((x) => !idVariants.has(x));
        if (next.length !== w.sessionIds.length) {
          refsRemoved += w.sessionIds.length - next.length;
          w.sessionIds = next;
          w.updatedAt = new Date().toISOString();
          wsChanged = true;
        }
      }
    }
    for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
      if (Array.isArray(ws.global?.[key])) {
        const next = ws.global[key].filter((x) => !idVariants.has(x));
        if (next.length !== ws.global[key].length) {
          refsRemoved += ws.global[key].length - next.length;
          ws.global[key] = next;
          wsChanged = true;
        }
      }
    }
    if (wsChanged) {
      writeFileAtomic(wsPath, JSON.stringify(ws, null, 2) + '\n');
    }
  }

  // Strip from legacy storages/session_projcache.json if present
  const legacyCachePath = path.join(dshHome, 'storages', 'session_projcache.json');
  const legacyRes = readJsonSafe(legacyCachePath);
  if (legacyRes.ok && legacyRes.data?.tables?.sessions) {
    let legacyChanged = false;
    for (const v of idVariants) {
      if (v in legacyRes.data.tables.sessions) {
        delete legacyRes.data.tables.sessions[v];
        legacyChanged = true;
      }
    }
    if (legacyChanged) {
      writeFileAtomic(legacyCachePath, JSON.stringify(legacyRes.data, null, 2) + '\n');
    }
  }

  const sizeLabel = bytes >= 1024 * 1024
    ? `${(bytes / 1048576).toFixed(2)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;

  return {
    ok: true,
    sessionId,
    mode: hard ? 'hard' : 'trash',
    bytes,
    refsRemoved,
    trashPath,
    snapshotId: preSnap.snapshot.id,
    message: hard
      ? `已彻底删除对话 ${sessionId}（释放 ${sizeLabel}，清理 ${refsRemoved} 处索引）。`
      : `已将对话 ${sessionId} 移入回收站 _trash（释放 ${sizeLabel}，清理 ${refsRemoved} 处索引，可随时找回）。`,
  };
}

/**
 * Batch-deletes multiple conversations with a single pre-repair snapshot and atomic workspace.json update.
 */
export function batchDeleteConversations(dshHome, rawSessionIds, options = {}) {
  const hard = Boolean(options.hard);
  const force = Boolean(options.force);
  const ids = [...new Set((Array.isArray(rawSessionIds) ? rawSessionIds : []).map(normalizeSessionId).filter(Boolean))]
    .filter((id) => !id.includes('..') && !id.includes('/') && !id.includes('\\'));

  if (ids.length === 0) {
    return { ok: false, error: '请至少选择一条要删除的对话' };
  }

  const preSnap = createSnapshot(dshHome, {
    kind: 'pre-repair',
    note: `Before batch deleting ${ids.length} sessions (${hard ? 'hard' : 'trash'})`,
    force: true,
  });

  const diskMap = scanSessionDirs(dshHome);
  const projDir = path.join(dshHome, 'storages', 'session_projcache', 'sessions');
  const batchStamp = new Date().toISOString().replace(/[:.]/g, '-');

  const deletedIds = [];
  const skippedActive = [];
  const notFound = [];
  const allRemovedVariants = new Set();
  let totalBytes = 0;

  for (const sessionId of ids) {
    const bare = sessionId.replace(/^session-/, '');
    const variants = [sessionId, bare, `session-${bare}`];
    let disk = null;
    for (const v of variants) {
      if (diskMap.has(v)) {
        disk = diskMap.get(v);
        break;
      }
    }

    if (disk && disk.mtimeMs) {
      const idleSec = (Date.now() - disk.mtimeMs) / 1000;
      if (idleSec < 60 && !force) {
        skippedActive.push(sessionId);
        continue;
      }
    }

    const projPaths = variants.map((v) => path.join(projDir, `${v}.json`)).filter((p) => fileExists(p));
    if (!disk && projPaths.length === 0) {
      notFound.push(sessionId);
      continue;
    }

    if (disk && fileExists(disk.dir)) {
      try {
        for (const f of fs.readdirSync(disk.dir)) {
          const st = statSafe(path.join(disk.dir, f));
          if (st) totalBytes += st.size;
        }
      } catch { /* ignore */ }

      if (hard) {
        fs.rmSync(disk.dir, { recursive: true, force: true });
      } else {
        const trashDest = path.join(dshHome, 'sessions', '_trash', batchStamp, path.basename(disk.dir));
        fs.mkdirSync(path.dirname(trashDest), { recursive: true });
        fs.renameSync(disk.dir, trashDest);
      }
    }

    for (const pp of projPaths) {
      try { fs.unlinkSync(pp); } catch { /* ignore */ }
    }

    deletedIds.push(sessionId);
    for (const v of variants) allRemovedVariants.add(v);
  }

  // Single atomic update of workspace.json & legacy session_projcache.json
  let refsRemoved = 0;
  if (allRemovedVariants.size > 0) {
    const wsPath = path.join(dshHome, 'storages', 'workspace.json');
    const wsRes = readJsonSafe(wsPath);
    if (wsRes.ok && wsRes.data) {
      const ws = wsRes.data;
      let wsChanged = false;
      for (const wid of ws.global?.workspaceIds || []) {
        const w = ws.tables?.workspaces?.[wid];
        if (Array.isArray(w?.sessionIds)) {
          const next = w.sessionIds.filter((x) => !allRemovedVariants.has(x));
          if (next.length !== w.sessionIds.length) {
            refsRemoved += w.sessionIds.length - next.length;
            w.sessionIds = next;
            w.updatedAt = new Date().toISOString();
            wsChanged = true;
          }
        }
      }
      for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
        if (Array.isArray(ws.global?.[key])) {
          const next = ws.global[key].filter((x) => !allRemovedVariants.has(x));
          if (next.length !== ws.global[key].length) {
            refsRemoved += ws.global[key].length - next.length;
            ws.global[key] = next;
            wsChanged = true;
          }
        }
      }
      if (wsChanged) writeFileAtomic(wsPath, JSON.stringify(ws, null, 2) + '\n');
    }

    const legacyCachePath = path.join(dshHome, 'storages', 'session_projcache.json');
    const legacyRes = readJsonSafe(legacyCachePath);
    if (legacyRes.ok && legacyRes.data?.tables?.sessions) {
      let legacyChanged = false;
      for (const v of allRemovedVariants) {
        if (v in legacyRes.data.tables.sessions) {
          delete legacyRes.data.tables.sessions[v];
          legacyChanged = true;
        }
      }
      if (legacyChanged) writeFileAtomic(legacyCachePath, JSON.stringify(legacyRes.data, null, 2) + '\n');
    }
  }

  const sizeLabel = totalBytes >= 1024 * 1024
    ? `${(totalBytes / 1048576).toFixed(2)} MB`
    : `${Math.max(1, Math.round(totalBytes / 1024))} KB`;

  const skipMsg = skippedActive.length > 0 ? `（已自动保护跳过 ${skippedActive.length} 条正在写入的活跃对话）` : '';
  return {
    ok: deletedIds.length > 0,
    deletedCount: deletedIds.length,
    deletedIds,
    skippedActive,
    notFound,
    bytes: totalBytes,
    refsRemoved,
    snapshotId: preSnap.snapshot.id,
    message: deletedIds.length > 0
      ? `已批量${hard ? '彻底删除' : '移入回收站'} ${deletedIds.length} 条对话（释放 ${sizeLabel}，清理 ${refsRemoved} 处索引）${skipMsg}`
      : `未能删除所选对话${skipMsg}`,
  };
}

function readTrashItemMeta(dirPath) {
  let bytes = 0;
  let mtimeMs = statSafe(dirPath)?.mtimeMs || 0;
  let dataFile = null;
  try {
    for (const f of fs.readdirSync(dirPath)) {
      const full = path.join(dirPath, f);
      const st = statSafe(full);
      if (!st) continue;
      bytes += st.size;
      mtimeMs = Math.max(mtimeMs, st.mtimeMs);
      if (!dataFile && (f.endsWith('.jsonl.zstd') || f.endsWith('.jsonl'))) {
        dataFile = full;
      }
    }
  } catch { /* ignore */ }

  let cwd = '';
  let preview = '';
  if (dataFile) {
    try {
      const decoded = extractLatestTurnFromFile(dataFile);
      if (decoded) {
        preview = (decoded.prompt && !isInjectedSystemText(decoded.prompt) ? decoded.prompt : decoded.response || '').slice(0, 80);
      }
      // Read first frame/line for session header cwd
      if (dataFile.endsWith('.zstd') && typeof zlib.zstdDecompressSync === 'function') {
        const buf = fs.readFileSync(dataFile);
        const firstEnd = (() => {
          for (let i = 4; i <= buf.length - 4; i++) {
            if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) return i;
          }
          return buf.length;
        })();
        const firstText = zlib.zstdDecompressSync(buf.subarray(0, firstEnd)).toString('utf8');
        const firstLine = firstText.split(/\r?\n/)[0];
        if (firstLine) cwd = JSON.parse(firstLine)?.cwd || '';
      } else if (dataFile.endsWith('.jsonl')) {
        const firstLine = fs.readFileSync(dataFile, 'utf8').split(/\r?\n/)[0];
        if (firstLine) cwd = JSON.parse(firstLine)?.cwd || '';
      }
    } catch { /* ignore */ }
  }
  return { bytes, mtimeMs, cwd, preview };
}

/**
 * Lists recoverable conversations inside $DSH_HOME/sessions/_trash/<stamp>/<sessionDir>.
 */
export function listTrashConversations(dshHome) {
  const trashRoot = path.join(dshHome, 'sessions', '_trash');
  if (!fileExists(trashRoot)) return { ok: true, totalBytes: 0, items: [] };

  const items = [];
  let totalBytes = 0;
  try {
    for (const stampDir of fs.readdirSync(trashRoot, { withFileTypes: true })) {
      if (!stampDir.isDirectory()) continue;
      const stampPath = path.join(trashRoot, stampDir.name);
      const stampStat = statSafe(stampPath);
      try {
        for (const sub of fs.readdirSync(stampPath, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue;
          const itemPath = path.join(stampPath, sub.name);
          const meta = readTrashItemMeta(itemPath);
          totalBytes += meta.bytes;
          const deletedAtMs = stampStat?.mtimeMs || meta.mtimeMs || 0;
          items.push({
            stamp: stampDir.name,
            name: sub.name,
            sessionId: sub.name.startsWith('session-') ? sub.name : `session-${sub.name}`,
            bytes: meta.bytes,
            cwd: meta.cwd,
            preview: meta.preview,
            deletedAtMs,
            deletedAt: deletedAtMs ? new Date(deletedAtMs).toISOString() : stampDir.name,
          });
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  items.sort((a, b) => (b.deletedAtMs || 0) - (a.deletedAtMs || 0));
  return { ok: true, totalBytes, items };
}

function safeTrashPath(dshHome, stamp, name) {
  if (!stamp || !name || [stamp, name].some((s) => s.includes('..') || s.includes('/') || s.includes('\\'))) {
    return null;
  }
  const trashRoot = path.resolve(dshHome, 'sessions', '_trash');
  const full = path.resolve(trashRoot, stamp, name);
  if (!full.toLowerCase().startsWith(trashRoot.toLowerCase() + path.sep)) return null;
  return full;
}

function bucketNameForCwd(dshHome, cwd) {
  if (cwd) {
    // Try matching existing bucket in $DSH_HOME/sessions/
    const cleaned = `--${String(cwd).replace(/[:\\/]+/g, '-').replace(/^-+|-+$/g, '')}--`;
    if (cleaned.length > 4) return cleaned;
  }
  // Fall back to first existing non-trash bucket or --restored--
  const sessionsRoot = path.join(dshHome, 'sessions');
  try {
    for (const e of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (e.isDirectory() && e.name !== '_trash' && !e.name.startsWith('.')) return e.name;
    }
  } catch { /* ignore */ }
  return '--restored--';
}

/**
 * Restores a deleted conversation from _trash back to sessions/ and remounts it into workspace.json.
 */
export function restoreFromTrash(dshHome, { stamp, name }) {
  const srcDir = safeTrashPath(dshHome, stamp, name);
  if (!srcDir || !fileExists(srcDir)) {
    return { ok: false, error: '回收站中找不到该对话，可能已被彻底清理。' };
  }

  const meta = readTrashItemMeta(srcDir);
  const bucket = bucketNameForCwd(dshHome, meta.cwd);
  const destDir = path.join(dshHome, 'sessions', bucket, name);

  if (fileExists(destDir)) {
    return { ok: false, error: `目标位置已存在同名会话 ${name}，为防覆盖已取消还原。` };
  }

  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.renameSync(srcDir, destDir);

  // Clean up empty stamp folder
  const stampDir = path.dirname(srcDir);
  try {
    if (fs.readdirSync(stampDir).length === 0) fs.rmdirSync(stampDir);
  } catch { /* ignore */ }

  const mountRes = mountSessionToWorkspace(dshHome, name);
  return {
    ok: true,
    sessionId: name.startsWith('session-') ? name : `session-${name}`,
    restoredTo: bucket,
    snapshotId: mountRes.snapshotId,
    message: `已从回收站成功还原对话 ${name} 并重新挂载回工作区！请重启 DSH 查看。`,
  };
}

/**
 * Permanently removes a single item from _trash (or empties all _trash if all=true).
 */
export function purgeTrash(dshHome, { stamp, name, all = false } = {}) {
  const trashRoot = path.join(dshHome, 'sessions', '_trash');
  if (!fileExists(trashRoot)) {
    return { ok: true, freedBytes: 0, message: '回收站本来就是空的。' };
  }

  if (all) {
    const list = listTrashConversations(dshHome);
    fs.rmSync(trashRoot, { recursive: true, force: true });
    const sizeLabel = list.totalBytes >= 1024 * 1024
      ? `${(list.totalBytes / 1048576).toFixed(2)} MB`
      : `${Math.max(1, Math.round(list.totalBytes / 1024))} KB`;
    return {
      ok: true,
      freedBytes: list.totalBytes,
      purgedCount: list.items.length,
      message: `已彻底清空回收站（共清除 ${list.items.length} 条对话，释放 ${sizeLabel}）。`,
    };
  }

  const target = safeTrashPath(dshHome, stamp, name);
  if (!target || !fileExists(target)) {
    return { ok: false, error: '回收站中找不到该条目' };
  }
  const meta = readTrashItemMeta(target);
  fs.rmSync(target, { recursive: true, force: true });
  try {
    const parent = path.dirname(target);
    if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
  } catch { /* ignore */ }

  const sizeLabel = meta.bytes >= 1024 * 1024
    ? `${(meta.bytes / 1048576).toFixed(2)} MB`
    : `${Math.max(1, Math.round(meta.bytes / 1024))} KB`;
  return {
    ok: true,
    freedBytes: meta.bytes,
    message: `已从回收站彻底删除 ${name}（释放 ${sizeLabel}）。`,
  };
}
