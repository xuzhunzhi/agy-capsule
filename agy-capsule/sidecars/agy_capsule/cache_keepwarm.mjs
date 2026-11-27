import { DEFAULT_SETTINGS } from './settings.mjs';
import { runAgentApi } from './host_bridge.mjs';
import { loopbackFetch } from './loopback_fetch.mjs';

const VALID_CONVERSATION_ID = /^[0-9a-zA-Z_-]+$/;
const ACTIVE_RUN_STATES = new Set(['RUN_STATE_RUNNING', 'RUN_STATE_CANCELLING']);

/**
 * Queries Antigravity's ConversationService to confirm a conversation is not
 * actively running or cancelling. Falls back to `true` when unavailable so
 * SQLite snapshot checks still govern safely.
 */
export async function defaultCheckIdle(conversationId, { env = process.env, fetchImpl = loopbackFetch } = {}) {
  const lsAddr = env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) return true;
  try {
    const res = await fetchImpl(`http://${lsAddr}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ conversationId }),
      redirect: 'error',
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return true;
    const data = await res.json();
    const runState = data?.conversation?.state?.runState ?? data?.state?.runState;
    return !ACTIVE_RUN_STATES.has(runState);
  } catch {
    return true;
  }
}

function isValidId(id) {
  return typeof id === 'string' && VALID_CONVERSATION_ID.test(id);
}

function isSnapshotBusy(snapshot) {
  const state = snapshot?.turnMetrics?.state;
  return state === 'running' || state === 'queued' || snapshot?.turnSpeed?.hasActiveStep === true;
}

function hasSnapshotError(snapshot) {
  const kind = snapshot?.requestError?.kind;
  return Boolean(kind && kind !== 'none');
}

function computeLastActivityMs(snapshot, session) {
  return Math.max(snapshot?.lastStepEpochMs || 0, snapshot?.turnMetrics?.endedAtMs || 0, session?.lastPingAt || 0);
}

/**
 * Manages opt-in, circuit-broken cache keep-warm pings per conversation.
 */
export function createCacheKeepWarmManager({
  getPrefs = () => DEFAULT_SETTINGS,
  readSnapshot = () => null,
  sendMessage = (conversationId, message) => runAgentApi(['send-message', conversationId, message]),
  checkIdle = defaultCheckIdle,
  now = Date.now,
  pollMs = 5000,
  pingTimeoutMs = 180_000,
  autoStart = true,
} = {}) {
  const sessions = new Map();
  let timer = null;
  let ticking = null;
  let stopped = false;

  const readPrefs = () => ({ ...DEFAULT_SETTINGS, ...(getPrefs?.() || {}) });

  const getOrCreateSession = (conversationId) => {
    let session = sessions.get(conversationId);
    if (!session) {
      session = {
        armed: false,
        pingsSent: 0,
        pendingPing: false,
        lastPingAt: null,
        lastPingBaselineRequestIndex: null,
        lastSeenRequestIndex: null,
        lastPingHitPct: null,
        nextPingAt: null,
        stopReason: '',
        lastError: '',
      };
      sessions.set(conversationId, session);
    }
    return session;
  };

  const disarm = (session, reason, error = '') => {
    session.armed = false;
    session.pendingPing = false;
    session.nextPingAt = null;
    session.stopReason = reason;
    session.lastError = error;
  };

  function status(conversationId, providedSnapshot = undefined) {
    const prefs = readPrefs();
    const minContextK = prefs.keepWarmMinContextK;
    const intervalMin = prefs.keepWarmIntervalMin;
    const maxPings = prefs.keepWarmMaxPings;
    const minHitPct = prefs.keepWarmMinHitPct;

    if (!isValidId(conversationId)) {
      return {
        armed: false,
        pendingPing: false,
        pingsSent: 0,
        maxPings,
        intervalMin,
        minContextK,
        minHitPct,
        nextPingAt: null,
        lastPingAt: null,
        lastPingHitPct: null,
        stopReason: '',
        lastError: '',
        eligible: false,
        reason: 'no_conversation',
      };
    }

    const session = sessions.get(conversationId);
    const snapshot = providedSnapshot !== undefined ? providedSnapshot : readSnapshot(conversationId);
    const minTokens = minContextK * 1000;
    const eligible = Boolean(snapshot && snapshot.contextTokens >= minTokens);
    const busy = isSnapshotBusy(snapshot);
    let nextPingAt = session?.nextPingAt ?? null;
    if (session?.armed && !session.pendingPing && !busy && snapshot) {
      const lastActivity = computeLastActivityMs(snapshot, session);
      if (lastActivity > 0) nextPingAt = lastActivity + intervalMin * 60_000;
    } else if (session?.armed && (busy || session.pendingPing)) {
      nextPingAt = null;
    }

    return {
      armed: session?.armed === true,
      pendingPing: session?.pendingPing === true,
      pingsSent: session?.pingsSent ?? 0,
      maxPings,
      intervalMin,
      minContextK,
      minHitPct,
      nextPingAt,
      lastPingAt: session?.lastPingAt ?? null,
      lastPingHitPct: session?.lastPingHitPct ?? null,
      stopReason: session?.stopReason ?? '',
      lastError: session?.lastError ?? '',
      eligible,
      reason: eligible ? '' : snapshot ? 'low_context' : 'no_snapshot',
    };
  }

  function start(conversationId) {
    if (!isValidId(conversationId)) return { ok: false, ...status(conversationId) };
    const prefs = readPrefs();
    const snapshot = readSnapshot(conversationId);
    const minTokens = prefs.keepWarmMinContextK * 1000;
    if (snapshot && snapshot.contextTokens < minTokens) {
      const session = getOrCreateSession(conversationId);
      disarm(session, 'low_context');
      return { ok: false, ...status(conversationId) };
    }
    const session = getOrCreateSession(conversationId);
    session.armed = true;
    session.pingsSent = 0;
    session.pendingPing = false;
    session.stopReason = '';
    session.lastError = '';
    session.lastSeenRequestIndex = snapshot?.contextRequestIndex ?? null;
    const lastActivity = computeLastActivityMs(snapshot, session);
    session.nextPingAt = !isSnapshotBusy(snapshot) && lastActivity > 0
      ? lastActivity + prefs.keepWarmIntervalMin * 60_000
      : null;
    return { ok: true, ...status(conversationId) };
  }

  function stop(conversationId, reason = 'manual') {
    if (!isValidId(conversationId)) return { ok: false, ...status(conversationId) };
    const session = getOrCreateSession(conversationId);
    disarm(session, reason);
    return { ok: true, ...status(conversationId) };
  }

  function toggle(conversationId) {
    if (!isValidId(conversationId)) return { ok: false, ...status(conversationId) };
    const session = sessions.get(conversationId);
    return session?.armed ? stop(conversationId, 'manual') : start(conversationId);
  }

  async function firePing(conversationId, session, snapshot, prefs) {
    session.pendingPing = true;
    session.lastPingAt = now();
    session.lastPingBaselineRequestIndex = snapshot?.contextRequestIndex ?? null;
    session.pingsSent += 1;
    session.nextPingAt = null;
    try {
      await sendMessage(conversationId, prefs.keepWarmPrompt);
    } catch (err) {
      session.pendingPing = false;
      disarm(session, 'send_failed', String(err?.message || err || 'send failed').slice(0, 120));
    }
  }

  async function pingNow(conversationId) {
    if (!isValidId(conversationId)) return { ok: false, ...status(conversationId) };
    const prefs = readPrefs();
    const snapshot = readSnapshot(conversationId);
    if (!snapshot || snapshot.contextTokens < prefs.keepWarmMinContextK * 1000) {
      return { ok: false, ...status(conversationId) };
    }
    const session = getOrCreateSession(conversationId);
    if (session.pendingPing || isSnapshotBusy(snapshot)) {
      return { ok: false, ...status(conversationId) };
    }
    if (hasSnapshotError(snapshot)) {
      disarm(session, 'request_error');
      return { ok: false, ...status(conversationId) };
    }
    const idle = await checkIdle(conversationId);
    if (!idle) return { ok: false, ...status(conversationId) };
    session.stopReason = '';
    session.lastError = '';
    await firePing(conversationId, session, snapshot, prefs);
    return { ok: !session.stopReason, ...status(conversationId) };
  }

  async function runTick() {
    if (stopped) return;
    const prefs = readPrefs();
    const minTokens = prefs.keepWarmMinContextK * 1000;

    for (const [conversationId, session] of sessions) {
      if (stopped || !session.armed) continue;
      const snapshot = readSnapshot(conversationId);
      if (!snapshot) continue;
      const busy = isSnapshotBusy(snapshot);

      if (session.pendingPing) {
        const requestCompleted = !busy && snapshot.contextRequestIndex !== null
          && snapshot.contextRequestIndex !== session.lastPingBaselineRequestIndex;
        if (requestCompleted) {
          session.pendingPing = false;
          session.lastSeenRequestIndex = snapshot.contextRequestIndex;
          if (hasSnapshotError(snapshot)) {
            disarm(session, 'request_error');
            continue;
          }
          const hitPct = snapshot.contextTokens > 0
            ? Math.round((snapshot.cachedIn / snapshot.contextTokens) * 100)
            : 0;
          session.lastPingHitPct = hitPct;
          if (hitPct < prefs.keepWarmMinHitPct) {
            disarm(session, 'cold_miss');
            continue;
          }
          if (session.pingsSent >= prefs.keepWarmMaxPings) {
            disarm(session, 'max_pings');
            continue;
          }
          const lastActivity = computeLastActivityMs(snapshot, session);
          session.nextPingAt = lastActivity > 0 ? lastActivity + prefs.keepWarmIntervalMin * 60_000 : null;
        } else if (session.lastPingAt !== null && now() - session.lastPingAt >= pingTimeoutMs) {
          disarm(session, 'send_failed', 'ping timeout');
        }
        continue;
      }

      if (snapshot.contextTokens > 0 && snapshot.contextTokens < minTokens) {
        disarm(session, 'low_context');
        continue;
      }

      if (session.lastSeenRequestIndex !== null && snapshot.contextRequestIndex !== null
        && snapshot.contextRequestIndex !== session.lastSeenRequestIndex) {
        session.pingsSent = 0;
        session.lastSeenRequestIndex = snapshot.contextRequestIndex;
      }

      if (busy) {
        session.nextPingAt = null;
        continue;
      }

      if (hasSnapshotError(snapshot)) {
        disarm(session, 'request_error');
        continue;
      }

      const lastActivity = computeLastActivityMs(snapshot, session);
      if (lastActivity <= 0) {
        session.nextPingAt = null;
        continue;
      }
      const dueAt = lastActivity + prefs.keepWarmIntervalMin * 60_000;
      session.nextPingAt = dueAt;
      if (now() < dueAt) continue;

      if (session.pingsSent >= prefs.keepWarmMaxPings) {
        disarm(session, 'max_pings');
        continue;
      }

      const idle = await checkIdle(conversationId);
      if (!idle) {
        session.nextPingAt = null;
        continue;
      }

      await firePing(conversationId, session, snapshot, prefs);
    }
  }

  function tick() {
    if (ticking) return ticking;
    ticking = runTick().finally(() => { ticking = null; });
    return ticking;
  }

  function stopAll() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  if (autoStart) {
    timer = setInterval(() => { void tick(); }, pollMs);
    timer.unref?.();
  }

  return { start, stop, toggle, pingNow, status, tick, stopAll };
}
