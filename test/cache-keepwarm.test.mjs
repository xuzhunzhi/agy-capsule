import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCacheKeepWarmManager, defaultCheckIdle } from '../agy-capsule/sidecars/agy_capsule/cache_keepwarm.mjs';
import { createSettingsStore, DEFAULT_SETTINGS } from '../agy-capsule/sidecars/agy_capsule/settings.mjs';
import { createPresentation } from '../agy-capsule/sidecars/agy_capsule/ui.mjs';
import { toView } from '../agy-capsule/sidecars/agy_capsule/deck_injector.mjs';
import { startPanel } from '../agy-capsule/sidecars/agy_capsule/server.mjs';

function makeSnapshot(overrides = {}) {
  return {
    contextTokens: 200_000,
    cachedIn: 190_000,
    uncachedIn: 10_000,
    contextRequestIndex: 10,
    lastStepEpochMs: 1_000_000,
    turnMetrics: { state: 'completed', endedAtMs: 1_000_000 },
    turnSpeed: { hasActiveStep: false },
    requestError: { kind: 'none' },
    ...overrides,
  };
}

test('rejects arming when context is below keepWarmMinContextK', () => {
  const mgr = createCacheKeepWarmManager({
    getPrefs: () => ({ ...DEFAULT_SETTINGS, keepWarmMinContextK: 150 }),
    readSnapshot: () => makeSnapshot({ contextTokens: 120_000 }),
    autoStart: false,
  });
  const res = mgr.start('conv-1');
  assert.equal(res.ok, false);
  assert.equal(res.armed, false);
  assert.equal(res.reason, 'low_context');
  assert.equal(res.stopReason, 'low_context');
});

test('arms, waits for interval, skips while busy or non-idle, and fires keep-warm ping when due', async () => {
  let nowMs = 1_000_000;
  let snapshot = makeSnapshot({ lastStepEpochMs: 1_000_000, turnMetrics: { state: 'completed', endedAtMs: 1_000_000 } });
  let idle = true;
  const sent = [];

  const mgr = createCacheKeepWarmManager({
    getPrefs: () => ({ ...DEFAULT_SETTINGS, keepWarmIntervalMin: 5, keepWarmMaxPings: 3, keepWarmMinContextK: 100 }),
    readSnapshot: () => snapshot,
    checkIdle: async () => idle,
    sendMessage: async (convId, message) => { sent.push({ convId, message, at: nowMs }); },
    now: () => nowMs,
    autoStart: false,
  });

  const armed = mgr.start('conv-1');
  assert.equal(armed.ok, true);
  assert.equal(armed.armed, true);
  assert.equal(armed.nextPingAt, 1_300_000);

  // Before 5 minutes elapsed -> does not fire
  nowMs = 1_299_000;
  await mgr.tick();
  assert.equal(sent.length, 0);

  // Due, but SQLite shows running -> does not fire
  nowMs = 1_300_000;
  snapshot = makeSnapshot({ turnMetrics: { state: 'running', endedAtMs: null } });
  await mgr.tick();
  assert.equal(sent.length, 0);
  assert.equal(mgr.status('conv-1').nextPingAt, null);

  // SQLite completed, but ConversationService reports non-idle -> defers
  snapshot = makeSnapshot({ lastStepEpochMs: 1_000_000, turnMetrics: { state: 'completed', endedAtMs: 1_000_000 } });
  idle = false;
  await mgr.tick();
  assert.equal(sent.length, 0);

  // Idle & due -> fires ping
  idle = true;
  await mgr.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].convId, 'conv-1');
  assert.equal(sent[0].message, DEFAULT_SETTINGS.keepWarmPrompt);
  assert.equal(mgr.status('conv-1').pendingPing, true);
  assert.equal(mgr.status('conv-1').pingsSent, 1);
});

