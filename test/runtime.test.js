import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { requestJson, retrySeconds, readBoundedText } from '../src/api-runtime.js';
import { normalizeTailscaleDevice, hasHiddenTag, extractPublicEndpoint } from '../src/helpers.js';

import * as entry from '../src/index.js';
import * as tailscale from '../src/tailscale.js';
import * as notifications from '../src/notifications.js';
import * as views from '../src/views.js';
import * as telegramClient from '../src/telegram.js';
import { truncate } from '../src/helpers.js';

const app = { ...entry, ...tailscale, ...notifications, ...views, ...telegramClient, truncate };
const now = () => Math.floor(Date.now() / 1000);
const response = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers });

function setup(t) {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(new URL('../migrations/', import.meta.url)).sort()) db.exec(readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8'));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; db.close(); });
  const adapter = {
    prepare(sql) { return {
      values: [], bind(...values) { this.values = values; return this; },
      async all() { return { results: db.prepare(sql).all(...this.values) }; },
      async first() { return db.prepare(sql).get(...this.values); },
      execute() {
        const statement = db.prepare(sql);
        return /^\s*SELECT/i.test(sql) ? { results: statement.all(...this.values), meta: {} } : { meta: statement.run(...this.values) };
      },
      async run() { return this.execute(); }
    }; },
    async batch(statements) {
      db.exec('BEGIN');
      try { const result = statements.map(s => s.execute()); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  };
  const env = { STATUS_DB: adapter, TAILSCALE_CLIENT_ID: crypto.randomUUID(), TAILSCALE_CLIENT_SECRET: 'fake', BOT_TOKEN: 'fake', ADMIN_USER_ID: '1' };
  const devices = [{ id: 'n1', name: 'node.example.ts.net', connectedToControl: true, tags: [] }];
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('/oauth/token')) return response({ access_token: 'mock', expires_in: 3600 });
    if (String(url).includes('/devices?')) return response({ devices });
    return response({ ok: true, result: true });
  };
  return { db, env, devices, calls };
}

test('legacy-row migration removes only port-monitor rows and old health state', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const migration = '0010_remove_legacy_rows.sql';
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).sort().filter(file => file < migration)) {
    db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  db.exec("INSERT INTO servers(name,host,ports,status,created_at,updated_at) VALUES('legacy','10.0.0.1','22,80,443','up',1,1)");
  db.exec("INSERT INTO servers(name,host,ports,status,created_at,updated_at) VALUES('node','n1','tailscale','up',1,2)");
  db.exec("INSERT INTO status_events(server_id,event,created_at) VALUES(1,'down',1),(2,'down',1)");
  db.exec("INSERT INTO runtime_state(key) VALUES('monitor-health'),('monitor-health-lock'),('settings')");
  const sql = readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8');
  db.exec(sql);
  db.exec(sql);
  assert.deepEqual(db.prepare('SELECT host FROM servers').all().map(row => row.host), ['n1']);
  assert.deepEqual(db.prepare('SELECT server_id FROM status_events').all().map(row => row.server_id), [2]);
  assert.deepEqual(db.prepare('SELECT key FROM runtime_state ORDER BY key').all().map(row => row.key), ['settings']);
});

test('hourly cleanup deletes devices hidden for 90 days with their history', async t => {
  const { db, env, devices } = setup(t);
  devices.push({ id: 'n2', name: 'recent.example.ts.net', connectedToControl: true }, { id: 'n3', name: 'stale.example.ts.net', connectedToControl: true });
  await app.syncTailscaleDevices(env, false);
  devices.splice(1, 2);
  await app.syncTailscaleDevices(env, false);
  const scheduledSeconds = Math.floor(now() / 3600) * 3600 + 17 * 60;
  db.exec(`UPDATE servers SET updated_at = ${scheduledSeconds - 91 * 86400} WHERE host = 'n3'`);
  db.exec(`UPDATE servers SET updated_at = ${scheduledSeconds - 89 * 86400} WHERE host = 'n2'`);
  const stale = db.prepare("SELECT id FROM servers WHERE host = 'n3'").get().id;
  db.exec(`INSERT INTO status_events(server_id,event,created_at) VALUES(${stale},'down',${scheduledSeconds})`);
  db.exec(`INSERT INTO notification_outbox(server_id,check_token,event,payload,sent_at,created_at) VALUES(${stale},'stale','down','{}',1,${scheduledSeconds})`);
  await app.runScheduledChecks({ scheduledTime: scheduledSeconds * 1000 }, env);
  assert.deepEqual(db.prepare('SELECT host, enabled FROM servers ORDER BY host').all().map(row => [row.host, row.enabled]), [['n1', 1], ['n2', 0]]);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM status_events WHERE server_id = ${stale}`).get().n, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM notification_outbox WHERE server_id = ${stale}`).get().n, 0);
});

test('a successful sync releases its lease and clears Tailscale back-off in the same batch', async t => {
  const { db, env } = setup(t);
  db.exec("INSERT INTO runtime_state(key, until_at, failures) VALUES('tailscale', 0, 3)");
  await app.syncTailscaleDevices(env, false);
  assert.deepEqual({ ...db.prepare("SELECT token, until_at FROM runtime_state WHERE key = 'sync'").get() }, { token: '', until_at: 0 });
  assert.equal(db.prepare("SELECT failures FROM runtime_state WHERE key = 'tailscale'").get().failures, 0);
  assert.ok(db.prepare("SELECT until_at FROM runtime_state WHERE key = 'visibility'").get().until_at > now());
});

test('owner replies are not blocked by a notification holding the send lease', async t => {
  const { db, env, calls } = setup(t);
  await app.syncTailscaleDevices(env, false);
  db.exec("INSERT INTO runtime_state(key, token, until_at) VALUES('telegram-send', 'notification', unixepoch() + 30)");
  calls.length = 0;
  await app.processUpdate({ message: { from: { id: 1 }, chat: { id: 1, type: 'private' }, text: '/start' } }, env);
  assert.deepEqual(calls.map(url => url.split('/').at(-1)), ['sendMessage']);
  assert.equal(db.prepare("SELECT token FROM runtime_state WHERE key = 'telegram-send'").get().token, 'notification');
});

function menuHarness(t) {
  const context = setup(t);
  const sent = [];
  const failures = {};
  let nextId = 100;
  globalThis.fetch = async (url, options) => {
    const method = String(url).split('/').at(-1);
    const body = JSON.parse(options.body);
    sent.push({ method, id: body.message_id, body });
    const failure = failures[method];
    if (failure) return response({ ok: false, error_code: failure[0], description: failure[1] }, failure[0]);
    return response({ ok: true, result: method === 'sendMessage' ? { message_id: nextId += 1 } : true });
  };
  const say = (text, messageId) => app.processUpdate({ message: { message_id: messageId, from: { id: 1 }, chat: { id: 1, type: 'private' }, text } }, context.env);
  const press = (data, messageId) => app.processUpdate({ callback_query: { id: 'q', from: { id: 1 }, data,
    message: { message_id: messageId, chat: { id: 1, type: 'private' } } } }, context.env);
  const pending = () => context.db.prepare('SELECT message_id, delete_at - unixepoch() AS wait FROM message_deletions ORDER BY message_id').all()
    .map(row => [row.message_id, Math.round(row.wait / 10) * 10]);
  const expire = (seconds = 600) => context.db.exec(`UPDATE message_deletions SET delete_at = delete_at - ${seconds}`);
  const take = () => sent.splice(0).filter(call => call.method !== 'answerCallbackQuery').map(call => [call.method, call.id]);
  return { ...context, sent, failures, say, press, pending, expire, take };
}

test('menus and their commands are deleted together ten minutes later, not immediately', async t => {
  const { env, say, sent, pending, expire, take } = menuHarness(t);
  for (const [index, command] of ['/start', '/status', '/list', '/settings@bot'].entries()) await say(command, 10 + index);
  await say('hello', 20);
  assert.ok(take().every(([method]) => !/^(delete|edit)/.test(method)));
  assert.deepEqual(pending(), [10, 11, 12, 13, 101, 102, 103, 104, 105].map(id => [id, 600]));
  await app.deleteExpiredMessages(env);
  assert.deepEqual(take(), []);
  expire();
  await app.deleteExpiredMessages(env);
  assert.deepEqual(sent.map(call => [call.method, call.body]), [['deleteMessages', { chat_id: 1, message_ids: [10, 11, 12, 13, 101, 102, 103, 104, 105] }]]);
  assert.deepEqual(pending(), []);
});

test('using a menu restarts its ten minutes while a notification is never scheduled', async t => {
  const { say, press, pending, expire, take, failures } = menuHarness(t);
  await say('/start', 10);
  expire(300);
  await press('settings', 101);
  await press('detail:1:0', 50);
  assert.deepEqual(pending(), [[10, 300], [101, 600]]);
  expire(300);
  failures.editMessageText = [400, 'Bad Request: message is not modified'];
  await press('home', 101);
  assert.deepEqual(pending(), [[10, 0], [101, 600]]);
  take();
  failures.editMessageText = [400, 'Bad Request: message to edit not found'];
  await press('home', 50);
  assert.deepEqual(take(), [['editMessageText', 50], ['sendMessage', undefined]]);
  assert.deepEqual(pending(), [[10, 0], [101, 600], [102, 600]]);
});

test('expired messages are retried after temporary failures and dropped once Telegram refuses them', async t => {
  const { db, env, say, pending, expire, take, failures } = menuHarness(t);
  await say('/start', 10);
  expire();
  failures.deleteMessages = [500, 'Internal Server Error'];
  await assert.rejects(app.deleteExpiredMessages(env));
  assert.equal(pending().length, 2);
  failures.deleteMessages = [400, "Bad Request: message can't be deleted"];
  await app.deleteExpiredMessages(env);
  assert.deepEqual(pending(), []);
  db.exec('INSERT INTO message_deletions VALUES(2, 77, 1)');
  take();
  await app.deleteExpiredMessages(env);
  assert.deepEqual(take(), []);
});

test('scheduling failures never fail the command and a failed send schedules nothing', async t => {
  const { say, pending, take, failures, env } = menuHarness(t);
  failures.sendMessage = [500, 'Internal Server Error'];
  await assert.rejects(say('/start', 10));
  assert.deepEqual(pending(), []);
  delete failures.sendMessage;
  take();
  env.STATUS_DB.batch = async () => { throw new Error('D1 unavailable'); };
  await say('/start', 11);
  assert.deepEqual(take(), [['sendMessage', undefined]]);
});

