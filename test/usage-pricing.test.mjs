import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { estimateRequestCost, formatUsd, normalizeModelKey, resolveModelPricing } from '../agy-capsule/sidecars/agy_capsule/pricing.mjs';
import { createUsageHistory, summarizeUsage } from '../agy-capsule/sidecars/agy_capsule/usage_history.mjs';
import { createUsagePresentation } from '../agy-capsule/sidecars/agy_capsule/usage_ui.mjs';
import { createPresentation } from '../agy-capsule/sidecars/agy_capsule/ui.mjs';
import { createSettingsStore, DEFAULT_SETTINGS } from '../agy-capsule/sidecars/agy_capsule/settings.mjs';

test('normalizes display names and slugs and resolves intro vs standard rates', () => {
  assert.equal(normalizeModelKey('Gemini 4 Hydrogen (Medium)'), 'gemini-4-hydrogen');
  assert.equal(normalizeModelKey('models/gemini-3.8-flash-tiered'), 'gemini-3-8-flash');
  assert.equal(normalizeModelKey('Claude Sonnet 4.6 (Thinking, High)'), 'claude-sonnet-4-6');
  assert.equal(normalizeModelKey('claude-opus-4-6-thinking-high'), 'claude-opus-4-6');

  const hydrogen = resolveModelPricing('Gemini 4 Hydrogen (Medium)');
  assert.equal(hydrogen.id, 'gemini-4-hydrogen');
  assert.equal(hydrogen.input, 1.5);
  assert.equal(hydrogen.cacheRead, 0.075);
  assert.equal(hydrogen.output, 7.5);

  // Intro pricing through Nov 30, 2026 vs Dec 1, 2026 standard pricing for Argon/Carbon
  const beforeDec = Date.UTC(2026, 10, 27, 12, 0, 0);
  const afterDec = Date.UTC(2026, 11, 1, 0, 0, 0);
  assert.equal(resolveModelPricing('Gemini 4 Argon (High)', beforeDec).input, 2.0);
  assert.equal(resolveModelPricing('Gemini 4 Argon (High)', afterDec).input, 4.0);
  assert.equal(resolveModelPricing('Gemini 4 Carbon (High)', beforeDec).output, 10.0);
  assert.equal(resolveModelPricing('Gemini 4 Carbon (High)', afterDec).output, 20.0);

  // 3.8 Flash intro through Dec 31, 2026 vs Jan 1, 2027
  const beforeJan = Date.UTC(2026, 11, 31, 23, 0, 0);
  const afterJan = Date.UTC(2027, 0, 1, 0, 0, 0);
  assert.equal(resolveModelPricing('gemini-3.8-flash-tiered', beforeJan).input, 0.75);
  assert.equal(resolveModelPricing('gemini-3.8-flash-tiered', afterJan).input, 1.5);

  // Renamed Gemini element models (without the "4" prefix) stay 1-to-1 synced with Gemini 4 pricing
  for (const element of ['Hydrogen', 'Helium', 'Neon', 'Argon', 'Carbon']) {
    assert.deepEqual(
      resolveModelPricing(`Gemini ${element} (High)`, beforeDec),
      resolveModelPricing(`Gemini 4 ${element} (High)`, beforeDec),
    );
    assert.deepEqual(
      resolveModelPricing(`Gemini ${element} (High)`, afterDec),
      resolveModelPricing(`Gemini 4 ${element} (High)`, afterDec),
    );
    assert.deepEqual(
      resolveModelPricing(`models/gemini-${element.toLowerCase()}-tiered`, afterDec),
      resolveModelPricing(`models/gemini-4-${element.toLowerCase()}-tiered`, afterDec),
    );
  }

  const helium = resolveModelPricing('Gemini Helium (High)');
  assert.equal(helium.id, 'gemini-4-helium');
  assert.equal(helium.input, 1.5);
  assert.equal(helium.cacheRead, 0.075);
  assert.equal(helium.output, 7.5);

  // Unknown model returns null without guessing
  assert.equal(resolveModelPricing('unknown-custom-model'), null);
});

