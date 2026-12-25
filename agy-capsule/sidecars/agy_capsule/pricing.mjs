const PAREN_SUFFIX_RE = /\s*\([^)]*\)\s*$/;
const SLUG_SUFFIX_RE = /(?:-(?:thinking|tiered|off|minimal|low|medium|high|xhigh|extra|max))+$/i;

export const MODEL_PRICING = [
  {
    id: 'gemini-4-hydrogen',
    match: key => key.includes('gemini-4-hydrogen') || key.includes('gemini-hydrogen'),
    input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5,
  },
  {
    id: 'gemini-4-helium',
    match: key => key.includes('gemini-4-helium') || key.includes('gemini-helium'),
    input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5,
  },
  {
    id: 'gemini-4-neon',
    match: key => key.includes('gemini-4-neon') || key.includes('gemini-neon'),
    input: 3.0, cacheRead: 0.15, cacheWrite: 3.0, output: 15.0,
  },
  {
    id: 'gemini-4-argon',
    match: key => key.includes('gemini-4-argon') || key.includes('gemini-argon'),
    introUntil: Date.UTC(2026, 10, 30, 23, 59, 59, 999),
    intro: { input: 2.0, cacheRead: 0.1, cacheWrite: 2.0, output: 10.0 },
    input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0,
  },
  {
    id: 'gemini-4-carbon',
    match: key => key.includes('gemini-4-carbon') || key.includes('gemini-carbon'),
    introUntil: Date.UTC(2026, 10, 30, 23, 59, 59, 999),
    intro: { input: 2.0, cacheRead: 0.1, cacheWrite: 2.0, output: 10.0 },
    input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0,
  },
  {
    id: 'gemini-3.8-flash',
    match: key => key.includes('gemini-3-8-flash'),
    introUntil: Date.UTC(2026, 11, 31, 23, 59, 59, 999),
    intro: { input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75 },
    input: 1.5, cacheRead: 0.15, cacheWrite: 1.5, output: 7.5,
  },
  {
    id: 'gemini-3.5-flash-lite',
    match: key => key.includes('gemini-3-5-flash-lite') || key.includes('gemini-2-5-flash-lite'),
    input: 0.1, cacheRead: 0.01, cacheWrite: 0.1, output: 0.4,
  },
  {
    id: 'gemini-3-flash',
    match: key => key.includes('gemini-3-6-flash') || key.includes('gemini-3-5-flash') || key.includes('gemini-3-flash'),
    input: 0.5, cacheRead: 0.05, cacheWrite: 0.5, output: 3.0,
  },
  {
    id: 'gemini-3-pro',
    match: key => key.includes('gemini-3-1-pro') || key.includes('gemini-3-pro'),
    input: 2.0, cacheRead: 0.2, cacheWrite: 2.0, output: 12.0,
    longContextThreshold: 200_000,
    long: { input: 4.0, cacheRead: 0.4, cacheWrite: 4.0, output: 18.0 },
  },
  {
    id: 'gemini-2.5-pro',
    match: key => key.includes('gemini-2-5-pro'),
    input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0,
    longContextThreshold: 200_000,
    long: { input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 15.0 },
  },
  {
    id: 'gemini-2.5-flash',
    match: key => key.includes('gemini-2-5-flash'),
    input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 2.5,
  },
  {
    id: 'claude-opus-4.5+',
    match: key => /claude-opus-4-[56]\b/.test(key) || /claude-4-[56]-opus\b/.test(key),
    input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0,
  },
  {
    id: 'claude-opus-4',
    match: key => /claude-opus-4(?:-[01])?\b/.test(key) || /claude-4(?:-[01])?-opus\b/.test(key),
    input: 15.0, cacheRead: 1.5, cacheWrite: 18.75, output: 75.0,
  },
  {
    id: 'claude-sonnet-4',
    match: key => /claude-sonnet-4(?:-[056])?\b/.test(key) || /claude-4(?:-[056])?-sonnet\b/.test(key),
    input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0,
    longContextThreshold: 200_000,
    long: { input: 6.0, cacheRead: 0.6, cacheWrite: 7.5, output: 22.5 },
  },
  {
    id: 'claude-haiku-4.5',
    match: key => /claude-haiku-4-5\b/.test(key) || /claude-4-5-haiku\b/.test(key),
    input: 1.0, cacheRead: 0.1, cacheWrite: 1.25, output: 5.0,
  },
  {
    id: 'gpt-5',
    match: key => /\bgpt-5(?:\.[0-9]+)?(?:-|$)/.test(key.replace(/-([0-9])/g, '.$1')) || /^gpt-5(?:-\d+)?(?:-codex)?\b/.test(key),
    input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0,
  },
];

