import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { CONFIG } from "./config.js";
import { CURRENCIES, isSupported, symbolFor, formatIn, detectCurrency, rateToUSD } from "./currency.js";
import { parseReceipt, guessCategory, knownMerchant, parseItems, classifyItem, typesFor, FOOD_GROUPS, messageHints, deliveryOrder, isAmazon, parseAmazon, amazonCategory, parseWegmans, expandGroceryName } from "./parser.js";

// ─────────────────────────────────────────────────────────────
// Setup
// ─────────────────────────────────────────────────────────────

const LIST_COLUMNS = "id,merchant,date,total,tax,category,notes,image_path,added_by,created_at,currency,original_total,original_tax,exchange_rate";
const ITEM_COLUMNS = "id,receipt_id,description,quantity,total_price,original_price,item_type";
const ITEMIZED = new Set(["grocery", "houseware"]);

const CATEGORIES = {
  grocery: { title: "Groceries", icon: "cart", color: "var(--green)" },
  restaurant: { title: "Restaurants", icon: "food", color: "var(--orange)" },
  delivery: { title: "Food Delivery", icon: "scooter", color: "var(--teal)" },
  gas: { title: "Gas", icon: "fuel", color: "var(--amber)" },
  houseware: { title: "Houseware", icon: "home", color: "var(--purple)" },
  other: { title: "Other", icon: "bag", color: "var(--blue)" },
};
const CATEGORY_KEYS = Object.keys(CATEGORIES);

const configured =
  !CONFIG.supabaseUrl.includes("YOUR-PROJECT") && !CONFIG.supabaseKey.includes("YOUR-PUBLISHABLE");

const sb = configured
  ? createClient(CONFIG.supabaseUrl, CONFIG.supabaseKey, {
      auth: { persistSession: true, autoRefreshToken: true, storageKey: "receiptkeeper-auth" },
    })
  : null;

const state = {
  session: null,
  receipts: [],
  items: [],
  budgets: {},
  insight: "groceries", // groceries | houseware | vendors
  receiptsView: "list", // list | photos | inbox
  inbox: [],
  mail: null,          // the Outlook connection: { account, connected_at, last_checked, last_error }
  photoLimit: 60,
  insightPeriod: "ytd",
  vendorFilter: "all",
  tab: "overview",
  month: startOfMonth(new Date()),
  search: "",
  filter: "all",
  live: "connecting", // connecting | live | offline
  lastSynced: null,
  syncError: null,
  pendingRender: false,
};

const myNewIds = new Set();
const imageURLs = new Map();
let channel = null;
let retryTimer = null;

const prefs = {
  get name() { return localStorage.getItem("rk-name") || ""; },
  set name(v) { localStorage.setItem("rk-name", v); },
  get useAzure() { return localStorage.getItem("rk-azure") !== "off"; },
  set useAzure(v) { localStorage.setItem("rk-azure", v ? "on" : "off"); },
};

const $ = (sel, root = document) => root.querySelector(sel);
const view = $("#view");
const tabbar = $("#tabbar");
const sheet = $("#sheet");

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const moneyFormat = new Intl.NumberFormat(navigator.language || "en-US", { style: "currency", currency: "USD" });
const money = (v) => moneyFormat.format(Number(v) || 0);

function parseAmount(text) {
  const n = parseFloat(String(text ?? "").replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function startOfMonth(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function addMonths(d, n) { return new Date(d.getFullYear(), d.getMonth() + n, 1); }
function sameMonth(a, b) { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth(); }
function toDay(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function fromDay(s) {
  const [y, m, d] = String(s || "").slice(0, 10).split("-").map(Number);
  return y ? new Date(y, m - 1, d) : new Date();
}
const fmtMonth = (d) => d.toLocaleDateString(undefined, { month: "long", year: "numeric" });
const fmtShort = (d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
const fmtLong = (d) => d.toLocaleDateString(undefined, { weekday: "short", month: "long", day: "numeric", year: "numeric" });

function byNewest(a, b) {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  return (a.created_at || "~") < (b.created_at || "~") ? 1 : -1;
}

function storeName(r) { return r.merchant?.trim() || "Unknown store"; }
function categoryOf(r) { return CATEGORIES[r.category] ? r.category : "other"; }
function typeInfo(category, key) {
  const types = typesFor(category) || FOOD_GROUPS;
  return types[key] || types.other;
}
function vendorKey(r) { return storeName(r).toLowerCase().replace(/\s+/g, " ").trim(); }
function whoAmI() { return prefs.name || state.session?.user?.email?.split("@")[0] || ""; }

const ICONS = {
  cart: '<circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/>',
  food: '<path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/><path d="M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"/>',
  bag: '<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/>',
  pie: '<path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/>',
  receipt: '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M8 8h8"/><path d="M8 12h8"/><path d="M8 16h5"/>',
  target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
  gear: '<path d="M4 21v-7"/><path d="M4 10V3"/><path d="M12 21v-9"/><path d="M12 8V3"/><path d="M20 21v-5"/><path d="M20 12V3"/><path d="M1 14h6"/><path d="M9 8h6"/><path d="M17 16h6"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
  image: '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"/>',
  pencil: '<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>',
  left: '<path d="m15 18-6-6 6-6"/>',
  right: '<path d="m9 18 6-6-6-6"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  fuel: '<path d="M3 22h12"/><path d="M4 9h10"/><path d="M14 22V4a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v18"/><path d="M14 13h2a2 2 0 0 1 2 2v2a2 2 0 0 0 4 0V9.83a2 2 0 0 0-.59-1.42L18 5"/>',
  home: '<path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 22V12h6v10"/>',
  chart: '<path d="M3 3v18h18"/><path d="M7 16v-4"/><path d="M12 16V8"/><path d="M17 16v-7"/>',
  apple: '<path d="M12 20.94c1.5 0 2.75 1.06 4 1.06 3 0 6-8 6-12.22A4.91 4.91 0 0 0 17 5c-2.22 0-4 1.44-5 2-1-.56-2.78-2-5-2a4.78 4.78 0 0 0-5 4.78C2 14 5 22 8 22c1.25 0 2.5-1.06 4-1.06Z"/><path d="M10 2c1 .5 2 2 2 5"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  mail: '<rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  scooter: '<circle cx="6" cy="18" r="3"/><circle cx="18" cy="18" r="3"/><path d="M9 18h6l-2-7H8"/><path d="m15 18 2-9h3"/><path d="M4 11h5"/>',
  images: '<rect width="16" height="16" x="6" y="2" rx="2"/><path d="M2 8v12a2 2 0 0 0 2 2h12"/><circle cx="12" cy="8" r="2"/><path d="m22 14-3-3-7 7"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  list: '<path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/>',
  message: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
  share: '<path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><path d="m16 6-4-4-4 4"/><path d="M12 2v13"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M8 13h8"/><path d="M8 17h5"/>',
  scan: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M7 8h10"/><path d="M7 12h10"/><path d="M7 16h6"/>',
};
const icon = (name) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ""}</svg>`;

function badge(category) {
  const c = CATEGORIES[category] || CATEGORIES.other;
  return `<span class="badge" style="background:${c.color}">${icon(c.icon)}</span>`;
}

function showBusy(text) { $("#busy-text").textContent = text; $("#busy").hidden = false; }
function hideBusy() { $("#busy").hidden = true; }

let toastTimer = null;
function toast(text) {
  const el = $("#toast");
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

// ─────────────────────────────────────────────────────────────
// Offline copy (so the app opens instantly and works without signal)
// ─────────────────────────────────────────────────────────────

function saveCache() {
  try {
    localStorage.setItem("rk-cache", JSON.stringify({ receipts: state.receipts, items: state.items, budgets: state.budgets }));
  } catch { /* storage full: fine, it's only a copy */ }
}
function loadCache() {
  try {
    const cache = JSON.parse(localStorage.getItem("rk-cache") || "null");
    if (cache) { state.receipts = cache.receipts || []; state.items = cache.items || []; state.budgets = cache.budgets || {}; }
  } catch { /* ignore */ }
}

// ─────────────────────────────────────────────────────────────
// Sync: load everything, then listen for live changes
// ─────────────────────────────────────────────────────────────

async function fetchAll(table, columns, orderBy) {
  const rows = [];
  const page = 1000;
  for (let from = 0; ; from += page) {
    let query = sb.from(table).select(columns);
    for (const [col, asc] of orderBy) query = query.order(col, { ascending: asc });
    const { data, error } = await query.range(from, from + page - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < page) break;
  }
  return rows;
}

async function refreshAll() {
  if (!state.session) return;
  try {
    const [receipts, items, budgets] = await Promise.all([
      fetchAll("receipts", LIST_COLUMNS, [["date", false], ["created_at", false]]),
      fetchAll("receipt_items", ITEM_COLUMNS, [["created_at", true], ["id", true]]),
      sb.from("budgets").select("category,monthly_limit"),
    ]);
    if (budgets.error) throw budgets.error;
    state.receipts = receipts;
    state.items = items;
    state.budgets = Object.fromEntries(budgets.data.map((b) => [b.category, Number(b.monthly_limit) || 0]));
    state.lastSynced = new Date();
    state.syncError = null;
    saveCache();
    const inbox = await sb.from("inbox").select("id,source,sender,subject,body_text,html_path,files,links,status,received_at")
      .eq("status", "new").order("received_at", { ascending: false }).limit(200);
    if (!inbox.error) state.inbox = inbox.data || [];
    const mail = await sb.from("mail_connection").select("account,connected_at,last_checked,last_error,secret_expires,reminder_snooze_until,reminder_off_for").maybeSingle();
    if (!mail.error) state.mail = mail.data || null;
  } catch (error) {
    state.syncError = navigator.onLine ? (error.message || "Couldn't sync.") : "You're offline. Showing your saved receipts.";
  }
  requestRender();
}

function upsertLocal(row) {
  const i = state.receipts.findIndex((r) => r.id === row.id);
  const clean = { ...row };
  delete clean.raw_text;
  if (i >= 0) state.receipts[i] = { ...state.receipts[i], ...clean };
  else state.receipts.push(clean);
  state.receipts.sort(byNewest);
  saveCache();
}

function startLive() {
  stopLive();
  state.live = "connecting";
  channel = sb.channel(`household-${Date.now()}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "receipts" }, (payload) => {
      if (payload.eventType === "DELETE") {
        const id = payload.old?.id;
        state.receipts = state.receipts.filter((r) => r.id !== id);
        state.items = state.items.filter((i) => i.receipt_id !== id);
        saveCache();
      } else if (payload.new) {
        const isNew = payload.eventType === "INSERT" && !state.receipts.some((r) => r.id === payload.new.id);
        upsertLocal(payload.new);
        if (isNew && !myNewIds.has(payload.new.id)) {
          const who = payload.new.added_by ? `${payload.new.added_by} added` : "New receipt:";
          toast(`${who} ${storeName(payload.new)} · ${money(payload.new.total)}`);
        }
      }
      state.lastSynced = new Date();
      requestRender();
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "receipt_items" }, (payload) => {
      if (payload.eventType === "DELETE") {
        state.items = state.items.filter((i) => i.id !== payload.old?.id);
      } else if (payload.new) {
        const row = payload.new;
        const i = state.items.findIndex((x) => x.id === row.id);
        if (i >= 0) state.items[i] = row; else state.items.push(row);
      }
      saveCache();
      requestRender();
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "inbox" }, (payload) => {
      const row = payload.new;
      const id = row?.id || payload.old?.id;
      const had = state.inbox.some((x) => x.id === id);
      state.inbox = state.inbox.filter((x) => x.id !== id);
      if (row && row.status === "new") {
        state.inbox.unshift(row);
        state.inbox.sort((a, b) => (a.received_at < b.received_at ? 1 : -1));
        if (!had && payload.eventType === "INSERT") toast(`New receipt in your Inbox: ${inboxGuess(row).store}`);
      }
      requestRender();
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "budgets" }, (payload) => {
      const row = payload.new;
      if (row?.category) state.budgets[row.category] = Number(row.monthly_limit) || 0;
      saveCache();
      requestRender();
    })
    .subscribe((status) => {
      if (status === "SUBSCRIBED") {
        state.live = "live";
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        state.live = "offline";
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => { if (state.session && !document.hidden) { refreshAll(); startLive(); } }, 8000);
      }
      updateLiveBadges();
    });
}

function stopLive() {
  clearTimeout(retryTimer);
  if (channel) { sb.removeChannel(channel); channel = null; }
}

async function startSync() {
  await refreshAll();
  startLive();
  checkMail();
}

// ── Outlook

async function callHelper(name, body) {
  const { data } = await sb.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Please sign in again.");
  const response = await fetch(`${CONFIG.supabaseUrl.replace(/\/+$/, "")}/functions/v1/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: CONFIG.supabaseKey, Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  let result = null;
  try { result = await response.json(); } catch { /* not JSON */ }
  if (!response.ok) throw new Error(result?.error || `the Outlook helper isn't set up yet (${response.status})`);
  return result;
}

function timeAgo(iso) {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins} min ago`;
  const d = new Date(iso);
  return sameDay(d, new Date()) ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
function sameDay(a, b) { return a.toDateString() === b.toDateString(); }

let lastMailCheck = 0;
/** Checks Outlook for new receipt emails. New ones appear in the Inbox through live updates. */
async function checkMail(manual = false) {
  if (!manual && (!state.mail?.account || Date.now() - lastMailCheck < 3 * 60 * 1000)) return;
  lastMailCheck = Date.now();
  if (manual) showBusy("Checking Outlook…");
  try {
    const result = await callHelper(CONFIG.mailFunction || "outlook", { action: "check" });
    if (manual) toast(result.connected === false ? "Outlook isn't connected yet." : result.added ? `${result.added} new in your Inbox` : "No new receipt emails");
  } catch (error) {
    if (manual) toast(`Couldn't check Outlook: ${error.message}`);
  } finally {
    if (manual) hideBusy();
    refreshAll();
  }
}

async function connectOutlook() {
  showBusy("Opening Microsoft sign-in…");
  try {
    const { url } = await callHelper(CONFIG.mailFunction || "outlook", { action: "start", returnTo: location.href.split("#")[0] });
    location.href = url;
  } catch (error) {
    hideBusy();
    toast(`Couldn't start: ${error.message}`);
  }
}

async function disconnectOutlook() {
  if (!confirm("Stop reading receipt emails from Outlook? Receipts already saved stay saved.")) return;
  try {
    await callHelper(CONFIG.mailFunction || "outlook", { action: "disconnect" });
    toast("Outlook disconnected");
  } catch (error) {
    toast(`Couldn't disconnect: ${error.message}`);
  }
  refreshAll();
}

// ── Reminder: the Microsoft key (client secret) expires after at most 24 months

const KEY_WARN_DAYS = 14;

/** The reminder to show now, or null: from 2 weeks before the key expires, unless snoozed. */
function keyReminder() {
  const m = state.mail;
  if (!m?.account || !m.secret_expires) return null;
  const today = fromDay(toDay(new Date()));
  const days = Math.round((fromDay(m.secret_expires) - today) / 86400000);
  if (days > KEY_WARN_DAYS) return null;
  if (m.reminder_off_for === m.secret_expires) return null;
  if (m.reminder_snooze_until && Date.parse(m.reminder_snooze_until) > Date.now()) return null;
  return { days, expires: fromDay(m.secret_expires) };
}

function keyBanner() {
  const r = keyReminder();
  if (!r) return "";
  const when = r.days > 1 ? `in ${r.days} days` : r.days === 1 ? "tomorrow" : r.days === 0 ? "today" : `${-r.days} day${r.days === -1 ? "" : "s"} ago`;
  return `<div class="card key-banner ${r.days < 0 ? "expired" : ""}">
    <h3>${icon("key")} Microsoft key ${r.days < 0 ? "expired" : "expires"} ${when}</h3>
    <div class="small muted">${fmtLong(r.expires)}. ${r.days < 0 ? "Receipt emails stop coming in until you make a new one." : "Make a new one so receipt emails keep coming in. It takes about 5 minutes on your PC."}</div>
    <div class="row-btns"><button class="btn" data-action="key-steps">Show steps</button><button class="btn secondary" data-action="key-snooze-menu">${icon("clock")} Snooze</button></div>
  </div>`;
}

