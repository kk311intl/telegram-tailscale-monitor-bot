// Worker entry: webhook, Cron and the StatusScheduler Durable Object, plus command and button routing.
import { readBoundedText, safeError } from "./api-runtime.js";
import { claimUpdate, completeUpdate, releaseUpdate } from "./update-lifecycle.js";
import { t } from "./i18n.js";
import { visibilityFresh, readSettings, sortModes, saveSettings } from "./store.js";
import { editOrSend, sendMenu, deleteExpiredMessages, telegram } from "./telegram.js";
import { syncTailscaleDevices, refreshDeviceCountries, syncWarning } from "./tailscale.js";
import { drainNotificationOutbox } from "./notifications.js";
import { refreshDashboard, dashboardView, settingsView, sortView, tagFilterView, mainKeyboard, sendDeviceList, editDeviceList, editDeviceDetail } from "./views.js";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_HIDDEN_TAGS = 50;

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
  if (command === "start") return sendMenu(message.chat.id, await dashboardView(env), env, message.message_id);
  if (command === "status") return sendMenu(message.chat.id, await refreshDashboard(env, 0, work), env, message.message_id);
  if (command === "list") return sendDeviceList(message.chat.id, env, 0, message.message_id);
  if (command === "settings") return sendMenu(message.chat.id, await settingsView(env), env, message.message_id);
  return sendMenu(message.chat.id, { text: t(env.BOT_LANGUAGE, "prompt"), reply_markup: mainKeyboard(env) }, env);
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
  try { await deleteExpiredMessages(env); }
  catch (error) { console.warn("Expired messages were not deleted", safeError(error)); }
  const scheduledSeconds = Math.floor(Number(event?.scheduledTime || Date.now()) / 1000);
  if (Math.floor(scheduledSeconds / 60) % 60 === 17) {
    // Devices hidden or removed for 90 days are deleted with their events and notifications.
    const staleDevices = "SELECT id FROM servers WHERE ports = 'tailscale' AND enabled = 0 AND updated_at < ?";
    const staleBefore = scheduledSeconds - 90 * 86400;
    await env.STATUS_DB.batch([
      env.STATUS_DB.prepare(`DELETE FROM status_events WHERE server_id IN (${staleDevices})`).bind(staleBefore),
      env.STATUS_DB.prepare(`DELETE FROM notification_outbox WHERE server_id IN (${staleDevices})`).bind(staleBefore),
      env.STATUS_DB.prepare("DELETE FROM servers WHERE ports = 'tailscale' AND enabled = 0 AND updated_at < ?").bind(staleBefore),
      // Past Telegram's 48-hour limit a message can no longer be deleted.
      env.STATUS_DB.prepare("DELETE FROM message_deletions WHERE delete_at < ?").bind(scheduledSeconds - 2 * 86400),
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

function parseCommand(text) {
  const match = String(text || "").match(/^\/([a-z]+)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i);
  return match ? match[1].toLowerCase() : "";
}

function json(value, init = {}) {
  return new Response(JSON.stringify(value), { ...init, headers: { "content-type": "application/json; charset=utf-8", ...(init.headers || {}) } });
}