test('stops automatically on max_pings and resets counter when user interacts', async () => {
  let nowMs = 1_000_000;
  let snapshot = makeSnapshot({ contextRequestIndex: 10, lastStepEpochMs: 1_000_000, turnMetrics: { state: 'completed', endedAtMs: 1_000_000 } });
  const sent = [];

  const mgr = createCacheKeepWarmManager({
    getPrefs: () => ({ ...DEFAULT_SETTINGS, keepWarmIntervalMin: 4, keepWarmMaxPings: 2, keepWarmMinHitPct: 50 }),
    readSnapshot: () => snapshot,
    checkIdle: async () => true,
    sendMessage: async (convId) => { sent.push(convId); },
    now: () => nowMs,
    autoStart: false,
  });

  mgr.start('conv-2');

  // Ping #1
  nowMs += 4 * 60_000;
  await mgr.tick();
  assert.equal(sent.length, 1);
  snapshot = makeSnapshot({
    contextRequestIndex: 11,
    contextTokens: 202_000,
    cachedIn: 196_000,
    lastStepEpochMs: nowMs + 2000,
    turnMetrics: { state: 'completed', endedAtMs: nowMs + 2000 },
  });
  nowMs += 3000;
  await mgr.tick();
  assert.equal(mgr.status('conv-2').pendingPing, false);
  assert.equal(mgr.status('conv-2').armed, true);
  assert.equal(mgr.status('conv-2').lastPingHitPct, 97);

  // User sends a new turn before ping #2 -> pingsSent resets to 0
  snapshot = makeSnapshot({
    contextRequestIndex: 12,
    contextTokens: 215_000,
    cachedIn: 208_000,
    lastStepEpochMs: nowMs + 5000,
    turnMetrics: { state: 'completed', endedAtMs: nowMs + 5000 },
  });
  nowMs += 6000;
  await mgr.tick();
  assert.equal(mgr.status('conv-2').pingsSent, 0);

  // Now do 2 consecutive idle pings -> should stop at max_pings
  nowMs = snapshot.lastStepEpochMs + 4 * 60_000;
  await mgr.tick();
  assert.equal(sent.length, 2);
  snapshot = makeSnapshot({
    contextRequestIndex: 13,
    contextTokens: 217_000,
    cachedIn: 210_000,
    lastStepEpochMs: nowMs + 2000,
    turnMetrics: { state: 'completed', endedAtMs: nowMs + 2000 },
  });
  await mgr.tick();
  assert.equal(mgr.status('conv-2').pingsSent, 1);
  assert.equal(mgr.status('conv-2').armed, true);

  nowMs = snapshot.lastStepEpochMs + 4 * 60_000;
  await mgr.tick();
  assert.equal(sent.length, 3);
  snapshot = makeSnapshot({
    contextRequestIndex: 14,
    contextTokens: 219_000,
    cachedIn: 215_000,
    lastStepEpochMs: nowMs + 2000,
    turnMetrics: { state: 'completed', endedAtMs: nowMs + 2000 },
  });
  await mgr.tick();
  assert.equal(mgr.status('conv-2').armed, false);
  assert.equal(mgr.status('conv-2').stopReason, 'max_pings');
});

test('circuit-breaks on cold_miss, request_error, send_failed, and ping timeout', async () => {
  let nowMs = 1_000_000;
  let snapshot = makeSnapshot({ contextRequestIndex: 5 });
  let shouldFailSend = false;

  const mgr = createCacheKeepWarmManager({
    getPrefs: () => ({ ...DEFAULT_SETTINGS, keepWarmIntervalMin: 5, keepWarmMaxPings: 5, keepWarmMinHitPct: 60 }),
    readSnapshot: () => snapshot,
    checkIdle: async () => true,
    sendMessage: async () => { if (shouldFailSend) throw new Error('agentapi offline'); },
    now: () => nowMs,
    pingTimeoutMs: 60_000,
    autoStart: false,
  });

  // 1. cold_miss
  mgr.start('c-cold');
  nowMs += 5 * 60_000;
  await mgr.tick();
  snapshot = makeSnapshot({ contextRequestIndex: 6, contextTokens: 200_000, cachedIn: 20_000 }); // 10% hit
  await mgr.tick();
  assert.equal(mgr.status('c-cold').armed, false);
  assert.equal(mgr.status('c-cold').stopReason, 'cold_miss');
  assert.equal(mgr.status('c-cold').lastPingHitPct, 10);

  // 2. request_error
  snapshot = makeSnapshot({ contextRequestIndex: 7, lastStepEpochMs: nowMs });
  mgr.start('c-err');
  nowMs += 5 * 60_000;
  await mgr.tick();
  snapshot = makeSnapshot({ contextRequestIndex: 8, requestError: { kind: 'rate_limited' } });
  await mgr.tick();
  assert.equal(mgr.status('c-err').armed, false);
  assert.equal(mgr.status('c-err').stopReason, 'request_error');

  // 3. send_failed
  snapshot = makeSnapshot({ contextRequestIndex: 9, lastStepEpochMs: nowMs });
  mgr.start('c-send');
  shouldFailSend = true;
  nowMs += 5 * 60_000;
  await mgr.tick();
  assert.equal(mgr.status('c-send').armed, false);
  assert.equal(mgr.status('c-send').stopReason, 'send_failed');
  assert.match(mgr.status('c-send').lastError, /agentapi offline/);

  // 4. ping timeout
  shouldFailSend = false;
  snapshot = makeSnapshot({ contextRequestIndex: 10, lastStepEpochMs: nowMs });
  mgr.start('c-timeout');
  nowMs += 5 * 60_000;
  await mgr.tick();
  assert.equal(mgr.status('c-timeout').pendingPing, true);
  nowMs += 60_000;
  await mgr.tick();
  assert.equal(mgr.status('c-timeout').armed, false);
  assert.equal(mgr.status('c-timeout').stopReason, 'send_failed');
  assert.equal(mgr.status('c-timeout').lastError, 'ping timeout');
});