test('the minute check deletes expired messages even when the sync fails', async t => {
  const { db, env, calls } = setup(t);
  db.exec('INSERT INTO message_deletions VALUES(1, 5, 1)');
  const mocked = globalThis.fetch;
  globalThis.fetch = async (url, options) => String(url).includes('/devices?') ? response({}, 500) : mocked(url, options);
  await assert.rejects(app.runScheduledChecks({ scheduledTime: 0 }, env));
  assert.ok(calls.some(url => url.endsWith('/deleteMessages')));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_deletions').get().n, 0);
});

test('message-deletion migration hands over the tracked menu', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const migration = '0011_message_deletions.sql';
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).sort().filter(file => file < migration)) {
    db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  db.exec("INSERT INTO runtime_state(key, token) VALUES('menu', '1:345'), ('settings', '{}')");
  const sql = readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8');
  db.exec(sql);
  db.exec(sql);
  assert.deepEqual(db.prepare('SELECT chat_id, message_id FROM message_deletions').all().map(row => [row.chat_id, row.message_id]), [[1, 345]]);
  assert.deepEqual(db.prepare('SELECT key FROM runtime_state').all().map(row => row.key), ['settings']);
});

test('unused-table migration drops only the legacy tables and can be rerun', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const migration = '0009_drop_unused_tables.sql';
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).sort().filter(file => file < migration)) {
    db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  db.exec("INSERT INTO servers(name,host,ports,status,created_at,updated_at) VALUES('node','n1','tailscale','up',1,2)");
  db.exec("INSERT INTO pending_actions(admin_id,action,expires_at) VALUES('1','old',1)");
  db.exec("INSERT INTO auxiliary_alerts(alert_key,kind,created_at) VALUES('legacy','sync_lost',1)");
  const saved = db.prepare('SELECT * FROM servers').all();
  const sql = readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8');
  db.exec(sql);
  db.exec(sql);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('auxiliary_alerts','pending_actions','idx_auxiliary_alerts_due')").get().n, 0);
  assert.deepEqual(db.prepare('SELECT * FROM servers').all(), saved);
});

test('write reduction migration preserves devices and their unique identity', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const migration = '0008_reduce_writes.sql';
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).sort().filter(file => file < migration)) {
    db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  db.exec("INSERT INTO servers(name,host,ports,status,created_at,updated_at) VALUES('node','n1','tailscale','up',1,2)");
  const saved = db.prepare('SELECT * FROM servers').all();
  assert.ok(db.prepare("PRAGMA index_list('servers')").all().some(index => index.name === 'idx_servers_due'));
  const sql = readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8');
  db.exec(sql);
  db.exec(sql);
  const indexes = db.prepare("PRAGMA index_list('servers')").all();
  assert.equal(indexes.some(index => index.name === 'idx_servers_due'), false);
  assert.ok(indexes.some(index => index.name === 'idx_servers_host_ports' && index.unique === 1));
  assert.throws(() => db.exec("INSERT INTO servers(name,host,ports,created_at,updated_at) VALUES('duplicate','n1','tailscale',3,3)"), /UNIQUE constraint/);
  assert.deepEqual(db.prepare('SELECT * FROM servers').all(), saved);
});

test('concurrent sync cannot hide valid devices', async t => {
  const { db, env } = setup(t);
  const results = await Promise.allSettled([app.syncTailscaleDevices(env, false), app.syncTailscaleDevices(env, false)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(db.prepare('SELECT enabled FROM servers').get().enabled, 1);
  await app.syncTailscaleDevices(env, false);
  assert.equal(db.prepare('SELECT enabled FROM servers').get().enabled, 1);
});

test('duplicate API device IDs reject the entire snapshot without changing saved devices', async t => {
  const { db, env, devices } = setup(t);
  await app.syncTailscaleDevices(env, false);
  devices.push({ ...devices[0], connectedToControl: false });
  await assert.rejects(app.syncTailscaleDevices(env, true), /重複/);
  assert.equal(db.prepare('SELECT status FROM servers').get().status, 'up');
});

test('invalid list pages cannot produce broken Telegram callback data', async t => {
  const { env, devices } = setup(t);
  devices.push(...Array.from({ length: 20 }, (_, i) => ({ id: 'page-' + i, name: 'page-' + i, connectedToControl: true })));
  await app.syncTailscaleDevices(env, false);
  for (const page of ['NaN', '1.5', Infinity, -1]) {
    const view = await app.deviceListView(env, page);
    assert.ok(view.reply_markup.inline_keyboard.length > 2);
    for (const button of view.reply_markup.inline_keyboard.flat()) assert.doesNotMatch(button.callback_data, /NaN|Infinity|1\.5|:-1/);
  }
});

test('overview and list retain their distinct out-of-range page fallbacks', async t => {
  const { db, env, devices } = setup(t);
  devices.push(...Array.from({ length: 20 }, (_, i) => ({ id: 'fallback-' + i, name: 'fallback-' + i, connectedToControl: true })));
  await app.syncTailscaleDevices(env, false);
  // The overview pages through offline devices only.
  db.exec("UPDATE servers SET status = 'down'");
  const overview = await app.dashboardView(env, '', 99);
  const list = await app.deviceListView(env, 99);
  assert.match(overview.text, /1\/3/);
  assert.ok(overview.reply_markup.inline_keyboard.flat().some(button => button.callback_data === 'refresh:0'));
  assert.ok(list.reply_markup.inline_keyboard.flat().some(button => button.text === '3/3' && button.callback_data === 'noop'));
  for (const page of [0, 1, 2]) {
    const view = await app.deviceListView(env, page);
    const callbacks = view.reply_markup.inline_keyboard.flat().map(button => button.callback_data);
    assert.equal(callbacks.includes(`list:${page - 1}`), page > 0);
    assert.equal(callbacks.includes(`list:${page + 1}`), page < 2);
  }
});

test('a recovering device cannot overtake its earlier offline notification retry', async t => {
  const { db, env } = setup(t);
  await app.syncTailscaleDevices(env, false);
  for (const [token, event, due] of [['older', 'down', now() + 120], ['later', 'recovered', 0]]) {
    db.prepare('INSERT INTO notification_outbox(server_id,check_token,event,payload,next_attempt_at,created_at) VALUES (1,?,?,?,?,?)')
      .run(token, event, JSON.stringify({ id: 1, name: 'node', device: {}, event, eventTime: now() }), due, now());
  }
  let sends = 0;
  globalThis.fetch = async () => { sends++; return response({ ok: true }); };
  await app.drainNotificationOutbox(env, 5);
  assert.equal(sends, 0);
  db.exec("UPDATE notification_outbox SET next_attempt_at=0 WHERE check_token='older'");
  await app.drainNotificationOutbox(env, 5);
  await app.drainNotificationOutbox(env, 5);
  assert.equal(sends, 2);
});

test('status delivery writers preserve terminal/retry fields and fence updates by lease', async t => {
  const { db, env } = setup(t);
  await app.syncTailscaleDevices(env, false);
  db.exec("INSERT INTO notification_outbox(server_id,check_token,event,payload,created_at) VALUES(1,'writer','down','{}',1)");
  const table = 'notification_outbox';
  db.exec(`UPDATE ${table} SET lease_token='owned',lease_until=100,next_attempt_at=123`);
  await app.recordDeliveryFailure(env.STATUS_DB, { id: 1, attempts: 0 }, 'owned', new SyntaxError('invalid'));
  let row = db.prepare(`SELECT * FROM ${table} WHERE id=1`).get();
  assert.ok(row.failed_at > 0);
  assert.equal(row.next_attempt_at, 123);
  assert.equal(row.lease_token, '');
  db.exec(`UPDATE ${table} SET failed_at=0,lease_token='owned',lease_until=100`);
  const before = now();
  await app.recordDeliveryFailure(env.STATUS_DB, { id: 1, attempts: 1 }, 'owned', { telegramErrorCode: 429, retryAfter: 5, message: 'limited' });
  row = db.prepare(`SELECT * FROM ${table} WHERE id=1`).get();
  assert.equal(row.failed_at, 0);
  assert.equal(row.attempts, 2);
  assert.ok(row.next_attempt_at >= before + 5 && row.next_attempt_at <= now() + 5);
  const unchanged = { ...row };
  await app.markDeliverySent(env.STATUS_DB, 1, 'lost');
  await app.recordDeliveryFailure(env.STATUS_DB, row, 'lost', new SyntaxError('stale'));
  assert.deepEqual({ ...db.prepare(`SELECT * FROM ${table} WHERE id=1`).get() }, unchanged);
  db.exec(`UPDATE ${table} SET lease_token='owned',lease_until=100`);
  await app.markDeliverySent(env.STATUS_DB, 1, 'owned');
  row = db.prepare(`SELECT * FROM ${table} WHERE id=1`).get();
  assert.ok(row.sent_at > 0);
  assert.equal(row.lease_until, 0);
  assert.equal(row.last_error, '');
});

test('losing the visibility lock while claiming Telegram send prevents outgoing notification', async t => {
  const { db, env } = setup(t);
  await app.syncTailscaleDevices(env, false);
  db.prepare("INSERT INTO notification_outbox(server_id,check_token,event,payload,created_at) VALUES (1,'late-fence','down',?,1)").run(JSON.stringify({ id: 1, name: 'node', device: {}, event: 'down', eventTime: 1 }));
  const prepare = env.STATUS_DB.prepare;
  env.STATUS_DB.prepare = sql => {
    const statement = prepare(sql);
    if (sql.includes('INSERT INTO runtime_state(key, token, until_at)')) {
      const run = statement.run;
      statement.run = async () => {
        const result = await run.call(statement);
        if (statement.values[0] === 'telegram-send') db.prepare("UPDATE runtime_state SET token='replacement' WHERE key='sync'").run();
        return result;
      };
    }
    return statement;
  };
  let sends = 0;
  globalThis.fetch = async () => { sends++; return response({ ok: true }); };
  await app.drainNotificationOutbox(env, 5);
  assert.equal(sends, 0);
});

test('an unauthorized webhook update is acknowledged without database or external API work', async t => {
  const { db, env, calls } = setup(t);
  env.WEBHOOK_SECRET = 'secret';
  const req = new Request('https://test.invalid/webhook', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'secret' }, body: JSON.stringify({ update_id: 900, message: { from: { id: 2 }, chat: { id: 2, type: 'private' }, text: '/status' } }) });
  assert.equal((await app.default.fetch(req, env)).status, 200);
  assert.equal(calls.length, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM processed_updates WHERE update_id=900').get().n, 0);
});

test('expiry midway through a sync rolls back earlier device writes and visibility', async t => {
  const { db, env, devices } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  await app.syncTailscaleDevices(env, false);
  const previous = db.prepare('SELECT * FROM servers').get();
  const visibility = db.prepare("SELECT token,until_at FROM runtime_state WHERE key='visibility'").get();
  db.exec(`CREATE TRIGGER expire_sync AFTER UPDATE ON servers BEGIN
    UPDATE runtime_state SET until_at=0 WHERE key='sync'; END`);
  devices[0].name = 'changed.example.ts.net';
  devices[0].lastSeen = '2026-09-01T01:02:03Z';
  clock += 60000;
  await assert.rejects(app.syncTailscaleDevices(env, false), /同步已逾時/);
  assert.deepEqual(db.prepare('SELECT * FROM servers').get(), previous);
  assert.deepEqual(db.prepare("SELECT token,until_at FROM runtime_state WHERE key='visibility'").get(), visibility);
});

test('invalid queued payload is terminal and cannot block the next device notification', async t => {
  const { db, env } = setup(t);
  await app.syncTailscaleDevices(env, false);
  for (const [token, payload] of [['bad', '{}'], ['valid', JSON.stringify({ id: 1, name: 'node', device: {}, event: 'recovered', eventTime: now() })]]) {
    db.prepare("INSERT INTO notification_outbox(server_id,check_token,event,payload,created_at) VALUES (1,?,'recovered',?,1)").run(token, payload);
  }
  let sends = 0;
  globalThis.fetch = async () => { sends++; return response({ ok: true }); };
  await app.drainNotificationOutbox(env, 5);
  assert.equal(sends, 1);
  assert.ok(db.prepare("SELECT failed_at FROM notification_outbox WHERE check_token='bad'").get().failed_at > 0);
  assert.ok(db.prepare("SELECT sent_at FROM notification_outbox WHERE check_token='valid'").get().sent_at > 0);
});

test('a revoked cached OAuth token is discarded for the next synchronization', async t => {
  const { env, devices } = setup(t);
  let oauthRequests = 0;
  let rejectToken = false;
  globalThis.fetch = async url => {
    if (String(url).endsWith('/oauth/token')) { oauthRequests++; return response({ access_token: 'token-' + oauthRequests, expires_in: 3600 }); }
    return rejectToken ? response({}, 401) : response({ devices });
  };
  await app.fetchTailscaleDevices(env);
  rejectToken = true;
  await assert.rejects(app.fetchTailscaleDevices(env), /HTTP 401/);
  rejectToken = false;
  await app.fetchTailscaleDevices(env);
  assert.equal(oauthRequests, 2);
});

test('webhook byte limit cancels oversized streaming bodies before database work', async t => {
  const { env, calls } = setup(t);
  env.WEBHOOK_SECRET = 'secret';
  let cancelled = false;
  const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(256 * 1024 + 1)); }, cancel() { cancelled = true; } });
  const req = new Request('https://test.invalid/webhook', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'secret' }, body, duplex: 'half' });
  assert.equal((await app.default.fetch(req, env)).status, 413);
  assert.equal(cancelled, true);
  assert.equal(calls.length, 0);
});