test('estimateRequestCost handles cache rates, >200k tiered pricing, and unpriced models', () => {
  const hydrogen = estimateRequestCost({
    at: Date.UTC(2026, 10, 26, 12, 0, 0),
    model: 'Gemini 4 Hydrogen (High)',
    uncached: 100_000,
    cacheRead: 400_000,
    cacheWrite: 0,
    output: 10_000,
  });
  // 0.1 * 1.5 + 0.4 * 0.075 + 0.01 * 7.5 = 0.15 + 0.03 + 0.075 = 0.255
  assert.ok(Math.abs(hydrogen.usd - 0.255) < 1e-9);
  assert.equal(hydrogen.priced, 1);
  assert.equal(hydrogen.unpriced, 0);

  // Sonnet 4.6 <=200k vs >200k prompt threshold
  const sonnetShort = estimateRequestCost({
    model: 'Claude Sonnet 4.6 (Thinking)',
    uncached: 50_000,
    cacheRead: 100_000,
    cacheWrite: 50_000,
    output: 10_000,
  });
  // 200k prompt -> base rates: 0.05*3 + 0.1*0.3 + 0.05*3.75 + 0.01*15 = 0.15 + 0.03 + 0.1875 + 0.15 = 0.5175
  assert.ok(Math.abs(sonnetShort.usd - 0.5175) < 1e-9);

  const sonnetLong = estimateRequestCost({
    model: 'Claude Sonnet 4.6 (Thinking)',
    uncached: 50_000,
    cacheRead: 200_000,
    cacheWrite: 0,
    output: 10_000,
  });
  // 250k prompt > 200k -> long rates: 0.05*6 + 0.2*0.6 + 0.01*22.5 = 0.30 + 0.12 + 0.225 = 0.645
  assert.ok(Math.abs(sonnetLong.usd - 0.645) < 1e-9);

  const unknown = estimateRequestCost({ model: 'Future Mystery 9', uncached: 1000, cacheRead: 0, cacheWrite: 0, output: 100 });
  assert.equal(unknown.usd, 0);
  assert.equal(unknown.priced, 0);
  assert.equal(unknown.unpriced, 1);

  assert.equal(formatUsd(0), '$0.00');
  assert.equal(formatUsd(0.001), '<$0.01');
  assert.equal(formatUsd(12.345), '$12.35');
  assert.equal(formatUsd(123.45), '$123.5');
  assert.equal(formatUsd(1500.4), '$1,500');
});

test('summarizeUsage computes per-request tiered costs accurately when includeCost is enabled', () => {
  const noon = new Date(2026, 10, 26, 12).getTime();
  const requests = [
    { at: noon, id: 'r1', model: 'Gemini 3.1 Pro (High)', uncached: 100_000, cacheRead: 0, cacheWrite: 0, output: 0 },
    { at: noon + 1000, id: 'r2', model: 'Gemini 3.1 Pro (High)', uncached: 300_000, cacheRead: 0, cacheWrite: 0, output: 0 },
  ];
  const plain = summarizeUsage(requests);
  assert.equal('cost' in plain.days[0], false);

  const withCost = summarizeUsage(requests, { includeCost: true });
  // r1 (100k <= 200k): $0.20; r2 (300k > 200k): $1.20 => $1.40 total
  assert.ok(Math.abs(withCost.days[0].cost.usd - 1.4) < 1e-9);
  assert.equal(withCost.days[0].cost.priced, 2);
});

