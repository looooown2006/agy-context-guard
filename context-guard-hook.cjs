'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

// Context window thresholds (512k default matching Antigravity / usage-monitor)
const MAX_TOKENS = Number(process.env.AGY_GUARD_MAX_TOKENS) || 512000;
const WARN_PCT = Number(process.env.AGY_GUARD_WARN_PCT) || 0.60; // ~307k
const CRITICAL_PCT = Number(process.env.AGY_GUARD_CRITICAL_PCT) || 0.85; // ~435k
const BYTES_PER_TOKEN = Number(process.env.AGY_GUARD_BYTES_PER_TOKEN) || 8.0;
const CTX_HARD_STOP = process.env.AGY_GUARD_CTX_HARD_STOP === '1';

// Real account quota thresholds (from LanguageServerService/RetrieveUserQuotaSummary)
const QUOTA_WARN_PCT = Number(process.env.AGY_GUARD_QUOTA_WARN_PCT || process.env.AGY_QUOTA_WARN_PCT) || 0.15;
const QUOTA_CIRCUIT_PCT = Number(process.env.AGY_GUARD_QUOTA_CIRCUIT_PCT || process.env.AGY_QUOTA_CIRCUIT_PCT) || 0.05; // 5% quota remaining
const QUOTA_CACHE_TTL_MS = Number(process.env.AGY_QUOTA_CACHE_TTL_MS) || 15000;

const WARN_TOKENS = Math.round(MAX_TOKENS * WARN_PCT);
const CRITICAL_TOKENS = Math.round(MAX_TOKENS * CRITICAL_PCT);

let cachedEndpoint = null;

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

function loadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function saveJson(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch {
    // Fail open if state cannot be persisted.
  }
}

function is3pModel(modelName) {
  const m = String(modelName || '').toLowerCase();
  return /claude|sonnet|opus|haiku|gpt|openai|o1|o3|o4/.test(m);
}

function parseBucketFraction(bucket) {
  if (bucket.remainingFraction !== undefined && bucket.remainingFraction !== null) {
    const n = Number(bucket.remainingFraction);
    if (Number.isFinite(n)) return Math.max(0, Math.min(1, n));
  }
  if (bucket.resetTime && Date.parse(bucket.resetTime) > Date.now()) {
    return 0;
  }
  return null;
}

