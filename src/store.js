// Shared D1 state: the sync fence, snapshot freshness, owner settings and scheduled message deletions.
import { readState, nowSeconds } from "./api-runtime.js";

export const SORT_MODES = ["ip", "name", "country"];

// Every guarded write binds the current sync lease token to this clause.
export const SYNC_FENCE = "EXISTS (SELECT 1 FROM runtime_state WHERE key = 'sync' AND token = ? AND until_at > unixepoch())";

export async function visibilityFresh(env) {
  return Number((await readState(env.STATUS_DB, 'visibility')).until_at || 0) > nowSeconds();
}

// Settings live in one runtime_state row and are written only when the owner changes them.
// HIDDEN_TAGS only seeds the hidden tags until the first saved change.
export async function readSettings(env) {
  return parseSettings(await readState(env.STATUS_DB, 'settings'), env);
}

export function parseSettings(row, env) {
  let saved;
  try { saved = JSON.parse(row?.token || "{}"); } catch { saved = {}; }
  if (!saved || typeof saved !== "object") saved = {};
  const tags = (Array.isArray(saved.hiddenTags) ? saved.hiddenTags : String(env.HIDDEN_TAGS || "").split(","))
    .map(tag => String(tag).trim().toLowerCase()).filter(Boolean);
  return { sort: sortModes(env).includes(saved.sort) ? saved.sort : "ip", hiddenTags: [...new Set(tags)] };
}

// Country sorting needs GeoIP flags, so it is offered only when GeoIP is enabled.
export function sortModes(env) {
  return env.GEOIP_ENABLED === "true" ? SORT_MODES : SORT_MODES.filter(mode => mode !== "country");
}

export async function saveSettings(env, settings) {
  const value = { sort: settings.sort, hiddenTags: settings.hiddenTags };
  await env.STATUS_DB.prepare(`INSERT INTO runtime_state(key, token) VALUES ('settings', ?)
    ON CONFLICT(key) DO UPDATE SET token = excluded.token`).bind(JSON.stringify(value)).run();
}

// Menus and the commands that opened them stay in the chat for this long after their last use.
export const MESSAGE_TTL_SECONDS = 600;

export async function scheduleDeletion(env, chatId, messageIds) {
  const deleteAt = nowSeconds() + MESSAGE_TTL_SECONDS;
  await env.STATUS_DB.batch(messageIds.map(id => env.STATUS_DB.prepare(`INSERT INTO message_deletions(chat_id, message_id, delete_at)
    VALUES (?, ?, ?) ON CONFLICT(chat_id, message_id) DO UPDATE SET delete_at = excluded.delete_at`).bind(chatId, id, deleteAt)));
}

// Only scheduled menus are postponed, so using the button of a status notification never schedules it.
export async function postponeDeletion(env, chatId, messageId) {
  await env.STATUS_DB.prepare("UPDATE message_deletions SET delete_at = ? WHERE chat_id = ? AND message_id = ?")
    .bind(nowSeconds() + MESSAGE_TTL_SECONDS, chatId, messageId).run();
}