function openKeySnooze() {
  openSheet(`<div class="menu-card"><div class="group">
      <div class="menu-title">Remind me about the Microsoft key…</div>
      <button data-action="key-snooze" data-for="1">Tomorrow</button>
      <button data-action="key-snooze" data-for="3">In 3 days</button>
      <button data-action="key-snooze" data-for="7">In 1 week</button>
      <button data-action="key-snooze" data-for="cycle"><span class="menu-text"><span>Don't remind me again for this key</span><span class="small muted">Comes back when you enter a new key's date</span></span></button>
    </div><button class="cancel" data-action="close">Cancel</button></div>`, "menu");
}

async function updateKeyReminder(fields, message) {
  state.mail = { ...state.mail, ...fields };
  closeSheet();
  render();
  const { error } = await sb.from("mail_connection").update(fields).eq("id", 1);
  if (error) { toast(`Couldn't save: ${error.message}`); refreshAll(); return; }
  if (message) toast(message);
}

function snoozeKey(choice) {
  if (choice === "cycle") {
    updateKeyReminder({ reminder_off_for: state.mail.secret_expires }, "Reminder off for this key");
    return;
  }
  const days = Number(choice) || 1;
  const until = new Date();
  until.setDate(until.getDate() + days);
  until.setHours(9, 0, 0, 0);                    // comes back in the morning
  updateKeyReminder({ reminder_snooze_until: until.toISOString() }, `Snoozed until ${fmtShort(until)}`);
}

function openKeySteps() {
  const m = state.mail || {};
  const fn = `${CONFIG.supabaseUrl.replace(/\/+$/, "")}/functions/v1/outlook`;
  openSheet(`<div class="inner">
    <div class="sheet-bar"><button class="link" data-action="close">Close</button><h2>New Microsoft key</h2><span></span></div>
    <p class="small muted">${m.secret_expires ? `Your key expires ${esc(fmtLong(fromDay(m.secret_expires)))}. ` : ""}Do steps 1–6 on your Windows PC, then 7–8 here.</p>
    <ol class="steps">
      <li>Go to <b>portal.azure.com</b> and sign in. Search for <b>App registrations</b>, click <b>All applications</b>, then <b>Track It Mail</b>.</li>
      <li>Click <b>Certificates &amp; secrets → New client secret</b>. Type <code>Track It</code>, choose <b>24 months</b>, and click <b>Add</b>.</li>
      <li>Copy the new <b>Value</b> right away (it's only shown once), and note its <b>Expires</b> date.</li>
      <li>Go to <b>supabase.com</b> → your project → <b>Edge Functions → Secrets</b>. Find <code>MS_CLIENT_SECRET</code>, paste the new Value over the old one, and click <b>Save</b>.</li>
      <li>Back in Azure, on <b>Certificates &amp; secrets</b>, delete the old secret (the one with the earlier expiry date).</li>
      <li>Nothing else changes: the redirect address stays <code>${esc(fn)}</code>.</li>
      <li>Enter the new <b>Expires</b> date below and tap <b>Save</b>.</li>
      <li>Tap <b>Check email now</b> in Settings. If a red message appears, tap <b>Reconnect Outlook</b> and sign in as ${esc(m.account || "your Outlook account")}.</li>
    </ol>
    <div class="section-title">New key expires</div>
    <div class="form"><div class="field"><label>Date</label><input id="f-new-key-exp" type="date" value=""></div></div>
    <p></p><button class="btn" data-action="save-key-exp">Save</button>
  </div>`);
}

function saveKeyExpiry(value, fromSteps) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) { toast("Pick the date the key expires."); return; }
  updateKeyReminder({ secret_expires: value, reminder_snooze_until: null, reminder_off_for: null },
    fromSteps ? "New key saved. You'll be reminded 2 weeks before it expires." : `Reminder set for ${fmtShort(new Date(fromDay(value) - KEY_WARN_DAYS * 86400000))}`);
}

/** After Microsoft sign-in the helper sends you back to the app with #outlook=… */
function handleOutlookReturn() {
  const m = location.hash.match(/^#outlook=(.*)$/);
  if (!m) return;
  history.replaceState(null, "", location.pathname + location.search);
  const result = decodeURIComponent(m[1]);
  if (result === "connected") {
    toast("Outlook connected. Checking for receipts…");
    state.tab = "settings";
    setTimeout(() => checkMail(true), 800);
  } else {
    toast(`Outlook wasn't connected: ${result}`);
  }
}

// Re-render without wiping out something being typed on the main screen.
function requestRender() {
  const active = document.activeElement;
  if (active && view.contains(active) && /INPUT|TEXTAREA|SELECT/.test(active.tagName)) {
    state.pendingRender = true;
    updateLiveBadges();
    return;
  }
  state.pendingRender = false;
  render();
}
view.addEventListener("focusout", () => setTimeout(() => { if (state.pendingRender) requestRender(); }, 50));

function updateLiveBadges() {
  document.querySelectorAll("[data-live]").forEach((el) => { el.outerHTML = liveBadge(); });
}

function liveBadge() {
  const text = { live: "Live", connecting: "Connecting…", offline: "Reconnecting…" }[state.live];
  const cls = state.live === "live" ? "on" : state.live === "offline" ? "off" : "";
  return `<span class="live ${cls}" data-live><span class="dot"></span>${text}</span>`;
}

// ─────────────────────────────────────────────────────────────
// Rendering
// ─────────────────────────────────────────────────────────────

function render() {
  if (!configured) {
    tabbar.hidden = true;
    view.innerHTML = `<div class="login"><img class="logo" src="icon-180.png" alt=""><h1>Almost there</h1>
      <p class="lead">Open <b>config.js</b> and paste in your Supabase project URL and publishable key, then reload.</p></div>`;
    return;
  }
  if (!state.session) { renderLogin(); return; }
  tabbar.hidden = false;
  renderTabbar();
  const screens = { overview: renderOverview, receipts: renderReceipts, insights: renderInsights, budgets: renderBudgets, settings: renderSettings };
  view.innerHTML = screens[state.tab]();
  if (state.tab === "receipts" && state.receiptsView === "photos") hydrateThumbs();
}

function renderTabbar() {
  const tabs = [["overview", "pie", "Overview"], ["receipts", "receipt", "Receipts"], ["insights", "chart", "Insights"], ["budgets", "target", "Budgets"], ["settings", "gear", "Settings"]];
  tabbar.innerHTML = tabs.map(([key, ic, label]) =>
    `<button data-tab="${key}" class="${state.tab === key ? "on" : ""}">${icon(ic)}<span>${label}</span>${key === "receipts" && state.inbox.length ? `<i class="tab-badge">${state.inbox.length}</i>` : ""}</button>`).join("");
}

function header(title) {
  return `<div class="top"><div><h1>${title}</h1>${liveBadge()}</div>
    <button class="add-btn" data-action="add" aria-label="Add receipt">${icon("plus")}</button></div>`;
}

// ── Sign in

function renderLogin(message = "") {
  tabbar.hidden = true;
  view.innerHTML = `<div class="login">
    <img class="logo" src="icon-180.png" alt="">
    <h1>Track It</h1>
    <p class="lead">Sign in once. You'll stay signed in on this phone until you tap Sign Out in Settings.</p>
    <form id="login-form">
      <div class="form">
        <div class="field stack"><span class="small muted">Email</span><input name="email" type="email" autocomplete="username" value="${esc(localStorage.getItem("rk-email") || "")}" required></div>
        <div class="field stack"><span class="small muted">Password</span><input name="password" type="password" autocomplete="current-password" required></div>
      </div>
      ${message ? `<p class="error">${esc(message)}</p>` : ""}
      <p></p><button class="btn" type="submit">Sign In</button>
    </form></div>`;
}

// ── Overview

function monthStats(month) {
  const now = new Date();
  const inMonth = state.receipts.filter((r) => sameMonth(fromDay(r.date), month));
  const spent = inMonth.reduce((s, r) => s + Number(r.total || 0), 0);
  const byCat = {}, countCat = {};
  for (const r of inMonth) {
    const c = categoryOf(r);
    byCat[c] = (byCat[c] || 0) + Number(r.total || 0);
    countCat[c] = (countCat[c] || 0) + 1;
  }
  const limits = Object.fromEntries(CATEGORY_KEYS.map((c) => [c, Number(state.budgets[c]) || 0]));
  const budget = Object.values(limits).reduce((a, b) => a + b, 0);
  const prev = state.receipts.filter((r) => sameMonth(fromDay(r.date), addMonths(month, -1)))
    .reduce((s, r) => s + Number(r.total || 0), 0);
  const isCurrent = sameMonth(now, month);
  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const lastDay = isCurrent ? now.getDate() : (month > now ? 0 : daysInMonth);
  const perDay = {};
  for (const r of inMonth) { const d = fromDay(r.date).getDate(); perDay[d] = (perDay[d] || 0) + Number(r.total || 0); }
  const daily = [];
  let running = 0;
  for (let d = 1; d <= lastDay; d++) { running += perDay[d] || 0; daily.push(running); }
  const projected = isCurrent && lastDay > 0 && spent > 0 ? (spent / lastDay) * daysInMonth : null;
  const trend = [];
  for (let k = 5; k >= 0; k--) {
    const m = addMonths(month, -k);
    const rs = state.receipts.filter((r) => sameMonth(fromDay(r.date), m));
    const parts = Object.fromEntries(CATEGORY_KEYS.map((c) => [c, rs.filter((r) => categoryOf(r) === c).reduce((s, r) => s + Number(r.total || 0), 0)]));
    trend.push({ month: m, parts });
  }
  const tally = (keyFn) => {
    const map = new Map();
    for (const r of inMonth) {
      const k = keyFn(r);
      const cur = map.get(k) || { name: k, total: 0, count: 0 };
      cur.total += Number(r.total || 0); cur.count += 1; map.set(k, cur);
    }
    return [...map.values()].sort((a, b) => b.total - a.total);
  };
  return {
    inMonth, spent, byCat, countCat, limits, budget, prev, isCurrent, daysInMonth, lastDay, daily, projected,
    daysLeft: isCurrent ? daysInMonth - lastDay : 0, trend,
    places: tally(storeName).slice(0, 5),
    people: tally((r) => r.added_by || "Unknown"),
  };
}

function renderOverview() {
  const s = monthStats(state.month);
  const isStandalone = window.navigator.standalone || matchMedia("(display-mode: standalone)").matches;
  let html = header("Overview");
  html += keyBanner();
  if (!isStandalone) {
    html += `<div class="hint"><b>Install it:</b> tap the Share button in Safari, then <b>Add to Home Screen</b>.</div>`;
  }
  if (state.syncError) html += `<div class="hint">${esc(state.syncError)}</div>`;

  html += `<div class="month">
    <button class="round" data-action="month" data-step="-1" aria-label="Previous month">${icon("left")}</button>
    <strong>${fmtMonth(state.month)}</strong>
    <button class="round" data-action="month" data-step="1" aria-label="Next month" ${s.isCurrent ? "disabled" : ""}>${icon("right")}</button>
  </div>`;

  // Summary
  html += `<div class="card"><div class="muted small">${s.isCurrent ? "Spent so far this month" : "Spent this month"}</div>
    <div class="big">${money(s.spent)}</div>`;
  if (s.budget > 0) {
    const left = s.budget - s.spent;
    const pct = Math.min(100, (s.spent / s.budget) * 100);
    html += `<div class="bar"><i style="width:${pct}%;background:${s.spent > s.budget ? "var(--red)" : "var(--accent)"}"></i></div>
      <div class="row small muted"><span>${left >= 0 ? `${money(left)} left${s.daysLeft > 0 ? ` · ${s.daysLeft} days to go` : ""}` : `${money(-left)} over budget`}</span>
      <span>Budget ${money(s.budget)}</span></div>`;
    if (s.projected != null) {
      const ok = s.projected <= s.budget;
      html += `<div class="pace ${ok ? "ok" : "warn"}">${ok ? `On track: projected ${money(s.projected)} this month`
        : `On pace for ${money(s.projected)}, about ${money(s.projected - s.budget)} over`}</div>`;
    }
  } else {
    html += `<div class="small muted">Set monthly limits in Budgets to track your progress.</div>`;
  }
  if (s.prev > 0) html += `<div class="small muted" style="margin-top:6px">Last month: ${money(s.prev)}</div>`;
  html += `</div>`;

  if (!s.inMonth.length) {
    html += `<div class="card empty">${icon("scan")}<h3>No receipts this month yet</h3>
      <p class="muted small">Scan your first grocery or restaurant receipt.</p>
      <button class="btn" data-action="scan">${icon("camera")} Scan a Receipt</button></div>`;
  }

  // Categories
  html += `<div class="card"><h2>By category</h2>`;
  for (const c of CATEGORY_KEYS) {
    const cat = CATEGORIES[c];
    const spent = s.byCat[c] || 0, limit = s.limits[c], count = s.countCat[c] || 0;
    html += `<div class="cat-row"><div class="row"><span class="cat-name" style="color:${cat.color}">${icon(cat.icon)}${cat.title}</span>
      <span class="num"><b>${money(spent)}</b>${limit > 0 ? ` <span class="muted small">/ ${money(limit)}</span>` : ""}</span></div>
      ${limit > 0 ? `<div class="bar"><i style="width:${Math.min(100, (spent / limit) * 100)}%;background:${spent > limit ? "var(--red)" : cat.color}"></i></div>` : ""}
      ${count ? `<div class="small muted">${count} ${count === 1 ? "receipt" : "receipts"} · avg ${money(spent / count)}</div>` : ""}</div>`;
  }
  html += `</div>`;

  if (s.inMonth.length) html += `<div class="card"><h2>Spending through the month</h2>${paceChart(s)}</div>`;
  html += `<div class="card"><h2>Last 6 months</h2>${trendChart(s.trend)}</div>`;

  if (s.places.length) {
    html += `<div class="card"><h2>Where the money went</h2>${s.places.map((p) => `<div class="row" style="padding:5px 0">
      <span>${esc(p.name)} <span class="muted small">· ${p.count} ${p.count === 1 ? "visit" : "visits"}</span></span>
      <span class="num">${money(p.total)}</span></div>`).join("")}</div>`;
  }
  if (s.people.length > 1) {
    html += `<div class="card"><h2>Who added what</h2>${s.people.map((p) => `<div style="margin-bottom:10px"><div class="row">
      <span>${esc(p.name)}</span><span class="num">${money(p.total)}</span></div>
      <div class="bar"><i style="width:${s.spent ? (p.total / s.spent) * 100 : 0}%;background:var(--accent)"></i></div></div>`).join("")}</div>`;
  }
  return html;
}

function niceMax(v) {
  if (v <= 0) return 100;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

function paceChart(s) {
  const W = 340, H = 170, L = 44, R = 8, T = 12, B = 22;
  const days = s.daysInMonth;
  const top = niceMax(Math.max(s.budget, s.daily[s.daily.length - 1] || 0));
  const x = (d) => L + ((d - 1) / Math.max(days - 1, 1)) * (W - L - R);
  const y = (v) => T + (1 - v / top) * (H - T - B);
  let path = "";
  s.daily.forEach((v, i) => {
    const d = i + 1;
    path += i === 0 ? `M${x(d)},${y(v)}` : `H${x(d)}V${y(v)}`;
  });
  const last = s.daily.length;
  const area = last ? `${path}V${y(0)}H${x(1)}Z` : "";
  const ticks = [0, top / 2, top];
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Running total of spending this month">`;
  for (const t of ticks) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)"/>
      <text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${money(t).replace(/\.00$/, "")}</text>`;
  }
  for (const d of [1, 8, 15, 22, days]) svg += `<text x="${x(d)}" y="${H - 6}" text-anchor="middle">${d}</text>`;
  if (s.budget > 0) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(s.budget)}" y2="${y(s.budget)}" stroke="var(--red)" stroke-dasharray="5 4"/>
      <text x="${W - R}" y="${y(s.budget) - 5}" text-anchor="end" style="fill:var(--red)">Budget</text>`;
  }
  if (last) {
    svg += `<path d="${area}" fill="var(--accent)" opacity="0.14"/><path d="${path}" fill="none" stroke="var(--accent)" stroke-width="2.5"/>`;
  }
  return svg + `</svg>`;
}

