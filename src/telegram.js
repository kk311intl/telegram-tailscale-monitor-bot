// Telegram Bot API client with the shared cooldown and the notification send lease.
import { acquireLease, releaseLease, checkCooldown, setCooldown, retrySeconds, requestJson, API_TIMEOUT_MS } from "./api-runtime.js";

export const TELEGRAM_API = "https://api.telegram.org";

export async function editOrSend(chatId, messageId, view, env) {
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