test('bounded readers preserve split UTF-8 and enforce bytes rather than characters', async () => {
  const bytes = new TextEncoder().encode('中文🟢');
  const stream = () => new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); } });
  assert.equal(await readBoundedText(stream(), bytes.length), '中文🟢');
  await assert.rejects(readBoundedText(stream(), 3), /Body size limit/);
  assert.equal(app.truncate('🟢🟢🟢', 2), '🟢…');
});

test('a reader started after abort still cancels the upstream body', async () => {
  const controller = new AbortController();
  controller.abort();
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  await assert.rejects(readBoundedText(stream, 100, controller.signal), { name: 'AbortError' });
  assert.equal(cancelled, true);
});

test('malformed owner messages and invalid admin configuration cannot trigger API calls', async t => {
  const { env, calls } = setup(t);
  await app.processUpdate({ message: { from: { id: 1 }, text: '/start' } }, env);
  await app.processUpdate({ callback_query: { from: { id: 1 }, message: { chat: { id: 1, type: 'private' } }, data: 'home' } }, env);
  env.WEBHOOK_SECRET = 'secret';
  env.ADMIN_USER_ID = '01';
  assert.equal((await app.default.fetch(new Request('https://test.invalid/webhook', { method: 'POST', body: '{}' }), env)).status, 503);
  assert.equal(calls.length, 0);
});

test('API response size and deadline cancel body streams; authenticated calls never follow redirects', async () => {
  let cancelled = false;
  const large = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(10 * 1024 * 1024 + 1)); }, cancel() { cancelled = true; } });
  await assert.rejects(requestJson(async (url, init) => {
    assert.equal(init.redirect, 'manual');
    return new Response(large);
  }, 'https://test.invalid', {}, 'test'), /回應過大/);
  assert.equal(cancelled, true);
  cancelled = false;
  const stalled = new ReadableStream({ cancel() { cancelled = true; } });
  await assert.rejects(requestJson(async () => new Response(stalled), 'https://test.invalid', {}, 'test', 15), /請求逾時/);
  assert.equal(cancelled, true);
});

test('permanent Telegram rejection is acknowledged, but transient webhook errors remain retryable', async t => {
  const { db, env } = setup(t);
  env.WEBHOOK_SECRET = 'secret';
  let errorCode = 403;
  globalThis.fetch = async () => response({ ok: false, error_code: errorCode, description: 'rejected', parameters: { retry_after: 5 } }, errorCode);
  const request = id => new Request('https://test.invalid/webhook', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'secret' }, body: JSON.stringify({ update_id: id, message: { from: { id: 1 }, chat: { id: 1, type: 'private' }, text: '/help' } }) });
  assert.equal((await app.default.fetch(request(910), env)).status, 200);
  assert.equal(db.prepare('SELECT status FROM processed_updates WHERE update_id=910').get().status, 'done');
  errorCode = 429;
  assert.equal((await app.default.fetch(request(911), env)).status, 500);
  assert.equal(db.prepare('SELECT status FROM processed_updates WHERE update_id=911').get().status, 'failed');
});

test('Cron delegates to its private scheduler and surfaces failed execution', async t => {
  const { env, calls } = setup(t);
  const scheduledTime = Date.now();
  let pending;
  let forwarded;
  let status = 200;
  env.SCHEDULER = { getByName(name) {
    assert.equal(name, 'monitor');
    return { async fetch(url, init) {
      forwarded = JSON.parse(init.body);
      return response({ ok: status === 200 }, status);
    } };
  } };
  const ctx = { waitUntil(promise) { pending = promise; } };
  await app.default.scheduled({ scheduledTime }, env, ctx);
  await pending;
  assert.deepEqual(forwarded, { scheduledTime });
  assert.equal(calls.length, 0);
  status = 500;
  await app.default.scheduled({ scheduledTime }, env, ctx);
  await assert.rejects(pending, /Scheduled checks failed: HTTP 500/);
});

test('private scheduler validates requests and drains the original D1 notification queue', async t => {
  const { db, env, calls } = setup(t);
  const scheduler = new app.StatusScheduler({}, env);
  for (const body of ['null', '{}', 'not-json', '{"scheduledTime":-1}']) {
    assert.equal((await scheduler.fetch(new Request('https://scheduler/checks', { method: 'POST', body }))).status, 400);
  }
  assert.equal((await scheduler.fetch(new Request('https://scheduler/checks'))).status, 405);
  assert.equal(calls.length, 0);
  assert.equal((await app.default.fetch(new Request('https://public.example/checks', { method: 'POST', body: '{}' }), env)).status, 404);
  await app.syncTailscaleDevices(env, false);
  db.prepare("INSERT INTO notification_outbox(server_id,check_token,event,payload,created_at) VALUES (1,'scheduler','down',?,1)").run(JSON.stringify({ id: 1, name: 'node', device: {}, event: 'down', eventTime: 1 }));
  const result = await scheduler.fetch(new Request('https://scheduler/checks', { method: 'POST', body: JSON.stringify({ scheduledTime: Date.now() }) }));
  assert.equal(result.status, 200);
  assert.equal(db.prepare("SELECT sent_at FROM notification_outbox WHERE check_token='scheduler'").get().sent_at > 0, true);
});

test('message and button refresh render the same dashboard', async t => {
  const { env } = setup(t);
  const fetchImpl = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('api.telegram.org')) {
      sent.push({ method: String(url).split('/').at(-1), body: JSON.parse(init.body) });
    }
    return fetchImpl(url, init);
  };
  await app.processUpdate({ message: { from: { id: 1 }, chat: { id: 1, type: 'private' }, text: '/status' } }, env);
  await app.processUpdate({ callback_query: {
    id: 'query', from: { id: 1 }, data: 'refresh:0',
    message: { chat: { id: 1, type: 'private' }, message_id: 10 }
  } }, env);
  assert.equal(sent.find(call => call.method === 'sendMessage').body.text,
    sent.find(call => call.method === 'editMessageText').body.text);
});

test('dashboard shows ten offline devices per page and keeps refresh on the selected page', async t => {
  const { db, env, devices, calls } = setup(t);
  devices.splice(0, devices.length, ...Array.from({ length: 120 }, (_, index) => ({
    id: `n${index + 1}`, name: `node${String(index + 1).padStart(3, '0')}-${'x'.repeat(24)}.example.ts.net`,
    connectedToControl: false, tags: []
  })));
  await app.syncTailscaleDevices(env, false);
  db.exec("UPDATE servers SET status = 'down'");
  const first = await app.dashboardView(env);
  const second = await app.dashboardView(env, '', 1);
  assert.match(first.text, /node001/);
  assert.doesNotMatch(first.text, /node011/);
  assert.match(second.text, /node011/);
  assert.doesNotMatch(second.text, /node001/);
  assert.match(first.text, /node010/);
  assert.doesNotMatch(second.text, /node021/);
  assert.equal(first.reply_markup.inline_keyboard[1].at(-1).callback_data, 'page:1');
  assert.deepEqual(second.reply_markup.inline_keyboard.map(row => row.map(button => button.callback_data)), [['refresh:1'], ['page:0', 'noop', 'page:2'], ['list:0'], ['settings']]);
  for (let page = 0; page < 12; page++) assert.ok((await app.dashboardView(env, '', page)).text.length < 4096);

  const sent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('api.telegram.org')) sent.push({ method: String(url).split('/').at(-1), body: JSON.parse(init.body) });
    return originalFetch(url, init);
  };
  const apiCallsBeforePaging = calls.filter(url => url.includes('/devices?')).length;
  await app.processUpdate({ callback_query: {
    id: 'next-page', from: { id: 1 }, data: 'page:1',
    message: { chat: { id: 1, type: 'private' }, message_id: 10 }
  } }, env);
  assert.equal(sent.find(call => call.method === 'editMessageText').body.text, second.text);
  assert.equal(calls.filter(url => url.includes('/devices?')).length, apiCallsBeforePaging);
  await app.processUpdate({ callback_query: {
    id: 'refresh-page', from: { id: 1 }, data: 'refresh:1',
    message: { chat: { id: 1, type: 'private' }, message_id: 10 }
  } }, env);
  assert.equal(sent.filter(call => call.method === 'editMessageText').at(-1).body.text, second.text);
  assert.equal(calls.filter(url => url.includes('/devices?')).length, apiCallsBeforePaging + 1);
  await app.processUpdate({ callback_query: {
    id: 'legacy-refresh', from: { id: 1 }, data: 'home:1',
    message: { chat: { id: 1, type: 'private' }, message_id: 10 }
  } }, env);
  assert.equal(calls.filter(url => url.includes('/devices?')).length, apiCallsBeforePaging + 2);
});

