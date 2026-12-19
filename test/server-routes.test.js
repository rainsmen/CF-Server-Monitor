import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { Miniflare } from 'miniflare';

import { initDatabase } from '../src/database/schema.js';
import { addServerColumns } from '../src/database/updateDatabase.js';
import { handleAdminAPI } from '../src/handlers/admin.js';
import { handleServersAPI } from '../src/handlers/dashboard.js';
import { generateToken } from '../src/middleware/auth.js';
import { clearServersListCache } from '../src/utils/cache.js';

const miniflare = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("OK"); } }',
  d1Databases: { DB: 'server-routes-test' }
});
const db = await miniflare.getD1Database('DB');

const env = {
  DB: db,
  API_SECRET: 'test-secret-key-for-server-routes-1234'
};
const sys = {
  is_public: 'true',
  jwt_secret: '0123456789abcdef0123456789abcdef',
  show_three_net_details: 'false'
};

after(async () => {
  await miniflare.dispose();
});

async function adminRequest(body) {
  const token = await generateToken(env, sys);
  return new Request('https://example.com/api/admin', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });
}

test('initDatabase creates servers table with route_ct, route_cu, route_cm', async () => {
  await initDatabase(db);
  const { results } = await db.prepare('PRAGMA table_info(servers)').all();
  const cols = new Set(results.map(r => r.name));
  assert.equal(cols.has('route_ct'), true);
  assert.equal(cols.has('route_cu'), true);
  assert.equal(cols.has('route_cm'), true);
});

test('addServerColumns migrates legacy servers table missing route columns', async () => {
  await db.prepare('DROP TABLE IF EXISTS servers').run();
  await db.prepare(`
    CREATE TABLE servers (
      id TEXT PRIMARY KEY,
      name TEXT,
      server_group TEXT DEFAULT 'Default',
      price TEXT DEFAULT '',
      expire_date TEXT DEFAULT '',
      traffic_limit TEXT DEFAULT '',
      sort_order INTEGER DEFAULT 0
    )
  `).run();

  const res = await addServerColumns(db);
  assert.equal(res.success, true);

  const { results } = await db.prepare('PRAGMA table_info(servers)').all();
  const cols = new Set(results.map(r => r.name));
  assert.equal(cols.has('route_ct'), true);
  assert.equal(cols.has('route_cu'), true);
  assert.equal(cols.has('route_cm'), true);
});

test('admin edit persists sanitized route_ct/cu/cm and dashboard + export return them', async () => {
  clearServersListCache();
  await db.prepare('DROP TABLE IF EXISTS servers').run();
  await db.prepare('DROP TABLE IF EXISTS metrics_history').run();
  await db.prepare('DROP TABLE IF EXISTS settings').run();

  // Re-create via fresh table using addServerColumns + init columns
  await db.prepare(`
    CREATE TABLE servers (
      id TEXT PRIMARY KEY,
      name TEXT,
      server_group TEXT DEFAULT 'Default',
      price TEXT DEFAULT '',
      expire_date TEXT DEFAULT '',
      traffic_limit TEXT DEFAULT '',
      sort_order INTEGER DEFAULT 0
    )
  `).run();
  await addServerColumns(db);
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS metrics_history (
      id INTEGER PRIMARY KEY,
      server_id TEXT,
      timestamp INTEGER
    )
  `).run();
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `).run();

  const serverId = '11111111-1111-4111-8111-111111111111';
  await db.prepare(
    `INSERT INTO servers (id, name, server_group, sort_order, history_partition_id, timestamp) VALUES (?, 'Tokyo', 'Default', 0, 1, 0)`
  ).bind(serverId).run();

  const editRes = await handleAdminAPI(
    await adminRequest({
      action: 'edit',
      id: serverId,
      name: 'Tokyo',
      server_group: 'Default',
      region: 'JP',
      tags: '',
      note: '',
      price: '',
      billing_cycle: 'month',
      auto_renewal: '0',
      currency: '¥',
      expire_date: '',
      traffic_limit: '',
      traffic_calc_type: 'total',
      reset_day: 1,
      collect_interval: 0,
      report_interval: 60,
      wss_report_interval: 2,
      connection_mode: 'http',
      ping_mode: 'tcp',
      auto_update: '0',
      custom_ct: '',
      custom_cu: '',
      custom_cm: '',
      custom_bd: '',
      node_1: '',
      node_2: '',
      node_3: '',
      node_4: '',
      route_ct: '  <CN2 GIA>  ',
      route_cu: '9929',
      route_cm: 'A'.repeat(40),
      rx_correction: '',
      tx_correction: '',
      offline_notify_disabled: '0',
      is_hidden: '0'
    }),
    env,
    sys
  );
  assert.equal(editRes.status, 200);
  const editJson = await editRes.json();
  assert.equal(editJson.success, true);

  const dashRes = await handleServersAPI(new Request('https://example.com/api/servers'), env, sys);
  assert.equal(dashRes.status, 200);
  const dashJson = await dashRes.json();
  assert.equal(dashJson.servers[0].route_ct, 'CN2 GIA');
  assert.equal(dashJson.servers[0].route_cu, '9929');
  assert.equal(dashJson.servers[0].route_cm, 'A'.repeat(32));

  const exportRes = await handleAdminAPI(await adminRequest({ action: 'export_servers' }), env, sys);
  assert.equal(exportRes.status, 200);
  const exportJson = await exportRes.json();
  assert.equal(exportJson.servers[0].route_ct, 'CN2 GIA');
  assert.equal(exportJson.servers[0].route_cu, '9929');
  assert.equal(exportJson.servers[0].route_cm, 'A'.repeat(32));
});

test('import_servers preserves sanitized route_ct, route_cu, route_cm', async () => {
  clearServersListCache();
  const importedId = '22222222-2222-4222-8222-222222222222';
  const importRes = await handleAdminAPI(
    await adminRequest({
      action: 'import_servers',
      servers: [
        {
          id: importedId,
          name: 'Singapore',
          server_group: 'Default',
          region: 'SG',
          route_ct: 'CN2 GT',
          route_cu: '4837',
          route_cm: 'CMIN2'
        }
      ]
    }),
    env,
    sys
  );
  assert.equal(importRes.status, 200);
  const importJson = await importRes.json();
  assert.equal(importJson.imported, 1);

  const row = await db.prepare('SELECT route_ct, route_cu, route_cm FROM servers WHERE id = ?').bind(importedId).first();
  assert.deepEqual(row, {
    route_ct: 'CN2 GT',
    route_cu: '4837',
    route_cm: 'CMIN2'
  });
});