function trendChart(trend) {
  const W = 340, H = 180, L = 44, R = 6, T = 10, B = 22;
  const totals = trend.map((t) => Object.values(t.parts).reduce((a, b) => a + b, 0));
  const top = niceMax(Math.max(...totals));
  const slot = (W - L - R) / trend.length;
  const bw = Math.min(30, slot * 0.6);
  const y = (v) => T + (1 - v / top) * (H - T - B);
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Spending by category over the last six months">`;
  for (const t of [0, top / 2, top]) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)"/>
      <text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${money(t).replace(/\.00$/, "")}</text>`;
  }
  trend.forEach((t, i) => {
    const cx = L + slot * i + slot / 2;
    let base = 0;
    for (const c of CATEGORY_KEYS) {
      const v = t.parts[c];
      if (v > 0) {
        svg += `<rect x="${cx - bw / 2}" y="${y(base + v)}" width="${bw}" height="${Math.max(0, y(base) - y(base + v))}" fill="${CATEGORIES[c].color}" rx="2"/>`;
        base += v;
      }
    }
    svg += `<text x="${cx}" y="${H - 6}" text-anchor="middle">${t.month.toLocaleDateString(undefined, { month: "short" })}</text>`;
  });
  svg += `</svg><div class="legend">${CATEGORY_KEYS.map((c) => `<span><i style="background:${CATEGORIES[c].color}"></i>${CATEGORIES[c].title}</span>`).join("")}</div>`;
  return svg;
}

// ── Receipts: list and photo search

function itemNamesByReceipt() {
  const map = new Map();
  for (const i of state.items) {
    if (!map.has(i.receipt_id)) map.set(i.receipt_id, []);
    map.get(i.receipt_id).push(i.description || "");
  }
  return map;
}

/** Every word typed must appear in the store, date, amount, items, notes, file name or category. */
function matchingReceipts() {
  const words = state.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const names = words.length ? itemNamesByReceipt() : null;
  return state.receipts.filter((r) => {
    if (state.filter !== "all" && categoryOf(r) !== state.filter) return false;
    if (state.receiptsView === "photos" && !r.image_path) return false;
    if (!words.length) return true;
    const d = fromDay(r.date);
    const hay = [
      storeName(r), r.notes, r.added_by, r.date, fmtLong(d), fmtMonth(d),
      Number(r.total || 0).toFixed(2), r.original_total != null ? Number(r.original_total).toFixed(2) : "",
      r.currency, CATEGORIES[categoryOf(r)].title, receiptFileName(r), ...(names.get(r.id) || []),
    ].join(" ").toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

function amountLine(r) {
  const cur = r.currency || "USD";
  const usd = `<span class="amt">${money(r.total)}</span>`;
  if (cur === "USD" || r.original_total == null) return usd;
  return `<span class="amt-stack">${usd}<span class="small muted">${formatIn(r.original_total, cur)}</span></span>`;
}

function renderReceipts() {
  const list = matchingReceipts();
  const searching = state.search.trim() || state.filter !== "all";
  const photos = state.receiptsView === "photos";

  let html = header("Receipts");
  const inboxCount = state.inbox.length;
  html += `<div class="seg-tabs">${[["list", "List"], ["photos", "Photos"], ["inbox", `Inbox${inboxCount ? ` <span class="count">${inboxCount}</span>` : ""}`]].map(([k, t]) =>
    `<button class="${state.receiptsView === k ? "on" : ""}" data-action="receipts-view" data-view="${k}">${t}</button>`).join("")}</div>`;
  if (state.receiptsView === "inbox") return html + renderInbox();
  html += `<label class="search">${icon("search")}<input id="search" type="search" placeholder="Search store, item, amount or date" value="${esc(state.search)}"></label>
    <div class="chips">${[["all", "All"], ...CATEGORY_KEYS.map((c) => [c, CATEGORIES[c].title])].map(([k, t]) =>
      `<button class="chip ${state.filter === k ? "on" : ""}" data-action="filter" data-filter="${k}">${t}</button>`).join("")}</div>`;

  if (!list.length) {
    return html + `<div class="card empty">${icon(photos ? "image" : "receipt")}<h3>${searching ? "No matches" : photos ? "No receipt photos yet" : "No receipts yet"}</h3>
      <p class="muted small">${searching ? "Try a store name, an item, an amount like 42.50, or a month like December." : "Tap + to scan your first receipt."}</p></div>`;
  }

  if (photos) {
    const shown = list.slice(0, state.photoLimit);
    html += `<p class="small muted" style="margin:0 4px 10px">${list.length} ${list.length === 1 ? "photo" : "photos"}${searching ? " found" : ""}</p>
      <div class="photo-grid">${shown.map((r) => `<button class="photo-tile" data-action="view" data-id="${esc(r.id)}">
        ${isPhotoFile(r.image_path)
          ? `<span class="thumb"><img alt="${esc(receiptFileName(r))}" data-thumb="${esc(thumbPath(r) || r.image_path)}" data-full="${esc(r.image_path)}"></span>`
          : `<span class="thumb doc">${icon(fileExt(r.image_path) === "html" ? "mail" : "file")}<span>${fileExt(r.image_path) === "html" ? "Email receipt" : "PDF receipt"}</span></span>`}
        <span class="cap"><b>${esc(storeName(r))}</b><span>${fmtShort(fromDay(r.date))} · ${money(r.total)}</span></span></button>`).join("")}</div>
      ${list.length > shown.length ? `<p></p><button class="btn secondary" data-action="more-photos">Show more</button>` : ""}`;
    return html;
  }

  const groups = new Map();
  for (const r of list) {
    const key = toDay(startOfMonth(fromDay(r.date)));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  for (const [key, items] of groups) {
    const total = items.reduce((s, r) => s + Number(r.total || 0), 0);
    html += `<div class="list-head"><span>${fmtMonth(fromDay(key))}</span><span>${money(total)}</span></div><div class="list">`;
    html += items.map((r) => `<button class="item" data-action="open" data-id="${esc(r.id)}">${badge(categoryOf(r))}
      <span class="grow"><div class="title">${esc(storeName(r))}</div>
      <div class="small muted">${fmtShort(fromDay(r.date))}${r.added_by ? ` · ${esc(r.added_by)}` : ""}${r.image_path ? " · 📷" : ""}</div></span>
      ${amountLine(r)}</button>`).join("");
    html += `</div>`;
  }
  return html;
}

// ── Receipt photos: names, thumbnails, links

function slug(text) {
  return String(text || "")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ").replace(/['’`]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .slice(0, 40) || "Receipt";
}

function fileExt(path) {
  const m = String(path || "").match(/\.([a-z0-9]+)$/i);
  return m ? m[1].toLowerCase() : "jpg";
}
function isPhotoFile(path) { return /^(jpe?g|png|webp)$/.test(fileExt(path)); }

/** Receipt file name in the format Store_Date_Amount, e.g. Wegmans_2026-12-18_127.64.jpg */
function receiptBaseName(r) {
  const cur = r.currency || "USD";
  const amount = Number(cur === "USD" ? r.total : (r.original_total ?? r.total)) || 0;
  return `${slug(storeName(r))}_${r.date}_${amount.toFixed(2)}${cur === "USD" ? "" : cur}`;
}
function receiptFileName(r) { return `${receiptBaseName(r)}.${r.image_path ? fileExt(r.image_path) : "jpg"}`; }

function photoPathFor(id, r, ext = "jpg") { return `${id}/${receiptBaseName(r)}.${ext}`; }
function thumbPath(r) {
  return r.image_path && r.image_path.includes("/") && isPhotoFile(r.image_path) ? `${r.image_path.split("/")[0]}/thumbnail.jpg` : null;
}

async function signedURLs(paths) {
  const now = Date.now();
  const missing = [...new Set(paths)].filter((p) => p && !(imageURLs.get(p)?.expires > now));
  for (let i = 0; i < missing.length; i += 100) {
    const batch = missing.slice(i, i + 100);
    const { data } = await sb.storage.from(CONFIG.imageBucket).createSignedUrls(batch, 3600);
    for (const row of data || []) {
      if (row?.signedUrl && row.path) imageURLs.set(row.path, { url: row.signedUrl, expires: now + 50 * 60 * 1000 });
    }
  }
  return Object.fromEntries(paths.map((p) => [p, imageURLs.get(p)?.url || null]));
}

async function imageURL(path) {
  return (await signedURLs([path]))[path];
}

async function hydrateThumbs() {
  const imgs = [...view.querySelectorAll("img[data-thumb]")];
  if (!imgs.length) return;
  const urls = await signedURLs(imgs.flatMap((img) => [img.dataset.thumb, img.dataset.full]));
  for (const img of imgs) {
    if (!img.isConnected) continue;
    img.onerror = () => { const full = urls[img.dataset.full]; if (full && img.src !== full) img.src = full; };
    img.src = urls[img.dataset.thumb] || urls[img.dataset.full] || "";
  }
}

// ── Full-screen receipt viewer

let viewerList = [];

async function openViewer(id, list = null) {
  const r = state.receipts.find((x) => x.id === id);
  if (!r?.image_path) return;
  viewerList = list || viewerList.filter((x) => state.receipts.some((y) => y.id === x));
  if (!viewerList.includes(id)) viewerList = [id];
  const pos = viewerList.indexOf(id);
  const prev = viewerList[pos - 1], next = viewerList[pos + 1];
  openSheet(`<div class="viewer-bar">
      <button class="link" data-action="close">Close</button>
      <span class="viewer-name">${esc(receiptFileName(r))}</span>
      <button class="link" data-action="share-photo" data-id="${esc(r.id)}">Share</button>
    </div>
    <div class="viewer-img" id="viewer-img"><div class="spinner"></div></div>
    <div class="viewer-foot">
      <button class="round dark" data-action="view" data-id="${esc(prev || "")}" ${prev ? "" : "disabled"} aria-label="Previous receipt">${icon("left")}</button>
      <button class="viewer-info" data-action="open" data-id="${esc(r.id)}"><b>${esc(storeName(r))}</b>
        <span>${fmtLong(fromDay(r.date))} · ${money(r.total)}${(r.currency || "USD") !== "USD" && r.original_total != null ? ` (${formatIn(r.original_total, r.currency)})` : ""}</span>
        <span class="link small">Receipt details</span></button>
      <button class="round dark" data-action="view" data-id="${esc(next || "")}" ${next ? "" : "disabled"} aria-label="Next receipt">${icon("right")}</button>
    </div>`, "viewer");
  const box = $("#viewer-img");
  const kind = fileExt(r.image_path);
  if (kind === "html") {
    const { data, error } = await sb.storage.from(CONFIG.imageBucket).download(r.image_path);
    if (!box?.isConnected) return;
    box.innerHTML = error ? `<p class="muted">Couldn't load this email receipt.</p>`
      : `<iframe class="doc-frame" sandbox="" title="Email receipt" srcdoc="${esc(await data.text())}"></iframe>`;
    return;
  }
  const url = await imageURL(r.image_path);
  if (!box?.isConnected) return;
  if (!url) { box.innerHTML = `<p class="muted">Couldn't load this receipt. Check your connection and try again.</p>`; return; }
  box.innerHTML = kind === "pdf"
    ? `<div class="pdf-open"><iframe class="doc-frame" title="PDF receipt" src="${url}"></iframe>
        <a class="btn secondary" href="${url}" target="_blank" rel="noopener">Open PDF</a></div>`
    : `<img src="${url}" alt="Receipt from ${esc(storeName(r))}" data-action="zoom">`;
}

async function sharePhoto(id) {
  const r = state.receipts.find((x) => x.id === id);
  if (!r?.image_path) return;
  showBusy("Getting photo…");
  try {
    const { data, error } = await sb.storage.from(CONFIG.imageBucket).download(r.image_path);
    if (error) throw error;
    const ext = fileExt(r.image_path);
    const type = ext === "pdf" ? "application/pdf" : ext === "html" ? "text/html" : "image/jpeg";
    const file = new File([data], receiptFileName(r), { type });
    hideBusy();
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: file.name }); } catch { /* cancelled */ }
      return;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    a.click();
  } catch (error) {
    hideBusy();
    toast(`Couldn't get the photo: ${error.message}`);
  }
}

// ── Insights: groceries, houseware and vendors

function periodRange(period) {
  const now = new Date();
  if (period === "month") return { from: startOfMonth(now), label: "this month" };
  if (period === "ytd") return { from: new Date(now.getFullYear(), 0, 1), label: `in ${now.getFullYear()}` };
  return { from: new Date(2000, 0, 1), label: "so far" };
}

function itemStats(category, period) {
  const now = new Date();
  const year = now.getFullYear();
  const types = typesFor(category);
  const typeKeys = Object.keys(types);
  const all = state.receipts.filter((r) => categoryOf(r) === category);
  const sum = (list) => list.reduce((s, r) => s + Number(r.total || 0), 0);
  const thisMonth = all.filter((r) => sameMonth(fromDay(r.date), now));
  const ytd = all.filter((r) => fromDay(r.date).getFullYear() === year);
  const { from } = periodRange(period);
  const receipts = all.filter((r) => fromDay(r.date) >= from);
  const byId = new Map(all.map((r) => [r.id, r]));
  const items = state.items.filter((i) => byId.has(i.receipt_id) && fromDay(byId.get(i.receipt_id).date) >= from);
  const withItems = new Set(items.map((i) => i.receipt_id)).size;
  const typeOf = (i) => (types[i.item_type] ? i.item_type : "other");

  const byType = {};
  for (const i of items) byType[typeOf(i)] = (byType[typeOf(i)] || 0) + Number(i.total_price || 0);
  const groups = Object.entries(byType).map(([key, total]) => ({ key, total })).sort((a, b) => b.total - a.total);
  const itemSpend = groups.reduce((s, g) => s + g.total, 0);

  const vendorMap = new Map();
  for (const r of receipts) {
    const key = vendorKey(r);
    const v = vendorMap.get(key) || { name: storeName(r), total: 0, visits: 0, last: r.date };
    v.total += Number(r.total || 0); v.visits += 1; if (r.date > v.last) v.last = r.date;
    vendorMap.set(key, v);
  }
  const vendors = [...vendorMap.values()].sort((a, b) => b.total - a.total);

  const itemMap = new Map();
  for (const i of items) {
    const key = String(i.description || "").trim().toLowerCase();
    if (!key) continue;
    const r = byId.get(i.receipt_id);
    const it = itemMap.get(key) || { name: String(i.description).trim(), type: typeOf(i), total: 0, count: 0, stores: new Set() };
    it.total += Number(i.total_price || 0); it.count += 1; it.stores.add(storeName(r));
    itemMap.set(key, it);
  }
  const topItems = [...itemMap.values()].sort((a, b) => b.total - a.total).slice(0, 10);

  const recent = items
    .map((i) => ({ ...i, receipt: byId.get(i.receipt_id) }))
    .sort((a, b) => byNewest(a.receipt, b.receipt))
    .slice(0, 25);

  const trend = [];
  for (let k = 5; k >= 0; k--) {
    const m = addMonths(startOfMonth(now), -k);
    const parts = Object.fromEntries(typeKeys.map((g) => [g, 0]));
    for (const i of state.items) {
      const r = byId.get(i.receipt_id);
      if (r && sameMonth(fromDay(r.date), m)) parts[typeOf(i)] += Number(i.total_price || 0);
    }
    trend.push({ month: m, parts });
  }
  const trendKeys = typeKeys.filter((g) => trend.some((t) => t.parts[g] > 0));

  return {
    types, monthTotal: sum(thisMonth), ytdTotal: sum(ytd), allTotal: sum(all), year,
    ytdTrips: ytd.length, receipts, withItems, groups, itemSpend, vendors, topItems, recent, trend, trendKeys,
    periodTotal: sum(receipts), itemCount: items.length,
  };
}