test('messages and callbacks reject other owners and non-owner chats', async t => {
  const { env, calls } = setup(t);
  const sent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('api.telegram.org')) sent.push({ method: String(url).split('/').at(-1), body: JSON.parse(init.body) });
    return originalFetch(url, init);
  };
  await app.processUpdate({ message: { from: { id: 2 }, chat: { id: 2, type: 'private' }, text: '/status' } }, env);
  await app.processUpdate({ message: { from: { id: 1 }, chat: { id: 2, type: 'private' }, text: '/status' } }, env);
  assert.equal(sent.length, 0);
  await app.processUpdate({ message: { from: { id: 1 }, chat: { id: -100, type: 'supergroup' }, text: '/status' } }, env);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text, /私聊/);
  for (const [from, chat] of [[2, { id: 1, type: 'private' }], [1, { id: 1, type: 'supergroup' }], [1, { id: 2, type: 'private' }]]) {
    await app.processUpdate({ callback_query: { id: `denied-${sent.length}`, from: { id: from }, data: 'home', message: { chat, message_id: 10 } } }, env);
  }
  assert.equal(sent.length, 4);
  assert.ok(sent.slice(1).every(call => call.method === 'answerCallbackQuery' && call.body.show_alert === true));
  assert.equal(calls.filter(url => url.includes('/devices?')).length, 0);
});

test('unchanged devices keep their stored rows while every minute refreshes visibility with three writes', async t => {
  const { db, env, devices } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  devices.push(...Array.from({ length: 8 }, (_, index) => ({ id: `stable-${index}`, name: `stable-${index}`, connectedToControl: true })));
  await app.syncTailscaleDevices(env, true);
  const saved = db.prepare('SELECT * FROM servers ORDER BY id').all();
  for (let minute = 1; minute <= 4; minute++) {
    clock += 60000;
    for (const device of devices) device.lastSeen = new Date(clock).toISOString();
    const before = db.prepare('SELECT total_changes() AS n').get().n;
    await app.syncTailscaleDevices(env, true);
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n - before, 3);
    assert.deepEqual(db.prepare('SELECT * FROM servers ORDER BY id').all(), saved);
    const visibility = db.prepare("SELECT token,until_at FROM runtime_state WHERE key='visibility'").get();
    assert.equal(visibility.until_at, now() + 120);
    assert.deepEqual(JSON.parse(visibility.token), devices.map(device => [device.id, device.lastSeen]));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_outbox').get().n, 0);
  }
});

test('a lastSeen-only change refreshes device details without rewriting the saved device', async t => {
  const { db, env, devices } = setup(t);
  env.TIME_ZONE = 'UTC';
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  devices[0].lastSeen = '2026-09-01T00:00:00Z';
  await app.syncTailscaleDevices(env, false);
  const saved = db.prepare('SELECT * FROM servers').get();
  clock += 180000;
  devices[0].lastSeen = '2026-09-02T03:04:05Z';
  await app.syncTailscaleDevices(env, false);
  assert.deepEqual(db.prepare('SELECT * FROM servers').get(), saved);
  const detail = await app.deviceDetailView(env, 1, 0);
  assert.match(detail.text, /最後在線：2026-09-02 03:04:05 UTC\+0/);
  assert.match(detail.text, /資料更新：\d+ 秒前/);
  assert.doesNotMatch(detail.text, /3 分鐘前|2026-09-01 00:00:00/);
  devices[0].lastSeen = null;
  clock += 60000;
  await app.syncTailscaleDevices(env, false);
  assert.deepEqual(db.prepare('SELECT * FROM servers').get(), saved);
  assert.doesNotMatch((await app.deviceDetailView(env, 1, 0)).text, /2026-09-01|2026-09-02/);
});

test('legacy or malformed visibility snapshots fall back to stored lastSeen for details and recovery history', async t => {
  const { db, env, devices } = setup(t);
  env.TIME_ZONE = 'UTC';
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  devices[0].lastSeen = '2026-09-01T01:02:03Z';
  await app.syncTailscaleDevices(env, true);
  for (const token of ['', 'not-json', '{}', '[null]']) {
    db.prepare("UPDATE runtime_state SET token=? WHERE key='visibility'").run(token);
    assert.match((await app.deviceDetailView(env, 1, 0)).text, /最後在線：2026-09-01 01:02:03 UTC\+0/);
  }
  devices[0].connectedToControl = false;
  await app.syncTailscaleDevices(env, true);
  clock += 60000;
  await app.syncTailscaleDevices(env, true);
  db.prepare("UPDATE runtime_state SET token='not-json' WHERE key='visibility'").run();
  devices[0].connectedToControl = true;
  devices[0].lastSeen = '2026-09-02T00:00:00Z';
  await app.syncTailscaleDevices(env, true);
  assert.equal(db.prepare("SELECT detail FROM status_events WHERE event='recovered'").get().detail, '2026-09-01T01:02:03Z');
});

test('device details suppress a snapshot that expires between the initial freshness check and row read', async t => {
  const { db, env } = setup(t);
  await app.syncTailscaleDevices(env, false);
  const prepare = env.STATUS_DB.prepare;
  env.STATUS_DB.prepare = sql => {
    const statement = prepare(sql);
    if (sql.includes('SELECT servers.*')) {
      const first = statement.first;
      statement.first = async () => {
        db.exec("UPDATE runtime_state SET until_at=0 WHERE key='visibility'");
        return first.call(statement);
      };
    }
    return statement;
  };
  const detail = await app.deviceDetailView(env, 1, 0);
  assert.match(detail.text, /暫無最新設備資料/);
  assert.doesNotMatch(detail.text, /node/);
});

