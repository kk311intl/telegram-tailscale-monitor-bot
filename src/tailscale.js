// Tailscale OAuth and Devices API reads, device sync into D1 and opt-in GeoIP flags.
import { clampInteger, evaluateObservation, hasHiddenTag, normalizeTailscaleDevice, parseLastSeenSnapshot, parseDevice } from "./helpers.js";
import { acquireLease, releaseLease, readState, checkCooldown, setCooldown, retrySeconds, requestJson, nowSeconds, safeError, API_TIMEOUT_MS } from "./api-runtime.js";
import { SYNC_FENCE, parseSettings } from "./store.js";

export const TAILSCALE_API = "https://api.tailscale.com/api/v2";
export const GEOIP_API = "https://api.country.is";
export const GEOIP_CACHE_SECONDS = 7 * 86400;
export const GEOIP_RETRY_SECONDS = 6 * 3600;
export const GEOIP_LOOKUPS_PER_SYNC = 5;
let oauthCache = { clientId: "", token: "", expiresAt: 0 };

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

export async function getTailscaleAccessToken(env, fetchImpl) {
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

export async function tailscaleJson(env, fetchImpl, url, init, label) {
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

export function cachedDeviceCountry(device, previous) {
  const samePublicIp = Boolean(device.publicIp && device.publicIp === previous.publicIp);
  return { ...device,
    country: samePublicIp && /^[A-Z]{2}$/.test(String(previous.country || "").toUpperCase()) ? String(previous.country).toUpperCase() : "",
    countryCheckedAt: samePublicIp ? Number(previous.countryCheckedAt || 0) : 0,
    countryRetryAt: samePublicIp ? Number(previous.countryRetryAt || 0) : 0
  };
}

export async function refreshDeviceCountries(devices, env) {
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

export async function enrichDeviceCountries(devices, checkedAt, fetchImpl = fetch) {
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

export function persistTailscaleDevice(device, checkedAt, syncToken, env, notify, existing, lease, previousLastSeen) {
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

export function stableDeviceMetadata(device) {
  const { lastSeen, observationAt, ...metadata } = device;
  return JSON.stringify(metadata);
}

export async function syncWarning(env, work) {
  try {
    const result = await syncTailscaleDevices(env, true);
    if (work) work.queued ||= result.queued;
    return "";
  } catch (error) {
    console.error("Tailscale sync failed", safeError(error));
    return safeError(error);
  }
}