async function rawCallLsRpc(addr, csrf, method, bodyObj, timeoutMs = 800) {
  if (!addr) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${addr}/exa.language_server_pb.LanguageServerService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        ...(csrf ? { 'x-antigravity-csrf-token': csrf } : {}),
      },
      body: JSON.stringify(bodyObj || {}),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function listDaemonHubCandidates() {
  const home = os.homedir();
  const daemonDirs = [
    path.join(home, '.gemini', 'antigravity', 'daemon'),
    path.join(home, '.gemini', 'antigravity-ide', 'daemon'),
    path.join(home, '.gemini', 'antigravity-cli', 'daemon'),
  ];
  const entries = [];
  for (const dir of daemonDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith('hub_') || !name.endsWith('.json')) continue;
        const full = path.join(dir, name);
        try {
          const st = fs.statSync(full);
          entries.push({ full, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries.slice(0, 8);
}

async function discoverLsEndpoint(epCacheFile) {
  if (cachedEndpoint) return cachedEndpoint;

  if (process.env.ANTIGRAVITY_LS_ADDRESS) {
    cachedEndpoint = {
      addr: process.env.ANTIGRAVITY_LS_ADDRESS,
      csrf: process.env.ANTIGRAVITY_CSRF_TOKEN || '',
    };
    return cachedEndpoint;
  }

  // Try cached endpoint from previous hook run
  const saved = loadJson(epCacheFile);
  if (saved && saved.addr) {
    const probe = await rawCallLsRpc(saved.addr, saved.csrf || '', 'GetUserStatus', {}, 350);
    if (probe) {
      cachedEndpoint = { addr: saved.addr, csrf: saved.csrf || '' };
      return cachedEndpoint;
    }
  }

  // Fallback: probe newest ~/.gemini/<product>/daemon/hub_*.json files
  const candidates = listDaemonHubCandidates();
  for (const item of candidates) {
    const hub = loadJson(item.full);
    if (!hub || !hub.httpPort) continue;
    const addr = `127.0.0.1:${hub.httpPort}`;
    const csrf = hub.csrfToken || '';
    const probe = await rawCallLsRpc(addr, csrf, 'GetUserStatus', {}, 350);
    if (probe) {
      cachedEndpoint = { addr, csrf };
      saveJson(epCacheFile, { addr, csrf, updatedAt: new Date().toISOString() });
      return cachedEndpoint;
    }
  }

  return null;
}

async function callLsRpc(method, bodyObj, epCacheFile) {
  const ep = await discoverLsEndpoint(epCacheFile);
  if (!ep) return null;
  return await rawCallLsRpc(ep.addr, ep.csrf, method, bodyObj, 800);
}

async function fetchQuotaSummary(cacheFile, epCacheFile) {
  const cached = loadJson(cacheFile);
  if (cached && cached.fetchedAt && Date.now() - cached.fetchedAt < QUOTA_CACHE_TTL_MS) {
    return cached.data;
  }
  const data = await callLsRpc('RetrieveUserQuotaSummary', {}, epCacheFile);
  if (data) {
    saveJson(cacheFile, { fetchedAt: Date.now(), data });
  }
  return data;
}

function isCheckpointStep(step) {
  const t = String(step?.type || '').toUpperCase();
  if (
    t === 'CORTEX_STEP_TYPE_CHECKPOINT' ||
    t === 'CHECKPOINT' ||
    t.includes('CHECKPOINT') ||
    Boolean(step?.checkpoint && typeof step.checkpoint === 'object')
  ) {
    return true;
  }
  if (t.includes('SYSTEM') && typeof step?.content === 'string') {
    return /^\s*#\s*Resuming from a compaction\b/i.test(step.content);
  }
  return false;
}

function getMaxStepIndex(entry) {
  const idxs = entry?.stepIndices;
  if (!Array.isArray(idxs) || idxs.length === 0) return -1;
  let max = -1;
  for (const v of idxs) {
    const n = Number(v);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max;
}

async function fetchExactContextSnapshot(conversationId, epCacheFile) {
  if (!conversationId || conversationId === 'default') return null;
  const data = await callLsRpc(
    'GetCascadeTrajectoryGeneratorMetadata',
    { cascadeId: conversationId },
    epCacheFile
  );
  const arr = data?.generatorMetadata;
  if (!Array.isArray(arr) || arr.length === 0) return null;

  for (let i = arr.length - 1; i >= 0; i--) {
    const usage = arr[i]?.chatModel?.usage;
    if (usage && (usage.inputTokens !== undefined || usage.cacheReadTokens !== undefined)) {
      const inputTokens = Number(usage.inputTokens || 0);
      const cacheReadTokens = Number(usage.cacheReadTokens || 0);
      const total = inputTokens + cacheReadTokens;
      if (Number.isFinite(total) && total > 0) {
        return {
          tokens: total,
          gmLen: arr.length,
          stepIndex: getMaxStepIndex(arr[i]),
        };
      }
    }
  }
  return null;
}

async function hasRecentCompactionCheckpoint(conversationId, gmStepIndex, epCacheFile) {
  if (!conversationId || conversationId === 'default') return false;
  const body =
    gmStepIndex >= 0
      ? { cascadeId: conversationId, stepOffset: Math.max(0, gmStepIndex) }
      : { cascadeId: conversationId };
  const data = await callLsRpc('GetCascadeTrajectorySteps', body, epCacheFile);
  const steps = data?.steps;
  if (!Array.isArray(steps) || steps.length === 0) return false;

  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (!isCheckpointStep(s)) continue;
    const rawIdx = s?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
    const idx = rawIdx !== undefined && Number.isFinite(Number(rawIdx)) ? Number(rawIdx) : -1;
    if (gmStepIndex < 0 || idx < 0 || idx >= gmStepIndex) {
      return true;
    }
  }
  return false;
}

function evaluateQuota(quotaData, modelName) {
  const groups = quotaData?.response?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return null;

  const want3p = is3pModel(modelName);
  const targetBuckets = [];
  for (const g of groups) {
    for (const b of g.buckets || []) {
      const id = String(b.bucketId || '');
      const match = want3p ? id.startsWith('3p-') : id.startsWith('gemini-');
      if (match) {
        const frac = parseBucketFraction(b);
        if (frac !== null) {
          targetBuckets.push({ bucketId: id, displayName: b.displayName || id, frac });
        }
      }
    }
  }
  if (targetBuckets.length === 0) return null;

  targetBuckets.sort((a, b) => a.frac - b.frac);
  return targetBuckets[0];
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) {
    process.stdout.write('{}');
    return;
  }

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stdout.write('{}');
    return;
  }

  const conversationId = input.conversationId || 'default';
  const lastUserInput = String(input.lastUserInput || '').trim();
  const isCompactCmd = /^\/?compact\b/i.test(lastUserInput);
  const isBypass =
    isCompactCmd ||
    /(准备换号|swarm\s*交接|按交接继续|强制继续|强制执行|强行继续|\bforce\b)/i.test(lastUserInput);

  const stateBase = input.artifactDirectoryPath
    ? path.join(input.artifactDirectoryPath, 'scratch')
    : path.join(os.tmpdir(), 'agy-context-guard');
  const stateFile = path.join(stateBase, '.context_guard_state.json');
  const quotaCacheFile = path.join(stateBase, '.quota_cache.json');
  const epCacheFile = path.join(os.tmpdir(), 'agy-context-guard', '.ls_endpoint_cache.json');

  const allState = loadJson(stateFile) || {};
  const isFirstSeen = !allState[conversationId];
  const prev = allState[conversationId] || {
    baselineBytes: 0,
    lastBytes: 0,
    warnedLevel: 0,
    quotaWarned: false,
  };

  const transcriptPath = input.transcriptPath;
  let bytes = 0;
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      bytes = fs.statSync(transcriptPath).size;
    } catch {
      bytes = 0;
    }
  }

  if (isCompactCmd) {
    const snap = await fetchExactContextSnapshot(conversationId, epCacheFile);
    allState[conversationId] = {
      ...prev,
      baselineBytes: bytes,
      lastBytes: bytes,
      warnedLevel: 0,
      awaitingPostCompact: true,
      compactPreTokens: snap?.tokens || 0,
      compactGmLen: snap?.gmLen || 0,
      updatedAt: new Date().toISOString(),
    };
    saveJson(stateFile, allState);
    process.stdout.write('{}');
    return;
  }

  // 1. Check real account quota via LanguageServerService (hard circuit breaker at <= 5%)
  const quotaData = await fetchQuotaSummary(quotaCacheFile, epCacheFile);
  const lowestBucket = evaluateQuota(quotaData, input.modelName);

  if (lowestBucket && lowestBucket.frac <= QUOTA_CIRCUIT_PCT && !isBypass) {
    const pctStr = (lowestBucket.frac * 100).toFixed(1);
    process.stdout.write(
      JSON.stringify({
        injectSteps: [
          {
            errorMessage: {
              userMessage:
                `🛑 [Quota 熔断] 账号配额（${lowestBucket.bucketId}）仅剩 ${pctStr}%（≤ ${(QUOTA_CIRCUIT_PCT * 100).toFixed(0)}%），已自动停止所有任务。\n` +
                `请按需操作：\n` +
                `1. 若有 Swarm 子代理在跑：发送「准备换号」清理并保存交接清单\n` +
                `2. 切换账号后执行 \`/compact\`（或新开会话）\n` +
                `3. 恢复后发送「按交接继续」（或发送「强制继续」单次放行）`,
            },
          },
        ],
        terminationBehavior: 'terminate',
      })
    );
    return;
  }

  // 2. Get exact active context tokens via GetCascadeTrajectoryGeneratorMetadata
  const snap = await fetchExactContextSnapshot(conversationId, epCacheFile);
  let awaitingPostCompact = Boolean(prev.awaitingPostCompact);
  let exactTokens = snap ? snap.tokens : null;

  if (awaitingPostCompact) {
    const gmLen = snap ? snap.gmLen : 0;
    const preTokens = Number(prev.compactPreTokens || 0);
    const preGmLen = Number(prev.compactGmLen || 0);
    const isStalePreCompact =
      !snap ||
      gmLen <= preGmLen ||
      (preTokens > 0 && snap.tokens >= preTokens * 0.75 && gmLen <= preGmLen + 1);

    if (isStalePreCompact) {
      exactTokens = null;
    } else {
      awaitingPostCompact = false;
    }
  }

  let baselineBytes = isFirstSeen ? bytes : prev.baselineBytes || 0;
  if (bytes > 0 && bytes < baselineBytes) {
    baselineBytes = 0;
  }

  // Only check for an auto-compaction checkpoint when about to warn/escalate
  if (exactTokens !== null && exactTokens >= WARN_TOKENS) {
    const compactedAfterGm = await hasRecentCompactionCheckpoint(
      conversationId,
      snap ? snap.stepIndex : -1,
      epCacheFile
    );
    if (compactedAfterGm) {
      allState[conversationId] = {
        ...prev,
        baselineBytes: bytes,
        lastBytes: bytes,
        warnedLevel: 0,
        awaitingPostCompact: true,
        compactPreTokens: exactTokens,
        compactGmLen: snap ? snap.gmLen : 0,
        updatedAt: new Date().toISOString(),
      };
      saveJson(stateFile, allState);
      process.stdout.write('{}');
      return;
    }
  }

  const deltaBytes = Math.max(0, bytes - baselineBytes);
  const activeTokens = exactTokens !== null ? exactTokens : Math.round(deltaBytes / BYTES_PER_TOKEN);
  const isExact = exactTokens !== null;

  const activeTokensK = Math.round(activeTokens / 1000);
  const maxTokensK = Math.round(MAX_TOKENS / 1000);
  const usedPct = Math.round((activeTokens / MAX_TOKENS) * 100);
  const remainCtxPct = Math.max(0, 100 - usedPct);

  let warnedLevel = prev.warnedLevel || 0;
  if (isExact && activeTokens < WARN_TOKENS * 0.7) {
    warnedLevel = 0;
  } else if (!isExact && prev.lastBytes > 0 && bytes < prev.lastBytes * 0.7) {
    warnedLevel = 0;
    baselineBytes = bytes;
  }

  if (CTX_HARD_STOP && activeTokens >= Math.round(MAX_TOKENS * 0.95) && !isBypass) {
    allState[conversationId] = {
      ...prev,
      baselineBytes,
      lastBytes: bytes,
      warnedLevel: 3,
      awaitingPostCompact,
      updatedAt: new Date().toISOString(),
    };
    saveJson(stateFile, allState);

    process.stdout.write(
      JSON.stringify({
        injectSteps: [
          {
            errorMessage: {
              userMessage:
                `🛑 [Context Guard 熔断] 当前上下文${isExact ? '' : '估算'}已达 ~${activeTokensK}k / ${maxTokensK}k tokens（${usedPct}%），已自动停止。\n` +
                `请执行 \`/compact\` 或发送「准备换号」「强制继续」。`,
            },
          },
        ],
        terminationBehavior: 'terminate',
      })
    );
    return;
  }

  // Emit quota low warning once if <= 15%
  let quotaWarned = Boolean(prev.quotaWarned);
  if (lowestBucket && lowestBucket.frac > QUOTA_WARN_PCT) {
    quotaWarned = false;
  }
  if (lowestBucket && lowestBucket.frac <= QUOTA_WARN_PCT && !quotaWarned && !isBypass) {
    const pctStr = (lowestBucket.frac * 100).toFixed(1);
    allState[conversationId] = {
      ...prev,
      baselineBytes,
      lastBytes: bytes,
      warnedLevel,
      quotaWarned: true,
      awaitingPostCompact,
      updatedAt: new Date().toISOString(),
    };
    saveJson(stateFile, allState);
    process.stdout.write(
      JSON.stringify({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: `[Quota Guard] Account quota (${lowestBucket.bucketId}) is low (${pctStr}% remaining). Keep outputs concise and prepare handoff before 5% circuit breaker.`,
              metadata: {
                user_markdown: `> ⚠️ **Quota Guard**: 当前账号 \`${lowestBucket.bucketId}\` 仅剩 **${pctStr}%** 配额（≤ ${(QUOTA_CIRCUIT_PCT * 100).toFixed(0)}% 将自动熔断）。`,
              },
            },
          },
        ],
        terminationBehavior: '',
      })
    );
    return;
  }

  let level = 0;
  if (activeTokens >= CRITICAL_TOKENS) {
    level = 2;
  } else if (activeTokens >= WARN_TOKENS) {
    level = 1;
  }

  allState[conversationId] = {
    ...prev,
    baselineBytes,
    lastBytes: bytes,
    warnedLevel: Math.max(warnedLevel, level),
    quotaWarned,
    awaitingPostCompact,
    updatedAt: new Date().toISOString(),
  };

  if (level <= warnedLevel) {
    saveJson(stateFile, allState);
    process.stdout.write('{}');
    return;
  }

  saveJson(stateFile, allState);

  const isCritical = level === 2;
  const label = isExact ? '' : '估算';
  const userMarkdown = isCritical
    ? `> 🚨 **Context Guard**: 当前上下文${label} **${activeTokensK}k / ${maxTokensK}k**（${usedPct}%，剩余 ${remainCtxPct}%）。建议立即 \`/compact\` 或发送「准备换号」。`
    : `> ⚠️ **Context Guard**: 当前上下文${label} **${activeTokensK}k / ${maxTokensK}k**（${usedPct}%，剩余 ${remainCtxPct}%）。建议尽快 \`/compact\`；切号前请先发送「准备换号」清理 Swarm。`;

  const systemText = isCritical
    ? `[Context Guard] Active context is ~${activeTokensK}k/${maxTokensK}k tokens (${usedPct}%). Finish the current atomic step concisely and suggest /compact or "准备换号".`
    : `[Context Guard] Active context is ~${activeTokensK}k/${maxTokensK}k tokens (${usedPct}%). Keep outputs concise and suggest /compact soon.`;

  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: systemText,
            metadata: {
              user_markdown: userMarkdown,
            },
          },
        },
      ],
      terminationBehavior: '',
    })
  );
}

main().catch(() => {
  process.stdout.write('{}');
});