test('changed device metadata is saved once and then stops writing', async t => {
  const { db, env, devices } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  await app.syncTailscaleDevices(env, false);
  let previous = db.prepare('SELECT * FROM servers').get();
  for (const change of [
    { name: 'renamed.example.ts.net' }, { addresses: ['100.64.0.2'] },
    { tags: ['tag:server'] }, { os: 'linux' },
    { clientConnectivity: { endpoints: ['8.8.8.8:41641'] } }
  ]) {
    clock += 60000;
    Object.assign(devices[0], change);
    await app.syncTailscaleDevices(env, false);
    const updated = db.prepare('SELECT * FROM servers').get();
    assert.equal(updated.revision, previous.revision + 1);
    assert.notEqual(updated.last_results, previous.last_results);
    clock += 60000;
    await app.syncTailscaleDevices(env, false);
    assert.deepEqual(db.prepare('SELECT * FROM servers').get(), updated);
    previous = updated;
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_outbox').get().n, 0);
});

test('existing unbounded counters normalize once without changing status or generating alerts', async t => {
  const { db, env } = setup(t);
  await app.syncTailscaleDevices(env, true);
  db.exec('UPDATE servers SET consecutive_successes=500');
  await app.syncTailscaleDevices(env, true);
  const normalized = db.prepare('SELECT * FROM servers').get();
  assert.equal(normalized.status, 'up');
  assert.equal(normalized.consecutive_successes, 1);
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  await app.syncTailscaleDevices(env, true);
  assert.deepEqual(db.prepare('SELECT * FROM servers').get(), normalized);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n - before, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_outbox').get().n, 0);
});

test('unchanged rows stay visible while hidden, removed and reappearing devices retain their identity', async t => {
  const { db, env, devices } = setup(t);
  env.HIDDEN_TAGS = 'tag:personal';
  devices.push({ id: 'n2', name: 'second.example.ts.net', connectedToControl: true });
  await app.syncTailscaleDevices(env, true);
  const first = db.prepare("SELECT * FROM servers WHERE host='n1'").get();
  const second = db.prepare("SELECT * FROM servers WHERE host='n2'").get();
  devices[1].tags = ['tag:personal'];
  await app.syncTailscaleDevices(env, true);
  assert.deepEqual(db.prepare("SELECT * FROM servers WHERE host='n1'").get(), first);
  assert.equal(db.prepare("SELECT enabled FROM servers WHERE host='n2'").get().enabled, 0);
  devices[1].tags = [];
  await app.syncTailscaleDevices(env, true);
  let reappeared = db.prepare("SELECT * FROM servers WHERE host='n2'").get();
  assert.equal(reappeared.id, second.id);
  assert.equal(reappeared.enabled, 1);
  devices.pop();
  await app.syncTailscaleDevices(env, true);
  assert.equal(db.prepare("SELECT enabled FROM servers WHERE host='n2'").get().enabled, 0);
  devices.push({ id: 'n2', name: 'second.example.ts.net', connectedToControl: false });
  await app.syncTailscaleDevices(env, true);
  reappeared = db.prepare("SELECT * FROM servers WHERE host='n2'").get();
  assert.equal(reappeared.id, second.id);
  assert.equal(reappeared.enabled, 1);
  assert.equal(reappeared.status, 'unknown');
  assert.equal(reappeared.consecutive_failures, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_outbox').get().n, 0);
});

test('only offline and recovery are sent; inventory changes stay silent and legacy tables are gone', async t => {
  const { db, env, devices, calls } = setup(t);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('auxiliary_alerts','pending_actions')").get().n, 0);
  // Minute 17 runs the hourly cleanup, which must not touch the dropped tables.
  await app.runScheduledChecks({ scheduledTime: 17 * 60 * 1000 }, env);
  devices.push({ id: 'n2', name: 'second', connectedToControl: true });
  await app.runScheduledChecks({}, env);
  devices.pop();
  await app.runScheduledChecks({}, env);
  assert.equal(calls.filter(url => url.includes('api.telegram.org')).length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM runtime_state WHERE key LIKE 'monitor-health%'").get().n, 0);
});

test('expired sync lease is fenced even if a new worker acquired it', async t => {
  const { db, env } = setup(t);
  const fetchImpl = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const result = await fetchImpl(url, init);
    if (String(url).includes('/devices?')) db.exec("UPDATE runtime_state SET token = 'new-worker' WHERE key = 'sync'");
    return result;
  };
  await assert.rejects(app.syncTailscaleDevices(env, false), /同步已逾時/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM servers').get().n, 0);
  assert.equal(db.prepare("SELECT token FROM runtime_state WHERE key = 'sync'").get().token, 'new-worker');
});

test('rapid refresh does not count another offline observation; recovery event retains previous lastSeen', async t => {
  const { db, env, devices } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  await app.syncTailscaleDevices(env, true);
  clock += 60000;
  devices[0].connectedToControl = false;
  devices[0].lastSeen = '2026-09-01T00:00:00Z';
  await app.syncTailscaleDevices(env, true);
  const firstFailure = db.prepare('SELECT * FROM servers').get();
  assert.equal(firstFailure.status, 'up');
  assert.equal(firstFailure.consecutive_failures, 1);
  clock += 59000;
  await app.syncTailscaleDevices(env, true);
  assert.deepEqual(db.prepare('SELECT * FROM servers').get(), firstFailure);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_outbox').get().n, 0);
  clock += 1000;
  await app.syncTailscaleDevices(env, true);
  const down = db.prepare('SELECT * FROM servers').get();
  assert.equal(down.status, 'down');
  assert.equal(down.consecutive_failures, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notification_outbox WHERE event='down'").get().n, 1);
  for (let minute = 0; minute < 3; minute++) {
    clock += 60000;
    devices[0].lastSeen = '2026-09-01T01:02:03Z';
    const before = db.prepare('SELECT total_changes() AS n').get().n;
    await app.syncTailscaleDevices(env, true);
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n - before, 3);
    assert.deepEqual(db.prepare('SELECT * FROM servers').get(), down);
  }
  clock += 1000;
  devices[0].connectedToControl = true;
  devices[0].lastSeen = '2026-09-02T00:00:00Z';
  await app.syncTailscaleDevices(env, true);
  const recovered = db.prepare('SELECT * FROM servers').get();
  assert.equal(recovered.status, 'up');
  assert.equal(recovered.consecutive_failures, 0);
  assert.equal(recovered.consecutive_successes, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notification_outbox WHERE event='recovered'").get().n, 1);
  const payload = JSON.parse(db.prepare("SELECT payload FROM notification_outbox WHERE event = 'recovered'").get().payload);
  assert.equal(db.prepare("SELECT detail FROM status_events WHERE event = 'recovered'").get().detail, '2026-09-01T01:02:03Z');
  assert.equal(Object.hasOwn(payload, 'previousLastSeen'), false);
  clock += 60000;
  await app.syncTailscaleDevices(env, true);
  assert.deepEqual(db.prepare('SELECT * FROM servers').get(), recovered);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_outbox').get().n, 2);
});

test('a first offline device remains pending until the second observation and clears a single failed observation immediately', async t => {
  const { db, env, devices } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  devices[0].connectedToControl = false;
  await app.syncTailscaleDevices(env, true);
  assert.equal(db.prepare('SELECT status FROM servers').get().status, 'unknown');
  clock += 60000;
  await app.syncTailscaleDevices(env, true);
  assert.equal(db.prepare('SELECT status FROM servers').get().status, 'down');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notification_outbox WHERE event='down'").get().n, 1);
  devices[0].connectedToControl = true;
  await app.syncTailscaleDevices(env, true);
  assert.equal(db.prepare('SELECT status FROM servers').get().status, 'up');
  clock += 60000;
  devices[0].connectedToControl = false;
  await app.syncTailscaleDevices(env, true);
  devices[0].connectedToControl = true;
  await app.syncTailscaleDevices(env, true);
  const online = db.prepare('SELECT * FROM servers').get();
  assert.equal(online.status, 'up');
  assert.equal(online.consecutive_failures, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_outbox').get().n, 2);
});

test('a transient disconnect after many skipped writes clears without offline or recovery notifications', async t => {
  const { db, env, devices, calls } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  await app.runScheduledChecks({}, env);
  const saved = db.prepare('SELECT * FROM servers').get();
  for (let minute = 0; minute < 60; minute++) {
    clock += 60000;
    devices[0].lastSeen = new Date(clock).toISOString();
    await app.runScheduledChecks({}, env);
  }
  assert.deepEqual(db.prepare('SELECT * FROM servers').get(), saved);
  devices[0].connectedToControl = false;
  await app.runScheduledChecks({}, env);
  assert.equal(db.prepare('SELECT consecutive_failures FROM servers').get().consecutive_failures, 1);
  clock += 59000;
  await app.runScheduledChecks({}, env);
  devices[0].connectedToControl = true;
  await app.runScheduledChecks({}, env);
  clock += 60000;
  await app.runScheduledChecks({}, env);
  const recovered = db.prepare('SELECT * FROM servers').get();
  assert.equal(recovered.status, 'up');
  assert.equal(recovered.consecutive_failures, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM status_events').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_outbox').get().n, 0);
  assert.equal(calls.filter(url => url.includes('api.telegram.org')).length, 0);
});

test('metadata writes during a pending disconnect do not postpone its sixty-second confirmation', async t => {
  const { db, env, devices } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  await app.syncTailscaleDevices(env, true);
  devices[0].connectedToControl = false;
  await app.syncTailscaleDevices(env, true);
  const observedAt = now();
  for (const seconds of [30, 29]) {
    clock += seconds * 1000;
    devices[0].name = `renamed-${now()}.example.ts.net`;
    await app.syncTailscaleDevices(env, true);
    const pending = db.prepare('SELECT * FROM servers').get();
    assert.equal(pending.status, 'up');
    assert.equal(pending.consecutive_failures, 1);
    assert.equal(JSON.parse(pending.last_results)[0].observationAt, observedAt);
    assert.equal(pending.last_checked_at, now());
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_outbox').get().n, 0);
  }
  clock += 1000;
  await app.syncTailscaleDevices(env, true);
  assert.equal(db.prepare('SELECT status FROM servers').get().status, 'down');
  assert.equal(db.prepare('SELECT created_at FROM notification_outbox').get().created_at, observedAt + 60);
});

test('concurrent drains retry offline before recovery and never resend successful status notifications', async t => {
  const { db, env, devices } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  await app.syncTailscaleDevices(env, true);
  const fetchImpl = globalThis.fetch;
  const accepted = [];
  let rejectOnce = true;
  let attempts = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('api.telegram.org')) return fetchImpl(url, init);
    attempts++;
    if (rejectOnce) {
      rejectOnce = false;
      return response({ ok: false, error_code: 503, description: 'temporarily unavailable' }, 503);
    }
    accepted.push(JSON.parse(init.body).text);
    return response({ ok: true, result: { message_id: accepted.length } });
  };
  devices[0].connectedToControl = false;
  await app.syncTailscaleDevices(env, true);
  clock += 60000;
  await app.syncTailscaleDevices(env, true);
  await Promise.all(Array.from({ length: 3 }, () => app.drainNotificationOutbox(env, 5)));
  assert.equal(attempts, 1);
  assert.equal(accepted.length, 0);
  const retryAt = db.prepare('SELECT next_attempt_at FROM notification_outbox').get().next_attempt_at;
  devices[0].connectedToControl = true;
  await app.syncTailscaleDevices(env, true);
  await Promise.all(Array.from({ length: 3 }, () => app.drainNotificationOutbox(env, 5)));
  assert.equal(attempts, 1);
  clock = retryAt * 1000;
  await app.syncTailscaleDevices(env, true);
  await Promise.all(Array.from({ length: 3 }, () => app.drainNotificationOutbox(env, 5)));
  assert.equal(attempts, 3);
  assert.equal(accepted.length, 2);
  assert.match(accepted[0], /設備離線/);
  assert.match(accepted[1], /設備恢復/);
  assert.deepEqual(db.prepare('SELECT event,attempts,sent_at>0 AS sent FROM notification_outbox ORDER BY id').all().map(row => ({ ...row })), [
    { event: 'down', attempts: 1, sent: 1 }, { event: 'recovered', attempts: 0, sent: 1 }
  ]);
  for (let minute = 0; minute < 3; minute++) {
    clock += 60000;
    await app.runScheduledChecks({}, env);
    await Promise.all(Array.from({ length: 3 }, () => app.drainNotificationOutbox(env, 5)));
  }
  assert.equal(attempts, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM status_events').get().n, 2);
});

test('personal tag after 32 entries hides device and cancels unsent notifications atomically', async t => {
  const { db, env, devices } = setup(t);
  await app.syncTailscaleDevices(env, false);
  db.exec("INSERT INTO notification_outbox(server_id,check_token,event,payload,created_at) VALUES (1,'q','down','{}',1)");
  devices[0].tags = [...Array.from({ length: 32 }, (_, i) => 'tag:t' + i), 'tag:personal'];
  env.HIDDEN_TAGS = ' tag:personal ';
  assert.ok(hasHiddenTag(normalizeTailscaleDevice(devices[0]), new Set(['tag:personal'])));
  await app.syncTailscaleDevices(env, false);
  assert.equal(db.prepare('SELECT enabled FROM servers').get().enabled, 0);
  assert.ok(db.prepare('SELECT failed_at FROM notification_outbox').get().failed_at > 0);
  assert.match((await app.deviceDetailView(env, 1, 0)).text, /已不在清單中/);
});

test('GeoIP is opt-in and the title is escaped', async t => {
  const { db, env, devices, calls } = setup(t);
  devices[0].clientConnectivity = { endpoints: ['8.8.8.8:41641'] };
  env.BOT_TITLE = '<My & Bot>';
  await app.syncTailscaleDevices(env, false);
  assert.equal(calls.filter(url => url.includes('country.is')).length, 0);
  assert.equal(JSON.parse(db.prepare('SELECT last_results FROM servers').get().last_results)[0].country, '');
  assert.match((await app.dashboardView(env)).text, /&lt;My &amp; Bot&gt;/);
  env.GEOIP_ENABLED = 'true';
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).includes('country.is')
    ? response({ country: 'JP' })
    : previousFetch(url, init);
  await app.runScheduledChecks({}, env);
  assert.equal(JSON.parse(db.prepare('SELECT last_results FROM servers').get().last_results)[0].country, 'JP');
  env.GEOIP_ENABLED = 'false';
  await app.syncTailscaleDevices(env, false);
  assert.equal(JSON.parse(db.prepare('SELECT last_results FROM servers').get().last_results)[0].country, '');
});

test('429 edit does not send a fallback message and cooldown is shared', async t => {
  const { env, calls } = setup(t);
  globalThis.fetch = async url => { calls.push(String(url)); return response({ ok: false, error_code: 429, parameters: { retry_after: 120 } }, 429); };
  await assert.rejects(app.editOrSend(1, 1, { text: 'test' }, env));
  await assert.rejects(app.editOrSend(1, 1, { text: 'test' }, env));
  assert.equal(calls.length, 1);
  assert.ok(calls[0].endsWith('/editMessageText'));
});

test('Tailscale 429 persists Retry-After and blocks repeated manual refresh', async t => {
  const { env, calls, db } = setup(t);
  globalThis.fetch = async url => { calls.push(String(url)); return response({}, 429, { 'retry-after': '180' }); };
  await assert.rejects(app.syncTailscaleDevices(env, false));
  await assert.rejects(app.syncTailscaleDevices(env, false));
  assert.equal(calls.length, 1);
  assert.ok(db.prepare("SELECT until_at FROM runtime_state WHERE key = 'tailscale'").get().until_at >= now() + 179);
  assert.equal(retrySeconds(new Date((now() + 120) * 1000).toUTCString(), 60), 120);
});

test('stalled response body respects deadline', async () => {
  await assert.rejects(requestJson(async () => ({ json: () => new Promise(() => {}) }), 'https://test.invalid', {}, 'test', 15), /請求逾時/);
});

test('stale GeoIP failure retries in six hours while keeping prior country', async () => {
  const checkedAt = now();
  const previous = { publicIp: '8.8.8.8', country: 'JP', countryCheckedAt: checkedAt - 8 * 86400 };
  const [device] = await app.enrichDeviceCountries([{ id: 'n', ...previous }], checkedAt, async () => response({}, 429));
  assert.equal(device.country, 'JP');
  assert.equal(device.countryCheckedAt, previous.countryCheckedAt);
  assert.equal(device.countryRetryAt, checkedAt + 6 * 3600);
});

test('private mapped IPv6 never becomes a GeoIP candidate', () => {
  for (const address of ['[::ffff:192.168.1.1]:41641', '[::ffff:127.0.0.1]:1', '[64:ff9b::c0a8:101]:1', '10.0.0.1:1']) assert.equal(extractPublicEndpoint([address]), '');
  assert.equal(extractPublicEndpoint(['[2606:4700:4700::1111]:1']), '2606:4700:4700::1111');
});

test('sync failure does not stop pending delivery with fresh visibility, stale visibility suppresses data', async t => {
  const { db, env, calls } = setup(t);
  await app.syncTailscaleDevices(env, false);
  db.prepare("INSERT INTO notification_outbox(server_id,check_token,event,payload,created_at) VALUES (1,'q','down',?,1)").run(JSON.stringify({ id: 1, name: 'node', device: {}, event: 'down', eventTime: 1 }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).includes('/devices?') ? response({}, 503) : originalFetch(url, init);
  await assert.rejects(app.runScheduledChecks({}, env), /HTTP 503/);
  assert.ok(db.prepare('SELECT sent_at FROM notification_outbox').get().sent_at > 0);
  db.exec("UPDATE runtime_state SET until_at = 1 WHERE key = 'visibility'");
  const view = await app.dashboardView(env);
  assert.match(view.text, /暫無最新設備資料/);
  assert.ok(!view.text.includes('node'));
});

test('an interrupted delivery cannot block the next minute of device sync', async t => {
  const { db, env } = setup(t);
  await app.syncTailscaleDevices(env, false);
  db.prepare("INSERT INTO notification_outbox(server_id,check_token,event,payload,created_at) VALUES (1,'bounded-lock','down',?,1)").run(JSON.stringify({ id: 1, name: 'node', device: {}, event: 'down', eventTime: 1 }));
  let remainingSyncLease = 0;
  globalThis.fetch = async () => {
    remainingSyncLease = db.prepare("SELECT until_at FROM runtime_state WHERE key='sync'").get().until_at - now();
    return response({ ok: true, result: true });
  };
  await app.drainNotificationOutbox(env, 5);
  assert.ok(remainingSyncLease >= 10 && remainingSyncLease < 60);
});

test('a replaced sync lease cannot claim or send a notification', async t => {
  const { db, env } = setup(t);
  await app.syncTailscaleDevices(env, false);
  db.prepare("INSERT INTO notification_outbox(server_id,check_token,event,payload,created_at) VALUES (1,'fenced-delivery','down',?,1)").run(JSON.stringify({ id: 1, name: 'node', device: {}, event: 'down', eventTime: 1 }));
  const prepare = env.STATUS_DB.prepare;
  env.STATUS_DB.prepare = sql => {
    const statement = prepare(sql);
    if (sql.includes('UPDATE notification_outbox SET lease_token')) {
      const run = statement.run;
      statement.run = async () => {
        db.prepare("UPDATE runtime_state SET token='replacement', until_at=? WHERE key='sync'").run(now() + 120);
        return run.call(statement);
      };
    }
    return statement;
  };
  let sends = 0;
  globalThis.fetch = async () => { sends++; return response({ ok: true }); };
  await app.drainNotificationOutbox(env, 5);
  assert.equal(sends, 0);
  assert.equal(db.prepare("SELECT lease_until FROM notification_outbox WHERE check_token='fenced-delivery'").get().lease_until, 0);
  assert.equal(db.prepare("SELECT token FROM runtime_state WHERE key='sync'").get().token, 'replacement');
});

test('invalid webhook secret is rejected before database access', async t => {
  const { env, db } = setup(t);
  env.WEBHOOK_SECRET = 'secret';
  const res = await app.default.fetch(new Request('https://test.invalid/webhook', { method: 'POST', body: '{}' }), env);
  assert.equal(res.status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM processed_updates').get().n, 0);
});

test('health service name can preserve a private deployment identity', async t => {
  const { env } = setup(t);
  const request = new Request('https://test.invalid/health');
  const generic = await app.default.fetch(request, env);
  assert.equal((await generic.json()).service, 'tailscale-server-monitor');
  env.HEALTH_SERVICE = 'telegram-server-status';
  const privateHealth = await app.default.fetch(request, env);
  assert.equal((await privateHealth.json()).service, 'telegram-server-status');
});

test('/start returns the valid cached dashboard without external sync or menu setup', async t => {
  const { env, calls } = setup(t);
  await app.syncTailscaleDevices(env, false);
  calls.length = 0;
  await app.processUpdate({
    message: { from: { id: 1 }, chat: { id: 1, type: 'private' }, text: '/start' }
  }, env);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].endsWith('/sendMessage'));
});

test('deployment language controls views and scheduled notification text', async t => {
  const { env } = setup(t);
  await app.syncTailscaleDevices(env, false);
  env.TIME_ZONE = 'UTC';
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return response({ ok: true, result: true });
  };
  for (const [lang, online, list, lastSeen, offline, recovered] of [
    ['zh', '在線', '設備列表', '最後在線', '最後在線', '恢復時間'],
    ['ja', 'オンライン', '端末一覧', '最終オンライン', '最終オンライン', '復旧時刻'],
    ['en', 'Online', 'Device list', 'Last online', 'Last online', 'Recovered at']
  ]) {
    env.BOT_LANGUAGE = lang;
    assert.match((await app.dashboardView(env)).text, new RegExp(online));
    assert.match((await app.deviceListView(env, 0)).text, new RegExp(list));
    assert.match((await app.deviceDetailView(env, 1, 0)).text, new RegExp(lastSeen));
    const overview = await app.dashboardView(env);
    const detail = await app.deviceDetailView(env, 1, 0);
    assert.equal(overview.reply_markup.inline_keyboard.flat().find(button => button.callback_data.startsWith('refresh:')).text, detail.reply_markup.inline_keyboard[0][0].text);
    assert.match(overview.text, /^<b>[^\n]+<\/b>\n\n/);
    assert.match(overview.text, /\n\n<b>[^\n]+<\/b>\n[^\n]+$/);
    assert.doesNotMatch(overview.text, /\n\n\n/);
    await app.sendStatusNotification({ id: 1, name: 'node', device: { lastSeen: '2026-09-01T00:00:00Z' }, event: 'down', eventTime: 1 }, env);
    assert.match(sent.at(-1).text, new RegExp(offline));
    assert.match(sent.at(-1).text, /2026-09-01 00:00:00 UTC\+0/);
    assert.doesNotMatch(sent.at(-1).text, /1970-01-01 00:00:01 UTC\+0/);
    await app.sendStatusNotification({ id: 1, name: 'node', device: {}, previousLastSeen: '2026-09-01T00:00:00Z', event: 'recovered', eventTime: 2 }, env);
    assert.match(sent.at(-1).text, new RegExp(recovered));
    assert.match(sent.at(-1).text, /1970-01-01 00:00:02 UTC\+0/);
    assert.doesNotMatch(sent.at(-1).text, new RegExp(lastSeen));
    assert.doesNotMatch(sent.at(-1).text, /2026-09-01 00:00:00 UTC\+0/);
  }
});

test('notification queue stops after a 429 and resumes only after cooldown', async t => {
  const { db, env } = setup(t);
  await app.syncTailscaleDevices(env, false);
  for (const token of ['a', 'b']) db.prepare("INSERT INTO notification_outbox(server_id,check_token,event,payload,created_at) VALUES (1,?,'down',?,1)").run(token, JSON.stringify({ id: 1, name: 'node', device: {}, event: 'down', eventTime: 1 }));
  let calls = 0;
  globalThis.fetch = async () => { calls++; return response({ ok: false, error_code: 429, parameters: { retry_after: 60 } }, 429); };
  await app.drainNotificationOutbox(env, 5);
  await app.drainNotificationOutbox(env, 5);
  assert.equal(calls, 1);
  assert.equal(db.prepare('SELECT SUM(attempts) AS n FROM notification_outbox').get().n, 1);
  db.exec("UPDATE runtime_state SET until_at = 0 WHERE key = 'telegram'; UPDATE notification_outbox SET next_attempt_at = 0");
  globalThis.fetch = async () => { calls++; return response({ ok: true, result: true }); };
  await app.drainNotificationOutbox(env, 5);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at > 0').get().n, 2);
});

test('sync transaction failure rolls back all device and visibility changes', async t => {
  const { db, env, devices } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  await app.syncTailscaleDevices(env, false);
  const previous = db.prepare('SELECT * FROM servers').all();
  const visibility = db.prepare("SELECT token,until_at FROM runtime_state WHERE key='visibility'").get();
  db.exec("CREATE TRIGGER reject_new BEFORE INSERT ON servers WHEN NEW.host = 'bad' BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  devices[0].connectedToControl = false;
  devices[0].lastSeen = '2026-09-01T01:02:03Z';
  clock += 60000;
  devices.push({ id: 'bad', name: 'bad', connectedToControl: true });
  await assert.rejects(app.syncTailscaleDevices(env, false), /test failure/);
  assert.deepEqual(db.prepare('SELECT * FROM servers').all(), previous);
  assert.deepEqual(db.prepare("SELECT token,until_at FROM runtime_state WHERE key='visibility'").get(), visibility);
});

test('expired visibility prevents notification delivery during upstream outage', async t => {
  const { db, env } = setup(t);
  await app.syncTailscaleDevices(env, false);
  db.exec("UPDATE runtime_state SET until_at = 0 WHERE key = 'visibility'; INSERT INTO notification_outbox(server_id,check_token,event,payload,created_at) VALUES (1,'old','down','{}',1)");
  let calls = 0;
  globalThis.fetch = async () => { calls++; return response({ ok: true }); };
  await app.drainNotificationOutbox(env, 5);
  assert.equal(calls, 0);
  assert.equal(db.prepare('SELECT attempts FROM notification_outbox').get().attempts, 0);
});

test('returning home uses cached data without sync writes or background work', async t => {
  const { db, env, calls } = setup(t);
  await app.syncTailscaleDevices(env, false);
  calls.length = 0;
  const saved = db.prepare('SELECT * FROM servers').all();
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  await app.processUpdate({ callback_query: {
    id: 'back', from: { id: 1 }, data: 'home',
    message: { chat: { id: 1, type: 'private' }, message_id: 10 }
  } }, env, { waitUntil() { assert.fail('Cached navigation must not start background work'); } });
  assert.deepEqual(calls.map(url => url.split('/').at(-1)), ['answerCallbackQuery', 'editMessageText']);
  // Owner replies skip the send lease, so cached navigation writes nothing.
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n - before, 0);
  assert.deepEqual(db.prepare('SELECT * FROM servers').all(), saved);
});

test('manual refresh replies before background delivery and completed webhook retries cannot resend', async t => {
  const { db, env, devices } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  env.WEBHOOK_SECRET = 'test-secret';
  await app.syncTailscaleDevices(env, false);
  devices[0].connectedToControl = false;
  await app.syncTailscaleDevices(env, true);
  clock += 60000;
  const fetchImpl = globalThis.fetch;
  const messages = [];
  let allowDelivery;
  const gate = new Promise(resolve => { allowDelivery = resolve; });
  const jobs = [];
  const scheduler = new app.StatusScheduler({ waitUntil(job) { jobs.push(job); } }, env);
  let requests = 0;
  env.SCHEDULER = { getByName(name) {
    assert.equal(name, 'monitor');
    return { async fetch(url, init) {
      requests++;
      await gate;
      return scheduler.fetch(new Request(url, init));
    } };
  } };
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('api.telegram.org')) messages.push(JSON.parse(init.body).text);
    return fetchImpl(url, init);
  };
  const update = { update_id: 2000, message: { from: { id: 1 }, chat: { id: 1, type: 'private' }, text: '/status' } };
  const request = () => new Request('https://test.invalid/webhook', { method: 'POST',
    headers: { 'X-Telegram-Bot-Api-Secret-Token': env.WEBHOOK_SECRET }, body: JSON.stringify(update) });
  const pending = [];
  const ctx = { waitUntil(job) { pending.push(job); } };
  assert.equal((await app.default.fetch(request(), env, ctx)).status, 200);
  assert.equal(requests, 1);
  assert.equal(messages.length, 1);
  assert.doesNotMatch(messages[0], /<b>設備離線<\/b>/);
  assert.equal(db.prepare('SELECT sent_at FROM notification_outbox').get().sent_at, 0);
  assert.equal(db.prepare('SELECT status FROM processed_updates WHERE update_id=2000').get().status, 'done');
  allowDelivery();
  await Promise.all(pending);
  await Promise.all(jobs);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /設備離線/);
  assert.ok(db.prepare('SELECT sent_at FROM notification_outbox').get().sent_at > 0);
  assert.equal((await app.default.fetch(request(), env, ctx)).status, 200);
  assert.equal(requests, 1);
  assert.equal(messages.length, 2);
  await app.processUpdate({ ...update, message: { ...update.message } }, env, ctx);
  assert.equal(requests, 1, 'An unchanged manual refresh needs no extra scheduler request');
});