function stackedBars(trend, keys, colorOf, label) {
  const W = 340, H = 180, L = 44, R = 6, T = 10, B = 22;
  const totals = trend.map((t) => keys.reduce((s, k) => s + (t.parts[k] || 0), 0));
  const top = niceMax(Math.max(...totals, 0));
  const slot = (W - L - R) / trend.length;
  const bw = Math.min(30, slot * 0.6);
  const y = (v) => T + (1 - v / top) * (H - T - B);
  const monthLabel = trend.length > 6 ? { month: "narrow" } : { month: "short" };
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">`;
  for (const t of [0, top / 2, top]) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)"/>
      <text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${money(t).replace(/\.00$/, "")}</text>`;
  }
  trend.forEach((t, i) => {
    const cx = L + slot * i + slot / 2;
    let base = 0;
    for (const k of keys) {
      const v = t.parts[k] || 0;
      if (v > 0) {
        svg += `<rect x="${cx - bw / 2}" y="${y(base + v)}" width="${bw}" height="${Math.max(0, y(base) - y(base + v))}" fill="${colorOf(k)}" rx="2"/>`;
        base += v;
      }
    }
    svg += `<text x="${cx}" y="${H - 6}" text-anchor="middle">${t.month.toLocaleDateString(undefined, monthLabel)}</text>`;
  });
  return svg + `</svg>`;
}

function renderInsights() {
  let html = header("Insights");
  html += `<div class="seg-tabs">${[["groceries", "Groceries"], ["houseware", "Houseware"], ["vendors", "Stores"]].map(([k, t]) =>
    `<button class="${state.insight === k ? "on" : ""}" data-action="insight" data-insight="${k}">${t}</button>`).join("")}</div>`;
  if (state.insight === "vendors") return html + renderVendors();
  return html + renderItemInsights(state.insight === "houseware" ? "houseware" : "grocery");
}

function renderItemInsights(category) {
  const p = state.insightPeriod;
  const g = itemStats(category, p);
  const isGrocery = category === "grocery";
  const noun = isGrocery ? "trip" : "visit";
  let html = `<div class="tiles">
    <div class="tile"><span>This month</span><b>${money(g.monthTotal)}</b></div>
    <div class="tile"><span>${g.year} to date</span><b>${money(g.ytdTotal)}</b></div>
    <div class="tile"><span>All time</span><b>${money(g.allTotal)}</b></div>
    <div class="tile"><span>Avg ${noun} (${g.year})</span><b>${money(g.ytdTrips ? g.ytdTotal / g.ytdTrips : 0)}</b></div>
  </div>`;

  html += `<div class="chips">${[["month", "This month"], ["ytd", "Year to date"], ["all", "All time"]].map(([k, t]) =>
    `<button class="chip ${p === k ? "on" : ""}" data-action="insight-period" data-period="${k}">${t}</button>`).join("")}</div>`;

  if (!g.receipts.length) {
    return html + `<div class="card empty">${icon(isGrocery ? "apple" : "home")}<h3>No ${isGrocery ? "grocery" : "houseware"} receipts ${periodRange(p).label}</h3>
      <p class="muted small">Scan a ${isGrocery ? "grocery" : "houseware"} receipt and its items will show up here ${isGrocery ? "by food type" : "by type and store"}.</p></div>`;
  }

  // What you buy, by type
  html += `<div class="card"><h2>${isGrocery ? "What you buy" : "What you bought"}</h2>`;
  for (const grp of g.groups) {
    const f = g.types[grp.key];
    const pct = g.itemSpend ? (grp.total / g.itemSpend) * 100 : 0;
    html += `<div style="margin-bottom:10px"><div class="row"><span><i class="swatch" style="background:${f.color}"></i>${f.title}</span>
      <span class="num"><b>${money(grp.total)}</b> <span class="muted small">${pct.toFixed(0)}%</span></span></div>
      <div class="bar thin"><i style="width:${pct}%;background:${f.color}"></i></div></div>`;
  }
  html += `<p class="small muted" style="margin:6px 0 0">${g.withItems} of ${g.receipts.length} ${isGrocery ? "grocery" : "houseware"} ${g.receipts.length === 1 ? "receipt has" : "receipts have"} item details.
    ${g.withItems < g.receipts.length ? "Receipts without items aren't in this breakdown. Open one and tap Edit to add items." : ""}</p></div>`;

  // Trend by type
  if (g.trendKeys.length) {
    html += `<div class="card"><h2>${isGrocery ? "Food types" : "Houseware types"}, last 6 months</h2>
      ${stackedBars(g.trend, g.trendKeys, (k) => g.types[k].color, `${isGrocery ? "Grocery" : "Houseware"} spending by type over the last six months`)}
      <div class="legend">${g.trendKeys.map((k) => `<span><i style="background:${g.types[k].color}"></i>${g.types[k].title}</span>`).join("")}</div></div>`;
  }

  // Itemized purchases (houseware) / top items (groceries)
  if (!isGrocery && g.recent.length) {
    html += `<div class="card"><h2>Items bought</h2>${g.recent.map((i) => {
      const f = g.types[i.item_type] || g.types.other;
      return `<div class="row" style="padding:7px 0;align-items:flex-start"><span><i class="swatch" style="background:${f.color}"></i>${esc(i.description)}
        <div class="small muted" style="margin-left:18px">${esc(storeName(i.receipt))} · ${fmtShort(fromDay(i.receipt.date))} · ${f.title}</div></span>
        <span class="num">${money(i.total_price)}</span></div>`;
    }).join("")}</div>`;
  }
  if (g.topItems.length) {
    html += `<div class="card"><h2>${isGrocery ? "Top items" : "Most spent on"}</h2>${g.topItems.map((it) => {
      const f = g.types[it.type] || g.types.other;
      return `<div class="row" style="padding:6px 0;align-items:flex-start"><span><i class="swatch" style="background:${f.color}"></i>${esc(it.name)}
        <span class="muted small">· ${it.count}×</span>
        <div class="small muted" style="margin-left:18px">${esc([...it.stores].slice(0, 3).join(", "))}</div></span>
        <span class="num">${money(it.total)}</span></div>`;
    }).join("")}</div>`;
  }

  // By store
  html += `<div class="card"><h2>By store</h2>`;
  for (const v of g.vendors) {
    const pct = g.periodTotal ? (v.total / g.periodTotal) * 100 : 0;
    html += `<button class="vendor-row" data-action="vendor" data-vendor="${esc(v.name)}"><div class="row"><span><b>${esc(v.name)}</b></span><span class="num"><b>${money(v.total)}</b></span></div>
      <div class="bar thin"><i style="width:${pct}%;background:${CATEGORIES[category].color}"></i></div>
      <div class="small muted">${v.visits} ${v.visits === 1 ? noun : noun + "s"} · avg ${money(v.total / v.visits)} · last ${fmtShort(fromDay(v.last))}</div></button>`;
  }
  html += `</div>`;
  return html;
}

// ── Stores (vendors): month and year to date

function vendorStats(month, filter) {
  const year = month.getFullYear();
  const end = new Date(year, month.getMonth() + 1, 1);
  const inYear = state.receipts.filter((r) => {
    const d = fromDay(r.date);
    return d.getFullYear() === year && d < end && (filter === "all" || categoryOf(r) === filter);
  });
  const map = new Map();
  for (const r of inYear) {
    const key = vendorKey(r);
    const v = map.get(key) || { name: storeName(r), month: 0, ytd: 0, visits: 0, cats: {} };
    const amt = Number(r.total || 0);
    v.ytd += amt; v.visits += 1;
    if (sameMonth(fromDay(r.date), month)) v.month += amt;
    v.cats[categoryOf(r)] = (v.cats[categoryOf(r)] || 0) + amt;
    map.set(key, v);
  }
  const vendors = [...map.values()].map((v) => ({
    ...v, category: Object.entries(v.cats).sort((a, b) => b[1] - a[1])[0][0],
  })).sort((a, b) => b.ytd - a.ytd);
  return {
    vendors, year,
    monthTotal: vendors.reduce((s, v) => s + v.month, 0),
    ytdTotal: vendors.reduce((s, v) => s + v.ytd, 0),
  };
}

function renderVendors() {
  const s = vendorStats(state.month, state.vendorFilter);
  const now = new Date();
  const isCurrent = sameMonth(now, state.month);
  const monthName = state.month.toLocaleDateString(undefined, { month: "short" });
  let html = `<div class="month">
    <button class="round" data-action="month" data-step="-1" aria-label="Previous month">${icon("left")}</button>
    <strong>${fmtMonth(state.month)}</strong>
    <button class="round" data-action="month" data-step="1" aria-label="Next month" ${isCurrent ? "disabled" : ""}>${icon("right")}</button>
  </div>
  <div class="chips">${[["all", "All"], ...CATEGORY_KEYS.map((c) => [c, CATEGORIES[c].title])].map(([k, t]) =>
    `<button class="chip ${state.vendorFilter === k ? "on" : ""}" data-action="vendor-filter" data-filter="${k}">${t}</button>`).join("")}</div>
  <div class="tiles">
    <div class="tile"><span>${fmtMonth(state.month)}</span><b>${money(s.monthTotal)}</b></div>
    <div class="tile"><span>${s.year} to date${isCurrent ? "" : ` (through ${monthName})`}</span><b>${money(s.ytdTotal)}</b></div>
  </div>`;

  if (!s.vendors.length) {
    return html + `<div class="card empty">${icon("bag")}<h3>No receipts in ${s.year} yet</h3><p class="muted small">Stores show up here as you scan receipts.</p></div>`;
  }

  html += `<div class="list-head"><span>Store</span><span>${monthName} · Year to date</span></div><div class="list">`;
  html += s.vendors.map((v) => `<button class="item" data-action="vendor" data-vendor="${esc(v.name)}">${badge(v.category)}
    <span class="grow"><div class="title">${esc(v.name)}</div>
    <div class="small muted">${v.visits} ${v.visits === 1 ? "visit" : "visits"} in ${s.year}</div></span>
    <span class="vendor-amts"><span class="num ${v.month ? "" : "muted"}">${money(v.month)}</span><b class="num">${money(v.ytd)}</b></span></button>`).join("");
  html += `</div><p class="footnote">Tap a store to see its spending month by month.</p>`;
  return html;
}

function openVendor(name) {
  const key = name.toLowerCase().replace(/\s+/g, " ").trim();
  const year = state.month.getFullYear();
  const all = state.receipts.filter((r) => vendorKey(r) === key);
  if (!all.length) return;
  const inYear = all.filter((r) => fromDay(r.date).getFullYear() === year);
  const cats = {};
  for (const r of all) cats[categoryOf(r)] = (cats[categoryOf(r)] || 0) + 1;
  const mainCat = Object.entries(cats).sort((a, b) => b[1] - a[1])[0][0];
  const color = CATEGORIES[mainCat].color;
  const months = [];
  for (let m = 0; m < 12; m++) {
    const d = new Date(year, m, 1);
    const total = inYear.filter((r) => fromDay(r.date).getMonth() === m).reduce((s, r) => s + Number(r.total || 0), 0);
    const visits = inYear.filter((r) => fromDay(r.date).getMonth() === m).length;
    months.push({ month: d, parts: { v: total }, total, visits });
  }
  const ytd = months.reduce((s, m) => s + m.total, 0);
  const visits = inYear.length;
  const monthTotal = months[state.month.getMonth()].total;
  const now = new Date();
  const shown = months.filter((m) => m.total > 0);

  const ids = new Set(all.map((r) => r.id));
  const itemCats = new Set(["grocery", "houseware"]);
  const items = itemCats.has(mainCat) ? state.items.filter((i) => ids.has(i.receipt_id)) : [];
  const itemMap = new Map();
  for (const i of items) {
    const k = String(i.description || "").trim().toLowerCase();
    if (!k) continue;
    const it = itemMap.get(k) || { name: String(i.description).trim(), type: i.item_type, total: 0, count: 0 };
    it.total += Number(i.total_price || 0); it.count += 1;
    itemMap.set(k, it);
  }
  const topItems = [...itemMap.values()].sort((a, b) => b.total - a.total).slice(0, 8);

  openSheet(`<div class="inner">
    <div class="sheet-bar"><button class="link" data-action="close">Done</button><h2>${esc(all[0].merchant || name)}</h2><span style="width:44px"></span></div>
    <div class="tiles">
      <div class="tile"><span>${fmtMonth(state.month)}</span><b>${money(monthTotal)}</b></div>
      <div class="tile"><span>${year} to date</span><b>${money(ytd)}</b></div>
      <div class="tile"><span>Visits in ${year}</span><b>${visits}</b></div>
      <div class="tile"><span>Avg visit</span><b>${money(visits ? ytd / visits : 0)}</b></div>
    </div>
    <div class="card"><h2>Month by month, ${year}</h2>
      ${stackedBars(months, ["v"], () => color, `Spending at ${name} each month of ${year}`)}</div>
    ${shown.length ? "" : `<p class="footnote">No visits in ${year}.</p>`}
    <div class="list">${shown.slice().reverse().map((m) => `<div class="item"><span class="grow"><div class="title">${fmtMonth(m.month)}</div>
      <div class="small muted">${m.visits} ${m.visits === 1 ? "visit" : "visits"}</div></span><span class="amt">${money(m.total)}</span></div>`).join("")}</div>
    ${topItems.length ? `<div class="card"><h2>Most bought here</h2>${topItems.map((it) => {
      const f = typeInfo(mainCat, it.type);
      return `<div class="row" style="padding:6px 0"><span><i class="swatch" style="background:${f.color}"></i>${esc(it.name)} <span class="muted small">· ${it.count}×</span></span>
        <span class="num">${money(it.total)}</span></div>`;
    }).join("")}</div>` : ""}
    <div class="list-head"><span>Recent receipts</span><span></span></div>
    <div class="list">${all.slice().sort(byNewest).slice(0, 12).map((r) => `<button class="item" data-action="open" data-id="${esc(r.id)}">${badge(categoryOf(r))}
      <span class="grow"><div class="title">${fmtLong(fromDay(r.date))}</div><div class="small muted">${r.added_by ? esc(r.added_by) : ""}</div></span>
      <span class="amt">${money(r.total)}</span></button>`).join("")}</div>
  </div>`);
}

// ── Budgets

function renderBudgets() {
  const total = CATEGORY_KEYS.reduce((s, c) => s + (Number(state.budgets[c]) || 0), 0);
  return `<div class="top"><div><h1>Budgets</h1>${liveBadge()}</div></div>
    <div class="section-title">Monthly limits</div>
    <div class="form">${CATEGORY_KEYS.map((c) => {
      const v = Number(state.budgets[c]) || 0;
      return `<div class="field"><label class="cat-name" style="color:${CATEGORIES[c].color}">${icon(CATEGORIES[c].icon)}${CATEGORIES[c].title}</label>
        <span class="prefix">$</span><input data-budget="${c}" inputmode="decimal" placeholder="No limit" value="${v > 0 ? v.toFixed(2) : ""}"></div>`;
    }).join("")}</div>
    <p class="footnote">Shared with your spouse, so you both see the same targets. Changes save when you tap away.</p>
    <div class="section-title">Total</div>
    <div class="form"><div class="field"><label><b>Monthly budget</b></label><span style="flex:1;text-align:right" class="num"><b>${money(total)}</b></span></div></div>`;
}

// ── Settings

function renderSettings() {
  const synced = state.lastSynced ? state.lastSynced.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "Not yet";
  return `<div class="top"><div><h1>Settings</h1>${liveBadge()}</div></div>
    <div class="section-title">You</div>
    <div class="form"><div class="field"><label>First name</label><input id="my-name" placeholder="e.g. Alex" value="${esc(prefs.name)}" autocapitalize="words"></div></div>
    <p class="footnote">Shown on receipts you add, so you can both see who spent what.</p>

    <div class="section-title">Receipt reading</div>
    <div class="form"><div class="field"><label style="flex:1">Smart reading with Azure</label>
      <label class="switch"><input id="use-azure" type="checkbox" ${prefs.useAzure ? "checked" : ""}><span></span></label></div></div>
    <p class="footnote">Azure's receipt reader finds the store, date, total and tax very accurately (500 free a month). If it's off or unavailable, the receipt is read on your phone instead.</p>

    <div class="section-title">Sharing</div>
    <div class="form">
      <div class="field"><label>Signed in as</label><span style="flex:1;text-align:right" class="muted">${esc(state.session?.user?.email || "")}</span></div>
      <div class="field"><label>Status</label><span style="flex:1;text-align:right">${liveBadge()}</span></div>
      <div class="field"><label>Last update</label><span style="flex:1;text-align:right" class="muted">${synced}</span></div>
    </div>
    ${state.syncError ? `<p class="error">${esc(state.syncError)}</p>` : ""}
    <p class="footnote">When either of you saves, edits or deletes a receipt, the other phone updates within a second or two. Each phone stays signed in until you tap Sign Out below.</p>

    <div class="section-title">Receipts by email</div>
    ${keyBanner()}
    <div class="form">
      <div class="field"><label>Outlook</label><span style="flex:1;text-align:right" class="small ${state.mail?.account ? "" : "muted"}">${state.mail?.account ? `${icon("check")} ${esc(state.mail.account)}` : "Not connected"}</span></div>
      ${state.mail?.account ? `<div class="field"><label>Last checked</label><span style="flex:1;text-align:right" class="small muted">${state.mail.last_checked ? esc(timeAgo(state.mail.last_checked)) : "Not yet"}</span></div>
      <div class="field"><label>Waiting in Inbox</label><span style="flex:1;text-align:right">${state.inbox.length}</span></div>
      <div class="field"><label>Key expires</label><input id="f-key-exp" type="date" value="${esc(state.mail.secret_expires || "")}"></div>
      <button class="field link" data-action="check-mail" style="width:100%">Check email now</button>` : ""}
      <button class="field link" data-action="connect-outlook" style="width:100%">${state.mail?.account ? "Reconnect Outlook" : "Connect Outlook"}</button>
      ${state.mail?.account ? `<button class="field link danger" data-action="disconnect-outlook" style="width:100%">Disconnect</button>` : ""}
    </div>
    ${state.mail?.last_error ? `<p class="error">${esc(state.mail.last_error)}</p>` : ""}
    <p class="footnote">${state.mail?.account
      ? `Receipt emails sent to ${esc(state.mail.account)} show up in Receipts → Inbox within 10 minutes, or right away when you open the app. To send any other email, give it the Outlook category <b>Track It</b>.${state.mail.secret_expires ? "" : " <b>Enter the Microsoft key's Expires date above</b> so the app can remind you 2 weeks before it runs out."}`
      : "Connect the Outlook.com account that stores send receipts to. Only one of you needs to do this. The app can read your mail but never sends, moves or deletes it."}</p>

    <div class="section-title">Data</div>
    <div class="form">
      <button class="field link" data-action="sync" style="width:100%">Sync now</button>
      <button class="field link" data-action="export" style="width:100%">Export receipts (CSV for Excel)</button>
      <button class="field link" data-action="export-items" style="width:100%">Export grocery &amp; houseware items (CSV)</button>
    </div>
    <p class="footnote">${state.receipts.length} receipts saved.</p>
    <p></p><button class="btn danger" data-action="signout">Sign Out</button>`;
}

// ─────────────────────────────────────────────────────────────
// Sheets: add menu, review/edit, receipt details
// ─────────────────────────────────────────────────────────────

function openSheet(html, cls = "") {
  sheet.className = `sheet ${cls}`;
  sheet.innerHTML = html;
  sheet.hidden = false;
  sheet.scrollTop = 0;
  document.body.style.overflow = "hidden";
}
function closeSheet() {
  sheet.hidden = true;
  sheet.innerHTML = "";
  document.body.style.overflow = "";
  if (state.pendingRender) requestRender();
}

function openAddMenu() {
  openSheet(`<div class="menu-card"><div class="group">
      <button data-action="scan">${icon("camera")} Take a Photo</button>
      <button data-action="library">${icon("image")} Choose from Photos</button>
      <button data-action="screenshots">${icon("images")} Upload Screenshots</button>
      <button data-action="pick-file">${icon("receipt")} Choose a File (PDF invoice)</button>
      <button data-action="manual">${icon("pencil")} Enter Manually</button>
    </div><button class="cancel" data-action="close">Cancel</button></div>`, "menu");
}

let draft = null;

function openEditor(d) {
  draft = d;
  const title = d.existing ? "Edit Receipt" : "New Receipt";
  const canAddPart = !d.existing && !d.inboxId && d.blob && d.blobExt !== "pdf";
  const img = d.previewURL ? `<img class="receipt-img" src="${d.previewURL}" alt="Receipt photo">
    ${canAddPart ? `<div class="part-btns"><span class="small muted">Long receipt? Add the rest:</span>
      <button class="link" data-action="add-part-camera">${icon("camera")} Take another</button>
      <button class="link" data-action="add-part-library">${icon("image")} From Photos</button></div>` : "<p></p>"}` : "";
  openSheet(`<div class="inner">
    <div class="sheet-bar"><button class="link" data-action="close">Cancel</button><h2>${title}</h2>
      <button class="link" data-action="save-receipt"><b>Save</b></button></div>
    ${img}
    ${d.shotNote ? `<div class="hint">${icon("images")} ${esc(d.shotNote)}</div>` : ""}
    ${d.fileNote ? `<div class="hint">${icon("receipt")} ${esc(d.fileNote)}</div>` : ""}
    ${d.mergeNote ? `<div class="hint">${icon("images")} ${esc(d.mergeNote)}</div>` : ""}
    ${d.dupWarning || (!d.existing && sameReceiptWarning(d)) ? `<p class="error">${esc(d.dupWarning || sameReceiptWarning(d))}</p>` : ""}
    ${d.inboxNote ? `<div class="hint">${icon(SOURCE_ICON[d.inboxItem?.source] || "mail")} ${esc(d.inboxNote)}${d.sourceExt === "pdf" ? " · PDF attached" : d.sourceExt === "html" ? " · the email is saved with the receipt" : ""}${d.link ? `<br><a class="hint-link" href="${esc(d.link)}" target="_blank" rel="noopener">${icon("share")} Open the receipt</a>` : ""}</div>` : ""}
    <div class="section-title">Details</div>
    <div class="form">
      <div class="field"><label>Store</label><input id="f-merchant" placeholder="Store or restaurant" value="${esc(d.merchant)}" autocapitalize="words"></div>
      <div class="field"><label>Date</label><input id="f-date" type="date" value="${esc(d.date)}"></div>
      <div class="field stack"><span class="small muted">Category</span><div class="seg" id="f-cat">${CATEGORY_KEYS.map((c) =>
        `<button type="button" data-cat="${c}" class="${d.category === c ? "on" : ""}">${CATEGORIES[c].title}</button>`).join("")}</div></div>
    </div>
    <div class="section-title">Amounts</div>
    <div class="form">
      <div class="field"><label>Currency</label><select id="f-cur">${Object.entries(CURRENCIES).map(([code, name]) =>
        `<option value="${code}" ${code === (d.currency || "USD") ? "selected" : ""}>${code} · ${name}</option>`).join("")}</select></div>
      <div class="field"><label><b>Total</b></label><span class="prefix cur-sym">${esc(symbolFor(d.currency || "USD"))}</span><input id="f-total" inputmode="decimal" placeholder="0.00" value="${d.total ? Number(d.total).toFixed(2) : ""}"></div>
      <div class="field"><label>Tax</label><span class="prefix cur-sym">${esc(symbolFor(d.currency || "USD"))}</span><input id="f-tax" inputmode="decimal" placeholder="0.00" value="${d.tax ? Number(d.tax).toFixed(2) : ""}"></div>
      <div class="field fx-row" ${(d.currency || "USD") === "USD" ? "hidden" : ""}><label>Rate</label><span class="prefix small muted" id="f-rate-label">1 ${esc(d.currency || "USD")} =</span><input id="f-rate" inputmode="decimal" placeholder="0.0000" value="${d.rate && (d.currency || "USD") !== "USD" ? Number(d.rate).toFixed(4) : ""}"><span class="prefix">USD</span></div>
      <div class="field fx-row" ${(d.currency || "USD") === "USD" ? "hidden" : ""}><label><b>In US dollars</b></label><span style="flex:1;text-align:right" class="num"><b id="f-usd">—</b></span></div>
    </div>
    <p class="footnote fx-row" id="f-rate-note" ${(d.currency || "USD") === "USD" ? "hidden" : ""}>${esc(d.rateNote || "")}</p>
    ${d.note ? `<p class="footnote">${esc(d.note)}</p>` : ""}
    <div id="f-items-wrap">${itemsEditor(d)}</div>
    <div class="section-title">Notes</div>
    <div class="form"><div class="field"><textarea id="f-notes" placeholder="Optional (e.g. date night, birthday party)">${esc(d.notes)}</textarea></div></div>
    ${d.rawText ? `<div class="card" style="margin-top:14px"><details><summary>Scanned text</summary><div class="raw">${esc(d.rawText)}</div></details></div>` : ""}
    <p id="f-error" class="error" hidden></p>
    ${d.inboxId ? `<p></p><button class="btn danger" data-action="dismiss-inbox" data-id="${esc(d.inboxId)}">Not a receipt — remove from Inbox</button>` : ""}
  </div>`);
  updateUSD();
  if ((d.currency || "USD") !== "USD" && !d.rate) fetchRateForEditor();
}

function updateUSD() {
  const out = $("#f-usd");
  if (!out || !draft) return;
  const total = parseAmount($("#f-total")?.value);
  const rate = Number($("#f-rate")?.value);
  out.textContent = total && rate > 0 ? money(total * rate) : "—";
}

async function fetchRateForEditor() {
  if (!draft) return;
  const code = $("#f-cur")?.value || draft.currency || "USD";
  const day = $("#f-date")?.value || draft.date;
  const note = $("#f-rate-note");
  if (code === "USD") return;
  if (note) note.textContent = "Looking up the exchange rate…";
  try {
    const { rate, day: rateDay } = await rateToUSD(code, day);
    if (!$("#f-rate") || ($("#f-cur")?.value || "USD") !== code) return;
    draft.rate = rate;
    $("#f-rate").value = rate.toFixed(4);
    draft.rateNote = `Exchange rate for ${fmtLong(fromDay(rateDay))}, from official central-bank rates (Frankfurter). You can change it.`;
    if (note) note.textContent = draft.rateNote;
  } catch {
    if (note) note.textContent = "Couldn't look up the rate right now. Type it in (how many US dollars 1 unit is worth).";
  }
  updateUSD();
}

function itemsEditor(d) {
  const types = typesFor(d.category);
  if (!types && !d.keepItems) return "";
  const items = (d.items || []).filter((it) => !it.removed);
  const isGrocery = d.category === "grocery";
  const options = (sel) => Object.keys(types).map((k) => `<option value="${k}" ${sel === k ? "selected" : ""}>${types[k].title}</option>`).join("");
  const itemsTotal = items.reduce((s, it) => s + Number(it.total_price || 0), 0);
  return `<div class="section-title">Items (${items.length})</div>
    <div class="form" id="f-items">${(d.items || []).map((it, i) => it.removed ? "" : `<div class="item-edit" data-row="${i}">
      <div class="grow"><div class="item-name">${esc(it.description)}</div>
        ${it.seller ? `<div class="small muted">Sold by ${esc(it.seller)}</div>` : ""}
        ${types ? `<select data-item-type="${i}" aria-label="${isGrocery ? "Food type" : "Houseware type"}">${options(it.item_type)}</select>` : ""}</div>
      <span class="num">${formatIn(it.total_price, d.currency || "USD")}</span>
      <button type="button" class="item-x" data-action="remove-item" data-idx="${i}" aria-label="Remove item">${icon("x")}</button>
    </div>`).join("")}
      <div class="item-add"><input id="f-new-item" placeholder="Add an item" autocapitalize="sentences">
        <span class="prefix">${esc(symbolFor(d.currency || "USD"))}</span><input id="f-new-price" inputmode="decimal" placeholder="0.00">
        <button type="button" class="link" data-action="add-item">Add</button></div>
    </div>
    <p class="footnote">${items.length ? `Items add up to ${formatIn(itemsTotal, d.currency || "USD")}. ` : ""}${types ? `${isGrocery ? "Food types" : "Types"} are guessed from the item names. Change any that look wrong, or remove lines that aren't items.` : "Remove any lines that aren't items."}</p>`;
}

function refreshItemsEditor() {
  const wrap = $("#f-items-wrap");
  if (wrap && draft) wrap.innerHTML = itemsEditor(draft);
}

async function openDetail(id) {
  const r = state.receipts.find((x) => x.id === id);
  if (!r) return;
  const c = CATEGORIES[categoryOf(r)];
  openSheet(`<div class="inner">
    <div class="sheet-bar"><button class="link" data-action="close">Done</button><h2>${esc(storeName(r))}</h2>
      <button class="link" data-action="edit" data-id="${esc(r.id)}">Edit</button></div>
    ${r.image_path ? `<div id="d-img" class="center-fill" style="min-height:140px"><div class="spinner"></div></div><p></p>` : ""}
    <div class="form">
      <div class="field"><label>Store</label><span style="flex:1;text-align:right">${esc(storeName(r))}</span></div>
      <div class="field"><label>Date</label><span style="flex:1;text-align:right">${fmtLong(fromDay(r.date))}</span></div>
      <div class="field"><label>Category</label><span style="flex:1;text-align:right;color:${c.color}" class="cat-name">${icon(c.icon)}${c.title}</span></div>
      ${r.added_by ? `<div class="field"><label>Added by</label><span style="flex:1;text-align:right">${esc(r.added_by)}</span></div>` : ""}
    </div><p></p>
    <div class="form">
      <div class="field"><label><b>Total</b></label><span style="flex:1;text-align:right" class="num"><b>${money(r.total)}</b></span></div>
      ${(r.currency || "USD") !== "USD" && r.original_total != null ? `<div class="field"><label>On the receipt</label><span style="flex:1;text-align:right" class="num">${formatIn(r.original_total, r.currency)}</span></div>
      <div class="field"><label>Rate used</label><span style="flex:1;text-align:right" class="num small">1 ${esc(r.currency)} = ${Number(r.exchange_rate || 0).toFixed(4)} USD</span></div>` : ""}
      ${Number(r.tax) > 0 ? `<div class="field"><label>Tax</label><span style="flex:1;text-align:right" class="num">${money(r.tax)}</span></div>
      <div class="field"><label>Before tax</label><span style="flex:1;text-align:right" class="num">${money(r.total - r.tax)}</span></div>` : ""}
    </div>
    ${r.notes ? `<div class="section-title">Notes</div><div class="card">${linkify(r.notes)}</div>` : ""}
    ${detailItems(r.id)}
    <div id="d-raw"></div>
    <p></p><button class="btn danger" data-action="delete" data-id="${esc(r.id)}">Delete Receipt</button>
  </div>`);

  if (r.image_path && !isPhotoFile(r.image_path)) {
    const box = $("#d-img");
    const isEmail = fileExt(r.image_path) === "html";
    if (box) box.outerHTML = `<button class="photo-open doc-open" data-action="view" data-id="${esc(r.id)}">${icon(isEmail ? "mail" : "file")}
      <b>${isEmail ? "View the email receipt" : "View the PDF receipt"}</b><span class="small muted">${esc(receiptFileName(r))}</span></button>`;
  } else if (r.image_path) {
    const url = await imageURL(r.image_path);
    const box = $("#d-img");
    if (box) box.outerHTML = url ? `<button class="photo-open" data-action="view" data-id="${esc(r.id)}"><img class="receipt-img" src="${url}" alt="Receipt photo">
      <span class="small muted">${esc(receiptFileName(r))} · tap to view full size</span></button>` : "";
  }
  const { data } = await sb.from("receipts").select("raw_text").eq("id", r.id).maybeSingle();
  const raw = $("#d-raw");
  if (raw && data?.raw_text) {
    raw.innerHTML = `<div class="card" style="margin-top:14px"><details><summary>Scanned text</summary><div class="raw">${esc(data.raw_text)}</div></details></div>`;
  }
}

function detailItems(receiptId) {
  const items = state.items.filter((i) => i.receipt_id === receiptId);
  if (!items.length) return "";
  const r = state.receipts.find((x) => x.id === receiptId);
  const category = r ? categoryOf(r) : "grocery";
  return `<div class="section-title">Items (${items.length})</div><div class="card">${items.map((i) => {
    const f = typeInfo(category, i.item_type);
    return `<div class="row" style="padding:5px 0"><span><i class="swatch" style="background:${f.color}"></i>${esc(i.description)}
      <span class="muted small">· ${f.title}</span></span><span class="num">${money(i.total_price)}</span></div>`;
  }).join("")}</div>`;
}


// ─────────────────────────────────────────────────────────────
// Reading a receipt photo
// ─────────────────────────────────────────────────────────────

async function prepareImage(file, sizes = { width: 1600, height: 6000 }) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  await img.decode();
  const scale = Math.min(1, sizes.width / img.naturalWidth, sizes.height / img.naturalHeight);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  URL.revokeObjectURL(url);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.72));
  const t = document.createElement("canvas");
  const ts = Math.min(1, 360 / canvas.width);
  t.width = Math.round(canvas.width * ts);
  t.height = Math.round(Math.min(canvas.height * ts, t.width * 1.6));
  t.getContext("2d").drawImage(canvas, 0, 0, canvas.width, Math.round(t.height / ts), 0, 0, t.width, t.height);
  const thumbBlob = await new Promise((resolve) => t.toBlob(resolve, "image/jpeg", 0.6));
  return { blob, thumbBlob, previewURL: URL.createObjectURL(blob) };
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function readWithAzure(blob) {
  const { data } = await sb.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Please sign in again.");
  const response = await fetch(`${CONFIG.supabaseUrl.replace(/\/+$/, "")}/functions/v1/${CONFIG.readerFunction}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: CONFIG.supabaseKey, Authorization: `Bearer ${token}` },
    body: JSON.stringify({ imageBase64: await blobToBase64(blob) }),
  });
  let body = null;
  try { body = await response.json(); } catch { /* not JSON */ }
  if (!response.ok) throw new Error(body?.error || `the reader isn't set up yet (${response.status})`);
  return body;
}

