// Telegram Bot API client with the shared cooldown, the notification send lease and timed menu cleanup.
import { acquireLease, releaseLease, checkCooldown, setCooldown, retrySeconds, requestJson, nowSeconds, safeError, API_TIMEOUT_MS } from "./api-runtime.js";
import { scheduleDeletion, postponeDeletion } from "./store.js";

export const TELEGRAM_API = "https://api.telegram.org";

export async function editOrSend(chatId, messageId, view, env) {
  if (messageId) {
    try {
      const edited = await telegram(env, "editMessageText", { chat_id: chatId, message_id: messageId, ...view });
      await keepCleanupQuiet(postponeDeletion(env, chatId, messageId));
      return edited;
    } catch (error) {
      if (String(error).includes("message is not modified")) return keepCleanupQuiet(postponeDeletion(env, chatId, messageId));
      if (error.telegramErrorCode !== 400 || !/message to edit not found|message can't be edited/i.test(error.message)) throw error;
    }
  }
  return sendMenu(chatId, view, env);
}

// Sends a menu and schedules it, with the command that opened it, for deletion. Status notifications
// never come through here, so they are never deleted, even after their button turned them into a view.
export async function sendMenu(chatId, view, env, commandId = 0) {
  const sent = await telegram(env, "sendMessage", { chat_id: chatId, ...view });
  const ids = [sent?.message_id, commandId].filter(id => Number.isSafeInteger(id) && id > 0);
  if (ids.length) await keepCleanupQuiet(scheduleDeletion(env, chatId, ids));
  return sent;
}

// The menu is already delivered; a bookkeeping failure must not make the webhook send it again.
async function keepCleanupQuiet(work) {
  try { await work; } catch (error) { console.warn("Message cleanup was not scheduled", safeError(error)); }
}

// Runs every minute. Telegram skips messages that are already gone; other failures are retried, except
// rejections such as messages older than 48 hours, which bots can never delete.
export async function deleteExpiredMessages(env) {
  const now = nowSeconds();
  const { results } = await env.STATUS_DB.prepare(
    "SELECT message_id FROM message_deletions WHERE chat_id = ? AND delete_at <= ? ORDER BY message_id LIMIT 50"
  ).bind(Number(env.ADMIN_USER_ID), now).all();
  if (!results.length) return;
  const ids = results.map(row => Number(row.message_id));
  try {
    await telegram(env, "deleteMessages", { chat_id: Number(env.ADMIN_USER_ID), message_ids: ids });
  } catch (error) {
    if (error.telegramErrorCode !== 400) throw error;
    console.warn("Expired messages cannot be deleted", safeError(error));
  }
  await env.STATUS_DB.prepare(`DELETE FROM message_deletions WHERE chat_id = ? AND delete_at <= ?
    AND message_id IN (${ids.map(() => "?").join(", ")})`).bind(Number(env.ADMIN_USER_ID), now, ...ids).run();
}

// Replies to the owner go straight out after the cooldown check. Only status notifications
// take the send lease, so a notification is never sent after its sync or visibility lease lapsed.
export async function telegram(env, method, payload, visibilityLease = '') {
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

export async function callTelegram(env, method, payload) {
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