test('scheduled sync distinguishes cooldown and busy skips from failures without counting offline', async t => {
  const { db, env, calls } = setup(t);
  await app.syncTailscaleDevices(env, false);
  const saved = db.prepare('SELECT * FROM servers').all();
  db.prepare("INSERT INTO runtime_state(key,until_at) VALUES('tailscale',?)").run(now() + 180);
  calls.length = 0;
  assert.deepEqual(await app.runScheduledChecks({}, env), { sync: 'skipped' });
  assert.equal(calls.length, 0);
  db.exec("DELETE FROM runtime_state WHERE key='tailscale'");
  db.prepare("UPDATE runtime_state SET token='held',until_at=? WHERE key='sync'").run(now() + 120);
  assert.deepEqual(await app.runScheduledChecks({}, env), { sync: 'skipped' });
  assert.equal(calls.length, 0);
  db.exec("UPDATE runtime_state SET until_at=0 WHERE key='sync'");
  globalThis.fetch = async () => response({}, 429, { 'retry-after': '180' });
  assert.deepEqual(await app.runScheduledChecks({}, env), { sync: 'skipped' });
  db.exec("DELETE FROM runtime_state WHERE key='tailscale'");
  globalThis.fetch = async () => response({}, 503);
  const scheduler = new app.StatusScheduler({}, env);
  await assert.rejects(scheduler.fetch(new Request('https://scheduler/checks', { method: 'POST',
    body: JSON.stringify({ scheduledTime: Date.now() }) })), /HTTP 503/);
  assert.deepEqual(db.prepare('SELECT * FROM servers').all(), saved);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM status_events').get().n, 0);
});

