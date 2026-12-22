// Offline and recovery notifications: the D1 outbox, its leases and delivery.
import { escapeHtml, formatLocalTime, notificationFailurePlan, formatTailscaleTime, deviceLabel } from "./helpers.js";
import { acquireLease, releaseLease, readState, nowSeconds, safeError } from "./api-runtime.js";
import { t } from "./i18n.js";
import { SYNC_FENCE, visibilityFresh } from "./store.js";
import { telegram } from "./telegram.js";

export async function drainNotificationOutbox(env, limit) {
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

export async function deliverNotification(notification, env) {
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

export async function markDeliverySent(db, id, leaseToken) {
  await db.prepare(`UPDATE notification_outbox SET sent_at = ?, last_error = '', lease_token = '', lease_until = 0
    WHERE id = ? AND sent_at = 0 AND lease_token = ?`).bind(nowSeconds(), id, leaseToken).run();
}

export async function recordDeliveryFailure(db, notification, leaseToken, error) {
  const plan = notificationFailurePlan(error, notification.attempts, nowSeconds());
  const field = plan.terminal ? 'failed_at' : 'next_attempt_at';
  const timestamp = plan.terminal ? nowSeconds() : plan.nextAttemptAt;
  await db.prepare(`UPDATE notification_outbox SET attempts = ?, ${field} = ?, last_error = ?, lease_token = '', lease_until = 0
    WHERE id = ? AND sent_at = 0 AND lease_token = ?`
  ).bind(plan.attempts, timestamp, safeError(error), notification.id, leaseToken).run();
}

export async function sendStatusNotification(payload, env, visibilityLease) {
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
