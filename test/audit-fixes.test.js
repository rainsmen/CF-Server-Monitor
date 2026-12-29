import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Miniflare } from 'miniflare';

import {
  saveMetricsHistory,
  weeklyCleanup,
  getLatestMetrics,
  getLatestTimestampsForAllServers,
  getDashboardLatencyHistory
} from '../src/database/schema.js';
import { buildSparseHistoryQuery } from '../src/database/historySampling.js';
import { buildHistoryId, getHistoryIdRange } from '../src/database/indexOptimization.js';
import { createHistoryTableSql } from '../src/utils/historyFields.js';
import { evaluateTrafficAlert } from '../src/services/notification.js';
import { clearSiteSettingsCache } from '../src/utils/settings.js';
import { clearLatestMetricsCache } from '../src/utils/cache.js';
import { getServerCompositeKey, normalizeServerSource } from '../src/frontend/utils/dashboardServerKey.js';

function createMiniflare(name) {
  return new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("OK"); } }',
    d1Databases: { DB: name }
  });
}

async function setupTables(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `).run();
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS servers (
      id TEXT PRIMARY KEY,
      name TEXT,
      history_partition_id INTEGER DEFAULT 0,
      timestamp INTEGER DEFAULT 0
    )
  `).run();
  await db.prepare(createHistoryTableSql('metrics_history')).run();
}

test('#01 saveMetricsHistory rethrows real storage errors and tolerates duplicate PKs', async () => {
  const miniflare = createMiniflare('audit-01-test');
  try {
    const db = await miniflare.getD1Database('DB');
    await setupTables(db);

    const ts = Date.UTC(2026, 6, 29, 10, 0, 0);
    const first = await saveMetricsHistory(db, 'srv-a', 1, { cpu: 10 }, 'US', ts, '1.1.6');
    assert.deepEqual(first, { persisted: true, duplicate: false });

    const duplicate = await saveMetricsHistory(db, 'srv-a', 1, { cpu: 20 }, 'US', ts, '1.1.6');
    assert.deepEqual(duplicate, { persisted: true, duplicate: true });

    const failingDb = {
      prepare: () => ({
        bind: () => ({
          run: async () => {
            throw new Error('D1_ERROR: storage unavailable');
          }
        })
      })
    };
    await assert.rejects(
      () => saveMetricsHistory(failingDb, 'srv-a', 1, { cpu: 30 }, 'US', ts + 1000, '1.1.6'),
      /storage unavailable/
    );
  } finally {
    await miniflare.dispose();
  }
});

test('#02 partition queries strictly isolate rows by server_id', async () => {
  const miniflare = createMiniflare('audit-02-test');
  try {
    const db = await miniflare.getD1Database('DB');
    await setupTables(db);

    const base = Date.UTC(2026, 6, 29, 12, 0, 0);
    await saveMetricsHistory(db, 'server-old', 1, { cpu: 88, ping_ct: 55, loss_ct: 1 }, 'US', base, '1.1.6');
    await saveMetricsHistory(db, 'server-new', 1, { cpu: 12, ping_ct: 15, loss_ct: 0 }, 'JP', base + 10_000, '1.1.6');

    const oldLatest = await getLatestMetrics(db, 'server-old', {
      id: 'server-old',
      history_partition_id: 1,
      timestamp: base
    });
    assert.equal(oldLatest.cpu, 88);

    const missingServerLatest = await getLatestMetrics(db, 'server-unrelated', {
      id: 'server-unrelated',
      history_partition_id: 1,
      timestamp: base
    });
    assert.equal(missingServerLatest, null);

    clearLatestMetricsCache();
    const timestamps = await getLatestTimestampsForAllServers(db, {
      servers: [
        { id: 'server-old', history_partition_id: 1, timestamp: base },
        { id: 'server-unrelated', history_partition_id: 1, timestamp: base }
      ]
    });
    assert.equal(timestamps.get('server-old'), base);
    assert.equal(timestamps.has('server-unrelated'), false);

    const latency = await getDashboardLatencyHistory(db, [
      { id: 'server-unrelated', history_partition_id: 1, timestamp: base }
    ], { now: base + 60_000, cache: false });
    assert.equal(latency.get('server-unrelated').ping.every(p => p.ct === undefined), true);
  } finally {
    await miniflare.dispose();
  }
});