let tesseractLoading = null;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  tesseractLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
    s.onload = () => resolve(window.Tesseract);
    s.onerror = () => { tesseractLoading = null; reject(new Error("Couldn't load the on-phone reader.")); };
    document.head.appendChild(s);
  });
  return tesseractLoading;
}

async function readOnPhone(blob) {
  const Tesseract = await loadTesseract();
  const { data } = await Tesseract.recognize(blob, "eng");
  return (data?.text || "").split("\n");
}

function tidyName(name) {
  const first = String(name || "").split("\n")[0].trim();
  if (!first) return "";
  return first === first.toUpperCase() ? first.toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase()) : first;
}

function validDay(text) {
  if (!text) return null;
  const d = fromDay(text);
  return d >= new Date(2000, 0, 1) && d <= new Date(Date.now() + 86400000) ? toDay(d) : null;
}

function newDraft(extra = {}) {
  return {
    existing: null, merchant: "", date: toDay(new Date()), category: "grocery", total: 0, tax: 0, notes: "",
    rawText: "", note: "", items: [], currency: "USD", rate: 1, ...extra,
  };
}

/** Fills a draft from Azure's reading. Returns false if Azure found nothing useful (no total, items or store). */
function applyAzure(d, a) {
  if (!(a?.total > 0) && !(a?.items?.length) && !a?.merchant) return false;
  const text = a.text || "";
  const parsed = parseReceipt(text.split("\n"));
  const known = knownMerchant(text);
  d.merchant = known?.name || tidyName(a.merchant) || parsed.merchant || d.merchant || "";
  d.date = validDay(a.date) || (parsed.date ? toDay(parsed.date) : d.date);
  d.total = a.total > 0 ? a.total : 0;
  d.tax = a.tax ?? parsed.tax ?? 0;
  d.category = a.receiptType === "receipt.gas" ? "gas" : a.tip > 0 ? "restaurant" : guessCategory(text);
  d.rawText = text;
  d.currency = isSupported(a.currency) ? a.currency.toUpperCase() : detectCurrency(text);
  d.items = (a.items || []).filter((i) => i.description).map((i) => ({
    description: tidyName(i.description), quantity: i.quantity ?? null,
    total_price: Number(i.totalPrice ?? (i.price != null ? i.price * (i.quantity || 1) : 0)) || 0,
    item_type: classifyItem(i.description, d.category),
  }));
  applyDelivery(d, `${text}\n${a.merchant || ""}`, a.merchant);
  applyAmazon(d, text);
  applyWegmans(d, text);
  return true;
}

