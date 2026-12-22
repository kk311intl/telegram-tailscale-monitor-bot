import {
  clampInteger,
  compareTailscaleAddresses,
  countryCodeToFlag,
  escapeHtml,
  evaluateObservation,
  formatAge,
  formatLocalTime,
  hasHiddenTag,
  normalizeTailscaleDevice,
  notificationFailurePlan
} from "./helpers.js";
import { claimUpdate, completeUpdate, releaseUpdate } from "./update-lifecycle.js";
import { acquireLease, releaseLease, readState, checkCooldown, setCooldown, retrySeconds, requestJson, readBoundedText, nowSeconds, safeError } from "./api-runtime.js";
import { t } from "./i18n.js";

const TELEGRAM_API = "https://api.telegram.org";
const TAILSCALE_API = "https://api.tailscale.com/api/v2";
const MAX_BODY_BYTES = 256 * 1024;
const API_TIMEOUT_MS = 10000;
const LIST_PAGE_SIZE = 10;
const GEOIP_API = "https://api.country.is";
const GEOIP_CACHE_SECONDS = 7 * 86400;
const GEOIP_RETRY_SECONDS = 6 * 3600;
const GEOIP_LOOKUPS_PER_SYNC = 5;
const SORT_MODES = ["ip", "name", "country"];
const MAX_SETTING_TAGS = 20;
const MAX_HIDDEN_TAGS = 50;
// Every guarded write binds the current sync lease token to this clause.
const SYNC_FENCE = "EXISTS (SELECT 1 FROM runtime_state WHERE key = 'sync' AND token = ? AND until_at > unixepoch())";
let oauthCache = { clientId: "", token: "", expiresAt: 0 };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      // Fresh means a Tailscale sync succeeded within the last two minutes, so external monitors can alert on a stalled Cron.
      const fresh = await visibilityFresh(env).catch(() => false);
      return json({ ok: fresh, service: env.HEALTH_SERVICE || "tailscale-server-monitor", monitor: "tailscale-api", fresh },
        { status: fresh ? 200 : 503, headers: { "cache-control": "no-store" } });
    }
    if (request.method !== "POST" || url.pathname !== "/webhook") {
      return new Response("Not found", { status: 404 });
    }
    if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET || !/^[1-9]\d*$/.test(String(env.ADMIN_USER_ID || "")) || !Number.isSafeInteger(Number(env.ADMIN_USER_ID))) {
      return new Response("Service configuration error", { status: 503 });
    }
    const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
    if (!(await secureEqual(supplied, env.WEBHOOK_SECRET))) {
      return new Response("Forbidden", { status: 403 });
    }
    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > MAX_BODY_BYTES) return new Response("Payload too large", { status: 413 });
    let update;
    try {
      const body = await readBoundedText(request.body, MAX_BODY_BYTES, request.signal);
      update = JSON.parse(body);
    } catch (error) {
      if (error instanceof RangeError && error.message === "Body size limit exceeded") return new Response("Payload too large", { status: 413 });
      return new Response("Bad request", { status: 400 });
    }
    if (!update || !Number.isSafeInteger(update.update_id) || update.update_id < 0) return new Response("Bad request", { status: 400 });
    const sender = (update.callback_query || update.message)?.from;
    if (!sender || !Number.isSafeInteger(sender.id) || sender.id < 1 || sender.is_bot || String(sender.id) !== String(env.ADMIN_USER_ID)) return json({ ok: true });
    const updateContext = await claimUpdate(env.STATUS_DB, update.update_id);
    if (updateContext.state === "done") return json({ ok: true, duplicate: true });
    if (updateContext.state === "busy") {
      return json({ ok: false, retry: true }, { status: 503, headers: { "retry-after": "2" } });
    }
    try {
      await processUpdate(update, env, ctx);
      await completeUpdate(env.STATUS_DB, updateContext);
      return json({ ok: true });
    } catch (error) {
      console.error("Update processing failed", safeError(error));
      const code = Number(error.telegramErrorCode || 0);
      if (code >= 400 && code < 500 && code !== 429) {
        await completeUpdate(env.STATUS_DB, updateContext);
        return json({ ok: true });
      }
      await releaseUpdate(env.STATUS_DB, updateContext, error);
      return json({ ok: false, retry: true }, { status: 500 });
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(env.SCHEDULER.getByName("monitor").fetch("https://scheduler/checks", {
      method: "POST", body: JSON.stringify({ scheduledTime: event.scheduledTime })
    }).then(response => {
      if (!response.ok) throw new Error(`Scheduled checks failed: HTTP ${response.status}`);
    }));
  }
};

export class StatusScheduler {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }

  async fetch(request) {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const path = new URL(request.url).pathname;
    if (path === "/notifications") {
      this.ctx.waitUntil(drainNotificationOutbox(this.env, 5));
      return json({ ok: true });
    }
    if (path !== "/checks") return new Response("Not found", { status: 404 });
    let event;
    try { event = await request.json(); }
    catch { return new Response("Bad request", { status: 400 }); }
    if (!Number.isSafeInteger(event?.scheduledTime) || event.scheduledTime < 0) {
      return new Response("Bad request", { status: 400 });
    }
    return json({ ok: true, ...(await runScheduledChecks(event, this.env)) });
  }
}

export async function processUpdate(update, env, ctx) {
  const work = { queued: false };
  if (update.callback_query) await processCallback(update.callback_query, env, work);
  else if (update.message) await processMessage(update.message, env, work);
  if (!work.queued) return;
  if (!ctx?.waitUntil) return drainNotificationOutbox(env, 5);
  ctx.waitUntil(env.SCHEDULER.getByName("monitor").fetch("https://scheduler/notifications", {
    method: "POST"
  }).then(response => {
    if (!response.ok) throw new Error(`Notification delivery failed: HTTP ${response.status}`);
  }));
}

async function processMessage(message, env, work) {
  if (!message?.from || message.from.is_bot || !Number.isSafeInteger(message.chat?.id) || message.chat.id === 0) return;
  if (String(message.from.id) !== String(env.ADMIN_USER_ID)) return;
  if (message.chat?.type !== "private") {
    await telegram(env, "sendMessage", { chat_id: message.chat.id, text: t(env.BOT_LANGUAGE, "privateOnly") });
    return;
  }
  if (String(message.chat.id) !== String(env.ADMIN_USER_ID)) return;
  const text = String(message.text || "").trim();
  const command = parseCommand(text);
  if (command === "start") return telegram(env, "sendMessage", {
    chat_id: message.chat.id,
    ...(await dashboardView(env))
  });
  if (command === "status") return telegram(env, "sendMessage", {
    chat_id: message.chat.id, ...(await refreshDashboard(env, 0, work))
  });
  if (command === "list") return sendDeviceList(message.chat.id, env, 0);
  if (command === "settings") return telegram(env, "sendMessage", { chat_id: message.chat.id, ...(await settingsView(env)) });
  return telegram(env, "sendMessage", {
    chat_id: message.chat.id,
    text: t(env.BOT_LANGUAGE, "prompt"),
    reply_markup: mainKeyboard(env)
  });
}