export function normalizeModelKey(raw) {
  let value = String(raw || '').trim().replace(/^models\//i, '').trim();
  if (!value) return '';
  while (PAREN_SUFFIX_RE.test(value)) value = value.replace(PAREN_SUFFIX_RE, '').trim();
  let key = value.toLowerCase().replace(/[\s._-]+/g, '-').replace(/^-+|-+$/g, '');
  key = key.replace(SLUG_SUFFIX_RE, '');
  return key;
}

export function resolveModelPricing(modelName, atMs = null) {
  const key = normalizeModelKey(modelName);
  if (!key) return null;
  const entry = MODEL_PRICING.find(item => item.match(key));
  if (!entry) return null;
  const ts = Number.isFinite(atMs) ? atMs : Date.now();
  const base = entry.intro && Number.isFinite(entry.introUntil) && ts <= entry.introUntil
    ? entry.intro
    : { input: entry.input, cacheRead: entry.cacheRead, cacheWrite: entry.cacheWrite, output: entry.output };
  return {
    id: entry.id,
    ...base,
    ...(entry.long ? { longContextThreshold: entry.longContextThreshold, long: entry.long } : {}),
  };
}

export function emptyCost() {
  return { usd: 0, uncachedUsd: 0, cacheReadUsd: 0, cacheWriteUsd: 0, outputUsd: 0, priced: 0, unpriced: 0 };
}

export function addCost(target, source) {
  if (!source) return target;
  target.usd += source.usd || 0;
  target.uncachedUsd += source.uncachedUsd || 0;
  target.cacheReadUsd += source.cacheReadUsd || 0;
  target.cacheWriteUsd += source.cacheWriteUsd || 0;
  target.outputUsd += source.outputUsd || 0;
  target.priced += source.priced || 0;
  target.unpriced += source.unpriced || 0;
  return target;
}

export function estimateRequestCost(request = {}) {
  const pricing = resolveModelPricing(request.model, request.at);
  if (!pricing) return { ...emptyCost(), unpriced: 1 };
  const uncached = Math.max(0, request.uncached || 0);
  const cacheRead = Math.max(0, request.cacheRead || 0);
  const cacheWrite = Math.max(0, request.cacheWrite || 0);
  const output = Math.max(0, request.output || 0);
  const promptTokens = uncached + cacheRead + cacheWrite;
  const rates = pricing.long && promptTokens > pricing.longContextThreshold ? pricing.long : pricing;
  const uncachedUsd = (uncached * rates.input) / 1e6;
  const cacheReadUsd = (cacheRead * rates.cacheRead) / 1e6;
  const cacheWriteUsd = (cacheWrite * rates.cacheWrite) / 1e6;
  const outputUsd = (output * rates.output) / 1e6;
  return {
    usd: uncachedUsd + cacheReadUsd + cacheWriteUsd + outputUsd,
    uncachedUsd,
    cacheReadUsd,
    cacheWriteUsd,
    outputUsd,
    priced: 1,
    unpriced: 0,
  };
}

export function formatUsd(amount) {
  const value = Number(amount || 0);
  if (!Number.isFinite(value) || value <= 0) return '$0.00';
  if (value < 0.005) return '<$0.01';
  if (value >= 1000) return '$' + Math.round(value).toLocaleString('en-US');
  if (value >= 100) return '$' + value.toFixed(1);
  return '$' + value.toFixed(2);
}