/** Fills a draft from plain receipt text (phone reading, or an email's text). */
function applyText(d, lines) {
  const p = parseReceipt(lines);
  d.merchant = p.merchant || d.merchant || "";
  d.date = p.date ? toDay(p.date) : d.date;
  d.total = p.total || 0;
  d.tax = p.tax || 0;
  d.category = p.category;
  d.rawText = lines.join("\n").trim();
  d.currency = detectCurrency(d.rawText);
  d.items = parseItems(lines).map((i) => ({ ...i, description: tidyName(i.description), item_type: classifyItem(i.description, p.category) }));
  applyDelivery(d, d.rawText, p.merchant);
  applyAmazon(d, d.rawText);
  applyWegmans(d, d.rawText);
}

/**
 * Wegmans receipts: the total is "BALANCE" (the "TOTAL" at the bottom is the savings), Shoppers Club
 * discounts come off the item above them, coupons are their own lines, and short names are spelled out.
 */
function applyWegmans(d, text) {
  if (!/wegmans/i.test(text || "")) return;
  const w = parseWegmans(text);
  d.merchant = "Wegmans";
  d.category = "grocery";
  if (w.total != null && w.total > 0) d.total = w.total;
  if (w.tax != null) d.tax = w.tax;
  if (w.date && !isNaN(w.date)) d.date = toDay(w.date);
  if (w.checks) {
    d.items = w.items.map((i) => ({
      description: i.description, quantity: i.quantity, total_price: i.total_price,
      item_type: classifyItem(i.coupon ? i.description.replace(/^Coupon:\s*/, "") : i.description, "grocery"),
    }));
    d.note = "Read as a Wegmans receipt. Every line adds up to the balance.";
  } else {
    // Couldn't line every price up: keep the reader's items, minus summary lines, with full names.
    d.items = (d.items || [])
      .filter((i) => !/savings|^total$|balance|^tax$|change|credit card/i.test(i.description || ""))
      .map((i) => ({ ...i, description: expandGroceryName(i.description), item_type: classifyItem(expandGroceryName(i.description), "grocery") }));
    d.note = "Read as a Wegmans receipt. The total is right; give the items a quick check.";
  }
  const club = w.items.reduce((s, i) => s + (i.discount || 0), 0);
  const coupons = -w.items.filter((i) => i.coupon).reduce((s, i) => s + i.total_price, 0);
  if ((club > 0 || coupons > 0) && !d.notes) {
    d.notes = `Saved ${money(club + coupons)}` + [club > 0 ? `Shoppers Club ${money(club)}` : "", coupons > 0 ? `coupons ${money(coupons)}` : ""]
      .filter(Boolean).map((t, i) => (i ? ", " : " (") + t).join("") + ")";
  }
}

/**
 * Amazon orders (app screenshots, invoices, order emails): Amazon is the store, the order's own
 * date and Grand Total are used, every item is kept with its seller, and the category comes from
 * what was bought. The order number goes in the notes, so the same order isn't saved twice.
 */
function applyAmazon(d, text) {
  if (!isAmazon(text)) return false;
  const a = parseAmazon(text);
  d.merchant = a.wholeFoods ? "Whole Foods Market" : "Amazon";
  if (a.date) d.date = toDay(a.date);
  if (a.total != null && a.total > 0) d.total = a.total;
  if (a.tax != null) d.tax = a.tax;
  const items = a.items.length ? a.items : (d.items || []).map((i) => ({ ...i, seller: "" }));
  d.category = amazonCategory(items, text);
  d.items = items.map((i) => ({
    description: tidyName(i.description), quantity: i.quantity ?? null, total_price: i.total_price, seller: i.seller || "",
    item_type: classifyItem(i.description, d.category),
  }));
  d.keepItems = true;
  const sellers = [...new Set(items.map((i) => i.seller).filter((x) => x && !/^amazon/i.test(x)))];
  const parts = [a.orderNumber ? `Amazon order ${a.orderNumber}` : "Amazon order", sellers.length ? `sold by ${sellers.join(", ")}` : ""].filter(Boolean);
  if (!d.notes || /^Amazon order/.test(d.notes)) d.notes = parts.join(", ");
  d.amazonOrder = a.orderNumber;
  const dup = a.orderNumber && state.receipts.find((r) => r.id !== d.existing?.id && String(r.notes || "").includes(a.orderNumber));
  d.dupWarning = dup ? `This Amazon order is already saved (${fmtShort(fromDay(dup.date))}, ${money(dup.total)}). Saving it again would count it twice.` : "";
  d.note = `Read as an Amazon order${a.orderNumber ? ` (#${a.orderNumber})` : ""}. Give it a quick check.`;
  return true;
}

/** Uber Eats and DoorDash: the app is the store (so their totals add up), and the restaurant goes in the notes. */
function applyDelivery(d, text, merchantGuess) {
  const { service, place } = deliveryOrder(text);
  if (!service) return;
  const guess = tidyName(merchantGuess || "");
  const where = place || (guess && !/uber|doordash/i.test(guess) ? guess : "");
  d.merchant = service;
  d.category = "delivery";
  d.items = [];
  if (where && !d.notes) d.notes = `Order from ${where}`;
}

async function addRate(d) {
  if (d.currency === "USD") return;
  showBusy("Looking up the exchange rate…");
  try {
    const { rate, day } = await rateToUSD(d.currency, d.date);
    d.rate = rate;
    d.rateNote = `Exchange rate for ${fmtLong(fromDay(day))}, from official central-bank rates (Frankfurter). You can change it.`;
  } catch {
    d.rate = null;
  }
}

/** Reads an image or PDF: Azure first, then the phone's own reader for images. */
async function readFile(d, blob, isImage) {
  if (prefs.useAzure) {
    try {
      if (applyAzure(d, await readWithAzure(blob))) {
        d.note = d.note || d.total > 0 ? (d.note || "Read by Azure's receipt reader. Give it a quick check.")
          : "No total in this picture. If the receipt continues, add the rest with Take another or From Photos above.";
        return true;
      }
      d.note = "Azure couldn't find a total, so this was read on your phone instead.";
    } catch (error) {
      d.note = `Smart reading wasn't available (${error.message}), so this was read on your phone instead.`;
    }
  }
  if (!isImage) return false;
  showBusy("Reading on your phone…");
  try {
    applyText(d, await readOnPhone(blob));
    d.note ||= "Read on your phone. Give the total a quick check.";
    return true;
  } catch (error) {
    d.note = `Couldn't read this photo (${error.message}). Please type the details in.`;
    return false;
  }
}

async function handlePhoto(file, extra = {}, sizes) {
  if (!file) return;
  closeSheet();
  showBusy("Reading receipt…");
  try {
    const { blob, thumbBlob, previewURL } = await prepareImage(file, sizes);
    const d = newDraft({ blob, thumbBlob, previewURL, ...extra });
    await readFile(d, blob, true);
    await addRate(d);
    hideBusy();
    openEditor(d);
  } catch (error) {
    hideBusy();
    toast(`Couldn't open that photo: ${error.message}`);
  }
}

// ── Files: a PDF invoice or receipt (for example an Amazon invoice saved from Safari)

async function handleFile(file) {
  if (!file) return;
  if (/^image\//.test(file.type)) { handlePhoto(file); return; }
  if (!/pdf/i.test(file.type) && !/\.pdf$/i.test(file.name)) { toast("Choose a PDF or a photo."); return; }
  if (file.size > 4 * 1024 * 1024) { toast("That PDF is over 4 MB, which is too big for Azure's free reader."); return; }
  closeSheet();
  showBusy("Reading PDF…");
  try {
    const d = newDraft({ blob: file, blobExt: "pdf", fileNote: `${file.name} · the PDF is saved with the receipt` });
    if (!(await readFile(d, file, false))) d.note ||= "Couldn't read this PDF. Please type the details in.";
    await addRate(d);
    hideBusy();
    openEditor(d);
  } catch (error) {
    hideBusy();
    toast(`Couldn't open that file: ${error.message}`);
  }
}

// ── Several pictures of one receipt: each line is counted once
//
// A long paper receipt often takes two or three photos, and the photos overlap. Each picture is read on
// its own, then the lists of lines are joined. Where the end of one picture's list matches the start of
// the next one (same price, nearly the same name), those lines are the overlap and are kept only once.
// Lines that really were bought twice, elsewhere on the receipt, are left alone.

let partTarget = null;

function normItem(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }

/** How alike two item names are, from 0 to 1 (allowing for small misreadings between pictures). */
function similarity(a, b) {
  a = normItem(a); b = normItem(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length);
}

function sameLine(x, y) {
  const px = Number(x.total_price) || 0, py = Number(y.total_price) || 0;
  const s = similarity(x.description, y.description);
  if (px && py) return Math.abs(px - py) < 0.005 && s >= 0.7;
  return s >= 0.9;
}

/** How many lines at the start of `next` repeat the lines at the end of `prev`. */
function overlapCount(prev, next) {
  for (let k = Math.min(prev.length, next.length); k > 0; k--) {
    let ok = true;
    for (let i = 0; i < k && ok; i++) ok = sameLine(prev[prev.length - k + i], next[i]);
    if (ok) return k;
  }
  return 0;
}

/** Joins the readings of several pictures of the same receipt into one draft. */
function mergeParts(parts, extra = {}) {
  const d = newDraft(extra);
  const top = parts.find((p) => p.merchant) || parts[0];
  Object.assign(d, { merchant: top.merchant, date: top.date, category: top.category, currency: top.currency, rate: top.rate });
  const bottom = [...parts].reverse().find((p) => p.total > 0);          // the total is at the bottom of the receipt
  if (bottom) { d.total = bottom.total; d.tax = bottom.tax; }
  d.notes = parts.map((p) => p.notes).find(Boolean) || "";
  d.keepItems = parts.some((p) => p.keepItems);
  d.rawText = parts.map((p) => p.rawText).filter(Boolean).join("\n\n");
  let items = [];
  const repeated = [];
  parts.forEach((p, i) => {
    let next = (p.items || []).filter((x) => !x.removed);
    if (i > 0) {
      // A line cut in half at the edge of the earlier picture (name but no price) is replaced by its whole copy.
      const last = items[items.length - 1];
      if (last && !(Number(last.total_price) > 0) && next.slice(0, 2).some((x) => similarity(x.description, last.description) >= 0.6)) {
        repeated.push(items.pop());
      }
      const k = overlapCount(items, next);
      repeated.push(...next.slice(0, k));
      next = next.slice(k);
    }
    items = items.concat(next);
  });
  d.items = items.map((x) => ({ ...x, item_type: d.keepItems && x.item_type ? x.item_type : classifyItem(x.description, d.category) }));
  d.parts = parts;
  const names = repeated.map((x) => String(x.description || "").replace(/[.]+$/, "")).filter(Boolean);
  d.mergeNote = `Read ${parts.length} pictures of this receipt. ` + (names.length
    ? `${names.length} line${names.length === 1 ? " was" : "s were"} in two pictures and ${names.length === 1 ? "is" : "are"} counted once: ${names.slice(0, 4).join(", ")}${names.length > 4 ? "…" : ""}.`
    : "No line appeared in more than one picture.");
  d.note = parts.map((p) => p.note).find((n) => /Azure/.test(n || "")) || parts[0].note || "";
  return d;
}

/** Reads new pictures, adds them to the ones already read, and opens the joined receipt. */
async function readPartsAndMerge(parts, files, extra = {}, allFiles = files) {
  closeSheet();
  try {
    const read = [...parts];
    for (let i = 0; i < files.length; i++) {
      showBusy(`Reading picture ${read.length + 1} of ${parts.length + files.length}…`);
      const { blob } = await prepareImage(files[i]);
      const p = newDraft();
      await readFile(p, blob, true);
      read.push(p);
      if (i + 1 < files.length) await new Promise((r) => setTimeout(r, 1100));   // Azure's free tier allows about one reading a second
    }
    showBusy("Putting the pictures together…");
    // Photos from a camera never line up pixel for pixel, so they're simply stacked; their lines were matched above.
    const joined = await stitchScreenshots(allFiles, { matchOverlaps: false });
    const prepared = await prepareImage(joined.blob, { width: 1100, height: 9800 });
    const d = mergeParts(read, { ...extra, blob: prepared.blob, thumbBlob: prepared.thumbBlob, previewURL: prepared.previewURL, partFiles: allFiles });
    await addRate(d);
    hideBusy();
    openEditor(d);
  } catch (error) {
    hideBusy();
    toast(`Couldn't read those pictures: ${error.message}`);
  }
}

/** "Take another" / "From Photos" in the receipt editor: more pictures of the same receipt. */
async function addParts(files) {
  const base = partTarget;
  partTarget = null;
  if (!base || !files.length) return;
  const parts = base.parts || [base];
  const before = base.partFiles || [base.blob];
  await readPartsAndMerge(parts, files, { shotNote: base.shotNote }, [...before, ...files]);
}

/** A different receipt already saved with the same store, date and total (for example a photo and an emailed copy). */
function sameReceiptWarning(d) {
  if (!(Number(d.total) > 0) || !d.merchant) return "";
  const twin = state.receipts.find((r) => r.date === d.date && Math.abs(Number(r.total) - Number(d.total)) < 0.01 &&
    similarity(storeName(r), d.merchant) >= 0.6);
  return twin ? `A ${twin.merchant} receipt for ${money(twin.total)} on this date is already saved${twin.added_by ? ` by ${twin.added_by}` : ""}. If it's the same receipt, don't save it again.` : "";
}

// ── Screenshots: one long receipt in several screenshots, or several receipts at once

let shotFiles = [];
let shotQueue = [];
let shotTotal = 0;

function handleScreenshots(fileList) {
  const files = [...(fileList || [])].filter((f) => /^image\//.test(f.type) || /\.(png|jpe?g|heic|webp)$/i.test(f.name));
  if (!files.length) return;
  if (files.length === 1) { handlePhoto(files[0]); return; }
  // Screenshots are numbered by the time they were taken, so this puts them top to bottom.
  shotFiles = files.sort((a, b) => a.lastModified - b.lastModified || a.name.localeCompare(b.name, undefined, { numeric: true }));
  openSheet(`<div class="menu-card"><div class="group">
      <div class="menu-title">${files.length} screenshots. Are they…</div>
      <button data-action="shots-combine">${icon("receipt")} <span class="menu-text"><span>One long receipt</span><span class="small muted">Joined into one picture, top to bottom</span></span></button>
      <button data-action="shots-separate">${icon("list")} <span class="menu-text"><span>${files.length} separate receipts</span><span class="small muted">You check and save them one at a time</span></span></button>
    </div><button class="cancel" data-action="close">Cancel</button></div>`, "menu");
}

async function combineScreenshots() {
  const files = shotFiles;
  shotFiles = [];
  closeSheet();
  showBusy(`Joining ${files.length} screenshots…`);
  try {
    const joined = await stitchScreenshots(files);
    if (joined.overlaps === files.length - 1) {
      // Every overlap was found in the pictures themselves, so one reading of the joined picture is exact.
      hideBusy();
      await handlePhoto(joined.blob, {
        shotNote: `Joined ${files.length} screenshots (${joined.overlaps} overlap${joined.overlaps === 1 ? "" : "s"} removed).`,
      }, { width: 1100, height: 9800 });
    } else {
      // Otherwise read each picture and drop the lines that show up in two of them.
      await readPartsAndMerge([], files, { shotNote: `Joined ${files.length} screenshots.` });
    }
  } catch (error) {
    hideBusy();
    toast(`Couldn't join the screenshots: ${error.message}`);
  }
}

function startShotQueue() {
  shotQueue = shotFiles;
  shotTotal = shotQueue.length;
  shotFiles = [];
  nextShot();
}

/** Opens the next screenshot in a "separate receipts" batch. Called after each save or cancel. */
function nextShot() {
  const file = shotQueue.shift();
  if (!file) { shotTotal = 0; return; }
  handlePhoto(file, { shotNote: `Receipt ${shotTotal - shotQueue.length} of ${shotTotal}${shotQueue.length ? `. The next one opens after you save or cancel.` : "."}`, queued: true });
}

async function loadImage(file) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  await img.decode();
  URL.revokeObjectURL(url);
  return img;
}

const SIG_W = 64;     // a narrow strip is enough to compare rows of pixels
const SIG_Y = 0.5;    // and every other row

/** Gray values of each row of a picture, shrunk to SIG_W wide. */
function rowSignatures(img) {
  const h = Math.round(img.naturalHeight * SIG_Y);
  const c = document.createElement("canvas");
  c.width = SIG_W; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, SIG_W, h);
  const px = ctx.getImageData(0, 0, SIG_W, h).data;
  const gray = new Uint8Array(SIG_W * h);
  for (let i = 0; i < gray.length; i++) gray[i] = (px[i * 4] * 3 + px[i * 4 + 1] * 6 + px[i * 4 + 2]) / 10;
  return { gray, h };
}

function bandDiff(a, pa, b, pb, rows) {
  let sum = 0;
  const n = rows * SIG_W;
  const oa = pa * SIG_W, ob = pb * SIG_W;
  for (let i = 0; i < n; i++) { sum += Math.abs(a[oa + i] - b[ob + i]); if (sum > n * 12) return Infinity; }
  return sum / n;
}

function bandDetail(g, p, rows) {
  let mean = 0;
  const n = rows * SIG_W, o = p * SIG_W;
  for (let i = 0; i < n; i++) mean += g[o + i];
  mean /= n;
  let v = 0;
  for (let i = 0; i < n; i++) v += (g[o + i] - mean) ** 2;
  return v / n;
}

/**
 * Where the next screenshot carries on from this one. A part of the next screenshot below its
 * header is looked for in this one; if found, this one is cut there and the next starts there,
 * so overlapping lines appear once. Returns rows in full-size pixels, or null if they don't overlap.
 */
function findOverlap(A, B) {
  const band = Math.max(16, Math.round(B.h * 0.03));
  for (let t = Math.round(B.h * 0.08), tries = 0; t < B.h * 0.6 && tries < 8; t += Math.round(B.h * 0.05)) {
    if (bandDetail(B.gray, t, band) < 120) continue;            // skip blank stretches
    tries++;
    let best = -1, bestErr = Infinity;
    for (let p = Math.round(A.h * 0.15); p <= A.h - band; p++) {
      const err = bandDiff(A.gray, p, B.gray, t, band);
      if (err < bestErr) { bestErr = err; best = p; }
    }
    if (best > t && bestErr < 4) return { cutA: Math.round(best / SIG_Y), startB: Math.round(t / SIG_Y) };
  }
  return null;
}

async function stitchScreenshots(files, { matchOverlaps = true } = {}) {
  const imgs = [];
  for (const f of files) imgs.push(await loadImage(f));
  const sigs = imgs.map(rowSignatures);
  // Each picture's kept stretch [from, to) in its own pixels.
  const spans = imgs.map((img) => ({ from: 0, to: img.naturalHeight }));
  let overlaps = 0;
  for (let i = 0; i + 1 < imgs.length; i++) {
    const o = matchOverlaps ? findOverlap(sigs[i], sigs[i + 1]) : null;
    if (o && o.cutA > spans[i].from) { spans[i].to = o.cutA; spans[i + 1].from = o.startB; overlaps++; }
  }
  const width = Math.min(1100, ...imgs.map((im) => im.naturalWidth));
  let total = spans.reduce((h, s, i) => h + (s.to - s.from) * width / imgs[i].naturalWidth, 0);
  const shrink = Math.min(1, 9800 / total);       // Azure reads pictures up to 10,000 pixels tall
  const W = Math.round(width * shrink);
  total = Math.round(total * shrink);
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = total;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, total);
  let y = 0;
  imgs.forEach((img, i) => {
    const k = W / img.naturalWidth;
    const h = (spans[i].to - spans[i].from) * k;
    ctx.drawImage(img, 0, spans[i].from, img.naturalWidth, spans[i].to - spans[i].from, 0, Math.round(y), W, Math.round(h));
    y += h;
  });
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
  return { blob, overlaps, height: total };
}

