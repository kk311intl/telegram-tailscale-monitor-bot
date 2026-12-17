import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderWranglerConfig } from '../tools/render-wrangler-config.mjs';

const example = JSON.parse(readFileSync(new URL('../wrangler.jsonc.example', import.meta.url), 'utf8'));
const base = {
  WORKER_NAME: 'my-monitor',
  D1_DATABASE_NAME: 'my-monitor-db',
  D1_DATABASE_ID: '00000000-0000-4000-8000-000000000000',
  ADMIN_USER_ID: '123456789'
};

test('deployment config is built from the example and environment values', () => {
  const config = renderWranglerConfig(example, {
    ...base, BOT_LANGUAGE: 'ja', TIME_ZONE: 'Europe/Berlin', HIDDEN_TAGS: 'tag:lab', GEOIP_ENABLED: 'true', HEALTH_SERVICE: 'my-monitor', BOT_TITLE: ''
  });
  assert.equal(config.name, 'my-monitor');
  assert.deepEqual(config.d1_databases, [{ ...example.d1_databases[0], database_name: 'my-monitor-db', database_id: base.D1_DATABASE_ID }]);
  assert.deepEqual(config.vars, {
    ...example.vars, ADMIN_USER_ID: '123456789', BOT_LANGUAGE: 'ja', TIME_ZONE: 'Europe/Berlin',
    HIDDEN_TAGS: 'tag:lab', GEOIP_ENABLED: 'true', HEALTH_SERVICE: 'my-monitor'
  });
  // Bindings, the Durable Object migration and the Cron schedule come from the example unchanged.
  for (const key of ['main', 'compatibility_date', 'keep_vars', 'durable_objects', 'migrations', 'triggers', 'observability']) {
    assert.deepEqual(config[key], example[key], key);
  }
  assert.equal(example.vars.ADMIN_USER_ID, 'YOUR_TELEGRAM_USER_ID', 'the example itself is not modified');
});

test('deployment config refuses missing or placeholder values', () => {
  for (const name of Object.keys(base)) {
    assert.throws(() => renderWranglerConfig(example, { ...base, [name]: '' }), new RegExp(name));
  }
  assert.throws(() => renderWranglerConfig(example, { ...base, ADMIN_USER_ID: 'YOUR_TELEGRAM_USER_ID' }), /ADMIN_USER_ID/);
  assert.throws(() => renderWranglerConfig(example, { ...base, D1_DATABASE_ID: 'REPLACE_WITH_D1_DATABASE_ID' }), /D1_DATABASE_ID/);
  assert.throws(() => renderWranglerConfig(example, { ...base, WORKER_NAME: 'Bad Name' }), /WORKER_NAME/);
});