async function processCallback(query, env, work) {
  if (typeof query?.id !== "string" || !query.id) return;
  const privateOwnerChat = query?.message?.chat?.type === "private" &&
    String(query.message.chat.id) === String(env.ADMIN_USER_ID);
  if (!query?.from || query.from.is_bot || String(query.from.id) !== String(env.ADMIN_USER_ID) || !privateOwnerChat) {
    if (query?.id) await telegram(env, "answerCallbackQuery", { callback_query_id: query.id, text: t(env.BOT_LANGUAGE, "unauthorized"), show_alert: true });
    return;
  }
  // Stop the button spinner while the action runs; a stale query ID is not worth a retry.
  const answered = telegram(env, "answerCallbackQuery", { callback_query_id: query.id }).then(() => null,
    error => error.telegramErrorCode === 400 && /query is too old|query ID is invalid/i.test(error.message) ? null : error);
  await runCallbackAction(query, env, work);
  const answerError = await answered;
  if (answerError) throw answerError;
}

async function runCallbackAction(query, env, work) {
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const data = String(query.data || "");
  const [action, rawId = "", rawPage = ""] = data.split(":");
  if (action === "noop") return;
  if (action === "home" && rawId === "") return editOrSend(chatId, messageId, await dashboardView(env), env);
  // Keep refresh buttons in older messages working; new navigation uses plain "home".
  if (action === "refresh" || action === "home") return editOrSend(chatId, messageId, await refreshDashboard(env, Number(rawId || 0), work), env);
  if (action === "page") return editOrSend(chatId, messageId, await dashboardView(env, "", Number(rawId || 0)), env);
  if (action === "list") return editDeviceList(chatId, messageId, env, Number(rawId || 0));
  if (action === "detail") return editDeviceDetail(chatId, messageId, env, Number(rawId), Number(rawPage || 0));
  if (action === "settings") return editOrSend(chatId, messageId, await settingsView(env), env);
  if (action === "sorts") return editOrSend(chatId, messageId, await sortView(env), env);
  if (action === "sort") {
    const settings = await readSettings(env);
    if (sortModes(env).includes(rawId) && rawId !== settings.sort) await saveSettings(env, { ...settings, sort: rawId });
    return editOrSend(chatId, messageId, await sortView(env), env);
  }
  if (action === "tags") return editOrSend(chatId, messageId, await tagFilterView(env), env);
  if (action === "hide") {
    const tag = data.slice(5).trim().toLowerCase();
    if (!tag || tag.length > 128) return;
    const settings = await readSettings(env);
    const hidden = new Set(settings.hiddenTags);
    if (hidden.has(tag)) hidden.delete(tag);
    else if (hidden.size < MAX_HIDDEN_TAGS) hidden.add(tag);
    await saveSettings(env, { ...settings, hiddenTags: [...hidden].sort() });
    // Apply the new filter right away; a failed sync keeps the saved setting for the next minute.
    return editOrSend(chatId, messageId, await tagFilterView(env, await syncWarning(env, work)), env);
  }
  if (action === "check") {
    const id = Number(rawId);
    const warning = await syncWarning(env, work);
    return editDeviceDetail(chatId, messageId, env, id, Number(rawPage || 0), warning);
  }
}

export async function runScheduledChecks(event, env) {
  let sync;
  let syncError;
  try { sync = await syncTailscaleDevices(env, true); }
  catch (error) {
    if (["SYNC_BUSY", "API_COOLDOWN"].includes(error.code)) console.info("Tailscale sync skipped", error.code);
    else { syncError = error; console.error("Tailscale sync failed", safeError(error)); }
  }
  let laterError;
  try {
    await drainNotificationOutbox(env, 5);
    if (sync) await refreshDeviceCountries(sync.devices, env);
  } catch (error) { laterError = error; }
  const scheduledSeconds = Math.floor(Number(event?.scheduledTime || Date.now()) / 1000);
  if (Math.floor(scheduledSeconds / 60) % 60 === 17) {
    // Devices hidden or removed for 90 days are deleted with their events and notifications.
    const staleDevices = "SELECT id FROM servers WHERE ports = 'tailscale' AND enabled = 0 AND updated_at < ?";
    const staleBefore = scheduledSeconds - 90 * 86400;
    await env.STATUS_DB.batch([
      env.STATUS_DB.prepare(`DELETE FROM status_events WHERE server_id IN (${staleDevices})`).bind(staleBefore),
      env.STATUS_DB.prepare(`DELETE FROM notification_outbox WHERE server_id IN (${staleDevices})`).bind(staleBefore),
      env.STATUS_DB.prepare("DELETE FROM servers WHERE ports = 'tailscale' AND enabled = 0 AND updated_at < ?").bind(staleBefore),
      env.STATUS_DB.prepare("DELETE FROM processed_updates WHERE processed_at < ?").bind(scheduledSeconds - 7 * 86400),
      env.STATUS_DB.prepare("DELETE FROM status_events WHERE created_at < ?").bind(scheduledSeconds - 90 * 86400),
      env.STATUS_DB.prepare(`
        DELETE FROM notification_outbox
        WHERE (sent_at > 0 AND sent_at < ?) OR (failed_at > 0 AND failed_at < ?)
      `).bind(scheduledSeconds - 90 * 86400, scheduledSeconds - 90 * 86400)
    ]);
  }
  if (syncError || laterError) throw syncError || laterError;
  return { sync: sync ? "ok" : "skipped" };
}

