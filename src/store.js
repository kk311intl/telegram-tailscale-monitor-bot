// Shared D1 state: the sync fence, snapshot freshness, owner settings and the latest menu.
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

// Records the latest menu as "chatId:messageId" and returns the message ID it replaces in the same chat.
export async function swapMenu(env, chatId, messageId) {
  const [before] = await env.STATUS_DB.batch([
    env.STATUS_DB.prepare("SELECT token FROM runtime_state WHERE key = 'menu'"),
    env.STATUS_DB.prepare(`INSERT INTO runtime_state(key, token) VALUES ('menu', ?)
      ON CONFLICT(key) DO UPDATE SET token = excluded.token`).bind(`${chatId}:${messageId}`)
  ]);
  const [chat, previous] = String(before.results?.[0]?.token || "").split(":");
  return chat === String(chatId) && Number(previous) !== messageId ? Number(previous) || 0 : 0;
}