test('#03 weeklyCleanup is idempotent within the same UTC week and recovers from rotated state', async () => {
  const miniflare = createMiniflare('audit-03-test');
  try {
    const db = await miniflare.getD1Database('DB');
    await setupTables(db);

    const sunday = Date.UTC(2026, 6, 26, 0, 1, 0);
    await saveMetricsHistory(db, 'srv-w1', 1, { cpu: 42 }, 'US', sunday - 60_000, '1.1.6');

    const first = await weeklyCleanup(db, { now: sunday });
    assert.equal(first.success, true);
    assert.equal(first.skipped, false);

    // Confirm second invocation in same week skips without dropping metrics_history_old
    const second = await weeklyCleanup(db, { now: sunday + 60_000 });
    assert.equal(second.success, true);
    assert.equal(second.skipped, true);

    const oldCount = await db.prepare('SELECT COUNT(*) AS cnt FROM metrics_history_old').first();
    assert.equal(oldCount.cnt, 1);

    // Simulate crash after rename (rotated state saved, metrics_history dropped)
    await db.prepare('DROP TABLE metrics_history').run();
    await db.prepare(
      `INSERT OR REPLACE INTO settings (key, value) VALUES ('weekly_cleanup_state', ?)`
    ).bind(JSON.stringify({ week: first.week, stage: 'rotated', updatedAt: sunday })).run();

    const recovered = await weeklyCleanup(db, { now: sunday + 120_000 });
    assert.equal(recovered.success, true);
    assert.equal(recovered.skipped, false);

    const oldCountAfterRecover = await db.prepare('SELECT COUNT(*) AS cnt FROM metrics_history_old').first();
    assert.equal(oldCountAfterRecover.cnt, 1);
    const currentExists = await db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='metrics_history'`
    ).first();
    assert.equal(currentExists?.name, 'metrics_history');
  } finally {
    await miniflare.dispose();
  }
});

test('#05 getLatestTimestampsForAllServers returns null on DB failure when allowStaleCacheOnError is false', async () => {
  clearLatestMetricsCache();
  const failingDb = {
    prepare: () => ({
      bind: () => ({
        first: async () => null,
        all: async () => { throw new Error('db down'); }
      }),
      first: async () => null,
      all: async () => { throw new Error('db down'); }
    }),
    batch: async () => { throw new Error('db down'); }
  };

  const strict = await getLatestTimestampsForAllServers(failingDb, {
    servers: [{ id: 'srv-1', history_partition_id: 1, timestamp: Date.UTC(2026, 6, 29, 0, 0, 0) }],
    allowStaleCacheOnError: false
  });
  assert.equal(strict, null);
});

test('#06 evaluateTrafficAlert suppresses active claim, takes over expired claim, and releases on failure', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let shouldFailFetch = false;

  globalThis.fetch = async () => {
    fetchCalls++;
    return new Response(shouldFailFetch ? 'fail' : 'ok', { status: shouldFailFetch ? 400 : 200 });
  };

  const GB = 1024 ** 3;
  const siteOptions = JSON.stringify({
    jwt_secret: 'a'.repeat(64),
    traffic_alert_threshold: '80',
    notification_webhook_enabled: 'true',
    notification_webhook_url: 'https://example.com/hook',
    notification_webhook_method: 'POST',
    notification_webhook_format: 'json'
  });
  const makeDb = () => {
    const writes = [];
    return {
      writes,
      prepare(sql) {
        return {
          _args: [],
          bind(...args) { this._args = args; return this; },
          first: async () => {
            if (sql.includes("key = 'site_options'")) return { value: siteOptions };
            return null;
          },
          all: async () => ({ results: [] }),
          async run() {
            writes.push({ sql, args: this._args });
            return { success: true, meta: { changes: 1 } };
          }
        };
      }
    };
  };

  try {
    clearSiteSettingsCache();
    // 1. Active claim (< 2 min) suppresses duplicate send
    const db1 = makeDb();
    await evaluateTrafficAlert(
      { DB: db1 },
      {
        id: 'srv-1',
        name: 'Node 1',
        traffic_limit: '1000',
        traffic_calc_type: 'rx',
        traffic_alert_percent: null,
        traffic_alert_state: JSON.stringify({ u: 820 * GB, th: 80, lim: 1000, pending: true, claimedAt: Date.now() })
      },
      { net_rx_monthly: 820 * GB, net_tx_monthly: 0 }
    );
    assert.equal(fetchCalls, 0);
    assert.equal(db1.writes.length, 0);

    // 2. Expired claim (> 2 min) + send failure releases claim back to previous value
    clearSiteSettingsCache();
    shouldFailFetch = true;
    const expiredClaim = JSON.stringify({
      u: 820 * GB,
      th: 80,
      lim: 1000,
      pending: true,
      claimedAt: Date.now() - 5 * 60 * 1000
    });
    const db2 = makeDb();
    await evaluateTrafficAlert(
      { DB: db2 },
      {
        id: 'srv-1',
        name: 'Node 1',
        traffic_limit: '1000',
        traffic_calc_type: 'rx',
        traffic_alert_percent: null,
        traffic_alert_state: expiredClaim
      },
      { net_rx_monthly: 820 * GB, net_tx_monthly: 0 }
    );
    assert.ok(fetchCalls >= 1, 'expired claim should be taken over and trigger notification attempt');
    assert.equal(db2.writes.length, 2);
    assert.equal(db2.writes[1].args[0], expiredClaim);
  } finally {
    globalThis.fetch = originalFetch;
    clearSiteSettingsCache();
  }
});

test('#08 dashboardServerKey normalizes trailing slashes and separates same ID across sources', () => {
  assert.equal(normalizeServerSource('https://a.example.com///'), 'https://a.example.com');
  assert.notEqual(
    getServerCompositeKey('same-uuid', 'https://a.example.com/'),
    getServerCompositeKey('same-uuid', 'https://b.example.com')
  );
});

test('#12 buildSparseHistoryQuery prioritizes current table for DESC and old table for ASC on boundary buckets', async () => {
  const miniflare = createMiniflare('audit-12-test');
  try {
    const db = await miniflare.getD1Database('DB');
    await setupTables(db);
    await db.prepare(`CREATE TABLE metrics_history_old AS SELECT * FROM metrics_history WHERE 0`).run();

    const boundary = Date.UTC(2026, 6, 26, 0, 0, 0);
    const oldTs = boundary - 30_000;
    const newTs = boundary + 30_000;

    await db.prepare(
      `INSERT INTO metrics_history_old (id, server_id, timestamp, ping_ct) VALUES (?, 'srv-b', ?, 11)`
    ).bind(buildHistoryId(1, oldTs), oldTs).run();
    await db.prepare(
      `INSERT INTO metrics_history (id, server_id, timestamp, ping_ct) VALUES (?, 'srv-b', ?, 99)`
    ).bind(buildHistoryId(1, newTs), newTs).run();

    const idPrefix = getHistoryIdRange(1).startId;
    const baseArgs = {
      columns: 'ping_ct',
      queryStart: boundary - 60_000,
      queryEnd: boundary + 60_000,
      firstRangeEnd: boundary + 60_000,
      intervalMs: 120_000,
      idPrefix,
      oldTableExists: true,
      tableBoundary: boundary,
      serverId: 'srv-b'
    };

    const descQuery = buildSparseHistoryQuery({ ...baseArgs, sampleOrder: 'DESC' });
    const descRow = await db.prepare(descQuery.sql).bind(...descQuery.bindValues).first();
    assert.equal(JSON.parse(descRow.sample_json).ping_ct, 99);

    const ascQuery = buildSparseHistoryQuery({ ...baseArgs, sampleOrder: 'ASC' });
    const ascRow = await db.prepare(ascQuery.sql).bind(...ascQuery.bindValues).first();
    assert.equal(JSON.parse(ascRow.sample_json).ping_ct, 11);
  } finally {
    await miniflare.dispose();
  }
});

test('#13 package.json and package-lock.json align version and Node engine', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  assert.equal(pkg.version, '2.8.8-beta.4');
  assert.equal(lock.version, '2.8.8-beta.4');
  assert.equal(lock.packages[''].version, '2.8.8-beta.4');
  assert.equal(pkg.engines.node, '>=22.12.0');
  assert.equal(lock.packages[''].engines.node, '>=22.12.0');
});