export async function fetchTailscaleDevices(env, fetchImpl = fetch) {
  const token = await getTailscaleAccessToken(env, fetchImpl);
  const tailnet = encodeURIComponent(String(env.TAILSCALE_TAILNET || "-").trim() || "-");
  const { response, data } = await tailscaleJson(env, fetchImpl, `${TAILSCALE_API}/tailnet/${tailnet}/devices?fields=all`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" }
  }, "Tailscale Devices API");
  if (response.status === 401) oauthCache = { clientId: "", token: "", expiresAt: 0 };
  if (!response.ok) throw new Error(`Tailscale Devices API: HTTP ${response.status}`);
  if (!Array.isArray(data?.devices)) throw new Error("Tailscale Devices API: 回應格式無效");
  const devices = data.devices.map(normalizeTailscaleDevice);
  if (new Set(devices.map(device => device.id)).size !== devices.length) throw new Error("Tailscale Devices API: 設備 ID 重複");
  return devices;
}

async function getTailscaleAccessToken(env, fetchImpl) {
  const clientId = String(env.TAILSCALE_CLIENT_ID || "").trim();
  const clientSecret = String(env.TAILSCALE_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) throw new Error("尚未設定 TAILSCALE_CLIENT_ID 或 TAILSCALE_CLIENT_SECRET");
  const now = Date.now();
  if (oauthCache.clientId === clientId && oauthCache.token && oauthCache.expiresAt > now + 60000) return oauthCache.token;
  const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: "client_credentials" });
  const { response, data } = await tailscaleJson(env, fetchImpl, `${TAILSCALE_API}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString()
  }, "Tailscale OAuth");
  if (!response.ok) throw new Error(`Tailscale OAuth: HTTP ${response.status}`);
  if (!data?.access_token || !Number.isFinite(Number(data.expires_in))) throw new Error("Tailscale OAuth: 回應格式無效");
  oauthCache = {
    clientId,
    token: String(data.access_token),
    expiresAt: now + Math.max(60, Number(data.expires_in)) * 1000
  };
  return oauthCache.token;
}

async function tailscaleJson(env, fetchImpl, url, init, label) {
  await checkCooldown(env.STATUS_DB, 'tailscale');
  const result = await requestJson(fetchImpl, url, init, label, API_TIMEOUT_MS);
  if (result.response.status === 429) {
    const state = env.STATUS_DB ? await readState(env.STATUS_DB, 'tailscale') : {};
    const fallback = Math.min(900, 60 * 2 ** Math.min(Number(state.failures || 0), 4)) + Math.floor(Math.random() * 15);
    await setCooldown(env.STATUS_DB, 'tailscale', retrySeconds(result.response.headers.get('retry-after'), fallback));
    throw Object.assign(new Error(`${label}: HTTP 429`), { code: "API_COOLDOWN" });
  }
  return result;
}

export async function syncTailscaleDevices(env, notify) {
  const lease = await acquireLease(env.STATUS_DB, 'sync', 120);
  if (!lease) throw Object.assign(new Error('設備正在同步，請稍後更新'), { code: "SYNC_BUSY" });
  let released = false;
  try {
  const fetchedDevices = await fetchTailscaleDevices(env);
  const checkedAt = nowSeconds();
  const syncToken = crypto.randomUUID();
  // One round trip reads the stored devices, the last-seen snapshot and the settings.
  const [existingQuery, visibilityQuery, settingsQuery] = await env.STATUS_DB.batch([
    env.STATUS_DB.prepare("SELECT * FROM servers WHERE ports = 'tailscale'"),
    env.STATUS_DB.prepare("SELECT token FROM runtime_state WHERE key = 'visibility'"),
    env.STATUS_DB.prepare("SELECT token FROM runtime_state WHERE key = 'settings'")
  ]);
  const existingById = new Map((existingQuery.results || []).map((row) => [String(row.host), row]));
  const previousSeen = parseLastSeenSnapshot(visibilityQuery.results?.[0]?.token);
  const hiddenTags = new Set(parseSettings(settingsQuery.results?.[0], env).hiddenTags);
  const visibleDevices = fetchedDevices.filter((device) => !hasHiddenTag(device, hiddenTags));
  const devices = visibleDevices.map(device => env.GEOIP_ENABLED === "true"
    ? cachedDeviceCountry(device, parseDevice(existingById.get(device.id)?.last_results))
    : { ...device, country: "" });
  const visibleIds = new Set(devices.map(device => device.id));
  const statements = [];
  let queued = false;
  for (const device of devices) {
    const existing = existingById.get(device.id);
    const saved = persistTailscaleDevice(device, checkedAt, syncToken, env, notify, existing, lease, previousSeen.get(device.id));
    statements.push(...saved.statements);
    queued ||= saved.queued;
  }
  for (const row of existingQuery.results || []) {
    if (Number(row.enabled) === 1 && !visibleIds.has(String(row.host))) {
      statements.push(env.STATUS_DB.prepare(`UPDATE servers SET enabled = 0, updated_at = ?, revision = revision + 1
        WHERE id = ? AND revision = ? AND ports = 'tailscale' AND enabled = 1 AND ${SYNC_FENCE}`)
      .bind(checkedAt, row.id, Number(row.revision || 0), lease));
    }
  }
  statements.push(env.STATUS_DB.prepare(`UPDATE notification_outbox SET failed_at = ?, last_error = 'device hidden'
    WHERE sent_at = 0 AND failed_at = 0 AND server_id IN (SELECT id FROM servers WHERE ports = 'tailscale' AND enabled = 0)
    AND ${SYNC_FENCE}`).bind(checkedAt, lease));
  // A successful API read clears the Tailscale back-off inside the same batch.
  statements.push(env.STATUS_DB.prepare("UPDATE runtime_state SET failures = 0, until_at = 0 WHERE key = 'tailscale' AND (failures != 0 OR until_at != 0)"));
  // A lost fence violates NOT NULL, aborting the whole batch instead of committing a partial snapshot.
  const lastSeenSnapshot = JSON.stringify(devices.map(device => [device.id, device.lastSeen]));
  statements.push(env.STATUS_DB.prepare(`INSERT INTO runtime_state(key, token, until_at)
    VALUES ('visibility', ?, CASE WHEN ${SYNC_FENCE} THEN ? ELSE NULL END)
    ON CONFLICT(key) DO UPDATE SET token = excluded.token, until_at = excluded.until_at`)
    .bind(lastSeenSnapshot, lease, checkedAt + 120));
  // Releasing the lease last saves a round trip; a failed batch rolls it back and the finally block releases it.
  statements.push(env.STATUS_DB.prepare("UPDATE runtime_state SET token = '', until_at = 0 WHERE key = 'sync' AND token = ?").bind(lease));
  let results;
  try { results = await env.STATUS_DB.batch(statements); }
  catch (error) {
    if (/NOT NULL constraint failed: runtime_state\.until_at/i.test(String(error.message))) throw new Error('同步已逾時，未套用設備資料');
    throw error;
  }
  released = true;
  if (Number(results.at(-2)?.meta?.changes) !== 1) throw new Error('同步已逾時，未套用設備資料');
  return { devices, queued };
  } finally { if (!released) await releaseLease(env.STATUS_DB, 'sync', lease); }
}

function cachedDeviceCountry(device, previous) {
  const samePublicIp = Boolean(device.publicIp && device.publicIp === previous.publicIp);
  return { ...device,
    country: samePublicIp && /^[A-Z]{2}$/.test(String(previous.country || "").toUpperCase()) ? String(previous.country).toUpperCase() : "",
    countryCheckedAt: samePublicIp ? Number(previous.countryCheckedAt || 0) : 0,
    countryRetryAt: samePublicIp ? Number(previous.countryRetryAt || 0) : 0
  };
}

async function refreshDeviceCountries(devices, env) {
  if (env.GEOIP_ENABLED !== "true") return;
  const checkedAt = nowSeconds();
  const candidates = devices.filter(device => device.publicIp && checkedAt >= device.countryRetryAt &&
    (!device.country || checkedAt - device.countryCheckedAt >= GEOIP_CACHE_SECONDS)).slice(0, GEOIP_LOOKUPS_PER_SYNC);
  if (!candidates.length) return;
  const enriched = await enrichDeviceCountries(candidates, checkedAt);
  const lease = await acquireLease(env.STATUS_DB, 'sync', 30);
  if (!lease) return;
  try {
    await env.STATUS_DB.batch(enriched.map((device, index) => env.STATUS_DB.prepare(`
      UPDATE servers SET last_results = json_set(last_results,
        '$[0].country', ?, '$[0].countryCheckedAt', ?, '$[0].countryRetryAt', ?),
        revision = revision + 1, updated_at = ?
      WHERE host = ? AND ports = 'tailscale' AND enabled = 1
        AND json_extract(last_results, '$[0].publicIp') = ?
        AND COALESCE(json_extract(last_results, '$[0].countryCheckedAt'), 0) = ?
        AND COALESCE(json_extract(last_results, '$[0].countryRetryAt'), 0) = ?
        AND ${SYNC_FENCE}
    `).bind(device.country, device.countryCheckedAt, device.countryRetryAt, checkedAt, device.id,
      device.publicIp, candidates[index].countryCheckedAt, candidates[index].countryRetryAt, lease)));
  } finally { await releaseLease(env.STATUS_DB, 'sync', lease); }
}

async function enrichDeviceCountries(devices, checkedAt, fetchImpl = fetch) {
  const enriched = devices.map(device => ({ ...device }));
  await Promise.all(enriched.map(async (device) => {
    try {
      const { response, data } = await requestJson(
        fetchImpl,
        `${GEOIP_API}/${encodeURIComponent(device.publicIp)}`,
        { headers: { accept: "application/json" } },
        "GeoIP"
      );
      if (!response.ok) throw new Error(`GeoIP: HTTP ${response.status}`);
      const country = String(data?.country || "").trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(country)) throw new Error("GeoIP: 回應格式無效");
      device.country = country;
      device.countryCheckedAt = checkedAt;
      device.countryRetryAt = 0;
    } catch (error) {
      device.countryRetryAt = checkedAt + GEOIP_RETRY_SECONDS;
      console.error("GeoIP lookup failed", safeError(error));
    }
  }));
  return enriched;
}

function persistTailscaleDevice(device, checkedAt, syncToken, env, notify, existing, lease, previousLastSeen) {
  const base = existing && Number(existing.enabled) === 1 ? existing : { status: "unknown" };
  const previousDevice = parseDevice(existing?.last_results);
  if (previousLastSeen !== undefined) previousDevice.lastSeen = previousLastSeen;
  const offlineAfter = clampInteger(env.OFFLINE_AFTER, 2, 10, 2);
  const canCount = device.connectedToControl || !base.consecutive_failures || checkedAt - Number(previousDevice.observationAt || existing?.last_checked_at || 0) >= 60;
  const observation = canCount
    ? evaluateObservation(base, device.connectedToControl, offlineAfter)
    : { status: base.status, failures: base.consecutive_failures, successes: 0, event: null };
  observation.failures = Math.min(observation.failures, offlineAfter);
  observation.successes = Math.min(observation.successes, 1);
  device.observationAt = canCount ? checkedAt : Number(previousDevice.observationAt || existing?.last_checked_at || 0);
  const changedAt = observation.event ? checkedAt : Number(existing?.last_changed_at || 0);
  const eventLastSeen = observation.event === "recovered" ? previousDevice.lastSeen : device.lastSeen;
  const metadata = JSON.stringify([device]);
  if (existing && Number(existing.enabled) === 1 && existing.name === device.displayName &&
      existing.status === observation.status && !existing.last_error &&
      Number(existing.consecutive_failures || 0) === observation.failures &&
      Number(existing.consecutive_successes || 0) === observation.successes &&
      stableDeviceMetadata(previousDevice) === stableDeviceMetadata(device)) return { statements: [], queued: false };
  if (!existing) {
    return { queued: false, statements: [env.STATUS_DB.prepare(`
      INSERT INTO servers(
        name, host, ports, enabled, status, consecutive_failures, consecutive_successes,
        last_checked_at, last_changed_at, last_results, last_error,
        revision, last_check_token, created_at, updated_at
      ) SELECT ?, ?, 'tailscale', 1, ?, ?, ?, ?, 0, ?, '', 0, ?, ?, ?
      WHERE ${SYNC_FENCE}
    `).bind(
      device.displayName, device.id, observation.status, observation.failures, observation.successes,
      checkedAt, metadata, syncToken, checkedAt, checkedAt, lease
    )] };
  }
  const checkToken = `${syncToken}:${existing.id}`;
  const statements = [env.STATUS_DB.prepare(`
    UPDATE servers SET name = ?, enabled = 1, status = ?, consecutive_failures = ?,
      consecutive_successes = ?, last_checked_at = ?, last_changed_at = ?, last_results = ?,
      last_error = '', revision = revision + 1, last_check_token = ?, updated_at = ?
    WHERE id = ? AND revision = ? AND host = ? AND ports = 'tailscale'
      AND ${SYNC_FENCE}
  `).bind(
    device.displayName, observation.status, observation.failures, observation.successes,
    checkedAt, changedAt, metadata, syncToken, checkedAt,
    existing.id, Number(existing.revision || 0), device.id, lease
  )];
  if (observation.event) {
    statements.push(env.STATUS_DB.prepare(`
      INSERT INTO status_events(server_id, event, detail, created_at)
      SELECT id, ?, ?, ? FROM servers WHERE id = ? AND last_check_token = ?
    `).bind(observation.event, eventLastSeen || "", checkedAt, existing.id, syncToken));
    if (notify && env.BOT_TOKEN && env.ADMIN_USER_ID) {
      statements.push(env.STATUS_DB.prepare(`
        INSERT INTO notification_outbox(server_id, check_token, event, payload, next_attempt_at, created_at)
        SELECT id, ?, ?, ?, ?, ? FROM servers WHERE id = ? AND last_check_token = ?
      `).bind(checkToken, observation.event, JSON.stringify({
        id: existing.id,
        name: device.displayName,
        device,
        event: observation.event,
        eventTime: checkedAt
      }), checkedAt, checkedAt, existing.id, syncToken));
    }
  }
  return { statements, queued: Boolean(observation.event && notify && env.BOT_TOKEN && env.ADMIN_USER_ID) };
}

async function drainNotificationOutbox(env, limit) {
  if (!env.BOT_TOKEN || !env.ADMIN_USER_ID) return;
  let remaining = limit;
  while (remaining > 0) {
    if (!(await visibilityFresh(env))) return;
    const due = await env.STATUS_DB.prepare(`
    SELECT n.* FROM notification_outbox n
    JOIN servers s ON s.id = n.server_id
    WHERE s.ports = 'tailscale' AND s.enabled = 1 AND n.sent_at = 0 AND n.failed_at = 0
      AND n.next_attempt_at <= ? AND n.lease_until <= ?
      AND NOT EXISTS (SELECT 1 FROM notification_outbox earlier
        WHERE earlier.server_id = n.server_id AND earlier.id < n.id
          AND earlier.sent_at = 0 AND earlier.failed_at = 0)
    ORDER BY n.next_attempt_at ASC, n.id ASC LIMIT ?
    `).bind(nowSeconds(), nowSeconds(), remaining).all();
    let processed = false;
    for (const notification of due.results || []) {
      if (!(await visibilityFresh(env))) return;
      if ((await readState(env.STATUS_DB, 'telegram')).until_at > nowSeconds()) return;
      processed = await deliverNotification(notification, env) || processed;
      remaining--;
    }
    if (!processed) return;
  }
}

async function deliverNotification(notification, env) {
  const syncLease = await acquireLease(env.STATUS_DB, 'sync', 30);
  if (!syncLease) return false;
  try {
  if (!(await visibilityFresh(env))) return false;
  const leaseToken = crypto.randomUUID();
  const claimed = await env.STATUS_DB.prepare(`
    UPDATE notification_outbox SET lease_token = ?, lease_until = ?
    WHERE id = ? AND sent_at = 0 AND failed_at = 0 AND next_attempt_at <= ? AND lease_until <= ?
      AND server_id IN (SELECT id FROM servers WHERE ports = 'tailscale' AND enabled = 1)
      AND ${SYNC_FENCE}
  `).bind(leaseToken, nowSeconds() + 60, notification.id, nowSeconds(), nowSeconds(), syncLease).run();
  if (Number(claimed.meta?.changes || 0) !== 1) return false;
  try {
    const payload = JSON.parse(notification.payload);
    await sendStatusNotification(payload, env, syncLease);
    await markDeliverySent(env.STATUS_DB, notification.id, leaseToken);
  } catch (error) {
    await recordDeliveryFailure(env.STATUS_DB, notification, leaseToken, error);
    console.error("Status notification failed", safeError(error));
  }
  return true;
  } finally { await releaseLease(env.STATUS_DB, 'sync', syncLease); }
}

async function markDeliverySent(db, id, leaseToken) {
  await db.prepare(`UPDATE notification_outbox SET sent_at = ?, last_error = '', lease_token = '', lease_until = 0
    WHERE id = ? AND sent_at = 0 AND lease_token = ?`).bind(nowSeconds(), id, leaseToken).run();
}

async function recordDeliveryFailure(db, notification, leaseToken, error) {
  const plan = notificationFailurePlan(error, notification.attempts, nowSeconds());
  const field = plan.terminal ? 'failed_at' : 'next_attempt_at';
  const timestamp = plan.terminal ? nowSeconds() : plan.nextAttemptAt;
  await db.prepare(`UPDATE notification_outbox SET attempts = ?, ${field} = ?, last_error = ?, lease_token = '', lease_until = 0
    WHERE id = ? AND sent_at = 0 AND lease_token = ?`
  ).bind(plan.attempts, timestamp, safeError(error), notification.id, leaseToken).run();
}

async function sendStatusNotification(payload, env, visibilityLease) {
  if (!payload || !Number.isSafeInteger(payload.id) || payload.id < 1 || typeof payload.name !== "string" ||
      !payload.device || typeof payload.device !== "object" || Array.isArray(payload.device) ||
      !["down", "recovered"].includes(payload.event) || !Number.isSafeInteger(payload.eventTime) ||
      payload.eventTime < 0 || !Number.isFinite(new Date(payload.eventTime * 1000).getTime())) {
    throw new SyntaxError("Invalid status notification payload");
  }
  const offline = payload.event === "down";
  const label = deviceLabel(payload.name, payload.device, env);
  await telegram(env, "sendMessage", {
    chat_id: env.ADMIN_USER_ID,
    text: [
      `${offline ? "🔴" : "🟢"} <b>${t(env.BOT_LANGUAGE, offline ? "offlineTitle" : "recoveredTitle")}</b>`,
      `<b>${escapeHtml(label)}</b>`,
      offline
        ? `${t(env.BOT_LANGUAGE, "lastOnline")}${t(env.BOT_LANGUAGE, "colon")}${formatTailscaleTime(payload.device.lastSeen, env.TIME_ZONE, env.BOT_LANGUAGE)}`
        : `${t(env.BOT_LANGUAGE, "recoveryTime")}${t(env.BOT_LANGUAGE, "colon")}${formatLocalTime(payload.eventTime, env.TIME_ZONE)}`
    ].join("\n"),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [[{ text: t(env.BOT_LANGUAGE, "viewDetails"), callback_data: `detail:${payload.id}:0` }]] }
  }, visibilityLease);
}


async function syncWarning(env, work) {
  try {
    const result = await syncTailscaleDevices(env, true);
    if (work) work.queued ||= result.queued;
    return "";
  } catch (error) {
    console.error("Tailscale sync failed", safeError(error));
    return safeError(error);
  }
}

async function refreshDashboard(env, page = 0, work) {
  const warning = await syncWarning(env, work);
  return dashboardView(env, warning, page);
}

async function dashboardView(env, warning = "", requestedPage = 0) {
  if (!(await visibilityFresh(env))) return unavailableView(env);
  const devices = await visibleDeviceRows(env);
  // The overview lists offline devices only; the device list keeps every device.
  const offline = devices.filter((item) => item.status === "down");
  const pages = Math.max(1, Math.ceil(offline.length / LIST_PAGE_SIZE));
  const page = clampInteger(requestedPage, 0, pages - 1, 0);
  const lines = offline.length
    ? offline.slice(page * LIST_PAGE_SIZE, (page + 1) * LIST_PAGE_SIZE).map((row) => formatDashboardDevice(row, env))
    : [t(env.BOT_LANGUAGE, devices.length ? "noOfflineDevices" : "noDevices")];
  return {
    text: [
      `<b>${escapeHtml(truncate(env.BOT_TITLE || t(env.BOT_LANGUAGE, "dashboardTitle"), 80))}</b>`,
      "",
      `🟢 ${t(env.BOT_LANGUAGE, "online")}${t(env.BOT_LANGUAGE, "colon")}${devices.filter((item) => item.status === "up").length}`,
      `🔴 ${t(env.BOT_LANGUAGE, "offline")}${t(env.BOT_LANGUAGE, "colon")}${offline.length}`,
      `⚪ ${t(env.BOT_LANGUAGE, "pending")}${t(env.BOT_LANGUAGE, "colon")}${devices.filter((item) => item.status === "unknown").length}`,
      `📋 ${t(env.BOT_LANGUAGE, "total")}${t(env.BOT_LANGUAGE, "colon")}${devices.length}`,
      warning ? `\n⚠️ ${t(env.BOT_LANGUAGE, "syncFailed")}` : null,
      "",
      `<b>${t(env.BOT_LANGUAGE, "offlineDevices")}</b>${pages > 1 ? ` · ${page + 1}/${pages}` : ""}`,
      ...lines
    ].filter(line => line !== null).join("\n"),
    parse_mode: "HTML",
    reply_markup: mainKeyboard(env, page, pages)
  };
}

function formatDashboardDevice(row, env) {
  const label = deviceLabel(row.name, parseDevice(row.last_results), env);
  return `${statusIcon(row.status)} <b>${escapeHtml(truncate(label, 35))}</b>`;
}

function deviceLabel(name, device, env) {
  const flag = env.GEOIP_ENABLED === "true" ? countryCodeToFlag(device?.country) : "";
  return `${name}${flag ? ` ${flag}` : ""}`;
}

// Offline devices always come first; the chosen key orders the rest.
function sortDeviceRows(rows, sort) {
  const keyed = rows.map(row => {
    const device = parseDevice(row.last_results);
    return { row, address: device.addresses?.[0], country: /^[A-Z]{2}$/.test(String(device.country || "")) ? device.country : "" };
  });
  const byOffline = (a, b) => Number(b.row.status === "down") - Number(a.row.status === "down");
  const byAddress = (a, b) => compareTailscaleAddresses(a.address, b.address);
  const byName = (a, b) => String(a.row.name).localeCompare(String(b.row.name), "zh-Hant");
  const byCountry = (a, b) => Number(!a.country) - Number(!b.country) || a.country.localeCompare(b.country);
  const order = [byOffline, ...(sort === "name" ? [byName, byAddress] : sort === "country" ? [byCountry, byAddress, byName] : [byAddress, byName])];
  return keyed.sort((a, b) => {
    for (const compare of order) {
      const result = compare(a, b);
      if (result) return result;
    }
    return 0;
  }).map(item => item.row);
}

async function visibleDeviceRows(env) {
  const [query, settings] = await Promise.all([
    env.STATUS_DB.prepare("SELECT * FROM servers WHERE ports = 'tailscale' AND enabled = 1").all(),
    readSettings(env)
  ]);
  return sortDeviceRows(query.results || [], settings.sort);
}

// Settings live in one runtime_state row and are written only when the owner changes them.
// HIDDEN_TAGS only seeds the hidden tags until the first saved change.
async function readSettings(env) {
  return parseSettings(await readState(env.STATUS_DB, 'settings'), env);
}

function parseSettings(row, env) {
  let saved;
  try { saved = JSON.parse(row?.token || "{}"); } catch { saved = {}; }
  if (!saved || typeof saved !== "object") saved = {};
  const tags = (Array.isArray(saved.hiddenTags) ? saved.hiddenTags : String(env.HIDDEN_TAGS || "").split(","))
    .map(tag => String(tag).trim().toLowerCase()).filter(Boolean);
  return { sort: sortModes(env).includes(saved.sort) ? saved.sort : "ip", hiddenTags: [...new Set(tags)] };
}

// Country sorting needs GeoIP flags, so it is offered only when GeoIP is enabled.
function sortModes(env) {
  return env.GEOIP_ENABLED === "true" ? SORT_MODES : SORT_MODES.filter(mode => mode !== "country");
}

async function saveSettings(env, settings) {
  const value = { sort: settings.sort, hiddenTags: settings.hiddenTags };
  await env.STATUS_DB.prepare(`INSERT INTO runtime_state(key, token) VALUES ('settings', ?)
    ON CONFLICT(key) DO UPDATE SET token = excluded.token`).bind(JSON.stringify(value)).run();
}

function tagCallback(tag) {
  const data = `hide:${tag}`;
  return new TextEncoder().encode(data).length <= 64 ? data : "";
}

function hiddenTagsText(settings, lang) {
  return settings.hiddenTags.length ? escapeHtml(truncate(settings.hiddenTags.join(", "), 300)) : t(lang, "none");
}

async function settingsView(env) {
  const lang = env.BOT_LANGUAGE;
  const settings = await readSettings(env);
  return {
    text: [
      `<b>⚙️ ${t(lang, "settings")}</b>`,
      "",
      `${t(lang, "sortBy")}${t(lang, "colon")}${t(lang, `sort_${settings.sort}`)}`,
      `${t(lang, "hiddenTags")}${t(lang, "colon")}${hiddenTagsText(settings, lang)}`
    ].join("\n"),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [
      [{ text: `↕️ ${t(lang, "sortBy")}`, callback_data: "sorts" }],
      [{ text: `🏷 ${t(lang, "tagFilter")}`, callback_data: "tags" }],
      [{ text: t(lang, "backOverview"), callback_data: "home" }]
    ] }
  };
}

async function sortView(env) {
  const lang = env.BOT_LANGUAGE;
  const settings = await readSettings(env);
  return {
    text: [`<b>↕️ ${t(lang, "sortBy")}</b>`, "", t(lang, "sortHelp")].join("\n"),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [
      ...sortModes(env).map(mode => [{ text: `${mode === settings.sort ? "✓ " : ""}${t(lang, `sort_${mode}`)}`, callback_data: `sort:${mode}` }]),
      [{ text: t(lang, "backSettings"), callback_data: "settings" }]
    ] }
  };
}

async function tagFilterView(env, warning = "") {
  const lang = env.BOT_LANGUAGE;
  const [settings, query] = await Promise.all([
    readSettings(env),
    env.STATUS_DB.prepare("SELECT last_results FROM servers WHERE ports = 'tailscale' AND enabled = 1").all()
  ]);
  const hidden = new Set(settings.hiddenTags);
  const known = new Set(hidden);
  for (const row of query.results || []) {
    for (const tag of parseDevice(row.last_results).tags || []) known.add(String(tag).toLowerCase());
  }
  const tagButtons = [...known].sort().filter(tagCallback).slice(0, MAX_SETTING_TAGS).map(tag => ({
    text: `${hidden.has(tag) ? "✕" : "✓"} ${truncate(tag, 28)}`, callback_data: tagCallback(tag)
  }));
  return {
    text: [
      `<b>🏷 ${t(lang, "tagFilter")}</b>`,
      "",
      tagButtons.length ? t(lang, "tagHelp") : t(lang, "noTags"),
      warning ? `\n⚠️ ${t(lang, "syncFailed")}` : null
    ].filter(line => line !== null).join("\n"),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [...tagButtons.map(button => [button]), [{ text: t(lang, "backSettings"), callback_data: "settings" }]] }
  };
}

function pageNavigation(env, page, pages, action) {
  const buttons = [];
  if (page > 0) buttons.push({ text: t(env.BOT_LANGUAGE, "previous"), callback_data: `${action}:${page - 1}` });
  buttons.push({ text: `${page + 1}/${pages}`, callback_data: "noop" });
  if (page + 1 < pages) buttons.push({ text: t(env.BOT_LANGUAGE, "next"), callback_data: `${action}:${page + 1}` });
  return buttons;
}

function mainKeyboard(env, page = 0, pages = 1) {
  // Refresh comes first; page navigation stays on one row; other menu actions get one row each.
  return { inline_keyboard: [
    [{ text: `🔄 ${t(env.BOT_LANGUAGE, "refresh")}`, callback_data: `refresh:${page}` }],
    ...(pages > 1 ? [pageNavigation(env, page, pages, 'page')] : []),
    [{ text: `📋 ${t(env.BOT_LANGUAGE, "deviceList")}`, callback_data: "list:0" }],
    [{ text: `⚙️ ${t(env.BOT_LANGUAGE, "settingsButton")}`, callback_data: "settings" }]
  ] };
}

async function sendDeviceList(chatId, env, page) {
  return telegram(env, "sendMessage", { chat_id: chatId, ...(await deviceListView(env, page)) });
}

async function editDeviceList(chatId, messageId, env, page) {
  return editOrSend(chatId, messageId, await deviceListView(env, page), env);
}

async function deviceListView(env, requestedPage) {
  if (!(await visibilityFresh(env))) return unavailableView(env);
  const allRows = await visibleDeviceRows(env);
  const total = allRows.length;
  const pages = Math.max(1, Math.ceil(total / LIST_PAGE_SIZE));
  const page = Math.min(pages - 1, clampInteger(requestedPage, 0, Number.MAX_SAFE_INTEGER, 0));
  const rows = allRows.slice(page * LIST_PAGE_SIZE, (page + 1) * LIST_PAGE_SIZE);
  const buttons = rows.map((row) => [{
    text: `${statusIcon(row.status)} ${truncate(deviceLabel(row.name, parseDevice(row.last_results), env), 33)}`,
    callback_data: `detail:${row.id}:${page}`
  }]);
  buttons.push(pageNavigation(env, page, pages, 'list'));
  buttons.push([{ text: t(env.BOT_LANGUAGE, "backOverview"), callback_data: "home" }]);
  return {
    text: `<b>${t(env.BOT_LANGUAGE, "deviceList")}</b>\n${t(env.BOT_LANGUAGE, "listSummary", total)}`,
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: buttons }
  };
}

async function editDeviceDetail(chatId, messageId, env, id, page = 0, warning = "") {
  return editOrSend(chatId, messageId, await deviceDetailView(env, id, page, warning), env);
}

async function deviceDetailView(env, id, page, warning = "") {
  page = clampInteger(page, 0, Number.MAX_SAFE_INTEGER, 0);
  const row = await getDeviceRow(env, id);
  if (!row) return (await visibilityFresh(env)) ? { text: t(env.BOT_LANGUAGE, "removed"), reply_markup: mainKeyboard(env) } : unavailableView(env);
  if (Number(row.visibility_until || 0) <= nowSeconds()) return unavailableView(env);
  const device = parseDevice(row.last_results);
  const latestSeen = parseLastSeenSnapshot(row.visibility_snapshot);
  if (latestSeen.has(String(row.host))) device.lastSeen = latestSeen.get(String(row.host));
  const label = deviceLabel(row.name, device, env);
  return {
    text: [
      `${statusIcon(row.status)} <b>${escapeHtml(label)}</b>`,
      `${t(env.BOT_LANGUAGE, "status")}${t(env.BOT_LANGUAGE, "colon")}${statusLabel(row.status, env.BOT_LANGUAGE)}`,
      `${t(env.BOT_LANGUAGE, "system")}${t(env.BOT_LANGUAGE, "colon")}${escapeHtml(device.os || t(env.BOT_LANGUAGE, "unknown"))}`,
      `${t(env.BOT_LANGUAGE, "lastOnline")}${t(env.BOT_LANGUAGE, "colon")}${formatTailscaleTime(device.lastSeen, env.TIME_ZONE, env.BOT_LANGUAGE)}`,
      `${t(env.BOT_LANGUAGE, "apiSync")}${t(env.BOT_LANGUAGE, "colon")}${formatAge(Number(row.visibility_until || 0) - 120, undefined, env.BOT_LANGUAGE)}`,
      warning ? `\n⚠️ ${t(env.BOT_LANGUAGE, "syncFailed")}` : ""
    ].filter(Boolean).join("\n"),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [
      [{ text: `🔄 ${t(env.BOT_LANGUAGE, "refresh")}`, callback_data: `check:${row.id}:${page}` }],
      [{ text: t(env.BOT_LANGUAGE, "backList"), callback_data: `list:${page}` }, { text: t(env.BOT_LANGUAGE, "backOverview"), callback_data: "home" }]
    ] }
  };
}

async function getDeviceRow(env, id) {
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const row = await env.STATUS_DB.prepare(
    `SELECT servers.*,
      (SELECT token FROM runtime_state WHERE key = 'visibility') AS visibility_snapshot,
      (SELECT until_at FROM runtime_state WHERE key = 'visibility') AS visibility_until
      FROM servers WHERE id = ? AND ports = 'tailscale' AND enabled = 1`
  ).bind(id).first();
  return row;
}

async function visibilityFresh(env) {
  return Number((await readState(env.STATUS_DB, 'visibility')).until_at || 0) > nowSeconds();
}

function unavailableView(env) {
  return { text: t(env.BOT_LANGUAGE, "unavailable"), reply_markup: mainKeyboard(env) };
}

async function editOrSend(chatId, messageId, view, env) {
  if (messageId) {
    try {
      return await telegram(env, "editMessageText", { chat_id: chatId, message_id: messageId, ...view });
    } catch (error) {
      if (String(error).includes("message is not modified")) return;
      if (error.telegramErrorCode !== 400 || !/message to edit not found|message can't be edited/i.test(error.message)) throw error;
    }
  }
  return telegram(env, "sendMessage", { chat_id: chatId, ...view });
}

// Replies to the owner go straight out after the cooldown check. Only status notifications
// take the send lease, so a notification is never sent after its sync or visibility lease lapsed.
async function telegram(env, method, payload, visibilityLease = '') {
  await checkCooldown(env.STATUS_DB, 'telegram');
  if (!visibilityLease) return callTelegram(env, method, payload);
  const lease = await acquireLease(env.STATUS_DB, 'telegram-send', 30);
  if (!lease) throw Object.assign(new Error('Telegram 發送中，請稍後重試'), { telegramErrorCode: 429, retryAfter: 1 });
  try {
    const renewed = await env.STATUS_DB.prepare(`UPDATE runtime_state SET until_at = unixepoch() + 30
      WHERE ((key = 'telegram-send' AND token = ?) OR (key = 'sync' AND token = ?))
        AND EXISTS (SELECT 1 FROM runtime_state WHERE key = 'telegram-send' AND token = ? AND until_at > unixepoch())
        AND EXISTS (SELECT 1 FROM runtime_state WHERE key = 'sync' AND token = ? AND until_at > unixepoch())
        AND EXISTS (SELECT 1 FROM runtime_state WHERE key = 'visibility' AND until_at > unixepoch())
        AND NOT EXISTS (SELECT 1 FROM runtime_state WHERE key = 'telegram' AND until_at > unixepoch())`
    ).bind(lease, visibilityLease, lease, visibilityLease).run();
    if (Number(renewed.meta?.changes || 0) !== 2) {
      throw Object.assign(new Error('Telegram or notification visibility lease expired'), { telegramErrorCode: 429, retryAfter: 1 });
    }
    return await callTelegram(env, method, payload);
  } finally {
    await releaseLease(env.STATUS_DB, 'telegram-send', lease);
  }
}

async function callTelegram(env, method, payload) {
  const { response, data } = await requestJson(fetch, `${TELEGRAM_API}/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  }, `Telegram ${method}`, API_TIMEOUT_MS);
  if (!response.ok || !data?.ok) {
    const error = new Error(`Telegram ${method}: ${data?.description || response.status}`);
    error.telegramErrorCode = Number(data?.error_code || response.status);
    error.retryAfter = retrySeconds(data?.parameters?.retry_after ?? response.headers.get('retry-after'), 60);
    if (error.telegramErrorCode === 429) await setCooldown(env.STATUS_DB, 'telegram', error.retryAfter);
    throw error;
  }
  return data.result;
}