test('usage_ui renders equivalent API cost only when showCost is enabled and settings validate showUsageCost', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cost-settings-'));
  try {
    const store = createSettingsStore(join(dir, 'settings.json'));
    assert.equal(DEFAULT_SETTINGS.showUsageCost, false);
    store.update({ showUsageCost: true });
    assert.equal(store.read().showUsageCost, true);
    store.update({ showUsageCost: 'yes' });
    assert.equal(store.read().showUsageCost, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const ui = createPresentation();
  const usageUi = createUsagePresentation(ui.formatTokens, ui.escapeHtml);
  const noon = new Date(2026, 10, 26, 12).getTime();
  const data = summarizeUsage([
    { at: noon, id: 'r1', model: 'Gemini 4 Hydrogen (Medium)', uncached: 1_000_000, cacheRead: 2_000_000, cacheWrite: 0, output: 100_000 },
    { at: noon + 1000, id: 'r2', model: 'Mystery Model', uncached: 1000, cacheRead: 0, cacheWrite: 0, output: 0 },
  ], { includeCost: true });

  const plainAct = usageUi.activityHtml(data, { today: '2026-11-26', language: 'zh-CN', showCost: false });
  assert.doesNotMatch(plainAct, /usage-cost/);
  const costAct = usageUi.activityHtml(data, { today: '2026-11-26', language: 'zh-CN', showCost: true });
  // 1.50 + 0.15 + 0.75 = $2.40
  assert.match(costAct, /<small class="usage-cost">≈\$2\.40<\/small>/);
  assert.match(costAct, /等效 API 估算/);
  assert.match(costAct, /≈\$2\.40/);
  assert.match(costAct, /1 次未定价/);

  const costModels = usageUi.modelsHtml(data, { today: '2026-11-26', period: 'day', language: 'zh-CN', showCost: true });
  assert.match(costModels, /class="usage-model has-cost"/);
  assert.match(costModels, /<span class="usage-model-cost">≈\$2\.40<\/span>/);
  assert.match(costModels, /<span class="usage-model-cost">—<\/span>/);
});

test('createUsageHistory optionally tracks costs incrementally and keeps plain snapshots cost-free', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-usage-cost-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = ['z', 'a'].map(name => join(root, name));
  dirs.forEach(dir => mkdirSync(dir));
  const data = new Map();
  const put = (dir, name, rows) => {
    const path = join(dirs[dir], name + '.db');
    if (data.has(path)) appendFileSync(path, 'x');
    else writeFileSync(path, 'fixture');
    data.set(path, rows);
    return path;
  };
  const remove = path => { rmSync(path); data.delete(path); };
  const readRequests = path => data.get(path);
  const ordered = () => [...data].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([path, rows]) => rows.map(r => ({ ...r, source: r.source || path })));
  const expected = includeCost => ({ ...summarizeUsage(ordered(), { includeCost }), unread: 0 });
  const assertApprox = (actual, want) => {
    if (typeof want === 'number') {
      assert.ok(typeof actual === 'number' && Math.abs(actual - want) < 1e-9, `${actual} != ${want}`);
    } else if (Array.isArray(want)) {
      assert.equal(actual.length, want.length);
      want.forEach((value, i) => assertApprox(actual[i], value));
    } else if (want && typeof want === 'object') {
      assert.deepEqual(Object.keys(actual).sort(), Object.keys(want).sort());
      for (const key of Object.keys(want)) assertApprox(actual[key], want[key]);
    } else {
      assert.equal(actual, want);
    }
  };
  const day = new Date(2026, 10, 26, 12).getTime();
  const priced = (id, uncached, overrides = {}) => ({
    id, at: day, model: 'Gemini 4 Hydrogen (Medium)', uncached, cacheRead: 0, cacheWrite: 0, output: 0, ...overrides,
  });
  const unpriced = (id, uncached, overrides = {}) => ({
    id, at: day, model: 'Mystery Model', uncached, cacheRead: 0, cacheWrite: 0, output: 0, ...overrides,
  });
  const a = put(0, 'a', [
    priced('p1', 100_000, { output: 10_000 }),
    unpriced('u1', 5_000),
    priced('dup', 300, { output: 1_000 }),
    priced('', 7_000, { at: null }),
    unpriced('u-day2', 1_000, { at: day + 86400_000 }),
  ]);
  const b = put(1, 'b', [
    unpriced('u2', 2_000, { at: null }),
    priced('dup', 100),
  ]);
  const history = createUsageHistory({ directories: dirs, readRequests, includeCost: true });
  const first = await history.read();
  assertApprox(first, expected(true));
  for (const dayEntry of first.days) {
    assert.ok(dayEntry.cost && typeof dayEntry.cost.usd === 'number');
    for (const model of dayEntry.models) assert.ok(model.cost && typeof model.cost.usd === 'number');
  }
  assert.ok(first.undated.cost && typeof first.undated.cost.usd === 'number');
  assert.ok(first.days.reduce((sum, dayEntry) => sum + dayEntry.cost.unpriced, 0) > 0, 'unpriced models are counted');
  assert.ok(first.days.reduce((sum, dayEntry) => sum + dayEntry.cost.priced, 0) > 0, 'priced models are counted');
  assert.ok(first.undated.cost.unpriced > 0 && first.undated.cost.priced > 0);
  const oldSnapshot = structuredClone(first);

  // Replace one file: its costs update and the duplicate winner falls back to the other file.
  put(0, 'a', [
    priced('p1', 150_000, { output: 5_000 }),
    unpriced('u1', 10_000),
    priced('dup', 50), // loses to b's duplicate (100 tokens)
    unpriced('', 3_000, { at: null }),
  ]);
  const second = await history.read();
  assertApprox(second, expected(true));
  assert.ok(second.undated.cost.unpriced > 0);
  assert.deepEqual(first, oldSnapshot, 'earlier cost snapshots keep their own values');
  assert.notEqual(second.undated.cost, first.undated.cost, 'snapshot costs are copied, not shared');
  if (second.days[0] && first.days[0]) assert.notEqual(second.days[0].cost, first.days[0].cost);
  const secondSnapshot = structuredClone(second);

  // Delete a file: removed priced/unpriced contributions disappear and the winner changes again.
  remove(b);
  const third = await history.read();
  assertApprox(third, expected(true));
  assert.deepEqual(first, oldSnapshot);
  assert.deepEqual(second, secondSnapshot, 'intermediate cost snapshots also stay unchanged');

  // Deleting everything leaves zeroed cost buckets, not missing ones.
  remove(a);
  const empty = await history.read();
  assertApprox(empty, expected(true));
  assert.equal(empty.days.length, 0);
  assertApprox(empty.undated.cost, {
    usd: 0, uncachedUsd: 0, cacheReadUsd: 0, cacheWriteUsd: 0, outputUsd: 0, priced: 0, unpriced: 0,
  });

  // includeCost:false never exposes cost keys at any level.
  put(0, 'plain', [priced('plain-1', 10_000, { output: 1_000 }), unpriced('plain-2', 500), priced('', 1_000, { at: null })]);
  const plain = createUsageHistory({ directories: dirs, readRequests, includeCost: false });
  const plainResult = await plain.read();
  assert.deepEqual(plainResult, { ...summarizeUsage(ordered()), unread: 0 });
  const hasCostKey = value => {
    if (Array.isArray(value)) return value.some(hasCostKey);
    if (value && typeof value === 'object') {
      return Object.keys(value).includes('cost') || Object.values(value).some(hasCostKey);
    }
    return false;
  };
  assert.equal(hasCostKey(plainResult), false);
});