// ── Inbox: receipts that arrived by email or text

const SOURCE_LABEL = { email: "Email", sms: "Text message", share: "Shared" };
const SOURCE_ICON = { email: "mail", sms: "message", share: "share" };

/** Escapes text and makes https links in it tappable. */
function linkify(text) {
  return esc(text).replace(/https:\/\/[^\s<>"]+/g, (u) => `<a class="note-link" href="${u}" target="_blank" rel="noopener">${u}</a>`);
}

function senderName(sender) {
  const s = String(sender || "").trim();
  if (!s) return "";
  const quoted = s.match(/^"?([^"<]+?)"?\s*</);
  if (quoted && !/@/.test(quoted[1])) return quoted[1].trim();
  const domain = (s.match(/@([\w.-]+)/) || [])[1];
  if (domain) {
    const parts = domain.split(".");
    const name = parts.length > 1 ? parts[parts.length - 2] : parts[0];
    return name.charAt(0).toUpperCase() + name.slice(1);
  }
  return /^\+?[\d\s()-]+$/.test(s) ? "" : s;
}

const inboxGuesses = new Map();
function inboxGuess(item) {
  if (inboxGuesses.has(item.id)) return inboxGuesses.get(item.id);
  const text = item.body_text || "";
  const lines = text.split("\n");
  const p = parseReceipt(lines);
  const known = knownMerchant(`${text}\n${item.sender || ""}\n${item.subject || ""}`);
  const hints = messageHints(text.split("\n\n")[0]);
  const guess = {
    store: known?.name || hints.merchant || senderName(item.sender) || p.merchant || item.subject || "Receipt",
    total: p.total,
    currency: detectCurrency(text),
  };
  inboxGuesses.set(item.id, guess);
  return guess;
}

async function reviewInbox(id) {
  const item = state.inbox.find((x) => x.id === id);
  if (!item) return;
  const bucket = sb.storage.from(CONFIG.imageBucket);
  showBusy("Reading receipt…");
  const guess = inboxGuess(item);
  const d = newDraft({
    inboxId: item.id, inboxItem: item, merchant: guess.store,
    date: toDay(new Date(item.received_at || Date.now())),
  });
  try {
    let done = false;
    const file = (item.files || []).find((f) => /pdf|image\//i.test(f.type));
    if (file) {
      const { data: blob, error } = await bucket.download(file.path);
      if (error) throw error;
      const isImage = /image\//i.test(file.type) && !/heic/i.test(file.type);
      if (isImage) {
        const prepared = await prepareImage(blob);
        Object.assign(d, { blob: prepared.blob, thumbBlob: prepared.thumbBlob, previewURL: prepared.previewURL });
        done = await readFile(d, prepared.blob, true);
      } else {
        d.sourcePath = file.path;
        d.sourceExt = /pdf/i.test(file.type) ? "pdf" : (file.path.split(".").pop() || "jpg");
        done = await readFile(d, blob, false);
      }
    }
    if (!done && item.body_text) {
      applyText(d, item.body_text.split("\n"));
      if (!knownMerchant(item.body_text) && guess.store && !d.keepItems) d.merchant = guess.store;
      const hints = messageHints(item.body_text.split("\n\n")[0]);
      if (hints.delivery) { d.category = "delivery"; d.merchant = hints.delivery; d.items = []; }
      else if (hints.restaurant) { d.category = "restaurant"; d.items = []; }
      d.note = d.total > 0
        ? "Read from the message text. Give the total a quick check."
        : "This message only has a link. Tap Open the receipt above, then type the total (with tip) here.";
    }
    d.link = (item.links || [])[0] || "";
    if (d.link && !d.notes) d.notes = `Receipt link: ${d.link}`;
    if (!d.sourcePath && !d.blob && item.html_path) {
      d.sourcePath = item.html_path;
      d.sourceExt = "html";
    }
    d.inboxNote = `${SOURCE_LABEL[item.source] || "Message"}${item.subject ? `: ${item.subject}` : item.sender ? ` from ${item.sender}` : ""}`;
    await addRate(d);
    hideBusy();
    openEditor(d);
  } catch (error) {
    hideBusy();
    toast(`Couldn't open that receipt: ${error.message}`);
  }
}

async function dismissInbox(id) {
  const item = state.inbox.find((x) => x.id === id);
  if (!item) return;
  state.inbox = state.inbox.filter((x) => x.id !== id);
  closeSheet();
  render();
  const { error } = await sb.from("inbox").update({ status: "dismissed" }).eq("id", id);
  if (error) { toast(`Couldn't remove it: ${error.message}`); refreshAll(); return; }
  const paths = [...(item.files || []).map((f) => f.path), item.html_path].filter(Boolean);
  if (paths.length) sb.storage.from(CONFIG.imageBucket).remove(paths);
  toast("Removed from Inbox");
}

function renderInbox() {
  if (!state.inbox.length) {
    return `<div class="card empty">${icon("mail")}<h3>Your Inbox is empty</h3>
      <p class="muted small">Receipts that stores email to you land here, ready to review and save.
      ${state.mail?.account ? `<br><br>Watching <b>${esc(state.mail.account)}</b>.` : ""}</p>
      <p class="small muted">${state.mail?.account ? "New receipt emails appear here within 10 minutes." : "Connect Outlook in <b>Settings → Receipts by email</b>."}</p></div>`;
  }
  return `<p class="small muted" style="margin:0 4px 10px">${state.inbox.length} waiting. Tap one to check it and save it as a receipt.</p>
    <div class="list">${state.inbox.map((item) => {
      const g = inboxGuess(item);
      const when = new Date(item.received_at);
      const files = (item.files || []).length;
      return `<div class="item inbox-row"><button class="inbox-open" data-action="review-inbox" data-id="${esc(item.id)}">
        <span class="badge" style="background:var(--accent)">${icon(SOURCE_ICON[item.source] || "mail")}</span>
        <span class="grow"><div class="title">${esc(g.store)}</div>
        <div class="small muted">${SOURCE_LABEL[item.source] || "Message"} · ${fmtShort(when)}${files ? ` · ${files} ${files === 1 ? "file" : "files"}` : ""}</div>
        ${item.subject ? `<div class="small muted ellipsis">${esc(item.subject)}</div>` : ""}</span>
        ${g.total ? `<span class="amt">${formatIn(g.total, g.currency)}</span>` : ""}</button>
        <button class="item-x" data-action="dismiss-inbox" data-id="${esc(item.id)}" aria-label="Remove from Inbox">${icon("x")}</button></div>`;
    }).join("")}</div>`;
}

async function saveDraft() {
  const errorEl = $("#f-error");
  const fail = (message, field) => { errorEl.textContent = message; errorEl.hidden = false; field?.focus(); };
  const amount = parseAmount($("#f-total").value);
  if (!amount || amount <= 0) return fail("Enter the total first.", $("#f-total"));
  const currency = $("#f-cur")?.value || "USD";
  const rate = currency === "USD" ? 1 : Number($("#f-rate")?.value);
  if (!(rate > 0)) return fail("Enter the exchange rate (how many US dollars 1 unit is worth).", $("#f-rate"));
  const usd = (v) => Math.round((Number(v) || 0) * rate * 100) / 100;
  const taxAmount = parseAmount($("#f-tax").value) || 0;

  const d = draft;
  const id = d.existing?.id || crypto.randomUUID();
  const row = {
    merchant: $("#f-merchant").value.trim() || null,
    date: $("#f-date").value || toDay(new Date()),
    total: usd(amount),
    tax: usd(taxAmount),
    category: $("#f-cat .on")?.dataset.cat || "other",
    notes: $("#f-notes").value.trim() || null,
    currency,
    exchange_rate: rate,
    original_total: currency === "USD" ? null : amount,
    original_tax: currency === "USD" ? null : taxAmount,
  };
  const bucket = sb.storage.from(CONFIG.imageBucket);
  showBusy("Saving…");
  try {
    const keptItems = ITEMIZED.has(row.category) || d.keepItems
      ? (d.items || []).filter((i) => !i.removed).map((i) => {
          const original = Number(i.total_price) || 0;
          return {
            receipt_id: id, description: i.description, quantity: i.quantity ?? null,
            original_price: currency === "USD" ? null : original, total_price: usd(original),
            item_type: i.item_type || classifyItem(i.description, row.category),
          };
        })
      : [];

    if (d.existing) {
      // Keep the photo's file name in step with the store, date and amount.
      let image_path = d.existing.image_path || null;
      if (image_path) {
        const wanted = photoPathFor(id, { ...d.existing, ...row }, fileExt(image_path));
        if (wanted !== image_path) {
          const moved = await bucket.move(image_path, wanted);
          if (!moved.error) image_path = wanted;
        }
      }
      row.image_path = image_path;
      const { error } = await sb.from("receipts").update(row).eq("id", id);
      if (error) throw error;
      upsertLocal({ ...d.existing, ...row });
      if (d.itemsLoaded) {
        const del = await sb.from("receipt_items").delete().eq("receipt_id", id);
        if (del.error) throw del.error;
        state.items = state.items.filter((i) => i.receipt_id !== id);
        await insertItems(keptItems);
      }
    } else {
      myNewIds.add(id);
      let image_path = null;
      if (d.sourcePath) {
        image_path = photoPathFor(id, row, d.sourceExt || "pdf");
        const copied = await bucket.copy(d.sourcePath, image_path);
        if (copied.error) image_path = null;
      } else if (d.blob) {
        image_path = photoPathFor(id, row, d.blobExt || "jpg");
        const up = await bucket.upload(image_path, d.blob, { contentType: d.blobExt === "pdf" ? "application/pdf" : "image/jpeg", upsert: true });
        if (up.error) throw up.error;
        if (d.thumbBlob) await bucket.upload(`${id}/thumbnail.jpg`, d.thumbBlob, { contentType: "image/jpeg", upsert: true });
      }
      const full = { id, ...row, image_path, raw_text: d.rawText || null, added_by: whoAmI() || null };
      const { error } = await sb.from("receipts").insert(full);
      if (error) throw error;
      upsertLocal({ ...full, created_at: new Date().toISOString() });
      await insertItems(keptItems);
      if (d.inboxId) {
        await sb.from("inbox").update({ status: "saved", receipt_id: id }).eq("id", d.inboxId);
        state.inbox = state.inbox.filter((x) => x.id !== d.inboxId);
      }
    }
    hideBusy();
    closeSheet();
    toast(d.existing ? "Receipt updated" : `Saved ${row.merchant || "receipt"} · ${money(row.total)}`);
    render();
    if (d.queued && shotQueue.length) setTimeout(nextShot, 700);
  } catch (error) {
    hideBusy();
    fail(`Couldn't save: ${error.message}`);
  }
}

async function insertItems(rows) {
  if (!rows.length) return;
  const { data, error } = await sb.from("receipt_items").insert(rows).select(ITEM_COLUMNS);
  if (error) throw error;
  for (const row of data || []) {
    if (!state.items.some((i) => i.id === row.id)) state.items.push(row);
  }
  saveCache();
}

async function deleteReceipt(id) {
  const r = state.receipts.find((x) => x.id === id);
  if (!r || !confirm(`Delete ${storeName(r)} (${money(r.total)}) for both of you?`)) return;
  closeSheet();
  state.receipts = state.receipts.filter((x) => x.id !== id);
  state.items = state.items.filter((i) => i.receipt_id !== id);
  saveCache();
  render();
  const { error } = await sb.from("receipts").delete().eq("id", id);
  if (error) { toast(`Couldn't delete: ${error.message}`); refreshAll(); return; }
  if (r.image_path) sb.storage.from(CONFIG.imageBucket).remove([r.image_path, thumbPath(r)].filter(Boolean));
}

async function saveBudget(category, text) {
  const value = parseAmount(text) || 0;
  if ((Number(state.budgets[category]) || 0) === value) return;
  state.budgets[category] = value;
  saveCache();
  const { error } = await sb.from("budgets").upsert({ category, monthly_limit: value }, { onConflict: "category" });
  if (error) toast(`Couldn't save budget: ${error.message}`);
}

async function shareCSV(name, rows) {
  const file = new File([rows.join("\n")], name, { type: "text/csv" });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); } catch { /* cancelled */ }
    return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file);
  a.download = name;
  a.click();
}

