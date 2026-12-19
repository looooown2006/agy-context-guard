'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const HOOK_PATH = path.resolve(__dirname, '..', 'context-guard-hook.cjs');

function runHook(payload, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ANTIGRAVITY_LS_ADDRESS;
    delete env.ANTIGRAVITY_CSRF_TOKEN;
    Object.assign(env, envOverrides);

    const child = spawn(process.execPath, [HOOK_PATH], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        assert.equal(code, 0, `hook exited with ${code}: ${stderr}`);
        resolve(JSON.parse(stdout || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
}

function startMockLsServer({ quotaGroups = [], usage = { inputTokens: 1000, cacheReadTokens: 0 } }) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url.endsWith('/RetrieveUserQuotaSummary')) {
        res.end(JSON.stringify({ response: { groups: quotaGroups } }));
        return;
      }
      if (req.url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.end(JSON.stringify({ generatorMetadata: [{ chatModel: { usage } }] }));
        return;
      }
      if (req.url.endsWith('/GetUserStatus')) {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, addr: `127.0.0.1:${addr.port}` });
    });
  });
}

test('fails open on empty or malformed stdin', async () => {
  assert.deepEqual(await runHook(''), {});
  assert.deepEqual(await runHook('{bad json'), {});
});

test('bypasses /compact and resets baselineBytes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-test-'));
  const transcript = path.join(tmpDir, 'transcript.jsonl');
  fs.writeFileSync(transcript, 'x'.repeat(4096), 'utf8');

  const out = await runHook({
    conversationId: 'conv-compact',
    lastUserInput: '/compact',
    artifactDirectoryPath: tmpDir,
    transcriptPath: transcript,
  });
  assert.deepEqual(out, {});

  const state = JSON.parse(
    fs.readFileSync(path.join(tmpDir, 'scratch', '.context_guard_state.json'), 'utf8')
  );
  assert.equal(state['conv-compact'].baselineBytes, 4096);
  assert.equal(state['conv-compact'].warnedLevel, 0);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('emits context warning at >=60% and deduplicates same level', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-ctx-'));
  const { server, addr } = await startMockLsServer({
    quotaGroups: [{ buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 0.8 }] }],
    usage: { inputTokens: 100000, cacheReadTokens: 250000 }, // 350k / 512k = 68%
  });

  try {
    const out1 = await runHook(
      {
        conversationId: 'conv-warn',
        lastUserInput: 'hello',
        modelName: 'gemini-3-pro',
        artifactDirectoryPath: tmpDir,
      },
      { ANTIGRAVITY_LS_ADDRESS: addr, AGY_QUOTA_CACHE_TTL_MS: '1' }
    );
    assert.ok(out1.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown.includes('350k / 512k'));

    const out2 = await runHook(
      {
        conversationId: 'conv-warn',
        lastUserInput: 'next',
        modelName: 'gemini-3-pro',
        artifactDirectoryPath: tmpDir,
      },
      { ANTIGRAVITY_LS_ADDRESS: addr, AGY_QUOTA_CACHE_TTL_MS: '1' }
    );
    assert.deepEqual(out2, {});
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('trips hard quota circuit breaker at <=5% and respects bypass commands', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-quota-'));
  const { server, addr } = await startMockLsServer({
    quotaGroups: [
      {
        buckets: [
          { bucketId: 'gemini-5h', remainingFraction: 0.7 },
          { bucketId: '3p-weekly', remainingFraction: 0.04 },
        ],
      },
    ],
    usage: { inputTokens: 10000, cacheReadTokens: 0 },
  });

  try {
    // 3p model hits 3p-weekly (4% <= 5%) -> terminate
    const blocked = await runHook(
      {
        conversationId: 'conv-quota',
        lastUserInput: 'run task',
        modelName: 'claude-sonnet-4',
        artifactDirectoryPath: tmpDir,
      },
      { ANTIGRAVITY_LS_ADDRESS: addr, AGY_QUOTA_CACHE_TTL_MS: '1' }
    );
    assert.equal(blocked.terminationBehavior, 'terminate');
    assert.ok(blocked.injectSteps?.[0]?.errorMessage?.userMessage.includes('3p-weekly'));

    // Bypass commands pass through even when quota <= 5% (including prefixed phrases and 强制执行)
    for (const cmd of ['准备换号', '推吧 强制执行', '强制执行', '强制继续']) {
      const bypassed = await runHook(
        {
          conversationId: 'conv-quota',
          lastUserInput: cmd,
          modelName: 'claude-sonnet-4',
          artifactDirectoryPath: tmpDir,
        },
        { ANTIGRAVITY_LS_ADDRESS: addr, AGY_QUOTA_CACHE_TTL_MS: '1' }
      );
      assert.deepEqual(bypassed, {});
    }
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ignores stale pre-compact generatorMetadata on the turn right after /compact', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-postcompact-'));
  const transcript = path.join(tmpDir, 'transcript.jsonl');
  fs.writeFileSync(transcript, 'x'.repeat(4096), 'utf8');

  let generatorMetadata = [{ chatModel: { usage: { inputTokens: 11000, cacheReadTokens: 300000 } } }];
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.endsWith('/RetrieveUserQuotaSummary')) {
      res.end(JSON.stringify({ response: { groups: [{ buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 0.9 }] }] } }));
      return;
    }
    if (req.url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
      res.end(JSON.stringify({ generatorMetadata }));
      return;
    }
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = `127.0.0.1:${server.address().port}`;

  try {
    // 1. Pre-compact warning at 311k
    const warnOut = await runHook(
      { conversationId: 'conv-pc', lastUserInput: 'hi', modelName: 'gemini-3-pro', artifactDirectoryPath: tmpDir, transcriptPath: transcript },
      { ANTIGRAVITY_LS_ADDRESS: addr, AGY_QUOTA_CACHE_TTL_MS: '1' }
    );
    assert.ok(warnOut.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown.includes('311k / 512k'));

    // 2. User runs /compact
    const compactOut = await runHook(
      { conversationId: 'conv-pc', lastUserInput: 'compact', modelName: 'gemini-3-pro', artifactDirectoryPath: tmpDir, transcriptPath: transcript },
      { ANTIGRAVITY_LS_ADDRESS: addr, AGY_QUOTA_CACHE_TTL_MS: '1' }
    );
    assert.deepEqual(compactOut, {});

    // 3. Immediately after /compact, LS still returns stale 311k (or 1 summarization entry of 311k)
    generatorMetadata = [
      { chatModel: { usage: { inputTokens: 11000, cacheReadTokens: 300000 } } },
      { chatModel: { usage: { inputTokens: 311000, cacheReadTokens: 0 } } },
    ];
    const nextOut = await runHook(
      { conversationId: 'conv-pc', lastUserInput: 'continue', modelName: 'gemini-3-pro', artifactDirectoryPath: tmpDir, transcriptPath: transcript },
      { ANTIGRAVITY_LS_ADDRESS: addr, AGY_QUOTA_CACHE_TTL_MS: '1' }
    );
    assert.deepEqual(nextOut, {});

    // 4. Once real post-compact turn completes at 54.7k, awaitingPostCompact clears
    generatorMetadata.push({ chatModel: { usage: { inputTokens: 4700, cacheReadTokens: 50000 } } });
    const postOut = await runHook(
      { conversationId: 'conv-pc', lastUserInput: 'next', modelName: 'gemini-3-pro', artifactDirectoryPath: tmpDir, transcriptPath: transcript },
      { ANTIGRAVITY_LS_ADDRESS: addr, AGY_QUOTA_CACHE_TTL_MS: '1' }
    );
    assert.deepEqual(postOut, {});
    const state = JSON.parse(fs.readFileSync(path.join(tmpDir, 'scratch', '.context_guard_state.json'), 'utf8'));
    assert.equal(state['conv-pc'].awaitingPostCompact, false);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('suppresses false alarm after auto-compaction checkpoint step', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-autocompact-'));
  const transcript = path.join(tmpDir, 'transcript.jsonl');
  fs.writeFileSync(transcript, 'x'.repeat(4096), 'utf8');

  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.endsWith('/RetrieveUserQuotaSummary')) {
      res.end(JSON.stringify({ response: { groups: [{ buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 0.9 }] }] } }));
      return;
    }
    if (req.url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
      res.end(
        JSON.stringify({
          generatorMetadata: [
            { stepIndices: [10], chatModel: { usage: { inputTokens: 8000, cacheReadTokens: 450000 } } },
          ],
        })
      );
      return;
    }
    if (req.url.endsWith('/GetCascadeTrajectorySteps')) {
      res.end(
        JSON.stringify({
          steps: [
            {
              type: 'CORTEX_STEP_TYPE_CHECKPOINT',
              metadata: { sourceTrajectoryStepInfo: { stepIndex: 11 } },
              checkpoint: { summary: 'compacted' },
            },
          ],
        })
      );
      return;
    }
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = `127.0.0.1:${server.address().port}`;

  try {
    const out = await runHook(
      {
        conversationId: 'conv-auto-pc',
        lastUserInput: '继续',
        modelName: 'gemini-3-pro',
        artifactDirectoryPath: tmpDir,
        transcriptPath: transcript,
      },
      { ANTIGRAVITY_LS_ADDRESS: addr, AGY_QUOTA_CACHE_TTL_MS: '1' }
    );
    assert.deepEqual(out, {});
    const state = JSON.parse(fs.readFileSync(path.join(tmpDir, 'scratch', '.context_guard_state.json'), 'utf8'));
    assert.equal(state['conv-auto-pc'].awaitingPostCompact, true);
    assert.equal(state['conv-auto-pc'].warnedLevel, 0);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