test('notifications precede slow GeoIP and late results cannot replace a newer endpoint or status', async t => {
  const { db, env, devices } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  env.GEOIP_ENABLED = 'true';
  devices[0].clientConnectivity = { endpoints: ['8.8.8.8:41641'] };
  await app.syncTailscaleDevices(env, false);
  devices[0].connectedToControl = false;
  await app.syncTailscaleDevices(env, true);
  clock += 60000;
  const fetchImpl = globalThis.fetch;
  let countryStarted;
  let countryReady;
  const started = new Promise(resolve => { countryStarted = resolve; });
  const country = new Promise(resolve => { countryReady = resolve; });
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('country.is')) return fetchImpl(url, init);
    countryStarted();
    return country;
  };
  const run = app.runScheduledChecks({}, env);
  await started;
  assert.equal(db.prepare('SELECT status FROM servers').get().status, 'down');
  assert.ok(db.prepare('SELECT sent_at FROM notification_outbox').get().sent_at > 0);
  assert.equal(db.prepare("SELECT until_at FROM runtime_state WHERE key='sync'").get().until_at, 0);
  devices[0].connectedToControl = true;
  devices[0].clientConnectivity.endpoints = ['1.1.1.1:41641'];
  await app.syncTailscaleDevices(env, true);
  countryReady(response({ country: 'JP' }));
  await run;
  const row = db.prepare('SELECT * FROM servers').get();
  const metadata = JSON.parse(row.last_results)[0];
  assert.equal(row.status, 'up');
  assert.equal(metadata.publicIp, '1.1.1.1');
  assert.equal(metadata.country, '');
  assert.deepEqual(db.prepare('SELECT event FROM notification_outbox ORDER BY id').all().map(row => row.event), ['down', 'recovered']);
});

test('cached countries add no writes or lookups to healthy scheduled polls', async t => {
  const { db, env, devices } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  env.GEOIP_ENABLED = 'true';
  devices[0].clientConnectivity = { endpoints: ['8.8.8.8:41641'] };
  const fetchImpl = globalThis.fetch;
  let lookups = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('country.is')) return fetchImpl(url, init);
    lookups++;
    return response({ country: 'JP' });
  };
  await app.runScheduledChecks({}, env);
  const saved = db.prepare('SELECT * FROM servers').all();
  for (let minute = 0; minute < 4; minute++) {
    clock += 60000;
    devices[0].lastSeen = new Date(clock).toISOString();
    const before = db.prepare('SELECT total_changes() AS n').get().n;
    await app.runScheduledChecks({}, env);
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n - before, 3);
    assert.deepEqual(db.prepare('SELECT * FROM servers').all(), saved);
  }
  assert.equal(lookups, 1);
});

test('late GeoIP results are fenced and cannot restore hidden devices', async t => {
  const { db, env, devices } = setup(t);
  env.GEOIP_ENABLED = 'true';
  devices[0].clientConnectivity = { endpoints: ['8.8.8.8:41641'] };
  const result = await app.syncTailscaleDevices(env, false);
  globalThis.fetch = async () => { db.exec('UPDATE servers SET enabled=0'); return response({ country: 'JP' }); };
  await app.refreshDeviceCountries(result.devices, env);
  assert.equal(db.prepare('SELECT enabled FROM servers').get().enabled, 0);
  assert.equal(JSON.parse(db.prepare('SELECT last_results FROM servers').get().last_results)[0].country, '');
  db.exec('UPDATE servers SET enabled=1');
  const batch = env.STATUS_DB.batch;
  env.STATUS_DB.batch = async statements => {
    db.prepare("UPDATE runtime_state SET token='replacement',until_at=? WHERE key='sync'").run(now() + 120);
    return batch(statements);
  };
  globalThis.fetch = async () => response({ country: 'JP' });
  await app.refreshDeviceCountries(result.devices, env);
  assert.equal(JSON.parse(db.prepare('SELECT last_results FROM servers').get().last_results)[0].country, '');
  assert.equal(db.prepare("SELECT token FROM runtime_state WHERE key='sync'").get().token, 'replacement');
});