async function exportItemsCSV() {
  const quote = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;
  const byId = new Map(state.receipts.map((r) => [r.id, r]));
  const rows = ["Date,Store,Category,Item,Type,Quantity,Price,Added By"];
  const list = state.items.filter((i) => byId.has(i.receipt_id))
    .sort((a, b) => (byId.get(a.receipt_id).date < byId.get(b.receipt_id).date ? -1 : 1));
  for (const i of list) {
    const r = byId.get(i.receipt_id);
    rows.push([r.date, quote(storeName(r)), CATEGORIES[categoryOf(r)].title, quote(i.description),
      typeInfo(categoryOf(r), i.item_type).title, i.quantity ?? "", Number(i.total_price || 0).toFixed(2), quote(r.added_by)].join(","));
  }
  await shareCSV(`Receipt items ${toDay(new Date())}.csv`, rows);
}

async function exportCSV() {
  const quote = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;
  const rows = ["Date,Store,Category,Total (USD),Tax (USD),Currency,Total on receipt,Exchange rate,Added By,Notes,Photo"];
  for (const r of [...state.receipts].sort((a, b) => (a.date < b.date ? -1 : 1))) {
    const cur = r.currency || "USD";
    rows.push([r.date, quote(storeName(r)), CATEGORIES[categoryOf(r)].title, Number(r.total).toFixed(2),
      Number(r.tax || 0).toFixed(2), cur, Number(cur === "USD" ? r.total : (r.original_total ?? r.total)).toFixed(2),
      Number(r.exchange_rate || 1).toFixed(4), quote(r.added_by), quote(r.notes), quote(r.image_path ? receiptFileName(r) : "")].join(","));
  }
  const name = `Receipts ${toDay(new Date())}.csv`;
  const file = new File([rows.join("\n")], name, { type: "text/csv" });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch { return; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file);
  a.download = name;
  a.click();
}

// ─────────────────────────────────────────────────────────────
// Taps and typing
// ─────────────────────────────────────────────────────────────

document.addEventListener("click", (event) => {
  const tab = event.target.closest("[data-tab]");
  if (tab) { state.tab = tab.dataset.tab; window.scrollTo(0, 0); render(); return; }

  const cat = event.target.closest("#f-cat [data-cat]");
  if (cat) {
    document.querySelectorAll("#f-cat button").forEach((b) => b.classList.toggle("on", b === cat));
    if (draft) {
      draft.category = cat.dataset.cat;
      const types = typesFor(draft.category);
      if (types) {
        for (const it of draft.items || []) {
          if (!types[it.item_type] || it.item_type === "other") it.item_type = classifyItem(it.description, draft.category);
        }
      }
      refreshItemsEditor();
    }
    return;
  }

  const el = event.target.closest("[data-action]");
  if (!el) {
    if (event.target === sheet && sheet.classList.contains("menu")) closeSheet();
    return;
  }
  const { action, id } = el.dataset;
  switch (action) {
    case "add": openAddMenu(); break;
    case "scan": partTarget = null; $("#pick-camera").value = ""; $("#pick-camera").click(); break;
    case "library": partTarget = null; $("#pick-library").value = ""; $("#pick-library").click(); break;
    case "screenshots": partTarget = null; $("#pick-shots").value = ""; $("#pick-shots").click(); break;
    case "pick-file": $("#pick-file").value = ""; $("#pick-file").click(); break;
    case "add-part-camera": partTarget = draft; $("#pick-camera").value = ""; $("#pick-camera").click(); break;
    case "add-part-library": partTarget = draft; $("#pick-shots").value = ""; $("#pick-shots").click(); break;
    case "shots-combine": combineScreenshots(); break;
    case "shots-separate": startShotQueue(); break;
    case "manual":
      openEditor({ existing: null, merchant: "", date: toDay(new Date()), category: "grocery", total: 0, tax: 0, notes: "", rawText: "", note: "", items: [], currency: "USD", rate: 1 });
      break;
    case "close": {
      const wasQueued = draft?.queued && $("#sheet").contains(el);
      closeSheet();
      if (wasQueued && shotQueue.length) setTimeout(nextShot, 300);
      else if (wasQueued) shotQueue = [];
      break;
    }
    case "view": if (id) openViewer(id, el.closest(".photo-grid") ? matchingReceipts().map((r) => r.id) : undefined); break;
    case "share-photo": sharePhoto(id); break;
    case "review-inbox": reviewInbox(id); break;
    case "dismiss-inbox": dismissInbox(id); break;
    case "check-mail": checkMail(true); break;
    case "key-steps": openKeySteps(); break;
    case "key-snooze-menu": openKeySnooze(); break;
    case "key-snooze": snoozeKey(el.dataset.for); break;
    case "save-key-exp": saveKeyExpiry($("#f-new-key-exp")?.value, true); break;
    case "connect-outlook": connectOutlook(); break;
    case "disconnect-outlook": disconnectOutlook(); break;
    case "zoom": el.classList.toggle("zoomed"); break;
    case "receipts-view": state.receiptsView = el.dataset.view; state.photoLimit = 60; render(); break;
    case "more-photos": state.photoLimit += 60; render(); break;
    case "month": state.month = addMonths(state.month, Number(el.dataset.step)); render(); break;
    case "filter": state.filter = el.dataset.filter; render(); break;
    case "open": openDetail(id); break;
    case "edit": {
      const r = state.receipts.find((x) => x.id === id);
      if (r) {
        const cur = r.currency || "USD";
        const foreign = cur !== "USD";
        openEditor({
          existing: r, merchant: r.merchant || "", date: r.date, category: categoryOf(r),
          total: foreign ? (r.original_total ?? r.total) : r.total, tax: foreign ? (r.original_tax ?? r.tax) : r.tax,
          currency: cur, rate: Number(r.exchange_rate) || 1,
          rateNote: foreign ? "The rate saved with this receipt. You can change it." : "",
          notes: r.notes || "", rawText: "", note: "", keepItems: /^Amazon order/.test(r.notes || ""),
          items: state.items.filter((i) => i.receipt_id === r.id).map((i) => ({ ...i, total_price: i.original_price ?? i.total_price })),
          itemsLoaded: true,
        });
      }
      break;
    }
    case "save-receipt": saveDraft(); break;
    case "delete": deleteReceipt(id); break;
    case "sync": refreshAll().then(() => toast("Up to date")); startLive(); break;
    case "export": exportCSV(); break;
    case "export-items": exportItemsCSV(); break;
    case "insight": state.insight = el.dataset.insight; window.scrollTo(0, 0); render(); break;
    case "insight-period": state.insightPeriod = el.dataset.period; render(); break;
    case "vendor-filter": state.vendorFilter = el.dataset.filter; render(); break;
    case "vendor": openVendor(el.dataset.vendor); break;
    case "remove-item": {
      const idx = Number(el.dataset.idx);
      if (draft?.items?.[idx]) draft.items[idx].removed = true;
      refreshItemsEditor();
      break;
    }
    case "add-item": {
      const name = $("#f-new-item")?.value.trim();
      const price = parseAmount($("#f-new-price")?.value);
      if (!name || !draft) { $("#f-new-item")?.focus(); break; }
      draft.items ||= [];
      draft.items.push({ description: name, quantity: null, total_price: price || 0, item_type: classifyItem(name, draft.category) });
      refreshItemsEditor();
      $("#f-new-item")?.focus();
      break;
    }
    case "signout":
      if (confirm("Sign out on this phone? Your receipts stay saved online.")) sb.auth.signOut();
      break;
  }
});

sheet.addEventListener("input", (event) => {
  if (["f-total", "f-rate"].includes(event.target.id)) updateUSD();
});

sheet.addEventListener("change", (event) => {
  const t = event.target;
  if (t.id === "f-cur" && draft) {
    draft.currency = t.value;
    draft.rate = t.value === "USD" ? 1 : null;
    sheet.querySelectorAll(".cur-sym").forEach((el) => { el.textContent = symbolFor(t.value); });
    sheet.querySelectorAll(".fx-row").forEach((el) => { el.hidden = t.value === "USD"; });
    const label = $("#f-rate-label");
    if (label) label.textContent = `1 ${t.value} =`;
    if ($("#f-rate")) $("#f-rate").value = "";
    refreshItemsEditor();
    fetchRateForEditor();
    updateUSD();
  }
  if (t.id === "f-date" && draft && ($("#f-cur")?.value || "USD") !== "USD") fetchRateForEditor();
  const idx = event.target.dataset?.itemType;
  if (idx != null && draft?.items?.[Number(idx)]) draft.items[Number(idx)].item_type = event.target.value;
});

$("#pick-camera").addEventListener("change", (e) => (partTarget ? addParts([...(e.target.files || [])]) : handlePhoto(e.target.files?.[0])));
$("#pick-library").addEventListener("change", (e) => handlePhoto(e.target.files?.[0]));
$("#pick-shots").addEventListener("change", (e) => (partTarget ? addParts([...(e.target.files || [])]) : handleScreenshots(e.target.files)));
$("#pick-file").addEventListener("change", (e) => handleFile(e.target.files?.[0]));

/** Asks iOS to keep this app's storage (and so the sign-in) instead of clearing it when space runs low. */
function keepSignedIn() {
  try { navigator.storage?.persist?.(); } catch {}
}
keepSignedIn();

document.addEventListener("submit", async (event) => {
  if (event.target.id !== "login-form") return;
  event.preventDefault();
  const form = new FormData(event.target);
  const button = event.target.querySelector("button");
  button.disabled = true;
  button.textContent = "Signing in…";
  const { data, error } = await sb.auth.signInWithPassword({
    email: String(form.get("email")).trim(),
    password: String(form.get("password")),
  });
  if (error) { renderLogin(error.message); return; }
  try { localStorage.setItem("rk-email", String(form.get("email")).trim()); } catch {}
  keepSignedIn();
  state.session = data.session;
  render();
  startSync();
});

view.addEventListener("input", (event) => {
  if (event.target.id === "search") {
    state.search = event.target.value;
    const pos = event.target.selectionStart;
    state.pendingRender = false;
    render();
    const box = $("#search");
    box.focus();
    try { box.setSelectionRange(pos, pos); } catch { /* ignore */ }
  }
});

view.addEventListener("change", (event) => {
  if (event.target.id === "f-key-exp") { saveKeyExpiry(event.target.value, false); return; }
  const t = event.target;
  if (t.dataset.budget) saveBudget(t.dataset.budget, t.value);
  if (t.id === "my-name") { prefs.name = t.value.trim(); toast("Name saved"); }
  if (t.id === "use-azure") prefs.useAzure = t.checked;
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden || !state.session) return;
  refreshAll();
  checkMail();
  if (state.live !== "live") startLive();
});
// Coming back from the Microsoft sign-in page (or tapping Back on it).
window.addEventListener("pageshow", () => hideBusy());
window.addEventListener("hashchange", () => { hideBusy(); handleOutlookReturn(); render(); });
window.addEventListener("online", () => { if (state.session) { refreshAll(); startLive(); } });

// ─────────────────────────────────────────────────────────────
// Start
// ─────────────────────────────────────────────────────────────

async function boot() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  if (!configured) { render(); return; }
  loadCache();
  const { data } = await sb.auth.getSession();
  state.session = data.session;
  sb.auth.onAuthStateChange((event, session) => {
    state.session = session;
    if (event === "SIGNED_OUT") {
      stopLive();
      state.receipts = [];
      state.items = [];
      state.budgets = {};
      localStorage.removeItem("rk-cache");
      closeSheet();
      render();
    }
  });
  handleOutlookReturn();
  render();
  if (state.session) startSync();
}

boot();