async function secureEqual(left, right) {
  const encoder = new TextEncoder();
  const [a, b] = [encoder.encode(String(left)), encoder.encode(String(right))];
  const key = await crypto.subtle.importKey("raw", encoder.encode("webhook-check"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const [sa, sb] = await Promise.all([crypto.subtle.sign("HMAC", key, a), crypto.subtle.sign("HMAC", key, b)]);
  const va = new Uint8Array(sa); const vb = new Uint8Array(sb);
  let difference = va.length ^ vb.length;
  for (let index = 0; index < Math.max(va.length, vb.length); index += 1) difference |= (va[index] || 0) ^ (vb[index] || 0);
  return difference === 0;
}

function stableDeviceMetadata(device) {
  const { lastSeen, observationAt, ...metadata } = device;
  return JSON.stringify(metadata);
}

function parseLastSeenSnapshot(value) {
  try { return new Map(JSON.parse(value || '[]')); }
  catch { return new Map(); }
}

function parseDevice(value) {
  try {
    const parsed = JSON.parse(String(value || "[]"));
    return Array.isArray(parsed) && parsed[0] && typeof parsed[0] === "object" ? parsed[0] : {};
  } catch { return {}; }
}

function formatTailscaleTime(value, timeZone, lang) {
  const seconds = Math.floor(Date.parse(String(value || "")) / 1000);
  return Number.isFinite(seconds) ? formatLocalTime(seconds, timeZone) : t(lang, "noTime");
}

function parseCommand(text) {
  const match = String(text || "").match(/^\/([a-z]+)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i);
  return match ? match[1].toLowerCase() : "";
}

function statusIcon(status) { return status === "up" ? "🟢" : status === "down" ? "🔴" : "⚪"; }
function statusLabel(status, lang) { return t(lang, status === "up" ? "online" : status === "down" ? "offline" : "pending"); }
function truncate(value, length) { const characters = Array.from(String(value || "")); return characters.length > length ? `${characters.slice(0, length - 1).join("")}…` : characters.join(""); }
function json(value, init = {}) {
  return new Response(JSON.stringify(value), { ...init, headers: { "content-type": "application/json; charset=utf-8", ...(init.headers || {}) } });
}