test('defaultCheckIdle inspects ConversationService runState and falls back cleanly', async () => {
  const env = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4321', ANTIGRAVITY_CSRF_TOKEN: 'tok' };
  assert.equal(await defaultCheckIdle('c1', { env, fetchImpl: async () => new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_RUNNING' } } }), { status: 200 }) }), false);
  assert.equal(await defaultCheckIdle('c1', { env, fetchImpl: async () => new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_CANCELLING' } } }), { status: 200 }) }), false);
  assert.equal(await defaultCheckIdle('c1', { env, fetchImpl: async () => new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }), { status: 200 }) }), true);
  assert.equal(await defaultCheckIdle('c1', { env, fetchImpl: async () => { throw new Error('network'); } }), true);
});

test('keepWarm settings validate ranges and prompt, and UI presentation renders keepWarmView', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-kw-settings-'));
  try {
    const store = createSettingsStore(join(dir, 'settings.json'));
    store.update({
      keepWarmIntervalMin: 6,
      keepWarmMaxPings: 4,
      keepWarmMinContextK: 150,
      keepWarmMinHitPct: 60,
      keepWarmPrompt: '  ping ok  ',
    });
    const saved = store.read();
    assert.equal(saved.keepWarmIntervalMin, 6);
    assert.equal(saved.keepWarmMaxPings, 4);
    assert.equal(saved.keepWarmMinContextK, 150);
    assert.equal(saved.keepWarmMinHitPct, 60);
    assert.equal(saved.keepWarmPrompt, 'ping ok');

    store.update({
      keepWarmIntervalMin: 0,
      keepWarmMaxPings: 999,
      keepWarmMinContextK: 5,
      keepWarmMinHitPct: 100,
      keepWarmPrompt: '   ',
    });
    assert.deepEqual(store.read(), saved);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const ui = createPresentation();
  const activeView = ui.keepWarmView(
    { armed: true, eligible: true, pingsSent: 1, maxPings: 3, nextPingAt: 100_000 + 125_000 },
    ui.dictionaries['zh-CN'],
    100_000
  );
  assert.equal(activeView.visible, true);
  assert.equal(activeView.active, true);
  assert.equal(activeView.buttonText, '保温中');
  assert.equal(activeView.compactButtonText, '保温中 02:05');
  assert.equal(activeView.statusText, '下次 02:05 · 1/3');

  const view = toView({
    conversationId: 'conv-abc',
    contextTokens: 200_000,
    maxContextTokens: 1_000_000,
    keepWarm: { armed: true, eligible: true, pingsSent: 0, maxPings: 3, nextPingAt: Date.now() + 60_000 },
  });
  assert.equal(view.conversationId, 'conv-abc');
  assert.equal(view.keepWarm.armed, true);
});

test('POST /api/keep-warm is registered as a protected POST route', async () => {
  const routes = new Map();
  class SidecarApp {
    api(path, fn, method = 'POST') { routes.set(method + ' ' + path, fn); }
    page() {}
    run() {}
  }
  await startPanel(() => ({ SidecarApp }), { ANTIGRAVITY_SIDECAR_UI_TOKEN: 'fixture' });
  assert.ok(routes.has('POST /api/keep-warm'));
  assert.deepEqual([...routes.keys()].filter(k => k.startsWith('GET ')), ['GET /api/context']);
});