test('GeoIP lookups are capped at five and failure cooldowns avoid repeated requests or writes', async t => {
  const { db, env, devices } = setup(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  env.GEOIP_ENABLED = 'true';
  devices.splice(0, devices.length, ...Array.from({ length: 8 }, (_, i) => ({ id: `geo-${i}`,
    name: `geo-${i}`, connectedToControl: true, clientConnectivity: { endpoints: [`8.8.8.${i + 1}:41641`] } })));
  const fetchImpl = globalThis.fetch;
  let lookups = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('country.is')) return fetchImpl(url, init);
    lookups++;
    return response({}, 503);
  };
  await app.runScheduledChecks({}, env);
  assert.equal(lookups, 5);
  clock += 60000;
  await app.runScheduledChecks({}, env);
  assert.equal(lookups, 8);
  clock += 60000;
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  await app.runScheduledChecks({}, env);
  assert.equal(lookups, 8);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n - before, 3);
  assert.ok(db.prepare('SELECT last_results FROM servers').all().every(row => JSON.parse(row.last_results)[0].countryRetryAt > now() + 5 * 3600));
});

test('health reports stale sync as unavailable and recovers after a successful sync', async t => {
  const { env } = setup(t);
  const request = new Request('https://test.invalid/health');
  const stale = await app.default.fetch(request, env);
  assert.equal(stale.status, 503);
  assert.deepEqual(await stale.json(), { ok: false, service: 'tailscale-server-monitor', monitor: 'tailscale-api', fresh: false });
  await app.syncTailscaleDevices(env, false);
  const fresh = await app.default.fetch(request, env);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('cache-control'), 'no-store');
  assert.equal((await fresh.json()).fresh, true);
  const broken = await app.default.fetch(request, { ...env, STATUS_DB: undefined });
  assert.equal(broken.status, 503);
});

test('the page indicator only answers its callback without editing or writing views', async t => {
  const { db, env, calls } = setup(t);
  await app.syncTailscaleDevices(env, false);
  calls.length = 0;
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  await app.processUpdate({ callback_query: {
    id: 'noop', from: { id: 1 }, data: 'noop', message: { chat: { id: 1, type: 'private' }, message_id: 10 }
  } }, env);
  assert.deepEqual(calls.map(url => url.split('/').at(-1)), ['answerCallbackQuery']);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n - before, 0);
});

test('scheduled cleanup still runs when notification delivery fails', async t => {
  const { db, env } = setup(t);
  db.exec("INSERT INTO processed_updates(update_id, processed_at) VALUES (1, 1)");
  const prepare = env.STATUS_DB.prepare;
  env.STATUS_DB.prepare = sql => {
    if (sql.includes('FROM notification_outbox n')) throw new Error('delivery query failed');
    return prepare(sql);
  };
  const minute17 = (Math.floor(Date.now() / 3600000) * 3600 + 17 * 60) * 1000;
  await assert.rejects(app.runScheduledChecks({ scheduledTime: minute17 }, env), /delivery query failed/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM processed_updates').get().n, 0);
});

function settingsHarness(t) {
  const harness = setup(t);
  harness.devices.splice(0, harness.devices.length,
    { id: 'b', name: 'beta.example.ts.net', connectedToControl: true, addresses: ['100.64.0.1'], tags: ['tag:server'] },
    { id: 'a', name: 'alpha.example.ts.net', connectedToControl: true, addresses: ['100.64.0.2'], tags: ['tag:personal'] },
    { id: 'c', name: 'gamma.example.ts.net', connectedToControl: false, addresses: ['100.64.0.3'], tags: [] });
  harness.sent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('api.telegram.org')) harness.sent.push({ method: String(url).split('/').at(-1), body: JSON.parse(init.body) });
    return originalFetch(url, init);
  };
  harness.press = data => app.processUpdate({ callback_query: {
    id: `press-${data}`, from: { id: 1 }, data, message: { chat: { id: 1, type: 'private' }, message_id: 10 }
  } }, harness.env);
  harness.view = () => harness.sent.filter(call => call.method === 'editMessageText').at(-1).body;
  return harness;
}

// Sorting is checked on the device list, which shows every visible device.
const listOrder = async env => (await app.deviceListView(env, 0)).reply_markup.inline_keyboard.flat()
  .map(button => button.text.match(/\b(alpha|beta|gamma)\b/)?.[1]).filter(Boolean);
const keyboard = view => view.reply_markup.inline_keyboard.map(row => row.map(button => [button.text, button.callback_data]));

test('owner sorts devices in a sort submenu while offline devices stay on top', async t => {
  const { db, env, press, view } = settingsHarness(t);
  db.exec("INSERT INTO servers(name,host,ports,status,consecutive_failures,last_results,created_at,updated_at) VALUES('gamma','c','tailscale','up',1,'[]',1,1)");
  await app.syncTailscaleDevices(env, false);
  await app.syncTailscaleDevices(env, false);
  assert.equal(db.prepare("SELECT status FROM servers WHERE host='c'").get().status, 'down');
  assert.deepEqual(await listOrder(env), ['gamma', 'beta', 'alpha']);
  await press('settings');
  assert.match(view().text, /排序依據：IP 位址/);
  assert.deepEqual(keyboard(view()), [[['↕️ 排序依據', 'sorts']], [['🏷 標籤篩選', 'tags']], [['返回總覽', 'home']]]);
  await press('sorts');
  assert.match(view().text, /離線設備始終置頂/);
  // Country sorting is offered only when GeoIP flags exist.
  assert.deepEqual(keyboard(view()), [[['✓ IP 位址', 'sort:ip']], [['名稱', 'sort:name']], [['返回設定', 'settings']]]);
  await press('sort:country');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM runtime_state WHERE key='settings'").get().n, 0);
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  await press('sort:name');
  // Only the settings row is written; owner replies take no send lease.
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n - before, 1);
  assert.deepEqual(keyboard(view())[1], [['✓ 名稱', 'sort:name']]);
  assert.deepEqual(await listOrder(env), ['gamma', 'alpha', 'beta']);
  env.GEOIP_ENABLED = 'true';
  db.exec(`UPDATE servers SET last_results = json_set(last_results, '$[0].country', 'JP') WHERE host = 'a'`);
  await press('sorts');
  assert.deepEqual(keyboard(view()).map(row => row[0][1]), ['sort:ip', 'sort:name', 'sort:country', 'settings']);
  await press('sort:country');
  // Devices without a country follow those with one.
  assert.deepEqual(await listOrder(env), ['gamma', 'alpha', 'beta']);
  db.exec(`UPDATE servers SET last_results = json_set(last_results, '$[0].country', 'US') WHERE host = 'b'`);
  assert.deepEqual(await listOrder(env), ['gamma', 'alpha', 'beta']);
  db.exec(`UPDATE servers SET last_results = json_set(last_results, '$[0].country', 'AU') WHERE host = 'b'`);
  assert.deepEqual(await listOrder(env), ['gamma', 'beta', 'alpha']);
  const unchanged = db.prepare('SELECT total_changes() AS n').get().n;
  await press('sort:country');
  // Pressing the current sort again rewrites nothing.
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n - unchanged, 0);
  // A saved country order falls back to IP while GeoIP is disabled.
  env.GEOIP_ENABLED = 'false';
  assert.deepEqual(await listOrder(env), ['gamma', 'beta', 'alpha']);
  await press('settings');
  assert.match(view().text, /排序依據：IP 位址/);
});

test('owner toggles hidden tags in a tag submenu and the filter applies immediately', async t => {
  const { db, env, calls, press, view } = settingsHarness(t);
  env.HIDDEN_TAGS = 'tag:personal';
  await app.syncTailscaleDevices(env, false);
  assert.deepEqual(await listOrder(env), ['beta', 'gamma']);
  await press('settings');
  assert.match(view().text, /隱藏標籤：tag:personal$/);
  assert.doesNotMatch(view().text, /預設/);
  assert.ok(!view().reply_markup.inline_keyboard.flat().some(button => button.callback_data.startsWith('hide:')));
  await press('tags');
  assert.match(view().text, /標籤篩選/);
  assert.deepEqual(keyboard(view()), [
    [['✕ tag:personal', 'hide:tag:personal']],
    [['✓ tag:server', 'hide:tag:server']],
    [['返回設定', 'settings']]
  ]);
  const syncs = calls.filter(url => url.includes('/devices?')).length;
  await press('hide:tag:server');
  assert.equal(calls.filter(url => url.includes('/devices?')).length, syncs + 1);
  assert.deepEqual(await listOrder(env), ['gamma']);
  assert.match(view().text, /標籤篩選/);
  await press('hide:tag:personal');
  assert.deepEqual(await listOrder(env), ['alpha', 'gamma']);
  assert.deepEqual(JSON.parse(db.prepare("SELECT token FROM runtime_state WHERE key='settings'").get().token),
    { sort: 'ip', hiddenTags: ['tag:server'] });
  // Once saved, the bot setting is authoritative; the deployment value only seeded it.
  env.HIDDEN_TAGS = 'tag:home';
  await app.syncTailscaleDevices(env, false);
  assert.deepEqual(await listOrder(env), ['alpha', 'gamma']);
  // Buttons from older settings messages fall back to the tag submenu without writing.
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  await press('tags:reset');
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n - before, 0);
  assert.match(view().text, /標籤篩選/);
});

test('settings ignore malformed saved values and overlong tag callbacks', async t => {
  const { db, env, press, sent } = settingsHarness(t);
  env.HIDDEN_TAGS = 'tag:personal';
  db.exec("INSERT INTO runtime_state(key, token) VALUES ('settings', 'not json')");
  await app.syncTailscaleDevices(env, false);
  assert.deepEqual(await listOrder(env), ['beta', 'gamma']);
  await press(`hide:${'x'.repeat(200)}`);
  assert.equal(db.prepare("SELECT token FROM runtime_state WHERE key='settings'").get().token, 'not json');
  assert.equal(sent.length, 1);
  await app.processUpdate({ message: { from: { id: 1 }, chat: { id: 1, type: 'private' }, text: '/settings' } }, env);
  assert.match(sent.at(-1).body.text, /顯示設定/);
  assert.equal(sent.at(-1).method, 'sendMessage');
});

test('overview lists offline devices only while the device list keeps every device', async t => {
  const { db, env } = settingsHarness(t);
  await app.syncTailscaleDevices(env, false);
  const allOnline = await app.dashboardView(env);
  assert.match(allOnline.text, /<b>離線設備<\/b>\n目前沒有離線設備。$/);
  assert.doesNotMatch(allOnline.text, /alpha|beta|gamma/);
  db.exec("UPDATE servers SET status = 'down' WHERE name = 'beta'");
  const overview = await app.dashboardView(env);
  assert.match(overview.text, /🔴 離線：1/);
  assert.match(overview.text, /📋 總計：3/);
  assert.match(overview.text, /<b>離線設備<\/b>\n🔴 <b>beta<\/b>$/);
  assert.deepEqual(await listOrder(env), ['beta', 'alpha', 'gamma']);
});
