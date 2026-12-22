// Telegram views: overview, device list, details, settings and their keyboards.
import { clampInteger, compareTailscaleAddresses, escapeHtml, formatAge, parseLastSeenSnapshot, parseDevice, formatTailscaleTime, truncate, statusIcon, statusLabel, deviceLabel } from "./helpers.js";
import { nowSeconds } from "./api-runtime.js";
import { t } from "./i18n.js";
import { visibilityFresh, readSettings, sortModes } from "./store.js";
import { editOrSend, telegram } from "./telegram.js";
import { syncWarning } from "./tailscale.js";

export const LIST_PAGE_SIZE = 10;
export const MAX_SETTING_TAGS = 20;

export async function refreshDashboard(env, page = 0, work) {
  const warning = await syncWarning(env, work);
  return dashboardView(env, warning, page);
}

export async function dashboardView(env, warning = "", requestedPage = 0) {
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

export function formatDashboardDevice(row, env) {
  const label = deviceLabel(row.name, parseDevice(row.last_results), env);
  return `${statusIcon(row.status)} <b>${escapeHtml(truncate(label, 35))}</b>`;
}

// Offline devices always come first; the chosen key orders the rest.
export function sortDeviceRows(rows, sort) {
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

export async function visibleDeviceRows(env) {
  const [query, settings] = await Promise.all([
    env.STATUS_DB.prepare("SELECT * FROM servers WHERE ports = 'tailscale' AND enabled = 1").all(),
    readSettings(env)
  ]);
  return sortDeviceRows(query.results || [], settings.sort);
}

export function tagCallback(tag) {
  const data = `hide:${tag}`;
  return new TextEncoder().encode(data).length <= 64 ? data : "";
}

export function hiddenTagsText(settings, lang) {
  return settings.hiddenTags.length ? escapeHtml(truncate(settings.hiddenTags.join(", "), 300)) : t(lang, "none");
}

export async function settingsView(env) {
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

export async function sortView(env) {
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

export async function tagFilterView(env, warning = "") {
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

export function pageNavigation(env, page, pages, action) {
  const buttons = [];
  if (page > 0) buttons.push({ text: t(env.BOT_LANGUAGE, "previous"), callback_data: `${action}:${page - 1}` });
  buttons.push({ text: `${page + 1}/${pages}`, callback_data: "noop" });
  if (page + 1 < pages) buttons.push({ text: t(env.BOT_LANGUAGE, "next"), callback_data: `${action}:${page + 1}` });
  return buttons;
}

export function mainKeyboard(env, page = 0, pages = 1) {
  // Refresh comes first; page navigation stays on one row; other menu actions get one row each.
  return { inline_keyboard: [
    [{ text: `🔄 ${t(env.BOT_LANGUAGE, "refresh")}`, callback_data: `refresh:${page}` }],
    ...(pages > 1 ? [pageNavigation(env, page, pages, 'page')] : []),
    [{ text: `📋 ${t(env.BOT_LANGUAGE, "deviceList")}`, callback_data: "list:0" }],
    [{ text: `⚙️ ${t(env.BOT_LANGUAGE, "settingsButton")}`, callback_data: "settings" }]
  ] };
}

export async function sendDeviceList(chatId, env, page) {
  return telegram(env, "sendMessage", { chat_id: chatId, ...(await deviceListView(env, page)) });
}

export async function editDeviceList(chatId, messageId, env, page) {
  return editOrSend(chatId, messageId, await deviceListView(env, page), env);
}

export async function deviceListView(env, requestedPage) {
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

export async function editDeviceDetail(chatId, messageId, env, id, page = 0, warning = "") {
  return editOrSend(chatId, messageId, await deviceDetailView(env, id, page, warning), env);
}

export async function deviceDetailView(env, id, page, warning = "") {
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

export async function getDeviceRow(env, id) {
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const row = await env.STATUS_DB.prepare(
    `SELECT servers.*,
      (SELECT token FROM runtime_state WHERE key = 'visibility') AS visibility_snapshot,
      (SELECT until_at FROM runtime_state WHERE key = 'visibility') AS visibility_until
      FROM servers WHERE id = ? AND ports = 'tailscale' AND enabled = 1`
  ).bind(id).first();
  return row;
}

export function unavailableView(env) {
  return { text: t(env.BOT_LANGUAGE, "unavailable"), reply_markup: mainKeyboard(env) };
}
