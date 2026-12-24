import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { CONFIG } from "./config.js";
import { CURRENCIES, isSupported, symbolFor, formatIn, detectCurrency, rateToUSD } from "./currency.js";
import { HOME_KINDS, HOME_KEYS, homeTotals, isPepco, isRentStatement, parsePepco, parseRentStatement } from "./home.js";
import { parseReceipt, guessCategory, knownMerchant, parseItems, classifyItem, typesFor, FOOD_GROUPS, messageHints, deliveryOrder, isAmazon, parseAmazon, amazonCategory, parseWegmans, expandGroceryName, mostlyShopping, travelKind, LIQUOR_STORE, alcoholKind, ALCOHOL_TYPES, findBagFees, isBagFee, isCoupon, HOME_GOODS, classifyClothing, classifyHouseware, classifyFood, rideService, parseRide, scrubRideAddresses, carKind, CAR_TYPES } from "./parser.js";
import { clean, riskyDocument } from "./privacy.js";
import { readReturn, findPurchase, confidentMatch, matchItems, sameStore } from "./returns.js";

// ─────────────────────────────────────────────────────────────
// Setup
// ─────────────────────────────────────────────────────────────

const BASE_LIST_COLUMNS = "id,merchant,date,total,tax,category,notes,image_path,added_by,created_at,currency,original_total,original_tax,exchange_rate";
const BASE_ITEM_COLUMNS = "id,receipt_id,description,quantity,total_price,original_price,item_type";
// Columns added by later setup files: returns.sql and trips.sql. If one hasn't been run yet, the app
// carries on without that feature instead of failing.
const EXTRA = { returns: { list: ["is_return", "return_of"], items: ["return_of_item"] }, trips: { list: ["trip_id", "trip_kind"], items: [] }, cars: { list: ["car"], items: [] }, waste: { list: [], items: ["wasted", "wasted_at", "wasted_by"] } };
const have = { returns: true, trips: true, cars: true, waste: true };
let LIST_COLUMNS = "", ITEM_COLUMNS = "";
function setColumns() {
  LIST_COLUMNS = [BASE_LIST_COLUMNS, ...Object.keys(EXTRA).filter((k) => have[k]).flatMap((k) => EXTRA[k].list)].join(",");
  ITEM_COLUMNS = [BASE_ITEM_COLUMNS, ...Object.keys(EXTRA).filter((k) => have[k]).flatMap((k) => EXTRA[k].items)].join(",");
}
setColumns();
const ITEMIZED = new Set(["grocery", "houseware", "shopping", "pharmacy", "travel", "gas"]);

const CATEGORIES = {
  grocery: { title: "Groceries", icon: "cart", color: "var(--green)" },
  restaurant: { title: "Restaurants", icon: "food", color: "var(--orange)" },
  delivery: { title: "Food Delivery", icon: "scooter", color: "var(--teal)" },
  rides: { title: "Uber & Lyft", icon: "car", color: "var(--ride)" },
  gas: { title: "Gas & Car Maintenance", icon: "fuel", color: "var(--amber)" },
  houseware: { title: "Houseware", icon: "home", color: "var(--purple)" },
  shopping: { title: "Shopping", icon: "shirt", color: "var(--pink)" },
  pharmacy: { title: "Pharmacy & Doctors", icon: "pill", color: "var(--red)" },
  travel: { title: "Travel", icon: "plane", color: "var(--sky)" },
  other: { title: "Other", icon: "bag", color: "var(--blue)" },
};
const CATEGORY_KEYS = Object.keys(CATEGORIES);
const CARS = { anuj: { title: "Anuj's Car", color: "var(--blue)" }, jaslin: { title: "Jaslin's Car", color: "var(--pink)" } };
const CAR_KEYS = Object.keys(CARS);
/** Whose car a new gas or car receipt is for, until someone changes it: the person adding it. */
function defaultCar() {
  const me = (prefs.name || state.session?.user?.email || "").toLowerCase();
  return /jaslin/.test(me) ? "jaslin" : /anuj/.test(me) ? "anuj" : "";
}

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
  monthPick: (() => { try { return new Set(JSON.parse(localStorage.getItem("rk-month-pick") || "[]")); } catch { return new Set(); } })(),
  insight: "month", // month | rent | rides | restaurants | groceries | houseware | shopping | pharmacy | vendors
  receiptsView: "list", // list | photos | inbox
  inbox: [],
  mail: null,          // the Outlook connection: { account, connected_at, last_checked, last_error }
  photoLimit: 60,
  insightPeriod: "ytd",
  vendorFilter: "all",
  tab: "overview",
  homeBills: [],
  homeMonth: startOfMonth(new Date()),
  homeError: null,
  returnsReady: true,   // false until returns.sql has been run in Supabase
  trips: [],
  tripsError: null,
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
function categoryOf(r) {
  if (r.category === "clothing") return "shopping";   // the earlier name
  if (r.category === "other" && LIQUOR_STORE.test(r.merchant || "")) return "grocery";   // liquor stores now count as groceries
  if (r.category === "travel" && /^(uber|lyft)\b/i.test(r.merchant || "") && !/eats/i.test(r.merchant || "")) return "rides";   // saved before rides had their own place
  return CATEGORIES[r.category] ? r.category : "other";
}
function typeInfo(category, key) {
  const t = splitType(key, category);
  const types = typesFor(t.cat) || FOOD_GROUPS;
  return types[t.type] || (t.type === "bags" ? FOOD_GROUPS.bags : types.other);
}

// ── Items that belong to another category than their receipt
// (a sweater or Tupperware on a Costco grocery receipt). Their type is saved as "shopping:sweaters" or
// "houseware:kitchen", and their price counts toward that category instead of the receipt's.
const MOVABLE = ["grocery", "shopping", "houseware", "pharmacy"];
function splitType(type, receiptCat) {
  const m = /^([a-z]+):(.+)$/.exec(type || "");
  if (m && MOVABLE.includes(m[1])) return { cat: m[1], type: m[2] };
  return { cat: receiptCat, type: type || "other" };
}
let splitMemo = { items: null, receipts: null, map: new Map(), byReceipt: new Map() };
function splitIndex() {
  if (splitMemo.items === state.items && splitMemo.receipts === state.receipts) return splitMemo;
  const byReceipt = new Map();
  for (const i of state.items) { if (!byReceipt.has(i.receipt_id)) byReceipt.set(i.receipt_id, []); byReceipt.get(i.receipt_id).push(i); }
  const map = new Map();
  for (const r of state.receipts) {
    const own = categoryOf(r);
    const moved = {};
    for (const i of byReceipt.get(r.id) || []) {
      const t = splitType(i.item_type, own);
      if (t.cat !== own) moved[t.cat] = (moved[t.cat] || 0) + (Number(i.total_price) || 0);
    }
    if (Object.keys(moved).length) {
      const rest = Number(r.total || 0) - Object.values(moved).reduce((a, b) => a + b, 0);
      map.set(r.id, { [own]: Math.round(rest * 100) / 100, ...moved });
    }
  }
  splitMemo = { items: state.items, receipts: state.receipts, map, byReceipt };
  return splitMemo;
}
/** How a receipt's total divides between categories: { grocery: 80.12, shopping: 19.99 }. */
function receiptParts(r) { return splitIndex().map.get(r.id) || { [categoryOf(r)]: Number(r.total || 0) }; }
/** The part of a receipt that counts toward one category. */
function amountIn(r, category) { return receiptParts(r)[category] || 0; }
/** The item's category, and its type within that category. */
function itemPlace(i, r) { return splitType(i.item_type, r ? categoryOf(r) : "grocery"); }
function vendorKey(r) { return storeName(r).toLowerCase().replace(/\s+/g, " ").trim(); }
function whoAmI() { return prefs.name || state.session?.user?.email?.split("@")[0] || ""; }

const ICONS = {
  trash: '<path d="M4 7h16"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>',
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
  shirt: '<path d="M20.38 3.46 16 2a4 4 0 0 1-8 0L3.62 3.46a2 2 0 0 0-1.34 2.23l.58 3.47a1 1 0 0 0 .99.84H6v10c0 1.1.9 2 2 2h8a2 2 0 0 0 2-2V10h2.15a1 1 0 0 0 .99-.84l.58-3.47a2 2 0 0 0-1.34-2.23z"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  plane: '<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/>',
  bed: '<path d="M2 4v16"/><path d="M2 8h18a2 2 0 0 1 2 2v10"/><path d="M2 17h20"/><path d="M6 8v9"/>',
  gift: '<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M12 8v13"/><path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7"/><path d="M7.5 8a2.5 2.5 0 0 1 0-5A4.8 8 0 0 1 12 8a4.8 8 0 0 1 4.5-5 2.5 2.5 0 0 1 0 5"/>',
  wine: '<path d="M8 22h8"/><path d="M7 10h10"/><path d="M12 15v7"/><path d="M12 15a5 5 0 0 0 5-5c0-2-.5-4-2-8H9c-1.5 4-2 6-2 8a5 5 0 0 0 5 5Z"/>',
  pill: '<path d="m10.5 20.5 10-10a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7Z"/><path d="m8.5 8.5 7 7"/>',
  ticket: '<path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"/><path d="M13 5v2"/><path d="M13 17v2"/><path d="M13 11v2"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  luggage: '<path d="M6 20a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2"/><path d="M8 18V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v14"/><path d="M10 20h4"/><circle cx="16" cy="20" r="2"/><circle cx="8" cy="20" r="2"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  building: '<rect width="16" height="20" x="4" y="2" rx="2"/><path d="M9 22v-4h6v4"/><path d="M8 6h.01"/><path d="M16 6h.01"/><path d="M12 6h.01"/><path d="M12 10h.01"/><path d="M12 14h.01"/><path d="M16 10h.01"/><path d="M16 14h.01"/><path d="M8 10h.01"/><path d="M8 14h.01"/>',
  car: '<path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2"/><circle cx="7" cy="17" r="2"/><path d="M9 17h6"/><circle cx="17" cy="17" r="2"/>',
  bolt: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
  drop: '<path d="M12 22a7 7 0 0 0 7-7c0-2-1-3.9-3-5.5s-3.5-4-4-6.5c-.5 2.5-2 4.9-4 6.5C6 11.1 5 13 5 15a7 7 0 0 0 7 7z"/>',
  pipe: '<path d="M3 6h8a4 4 0 0 1 4 4v11"/><path d="M3 10h6a2 2 0 0 1 2 2v9"/><path d="M3 4v8"/><path d="M9 21h8"/>',
  fan: '<path d="M10.83 12.17a4 4 0 1 1 3.29-6.43l-1.95 3.86"/><path d="M13.17 11.83a4 4 0 1 1-3.29 6.43l1.95-3.86"/><path d="M11.83 10.83a4 4 0 1 1 6.43 3.29l-3.86-1.95"/><path d="M12.17 13.17a4 4 0 1 1-6.43-3.29l3.86 1.95"/><circle cx="12" cy="12" r="1"/>',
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
    localStorage.setItem("rk-cache", JSON.stringify({ receipts: state.receipts, items: state.items, budgets: state.budgets, homeBills: state.homeBills, trips: state.trips }));
  } catch { /* storage full: fine, it's only a copy */ }
}
function loadCache() {
  try {
    const cache = JSON.parse(localStorage.getItem("rk-cache") || "null");
    if (cache) { state.receipts = cache.receipts || []; state.items = cache.items || []; state.budgets = cache.budgets || {}; state.homeBills = cache.homeBills || []; state.trips = cache.trips || []; }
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
    const load = () => Promise.all([
      fetchAll("receipts", LIST_COLUMNS, [["date", false], ["created_at", false]]),
      fetchAll("receipt_items", ITEM_COLUMNS, [["created_at", true], ["id", true]]),
      sb.from("budgets").select("category,monthly_limit"),
    ]);
    let receipts, items, budgets;
    for (let attempt = 0; ; attempt++) {
      try { [receipts, items, budgets] = await load(); break; }
      catch (error) {
        const msg = error.message || "";
        const missing = Object.keys(EXTRA).find((k) => have[k] && [...EXTRA[k].list, ...EXTRA[k].items].some((c) => msg.includes(c)));
        if (!missing || attempt > 6) throw error;
        have[missing] = false;    // that setup file hasn't been run yet
        setColumns();
      }
    }
    state.returnsReady = have.returns;
    const trips = await sb.from("trips").select(TRIP_COLUMNS).order("start_date", { ascending: false });
    if (trips.error || !have.trips) state.tripsError = trips.error?.message || "The receipts table has no trip column yet.";
    else { state.tripsError = null; state.trips = trips.data || []; }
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
    const home = await sb.from("home_bills").select(HOME_COLUMNS).order("month", { ascending: false }).limit(240);
    if (home.error) state.homeError = home.error.message;
    else { state.homeError = null; state.homeBills = home.data || []; saveCache(); }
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
    .on("postgres_changes", { event: "*", schema: "public", table: "trips" }, (payload) => {
      if (payload.eventType === "DELETE") {
        state.trips = state.trips.filter((t) => t.id !== payload.old?.id);
        for (const r of state.receipts) if (r.trip_id === payload.old?.id) r.trip_id = null;
      } else if (payload.new) upsertTripLocal(payload.new);
      saveCache();
      requestRender();
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "home_bills" }, (payload) => {
      if (payload.eventType === "DELETE") state.homeBills = state.homeBills.filter((b) => b.id !== payload.old?.id);
      else if (payload.new) {
        const isNew = !state.homeBills.some((b) => b.id === payload.new.id);
        upsertHomeLocal(payload.new);
        if (isNew && payload.new.added_by && payload.new.added_by !== whoAmI()) toast(`${payload.new.added_by} added a ${payload.new.source === "electric" ? "Pepco bill" : "rent statement"} · ${money(payload.new.total)}`);
      }
      saveCache();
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
  privacyCleanup();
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
  const screens = { overview: renderOverview, receipts: renderReceipts, home: renderHome, trips: renderTrips, insights: renderInsights, budgets: renderBudgets, settings: renderSettings };
  view.innerHTML = screens[state.tab]();
  if (state.tab === "receipts" && state.receiptsView === "photos") hydrateThumbs();
}

function renderTabbar() {
  const tabs = [["overview", "pie", "Overview"], ["receipts", "receipt", "Receipts"], ["home", "building", "Rent"], ["trips", "luggage", "Trips"], ["insights", "chart", "Insights"], ["budgets", "target", "Budgets"], ["settings", "gear", "Settings"]];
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
    for (const [c, v] of Object.entries(receiptParts(r))) {
      byCat[c] = (byCat[c] || 0) + v;
      if (!isReturnRow(r)) countCat[c] = (countCat[c] || 0) + 1;
    }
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
    const parts = Object.fromEntries(CATEGORY_KEYS.map((c) => [c, rs.reduce((s, r) => s + amountIn(r, c), 0)]));
    trend.push({ month: m, parts });
  }
  const tally = (keyFn) => {
    const map = new Map();
    for (const r of inMonth) {
      const k = keyFn(r);
      const cur = map.get(k) || { name: k, total: 0, count: 0 };
      cur.total += Number(r.total || 0); if (!isReturnRow(r)) cur.count += 1; map.set(k, cur);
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
  const homeMonth = homeTotals(billsIn(state.month)).total;
  const everything = Math.round((s.spent + homeMonth) * 100) / 100;
  html += `<div class="card hero"><div class="muted small">${homeMonth ? (s.isCurrent ? "Everything so far this month" : "Everything this month") : (s.isCurrent ? "Spent so far this month" : "Spent this month")}</div>
    <div class="big">${money(everything)}</div>`;
  if (homeMonth) {
    html += `<div class="row small hero-split"><span class="muted">Receipts</span><b class="num">${money(s.spent)}</b></div>
      <div class="row small hero-split"><span class="muted">Rent &amp; bills</span><b class="num">${money(homeMonth)}</b></div>`;
  }
  if (s.budget > 0) {
    const left = s.budget - s.spent;
    const pct = Math.min(100, (s.spent / s.budget) * 100);
    html += `<div class="bar"><i style="width:${pct}%;background:${s.spent > s.budget ? "var(--red)" : "var(--accent)"}"></i></div>
      <div class="row small muted"><span>${left >= 0 ? `${money(left)} left${homeMonth ? " of your receipts budget" : ""}${s.daysLeft > 0 ? ` · ${s.daysLeft} days to go` : ""}` : `${money(-left)} over budget`}</span>
      <span>Budget ${money(s.budget)}</span></div>`;
    if (s.projected != null) {
      const ok = s.projected <= s.budget;
      html += `<div class="pace ${ok ? "ok" : "warn"}">${ok ? `On track: projected ${money(s.projected)} this month`
        : `On pace for ${money(s.projected)}, about ${money(s.projected - s.budget)} over`}</div>`;
    }
  } else {
    html += `<div class="small muted">Set monthly limits in Budgets to track your progress.</div>`;
  }
  if (s.prev > 0) html += `<div class="small muted" style="margin-top:6px">Last month's receipts: ${money(s.prev)}</div>`;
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

  const homeNow = homeTotals(state.homeBills.filter((b) => sameMonth(fromDay(b.month), state.month))).total;
  html += `<button class="card home-link" data-action="go-home"><span class="cat-name">${icon("building")} Rent &amp; bills</span>
    <span class="num">${homeNow > 0 ? `<b>${money(homeNow)}</b>` : `<span class="muted small">Add this month's</span>`} ${icon("right")}</span></button>`;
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

/** Short axis labels so big numbers fit: $500, $2,500, $10k. */
function axisMoney(t) { return t >= 10000 ? `$${Math.round(t / 1000)}k` : money(t).replace(/\.00$/, ""); }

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
      <div class="small muted">${isReturnRow(r) ? `<span class="ret-tag">${icon("undo")} Return</span> · ` : returnsOf(r.id).length ? `<span class="ret-tag">${icon("undo")} Part returned</span> · ` : ""}${fmtShort(fromDay(r.date))}${r.added_by ? ` · ${esc(r.added_by)}` : ""}${r.image_path ? " · 📷" : ""}</div></span>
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
  // Receipts in this category, plus other receipts with items moved here (a sweater on a Costco receipt).
  const all = state.receipts.filter((r) => categoryOf(r) === category || Math.abs(amountIn(r, category)) >= 0.005);
  const sum = (list) => list.reduce((s, r) => s + amountIn(r, category), 0);
  const thisMonth = all.filter((r) => sameMonth(fromDay(r.date), now));
  const ytd = all.filter((r) => fromDay(r.date).getFullYear() === year);
  const { from } = periodRange(period);
  const receipts = all.filter((r) => fromDay(r.date) >= from);
  const byId = new Map(all.map((r) => [r.id, r]));
  const here = (i) => byId.has(i.receipt_id) && itemPlace(i, byId.get(i.receipt_id)).cat === category;
  const items = state.items.filter((i) => here(i) && fromDay(byId.get(i.receipt_id).date) >= from);
  const withItems = new Set(items.map((i) => i.receipt_id)).size;
  const typeOf = (i) => { const t = itemPlace(i, byId.get(i.receipt_id)).type; if (Number(i.total_price) < 0 && !isReturnRow(byId.get(i.receipt_id))) return "coupons"; return types[t] ? t : "other"; };

  const byType = {};
  for (const i of items) byType[typeOf(i)] = (byType[typeOf(i)] || 0) + Number(i.total_price || 0);
  const groups = Object.entries(byType).filter(([key]) => key !== "coupons").map(([key, total]) => ({ key, total })).filter((g) => Math.abs(g.total) >= 0.005).sort((a, b) => b.total - a.total);
  const itemSpend = groups.reduce((s, g) => s + g.total, 0);
  const couponLines = items.filter((i) => typeOf(i) === "coupons");
  const saved = -couponLines.reduce((s, i) => s + Number(i.total_price || 0), 0);

  const vendorMap = new Map();
  for (const r of receipts) {
    const key = vendorKey(r);
    const v = vendorMap.get(key) || { name: storeName(r), total: 0, visits: 0, last: r.date };
    v.total += amountIn(r, category); if (!isReturnRow(r)) v.visits += 1; if (r.date > v.last) v.last = r.date;
    vendorMap.set(key, v);
  }
  const vendors = [...vendorMap.values()].sort((a, b) => b.total - a.total);

  const itemMap = new Map();
  for (const i of items) {
    if (typeOf(i) === "coupons") continue;
    const key = String(i.description || "").trim().toLowerCase();
    if (!key) continue;
    const r = byId.get(i.receipt_id);
    const it = itemMap.get(key) || { name: String(i.description).trim(), type: typeOf(i), total: 0, count: 0, stores: new Set() };
    it.total += Number(i.total_price || 0); it.count += 1; it.stores.add(storeName(r));
    itemMap.set(key, it);
  }
  const topItems = [...itemMap.values()].sort((a, b) => b.total - a.total).slice(0, 10);

  const recent = items
    .map((i) => ({ ...i, receipt: byId.get(i.receipt_id), item_type: typeOf(i) }))
    .sort((a, b) => byNewest(a.receipt, b.receipt))
    .slice(0, 25);

  const trend = [];
  for (let k = 5; k >= 0; k--) {
    const m = addMonths(startOfMonth(now), -k);
    const parts = Object.fromEntries(typeKeys.map((g) => [g, 0]));
    for (const i of state.items) {
      const r = byId.get(i.receipt_id);
      if (r && here(i) && sameMonth(fromDay(r.date), m)) parts[typeOf(i)] += Number(i.total_price || 0);
    }
    trend.push({ month: m, parts });
  }
  const trendKeys = typeKeys.filter((g) => trend.some((t) => t.parts[g] > 0));

  return {
    types, monthTotal: sum(thisMonth), ytdTotal: sum(ytd), allTotal: sum(all), year,
    ytdTrips: ytd.filter((r) => !isReturnRow(r)).length, receipts, withItems, groups, itemSpend, saved, coupons: couponLines.length, vendors, topItems, recent, trend, trendKeys,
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
      <text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${axisMoney(t)}</text>`;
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
  html += `<div class="seg-tabs five">${[["month", "This month"], ["rent", "Rent"], ["groceries", "Groceries"], ["restaurants", "Restaurants &amp; Delivery"], ["car", "Gas &amp; Car"], ["rides", "Uber &amp; Lyft"], ["houseware", "Home"], ["shopping", "Shopping"], ["pharmacy", "Pharmacy &amp; Doctors"], ["travel", "Travel"], ["other", "Other"], ["vendors", "Stores"]].map(([k, t]) =>
    `<button class="${state.insight === k ? "on" : ""}" data-action="insight" data-insight="${k}">${t}</button>`).join("")}</div>`;
  if (state.insight === "vendors") return html + renderVendors();
  if (state.insight === "month") return html + renderMonthInsights();
  if (state.insight === "rent") return html + renderRentInsights();
  if (state.insight === "rides") return html + renderRideInsights();
  if (state.insight === "restaurants") return html + renderRestaurantInsights();
  if (state.insight === "car") return html + renderCarInsights();
  if (state.insight === "other") return html + renderSimpleInsights("other");
  const cat = { houseware: "houseware", shopping: "shopping", clothing: "shopping", pharmacy: "pharmacy", travel: "travel" }[state.insight] || "grocery";
  return html + renderItemInsights(cat);
}

// ── Insights: everything this month, rent and Uber & Lyft

/** The day of the month a home bill counts on: the day rent was paid, or the day the bill is due. */
function billDay(b, month) {
  const when = b.details?.payment?.date || b.due_date;
  const d = when ? fromDay(when) : null;
  return d && sameMonth(d, month) ? d.getDate() : 1;
}

/** Receipts and rent & bills added up day by day: [running total after day 1, day 2, …] up to `days`. */
function runningTotals(month, days) {
  const per = {};
  for (const r of state.receipts) {
    const d = fromDay(r.date);
    if (sameMonth(d, month)) per[d.getDate()] = (per[d.getDate()] || 0) + Number(r.total || 0);
  }
  for (const b of billsIn(month)) {
    const t = homeTotals([b]).total;
    if (t) per[billDay(b, month)] = (per[billDay(b, month)] || 0) + t;
  }
  const out = [];
  let run = 0;
  for (let d = 1; d <= days; d++) { run += per[d] || 0; out.push(Math.round(run * 100) / 100); }
  return out;
}

function runningChart(cur, prev, days, rentDay) {
  const W = 340, H = 180, L = 48, R = 8, T = 12, B = 22;
  const top = niceMax(Math.max(...cur, ...prev, 0));
  const x = (d) => L + ((d - 1) / Math.max(days - 1, 1)) * (W - L - R);
  const y = (v) => T + (1 - v / top) * (H - T - B);
  const line = (arr) => arr.map((v, i) => `${i ? "L" : "M"}${x(i + 1).toFixed(1)},${y(v).toFixed(1)}`).join("");
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Running total of everything spent this month, compared with last month">`;
  for (const t of [0, top / 2, top]) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)"/>
      <text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${axisMoney(t)}</text>`;
  }
  for (const d of [1, 10, 20, days]) svg += `<text x="${x(d)}" y="${H - 6}" text-anchor="middle">${d}</text>`;
  if (prev.length) svg += `<path d="${line(prev)}" fill="none" stroke="var(--muted)" stroke-width="2" stroke-dasharray="4 4" opacity="0.6"/>`;
  if (cur.length) {
    const last = cur.length;
    svg += `<path d="${line(cur)}L${x(last)},${y(0)}L${x(1)},${y(0)}Z" fill="var(--accent)" opacity="0.13"/>
      <path d="${line(cur)}" fill="none" stroke="var(--accent)" stroke-width="2.6" stroke-linejoin="round"/>
      <circle cx="${x(last)}" cy="${y(cur[last - 1])}" r="4" fill="var(--accent)"/>`;
    if (rentDay && rentDay <= last) svg += `<text x="${x(rentDay) + 6}" y="${Math.min(H - B - 4, y(cur[rentDay - 1]) + 16)}" style="font-size:10px">Rent ${rentDay === 1 ? "" : "paid "}day ${rentDay}</text>`;
  }
  return svg + `</svg>`;
}

function renderMonthInsights() {
  const month = state.month;
  const s = monthStats(month);
  const home = homeTotals(billsIn(month)).total;
  const total = Math.round((s.spent + home) * 100) / 100;
  const name = fmtMonth(month).split(" ")[0];
  const prevMonth = addMonths(month, -1);
  const prevDays = new Date(prevMonth.getFullYear(), prevMonth.getMonth() + 1, 0).getDate();
  const cur = runningTotals(month, s.lastDay);
  const prev = runningTotals(prevMonth, prevDays);
  let html = `<div class="month">
    <button class="round" data-action="month" data-step="-1" aria-label="Previous month">${icon("left")}</button>
    <strong>${fmtMonth(month)}</strong>
    <button class="round" data-action="month" data-step="1" aria-label="Next month" ${s.isCurrent ? "disabled" : ""}>${icon("right")}</button>
  </div>`;
  const rows = [{ key: "home", title: "Rent &amp; bills", icon: "building", color: "var(--accent)", total: home }]
    .concat(CATEGORY_KEYS.map((c) => ({ key: c, title: esc(CATEGORIES[c].title), icon: CATEGORIES[c].icon, color: CATEGORIES[c].color, total: s.byCat[c] || 0 })))
    .filter((r) => Math.abs(r.total) >= 0.005).sort((a, b) => b.total - a.total);
  const picked = rows.filter((r) => state.monthPick.has(r.key));
  const pickedTotal = Math.round(picked.reduce((a, r) => a + r.total, 0) * 100) / 100;
  html += `<div class="card hero"><div class="muted small">${s.isCurrent ? `Everything in ${name} so far` : `Everything in ${name}`}</div>
    <div class="big">${money(total)}</div>
    <div class="small muted">Receipts ${money(s.spent)} + Rent &amp; bills ${money(home)}</div>
    ${picked.length ? `<div class="pick-sum"><div class="row"><span class="small"><b>Selected</b> (${picked.length})</span><button class="link small" data-action="month-pick-clear">Clear</button></div>
      <div class="pick-big">${money(pickedTotal)} <span class="small muted">${total > 0 ? `${Math.round((pickedTotal / total) * 100)}% of everything` : ""}</span></div>
      <div class="small muted">${picked.map((r) => r.title).join(" + ")}</div></div>` : ""}
    ${s.isCurrent && !billsIn(month).some((b) => b.source === "rent") ? `<div class="small muted" style="margin-top:6px">${name}'s rent statement isn't added yet. Add it on the Rent tab.</div>` : ""}`;
  if (s.isCurrent && prev.length) {
    const then = prev[Math.min(s.lastDay, prevDays) - 1] || 0;
    if (then > 0) {
      const diff = total - then;
      html += `<div class="small muted" style="margin-top:6px">By ${fmtShort(new Date(prevMonth.getFullYear(), prevMonth.getMonth(), Math.min(s.lastDay, prevDays)))} you had spent ${money(then)}, so you're ${money(Math.abs(diff))} ${diff > 0 ? "ahead of" : "behind"} last month</div>`;
    }
  } else if (prev.length && prev[prev.length - 1] > 0) {
    html += `<div class="small muted" style="margin-top:6px">${fmtMonth(prevMonth).split(" ")[0]}: ${money(prev[prev.length - 1])}</div>`;
  }
  html += `</div>`;
  if (total === 0 && !s.inMonth.length) {
    return html + `<div class="card empty">${icon("chart")}<h3>Nothing for ${name} yet</h3>
      <p class="muted small">Receipts and rent &amp; bills for ${name} add up here, day by day.</p></div>`;
  }
  const rentBill = billsIn(month).find((b) => b.source === "rent");
  html += `<div class="card"><h2>Running total</h2>${runningChart(cur, prev, s.daysInMonth, rentBill ? billDay(rentBill, month) : 0)}
    <div class="legend"><span><i style="background:var(--accent)"></i>${name}</span><span><i style="background:var(--muted)"></i>${fmtMonth(prevMonth).split(" ")[0]}</span></div></div>`;

  html += `<div class="card"><div class="row"><h2 style="margin:0">What it's made of</h2>${rows.length > 1 ? `<button class="link small" data-action="month-pick-all">${picked.length === rows.length ? "Clear all" : "Select all"}</button>` : ""}</div>
    <p class="small muted" style="margin:4px 0 12px">Tap any rows to add them up. The total shows at the top.</p>${rows.map((r) => {
    const pct = total > 0 ? Math.max(0, (r.total / total) * 100) : 0;
    const on = state.monthPick.has(r.key);
    return `<button class="cat-row pick-row ${on ? "on" : ""}" data-action="month-pick" data-key="${r.key}" aria-pressed="${on}"><div class="row"><span class="cat-name" style="color:${r.color}"><i class="pick-box">${on ? icon("check") : ""}</i>${icon(r.icon)}${r.title}</span>
      <span class="num"><b>${money(r.total)}</b> <span class="muted small">${Math.round(pct)}%</span></span></div>
      <div class="bar thin"><i style="width:${pct}%;background:${r.color}"></i></div></button>`;
  }).join("")}</div>`;

  const trend = [];
  for (let k = 5; k >= 0; k--) {
    const m = addMonths(month, -k);
    const rec = state.receipts.filter((r) => sameMonth(fromDay(r.date), m)).reduce((a, r) => a + Number(r.total || 0), 0);
    trend.push({ month: m, parts: { bills: Math.max(0, homeTotals(billsIn(m)).total), rec: Math.max(0, rec) } });
  }
  const colors = { bills: "var(--accent)", rec: "var(--pop)" };
  html += `<div class="card"><h2>Last 6 months, everything</h2>${stackedBars(trend, ["bills", "rec"], (k) => colors[k], "Everything spent each month for six months")}
    <div class="legend"><span><i style="background:var(--accent)"></i>Rent &amp; bills</span><span><i style="background:var(--pop)"></i>Everything else</span></div>
    <div class="small muted" style="margin-top:6px">${trend.map((t) => `${t.month.toLocaleDateString(undefined, { month: "short" })} ${money(t.parts.bills + t.parts.rec).replace(/\.\d\d$/, "")}`).join(" · ")}</div></div>`;
  return html;
}

function renderRentInsights() {
  const now = new Date();
  const p = state.insightPeriod;
  const { from, label } = periodRange(p);
  const inPeriod = state.homeBills.filter((b) => fromDay(b.month) >= startOfMonth(from) && fromDay(b.month) <= now);
  const thisMonth = homeTotals(billsIn(now));
  const yearBills = state.homeBills.filter((b) => fromDay(b.month).getFullYear() === now.getFullYear() && fromDay(b.month) <= now);
  const yearTotal = homeTotals(yearBills).total;
  const yearMonths = new Set(yearBills.map((b) => b.month.slice(0, 7))).size;
  const utilNow = UTILITY_KEYS.reduce((a, k) => a + (thisMonth.by[k] || 0), 0);
  let html = `<div class="tiles">
    <div class="tile"><span>This month</span><b>${money(thisMonth.total)}</b></div>
    <div class="tile"><span>${now.getFullYear()} to date</span><b>${money(yearTotal)}</b></div>
    <div class="tile"><span>Avg month (${now.getFullYear()})</span><b>${money(yearMonths ? yearTotal / yearMonths : 0)}</b></div>
    <div class="tile"><span>Utilities this month</span><b>${money(utilNow)}</b></div>
  </div>`;
  html += `<div class="chips">${[["month", "This month"], ["ytd", "Year to date"], ["all", "All time"]].map(([k, t]) =>
    `<button class="chip ${p === k ? "on" : ""}" data-action="insight-period" data-period="${k}">${t}</button>`).join("")}</div>`;
  if (!inPeriod.length) {
    return html + `<div class="card empty">${icon("building")}<h3>No rent or bills ${label}</h3>
      <p class="muted small">Add the apartment's Recent Activity screenshot and your Pepco bill on the Rent tab. Rent, parking, water, sewer, HVAC and electricity show up here.</p>
      <button class="btn" data-action="go-home">${icon("building")} Go to Rent</button></div>`;
  }
  const rows = homeBreakdown(inPeriod);
  const { total } = homeTotals(inPeriod);
  const util = rows.filter((r) => UTILITY_KEYS.includes(r.key));
  const utilTotal = Math.round(util.reduce((a, r) => a + r.total, 0) * 100) / 100;
  const months = new Set(inPeriod.map((b) => b.month.slice(0, 7))).size;
  const elecBills = inPeriod.filter((b) => b.source === "electric" && b.usage_kwh != null);
  const kwh = elecBills.reduce((a, b) => a + Number(b.usage_kwh || 0), 0);
  const sub = (r) => {
    if (r.key === "electric" && kwh) return `Pepco · ${kwhFmt(kwh)}${elecBills.length > 1 ? ` over ${elecBills.length} bills` : ""}`;
    if (months > 1) return `avg ${money(r.total / months)} a month`;
    return r.parts.length > 1 ? r.parts.map((x) => `${x.amount < 0 ? "Credit" : esc(x.label)} ${money(x.amount)}`).join(" · ") : "";
  };
  const line = (r, of) => {
    const k = HOME_KINDS[r.key];
    const pct = of > 0 ? Math.max(0, (r.total / of) * 100) : 0;
    const note = sub(r);
    return `<div class="cat-row"><div class="row"><span class="cat-name" style="color:${k.color}">${icon(k.icon)}${k.title}</span>
      <span class="num"><b>${money(r.total)}</b> <span class="muted small">${Math.round(pct)}%</span></span></div>
      <div class="bar thin"><i style="width:${pct}%;background:${k.color}"></i></div>${note ? `<div class="small muted">${note}</div>` : ""}</div>`;
  };
  html += `<div class="card"><h2>Where it went ${p === "month" ? "" : label}</h2>${rows.filter((r) => !UTILITY_KEYS.includes(r.key)).map((r) => line(r, total)).join("")}`;
  if (util.length) {
    html += `<div class="row util-head"><b>Utilities</b><span class="num"><b>${money(utilTotal)}</b> <span class="muted small">${total > 0 ? Math.round((utilTotal / total) * 100) : 0}%</span></span></div>
      ${util.map((r) => line(r, utilTotal)).join("")}
      <p class="small muted" style="margin:10px 0 0">Each utility's % is its share of the ${money(utilTotal)} in utilities.</p>`;
  }
  html += `<div class="row util-head"><b>Total</b><span class="num"><b>${money(total)}</b></span></div></div>`;

  const trend = homeTrend(startOfMonth(now));
  const utilOf = (t) => UTILITY_KEYS.reduce((a, k) => a + Math.max(0, t.by[k] || 0), 0);
  const withUtil = trend.filter((t) => utilOf(t) > 0);
  if (withUtil.length) {
    const hi = withUtil.reduce((a, t) => (utilOf(t) > utilOf(a) ? t : a));
    const lo = withUtil.reduce((a, t) => (utilOf(t) < utilOf(a) ? t : a));
    html += `<div class="card"><h2>Utilities, last 12 months</h2>${homeTrendChart(trend)}
      ${withUtil.length > 1 ? `<p class="small muted" style="margin:8px 0 0">Highest: ${fmtMonth(hi.month).split(" ")[0]} ${money(utilOf(hi))} · Lowest: ${fmtMonth(lo.month).split(" ")[0]} ${money(utilOf(lo))}</p>` : ""}</div>`;
  }

  const list = [];
  for (let m = new Date(now.getFullYear(), 0, 1); m <= now; m = addMonths(m, 1)) {
    const t = homeTotals(billsIn(m)).total;
    if (t) list.push({ m, t });
  }
  if (list.length) {
    html += `<div class="card"><h2>Month by month, ${now.getFullYear()}</h2>${list.map((x, i) => {
      const before = i ? list[i - 1].t : null;
      const diff = before != null ? x.t - before : null;
      return `<div class="row" style="padding:6px 0"><span>${fmtMonth(x.m).split(" ")[0]}</span><span class="num"><b>${money(x.t)}</b>${diff != null && Math.abs(diff) >= 0.005
        ? ` <span class="muted small">${diff > 0 ? "+" : "−"}${money(Math.abs(diff))}</span>` : ""}</span></div>`;
    }).join("")}</div>`;
  }
  return html;
}

const rideOf = (r) => (/lyft/i.test(`${r.merchant || ""}`) ? "Lyft" : "Uber");
const RIDE_COLORS = { Uber: "var(--ride)", Lyft: "var(--pink)" };

function renderRideInsights() {
  const now = new Date();
  const p = state.insightPeriod;
  const { from, label } = periodRange(p);
  const all = state.receipts.filter((r) => categoryOf(r) === "rides");
  const sum = (rs) => rs.reduce((a, r) => a + Number(r.total || 0), 0);
  const rides = (rs) => rs.filter((r) => !isReturnRow(r)).length;
  const month = all.filter((r) => sameMonth(fromDay(r.date), now));
  const year = all.filter((r) => fromDay(r.date).getFullYear() === now.getFullYear());
  const inPeriod = all.filter((r) => fromDay(r.date) >= from).sort(byNewest);
  const pTotal = sum(inPeriod), pRides = rides(inPeriod);
  let html = `<div class="tiles">
    <div class="tile"><span>This month</span><b>${money(sum(month))}</b></div>
    <div class="tile"><span>Rides this month</span><b>${rides(month)}</b></div>
    <div class="tile"><span>Avg ride (${p === "month" ? "this month" : p === "ytd" ? now.getFullYear() : "all time"})</span><b>${money(pRides ? pTotal / pRides : 0)}</b></div>
    <div class="tile"><span>${now.getFullYear()} to date</span><b>${money(sum(year))}</b></div>
  </div>`;
  html += `<div class="chips">${[["month", "This month"], ["ytd", "Year to date"], ["all", "All time"]].map(([k, t]) =>
    `<button class="chip ${p === k ? "on" : ""}" data-action="insight-period" data-period="${k}">${t}</button>`).join("")}</div>`;
  if (!inPeriod.length) {
    return html + `<div class="card empty">${icon("car")}<h3>No Uber or Lyft rides ${label}</h3>
      <p class="muted small">Scan or forward an Uber or Lyft ride receipt and it shows up here. Uber Eats food orders stay in Food Delivery.</p></div>`;
  }
  html += `<div class="card"><h2>Uber vs Lyft</h2>${["Uber", "Lyft"].map((svc) => {
    const rs = inPeriod.filter((r) => rideOf(r) === svc);
    const t = sum(rs), n = rides(rs);
    const pct = pTotal > 0 ? Math.max(0, (t / pTotal) * 100) : 0;
    return `<div class="cat-row"><div class="row"><span><i class="swatch" style="background:${RIDE_COLORS[svc]}"></i><b>${svc}</b></span>
      <span class="num"><b>${money(t)}</b> <span class="muted small">${Math.round(pct)}%</span></span></div>
      <div class="bar thin"><i style="width:${pct}%;background:${RIDE_COLORS[svc]}"></i></div>
      <div class="small muted">${n} ${n === 1 ? "ride" : "rides"}${n ? ` · avg ${money(t / n)}` : ""}</div></div>`;
  }).join("")}<p class="small muted" style="margin:10px 0 0">Uber Eats and DoorDash food orders stay in Food Delivery, not here.</p></div>`;

  const trend = [];
  for (let k = 5; k >= 0; k--) {
    const m = addMonths(startOfMonth(now), -k);
    const rs = all.filter((r) => sameMonth(fromDay(r.date), m));
    trend.push({ month: m, parts: { Uber: Math.max(0, sum(rs.filter((r) => rideOf(r) === "Uber"))), Lyft: Math.max(0, sum(rs.filter((r) => rideOf(r) === "Lyft"))) } });
  }
  html += `<div class="card"><h2>Last 6 months</h2>${stackedBars(trend, ["Uber", "Lyft"], (k) => RIDE_COLORS[k], "Uber and Lyft spending over six months")}
    <div class="legend"><span><i style="background:var(--ride)"></i>Uber</span><span><i style="background:var(--pink)"></i>Lyft</span></div></div>`;

  html += `<div class="card"><h2>Rides</h2>${inPeriod.slice(0, 40).map((r) => {
    const trip = r.trip_id ? tripOf(r.trip_id) : null;
    return `<button class="row ride-row" data-action="open" data-id="${esc(r.id)}"><span><i class="swatch" style="background:${RIDE_COLORS[rideOf(r)]}"></i><b>${rideOf(r)}</b>
      <div class="small muted" style="margin-left:18px">${fmtShort(fromDay(r.date))}${isReturnRow(r) ? " · refund" : ""}${trip ? ` · <span class="trip-tag">${icon("luggage")}${esc(trip.name || "Trip")}</span>` : ""}</div></span>
      <span class="num">${money(r.total)}</span></button>`;
  }).join("")}${inPeriod.length > 40 ? `<p class="small muted">Showing the newest 40 of ${inPeriod.length}.</p>` : ""}</div>`;
  return html;
}

// ── Insights: restaurants and food delivery

const placeOf = (r) => {
  if (categoryOf(r) === "delivery") {
    const m = String(r.notes || "").match(/^Order from (.+)$/m);
    return m ? m[1].trim() : storeName(r);
  }
  return storeName(r);
};
const EAT_COLORS = { restaurant: "var(--orange)", delivery: "var(--teal)" };

function renderRestaurantInsights() {
  const now = new Date();
  const p = state.insightPeriod;
  const { from, label } = periodRange(p);
  const all = state.receipts.filter((r) => ["restaurant", "delivery"].includes(categoryOf(r)));
  const sum = (rs) => rs.reduce((a, r) => a + Number(r.total || 0), 0);
  const count = (rs) => rs.filter((r) => !isReturnRow(r)).length;
  const month = all.filter((r) => sameMonth(fromDay(r.date), now));
  const year = all.filter((r) => fromDay(r.date).getFullYear() === now.getFullYear());
  const inPeriod = all.filter((r) => fromDay(r.date) >= from).sort(byNewest);
  const pTotal = sum(inPeriod), pCount = count(inPeriod);
  let html = `<div class="tiles">
    <div class="tile"><span>This month</span><b>${money(sum(month))}</b></div>
    <div class="tile"><span>Meals this month</span><b>${count(month)}</b></div>
    <div class="tile"><span>Avg meal (${p === "month" ? "this month" : p === "ytd" ? now.getFullYear() : "all time"})</span><b>${money(pCount ? pTotal / pCount : 0)}</b></div>
    <div class="tile"><span>${now.getFullYear()} to date</span><b>${money(sum(year))}</b></div>
  </div>`;
  html += `<div class="chips">${[["month", "This month"], ["ytd", "Year to date"], ["all", "All time"]].map(([k, t]) =>
    `<button class="chip ${p === k ? "on" : ""}" data-action="insight-period" data-period="${k}">${t}</button>`).join("")}</div>`;
  if (!inPeriod.length) {
    return html + `<div class="card empty">${icon("food")}<h3>No restaurant meals ${label}</h3>
      <p class="muted small">Scan a restaurant receipt, or forward an Uber Eats or DoorDash email, and it shows up here.</p></div>`;
  }

  // Eating out vs delivery
  html += `<div class="card"><h2>Eating out vs delivery</h2>${["restaurant", "delivery"].map((c) => {
    const rs = inPeriod.filter((r) => categoryOf(r) === c);
    const t = sum(rs), n = count(rs);
    const pct = pTotal > 0 ? Math.max(0, (t / pTotal) * 100) : 0;
    return `<div class="cat-row"><div class="row"><span class="cat-name" style="color:${EAT_COLORS[c]}">${icon(CATEGORIES[c].icon)}${c === "restaurant" ? "At restaurants" : "Food delivery"}</span>
      <span class="num"><b>${money(t)}</b> <span class="muted small">${Math.round(pct)}%</span></span></div>
      <div class="bar thin"><i style="width:${pct}%;background:${EAT_COLORS[c]}"></i></div>
      <div class="small muted">${n} ${n === 1 ? "meal" : "meals"}${n ? ` · avg ${money(t / n)}` : ""}</div></div>`;
  }).join("")}${(() => {
    const ids = new Set(inPeriod.map((r) => r.id));
    const bags = state.items.filter((i) => ids.has(i.receipt_id) && i.item_type === "bags");
    const t = bags.reduce((a, i) => a + (Number(i.total_price) || 0), 0);
    return bags.length ? `<div class="row util-head"><span class="cat-name" style="color:${FOOD_GROUPS.bags.color}">${icon("bag")}Bag fees</span><span class="num"><b>${money(t)}</b> <span class="muted small">${bags.length} ${bags.length === 1 ? "time" : "times"}</span></span></div>` : "";
  })()}</div>`;

  // Last 6 months
  const trend = [];
  for (let k = 5; k >= 0; k--) {
    const m = addMonths(startOfMonth(now), -k);
    const rs = all.filter((r) => sameMonth(fromDay(r.date), m));
    trend.push({ month: m, parts: { restaurant: Math.max(0, sum(rs.filter((r) => categoryOf(r) === "restaurant"))), delivery: Math.max(0, sum(rs.filter((r) => categoryOf(r) === "delivery"))) } });
  }
  html += `<div class="card"><h2>Last 6 months</h2>${stackedBars(trend, ["restaurant", "delivery"], (k) => EAT_COLORS[k], "Restaurant and delivery spending over six months")}
    <div class="legend"><span><i style="background:var(--orange)"></i>At restaurants</span><span><i style="background:var(--teal)"></i>Food delivery</span></div></div>`;

  // Favorite places
  const places = new Map();
  for (const r of inPeriod) {
    const k = placeOf(r);
    const cur = places.get(k) || { name: k, total: 0, visits: 0, last: r.date, delivery: 0 };
    cur.total += Number(r.total || 0);
    if (!isReturnRow(r)) { cur.visits++; if (categoryOf(r) === "delivery") cur.delivery++; }
    if (r.date > cur.last) cur.last = r.date;
    places.set(k, cur);
  }
  // One place, however the receipt spells it ("Chipotle" and "Chipotle Mexican Grill").
  const list = [...places.values()].sort((a, b) => a.name.length - b.name.length);
  const merged = [];
  for (const v of list) {
    const lower = v.name.toLowerCase();
    const into = merged.find((m) => lower === m.name.toLowerCase() || lower.startsWith(`${m.name.toLowerCase()} `));
    if (into) { into.total += v.total; into.visits += v.visits; into.delivery += v.delivery; if (v.last > into.last) into.last = v.last; }
    else merged.push({ ...v });
  }
  const top = merged.sort((a, b) => b.total - a.total).slice(0, 10);
  html += `<div class="card"><h2>Favorite places</h2>${top.map((v) => {
    const pct = pTotal > 0 ? Math.max(0, (v.total / pTotal) * 100) : 0;
    const how = v.delivery === v.visits ? " · delivered" : v.delivery ? ` · ${v.delivery} delivered` : "";
    return `<div style="margin-bottom:12px"><div class="row"><span><b>${esc(v.name)}</b></span><span class="num"><b>${money(v.total)}</b></span></div>
      <div class="bar thin"><i style="width:${pct}%;background:var(--orange)"></i></div>
      <div class="small muted">${v.visits} ${v.visits === 1 ? "visit" : "visits"} · avg ${money(v.visits ? v.total / v.visits : 0)}${how} · last ${fmtShort(fromDay(v.last))}</div></div>`;
  }).join("")}</div>`;

  // Which days you eat out
  const days = [0, 0, 0, 0, 0, 0, 0], dayN = [0, 0, 0, 0, 0, 0, 0];
  for (const r of inPeriod) { if (isReturnRow(r)) continue; const d = fromDay(r.date).getDay(); days[d] += Number(r.total || 0); dayN[d]++; }
  const order = [1, 2, 3, 4, 5, 6, 0];
  const mx = Math.max(...days, 1);
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const busiest = order.reduce((a, d) => (dayN[d] > dayN[a] || (dayN[d] === dayN[a] && days[d] > days[a]) ? d : a), order[0]);
  html += `<div class="card"><h2>Which days you eat out</h2><div class="day-bars">${order.map((d) =>
    `<div class="day-bar"><div class="col"><i style="height:${Math.round((days[d] / mx) * 100)}%"></i></div><span>${names[d]}</span><b>${dayN[d] || ""}</b></div>`).join("")}</div>
    ${dayN[busiest] ? `<p class="small muted" style="margin:8px 0 0">${["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"][busiest]} are your busiest: ${dayN[busiest]} ${dayN[busiest] === 1 ? "meal" : "meals"}, ${money(days[busiest])}. The number under each day is how many meals.</p>` : ""}</div>`;

  // Meals
  html += `<div class="card"><h2>Meals</h2>${inPeriod.slice(0, 40).map((r) => {
    const c = categoryOf(r);
    const trip = r.trip_id ? tripOf(r.trip_id) : null;
    return `<button class="row ride-row" data-action="open" data-id="${esc(r.id)}"><span><i class="swatch" style="background:${EAT_COLORS[c]}"></i><b>${esc(placeOf(r))}</b>
      <div class="small muted" style="margin-left:18px">${fmtShort(fromDay(r.date))}${c === "delivery" ? ` · ${esc(storeName(r))}` : ""}${isReturnRow(r) ? " · refund" : ""}${r.added_by ? ` · ${esc(r.added_by)}` : ""}${trip ? ` · <span class="trip-tag">${icon("luggage")}${esc(trip.name || "Trip")}</span>` : ""}</div></span>
      <span class="num">${money(r.total)}</span></button>`;
  }).join("")}${inPeriod.length > 40 ? `<p class="small muted">Showing the newest 40 of ${inPeriod.length}.</p>` : ""}</div>`;
  return html;
}

// ── Insights: gas & car maintenance, and simple tabs for the rest

/** A gas or car receipt split into services: [{ kind, amount }]. Tax and fees go with the biggest line. */
function carLines(r) {
  const total = Number(r.total || 0);
  const items = state.items.filter((i) => i.receipt_id === r.id);
  if (!items.length) return [{ kind: carKind(`${r.merchant || ""}\n${r.notes || ""}`), amount: total }];
  const out = new Map();
  let sum = 0, big = null;
  for (const i of items) {
    const k = CAR_TYPES[i.item_type] ? i.item_type : "other";
    const v = Number(i.total_price) || 0;
    out.set(k, (out.get(k) || 0) + v); sum += v;
    if (!big || Math.abs(v) > Math.abs(big.v)) big = { k, v };
  }
  if (big && Math.abs(total - sum) >= 0.01) out.set(big.k, out.get(big.k) + (total - sum));
  return [...out].map(([kind, amount]) => ({ kind, amount }));
}
const daysAgo = (day) => Math.round((startOfDay(new Date()) - fromDay(day)) / 86400000);
function startOfDay(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
const carOf = (r) => (CARS[r.car] ? r.car : "");

function renderCarInsights() {
  const now = new Date();
  const p = state.insightPeriod;
  const { from, label } = periodRange(p);
  const all = state.receipts.filter((r) => categoryOf(r) === "gas");
  const sum = (rs) => rs.reduce((a, r) => a + Number(r.total || 0), 0);
  const year = all.filter((r) => fromDay(r.date).getFullYear() === now.getFullYear());
  const inPeriod = all.filter((r) => fromDay(r.date) >= from).sort(byNewest);
  const pTotal = sum(inPeriod);
  let html = `<div class="tiles">
    <div class="tile"><span>This month</span><b>${money(sum(all.filter((r) => sameMonth(fromDay(r.date), now))))}</b></div>
    <div class="tile"><span>${now.getFullYear()} to date</span><b>${money(sum(year))}</b></div>
    ${CAR_KEYS.map((k) => `<div class="tile"><span>${CARS[k].title} (${now.getFullYear()})</span><b>${money(sum(year.filter((r) => carOf(r) === k)))}</b></div>`).join("")}
  </div>`;
  html += `<div class="chips">${[["month", "This month"], ["ytd", "Year to date"], ["all", "All time"]].map(([k, t]) =>
    `<button class="chip ${p === k ? "on" : ""}" data-action="insight-period" data-period="${k}">${t}</button>`).join("")}</div>`;
  if (!have.cars) html += `<div class="hint"><b>One setup step:</b> in Supabase, open <b>SQL Editor</b>, paste the file <b>cars.sql</b> and click <b>Run</b>, so each receipt can say whose car it's for.</div>`;
  if (!inPeriod.length) {
    return html + `<div class="card empty">${icon("fuel")}<h3>No gas or car receipts ${label}</h3>
      <p class="muted small">Scan a gas station, oil change, car wash or tire shop receipt. Pick whose car it was for, and it shows up here.</p></div>`;
  }

  // By car
  const carKeys = [...CAR_KEYS, ...(inPeriod.some((r) => !carOf(r)) ? [""] : [])];
  html += `<div class="card"><h2>By car</h2>${carKeys.map((k) => {
    const rs = inPeriod.filter((r) => carOf(r) === k);
    const t = sum(rs), n = rs.filter((r) => !isReturnRow(r)).length;
    const fuel = rs.reduce((a, r) => a + carLines(r).filter((l) => l.kind === "fuel").reduce((b, l) => b + l.amount, 0), 0);
    const pct = pTotal > 0 ? Math.max(0, (t / pTotal) * 100) : 0;
    const color = k ? CARS[k].color : "var(--muted)";
    return `<div class="cat-row"><div class="row"><span class="cat-name" style="color:${color}">${icon("car")}${k ? CARS[k].title : "Car not set"}</span>
      <span class="num"><b>${money(t)}</b> <span class="muted small">${Math.round(pct)}%</span></span></div>
      <div class="bar thin"><i style="width:${pct}%;background:${color}"></i></div>
      <div class="small muted">${n} ${n === 1 ? "receipt" : "receipts"} · gas ${money(fuel)} · car care ${money(t - fuel)}</div></div>`;
  }).join("")}${carKeys.includes("") ? `<p class="small muted" style="margin:10px 0 0">Open a receipt and tap <b>Edit</b> to pick whose car it was for.</p>` : ""}</div>`;

  // What it went to
  const byKind = {};
  for (const r of inPeriod) for (const l of carLines(r)) byKind[l.kind] = (byKind[l.kind] || 0) + l.amount;
  const kinds = Object.keys(CAR_TYPES).filter((k) => Math.abs(byKind[k] || 0) >= 0.005).sort((a, b) => byKind[b] - byKind[a]);
  html += `<div class="card"><h2>What it went to</h2>${kinds.map((k) => {
    const pct = pTotal > 0 ? Math.max(0, (byKind[k] / pTotal) * 100) : 0;
    return `<div style="margin-bottom:10px"><div class="row"><span><i class="swatch" style="background:${CAR_TYPES[k].color}"></i>${CAR_TYPES[k].title}</span>
      <span class="num"><b>${money(byKind[k])}</b> <span class="muted small">${Math.round(pct)}%</span></span></div>
      <div class="bar thin"><i style="width:${pct}%;background:${CAR_TYPES[k].color}"></i></div></div>`;
  }).join("")}</div>`;

  // Last 6 months: gas vs car care
  const trend = [];
  for (let k = 5; k >= 0; k--) {
    const m = addMonths(startOfMonth(now), -k);
    let fuel = 0, care = 0;
    for (const r of all.filter((x) => sameMonth(fromDay(x.date), m))) for (const l of carLines(r)) { if (l.kind === "fuel") fuel += l.amount; else care += l.amount; }
    trend.push({ month: m, parts: { fuel: Math.max(0, fuel), care: Math.max(0, care) } });
  }
  const tc = { fuel: CAR_TYPES.fuel.color, care: "var(--accent)" };
  html += `<div class="card"><h2>Last 6 months</h2>${stackedBars(trend, ["fuel", "care"], (k) => tc[k], "Gas and car care spending over six months")}
    <div class="legend"><span><i style="background:${tc.fuel}"></i>Gas</span><span><i style="background:var(--accent)"></i>Car care</span></div></div>`;

  // When each car last had each service (all time)
  const SERVICES = ["oil", "tire_rotation", "wash", "tire_repair", "tires", "brakes", "inspection", "battery"];
  const last = {};
  for (const r of all) {
    if (isReturnRow(r)) continue;
    for (const l of carLines(r)) {
      if (!SERVICES.includes(l.kind)) continue;
      const key = `${carOf(r)}|${l.kind}`;
      if (!last[key] || r.date > last[key]) last[key] = r.date;
    }
  }
  const svcCars = carKeys.filter((c) => c || SERVICES.some((s) => last[`|${s}`]));
  const shown = SERVICES.filter((s) => svcCars.some((c) => last[`${c}|${s}`]));
  html += `<div class="card"><h2>Last service</h2>`;
  if (!shown.length) html += `<p class="small muted" style="margin:0">Add an oil change, car wash or tire receipt and you'll see here when each car last had it done.</p>`;
  else {
    html += `<div class="svc-grid" style="grid-template-columns: 1.3fr ${svcCars.map(() => "1fr").join(" ")}"><span></span>${svcCars.map((c) => `<b style="color:${c ? CARS[c].color : "var(--muted)"}">${c ? CARS[c].title : "Not set"}</b>`).join("")}
      ${shown.map((s) => `<span>${CAR_TYPES[s].title}</span>${svcCars.map((c) => {
        const d = last[`${c}|${s}`];
        if (!d) return `<span class="muted">—</span>`;
        const ago = daysAgo(d);
        const late = s === "oil" && ago > 180;
        return `<span${late ? ' class="late"' : ""}>${fmtShort(fromDay(d))}<small>${ago <= 0 ? "today" : ago < 60 ? `${ago} days ago` : `${Math.round(ago / 30)} months ago`}</small></span>`;
      }).join("")}`).join("")}</div>`;
    if (shown.includes("oil") && svcCars.some((c) => last[`${c}|oil`] && daysAgo(last[`${c}|oil`]) > 180)) html += `<p class="small" style="margin:10px 0 0;color:var(--red)">Over 6 months since an oil change. Check your car's manual for how often it needs one.</p>`;
  }
  html += `</div>`;

  // Receipts
  html += `<div class="card"><h2>Receipts</h2>${inPeriod.slice(0, 40).map((r) => {
    const lines = carLines(r).filter((l) => Math.abs(l.amount) >= 0.005);
    const what = lines.map((l) => CAR_TYPES[l.kind].title).join(", ");
    const c = carOf(r);
    return `<button class="row ride-row" data-action="open" data-id="${esc(r.id)}"><span><i class="swatch" style="background:${c ? CARS[c].color : "var(--muted)"}"></i><b>${esc(storeName(r))}</b>
      <div class="small muted" style="margin-left:18px">${fmtShort(fromDay(r.date))} · ${esc(what)} · ${c ? CARS[c].title : "car not set"}${isReturnRow(r) ? " · refund" : ""}</div></span>
      <span class="num">${money(r.total)}</span></button>`;
  }).join("")}${inPeriod.length > 40 ? `<p class="small muted">Showing the newest 40 of ${inPeriod.length}.</p>` : ""}</div>`;
  return html;
}

/** For categories without item types (Other): totals, stores and receipts. */
function renderSimpleInsights(category) {
  const now = new Date();
  const p = state.insightPeriod;
  const { from, label } = periodRange(p);
  const cat = CATEGORIES[category];
  const all = state.receipts.filter((r) => categoryOf(r) === category);
  const sum = (rs) => rs.reduce((a, r) => a + Number(r.total || 0), 0);
  const inPeriod = all.filter((r) => fromDay(r.date) >= from).sort(byNewest);
  const n = inPeriod.filter((r) => !isReturnRow(r)).length;
  let html = `<div class="tiles">
    <div class="tile"><span>This month</span><b>${money(sum(all.filter((r) => sameMonth(fromDay(r.date), now))))}</b></div>
    <div class="tile"><span>${now.getFullYear()} to date</span><b>${money(sum(all.filter((r) => fromDay(r.date).getFullYear() === now.getFullYear())))}</b></div>
    <div class="tile"><span>All time</span><b>${money(sum(all))}</b></div>
    <div class="tile"><span>Avg receipt (${p === "month" ? "this month" : p === "ytd" ? now.getFullYear() : "all time"})</span><b>${money(n ? sum(inPeriod) / n : 0)}</b></div>
  </div>`;
  html += `<div class="chips">${[["month", "This month"], ["ytd", "Year to date"], ["all", "All time"]].map(([k, t]) =>
    `<button class="chip ${p === k ? "on" : ""}" data-action="insight-period" data-period="${k}">${t}</button>`).join("")}</div>`;
  if (!inPeriod.length) return html + `<div class="card empty">${icon(cat.icon)}<h3>No ${esc(cat.title)} receipts ${label}</h3></div>`;
  const stores = new Map();
  for (const r of inPeriod) { const k = storeName(r); const v = stores.get(k) || { name: k, total: 0, visits: 0 }; v.total += Number(r.total || 0); if (!isReturnRow(r)) v.visits++; stores.set(k, v); }
  const pTotal = sum(inPeriod);
  html += `<div class="card"><h2>By store</h2>${[...stores.values()].sort((a, b) => b.total - a.total).slice(0, 12).map((v) => {
    const pct = pTotal > 0 ? Math.max(0, (v.total / pTotal) * 100) : 0;
    return `<button class="vendor-row" data-action="vendor" data-vendor="${esc(v.name)}"><div class="row"><span><b>${esc(v.name)}</b></span><span class="num"><b>${money(v.total)}</b></span></div>
      <div class="bar thin"><i style="width:${pct}%;background:${cat.color}"></i></div><div class="small muted">${v.visits} ${v.visits === 1 ? "visit" : "visits"}</div></button>`;
  }).join("")}</div>`;
  html += `<div class="card"><h2>Receipts</h2>${inPeriod.slice(0, 40).map((r) => `<button class="row ride-row" data-action="open" data-id="${esc(r.id)}"><span><b>${esc(storeName(r))}</b>
    <div class="small muted">${fmtShort(fromDay(r.date))}${r.added_by ? ` · ${esc(r.added_by)}` : ""}${r.notes ? ` · ${esc(String(r.notes).split("\n")[0].slice(0, 40))}` : ""}</div></span><span class="num">${money(r.total)}</span></button>`).join("")}</div>`;
  return html;
}

/** Groceries: beer vs wine vs spirits, from item lines (and liquor store receipts with no item lines). */
function alcoholCard(receipts) {
  const ids = new Set(receipts.map((r) => r.id));
  const by = {};
  let total = 0, bottles = 0;
  const withItems = new Set();
  for (const i of state.items) {
    if (!ids.has(i.receipt_id) || i.item_type !== "alcohol") continue;
    withItems.add(i.receipt_id);
    const k = ALCOHOL_TYPES[alcoholKind(i.description)] ? alcoholKind(i.description) : "other";
    const v = Number(i.total_price) || 0;
    by[k] = (by[k] || 0) + v; total += v; if (v > 0) bottles++;
  }
  for (const r of receipts) {
    if (withItems.has(r.id) || !LIQUOR_STORE.test(r.merchant || "")) continue;
    if (state.items.some((i) => i.receipt_id === r.id)) continue;
    const v = Number(r.total) || 0;
    by.store = (by.store || 0) + v; total += v;
  }
  if (Math.abs(total) < 0.005) return "";
  const TYPES = { ...ALCOHOL_TYPES, store: { title: "Liquor store, items not listed", color: "#b9a99a" } };
  const keys = Object.keys(TYPES).filter((k) => Math.abs(by[k] || 0) >= 0.005).sort((a, b) => by[b] - by[a]);
  return `<div class="card"><h2>Beer, wine &amp; liquor</h2>
    <div class="row" style="margin-bottom:10px"><span class="muted small">${bottles ? `${bottles} ${bottles === 1 ? "item" : "items"}` : ""}</span><span class="num"><b>${money(total)}</b></span></div>
    ${keys.map((k) => {
      const pct = total > 0 ? Math.max(0, (by[k] / total) * 100) : 0;
      return `<div style="margin-bottom:10px"><div class="row"><span><i class="swatch" style="background:${TYPES[k].color}"></i>${TYPES[k].title}</span>
        <span class="num"><b>${money(by[k])}</b> <span class="muted small">${Math.round(pct)}%</span></span></div>
        <div class="bar thin"><i style="width:${pct}%;background:${TYPES[k].color}"></i></div></div>`;
    }).join("")}
    <p class="small muted" style="margin:4px 0 0">From grocery and liquor store receipts. Drinks at restaurants stay in Restaurants.</p></div>`;
}

function renderItemInsights(category) {
  const p = state.insightPeriod;
  const g = itemStats(category, p);
  const isGrocery = category === "grocery";
  const word = { grocery: "grocery", houseware: "houseware", shopping: "shopping", pharmacy: "pharmacy", travel: "travel" }[category];
  const typeWord = { grocery: "Food types", houseware: "Houseware types", shopping: "Clothes, shoes & beauty", pharmacy: "Health spending", travel: "Travel types" }[category];
  const pageIcon = { grocery: "apple", houseware: "home", shopping: "shirt", pharmacy: "pill", travel: "plane" }[category];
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
    return html + `<div class="card empty">${icon(pageIcon)}<h3>No ${word} receipts ${periodRange(p).label}</h3>
      <p class="muted small">Scan a ${word} receipt and its items will show up here ${isGrocery ? "by food type" : "by type and store"}.</p></div>`;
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
  if (g.coupons) html += `<div class="row util-head"><span><i class="swatch" style="background:${COUPON_COLOR}"></i><b>Saved with coupons &amp; discounts</b></span>
      <span class="num"><b style="color:${COUPON_COLOR}">−${money(g.saved)}</b> <span class="muted small">${g.coupons} ${g.coupons === 1 ? "coupon" : "coupons"}</span></span></div>
      <p class="small muted" style="margin:2px 0 8px">The amounts above are before coupons. You paid ${money(g.itemSpend - g.saved)} for these items.</p>`;
  html += `<p class="small muted" style="margin:6px 0 0">${g.withItems} of ${g.receipts.length} ${word} ${g.receipts.length === 1 ? "receipt has" : "receipts have"} item details.
    ${g.withItems < g.receipts.length ? "Receipts without items aren't in this breakdown. Open one and tap Edit to add items." : ""}</p></div>`;

  if (isGrocery) html += alcoholCard(g.receipts);
  if (isGrocery) html += wasteCard(g.receipts);

  // Trend by type
  if (g.trendKeys.length) {
    html += `<div class="card"><h2>${typeWord}, last 6 months</h2>
      ${stackedBars(g.trend, g.trendKeys, (k) => g.types[k].color, `${word} spending by type over the last six months`)}
      <div class="legend">${g.trendKeys.map((k) => `<span><i style="background:${g.types[k].color}"></i>${g.types[k].title}</span>`).join("")}</div></div>`;
  }

  // Itemized purchases (houseware) / top items (groceries)
  if (!isGrocery && g.recent.length) {
    html += `<div class="card"><h2>Items bought</h2>${g.recent.map((i) => {
      const f = g.types[i.item_type] || g.types.other;
      return `<div class="row" style="padding:7px 0;align-items:flex-start"><span><i class="swatch" style="background:${f.color}"></i>${esc(i.description)}
        <div class="small muted" style="margin-left:18px">${esc(storeName(i.receipt))} · ${fmtShort(fromDay(i.receipt.date))} · ${f.title}${Number(i.total_price) < 0 ? " · returned" : ""}</div></span>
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
      <div class="small muted">${v.visits} ${v.visits === 1 ? noun : noun + "s"} · avg ${money(v.visits ? v.total / v.visits : 0)} · last ${fmtShort(fromDay(v.last))}</div></button>`;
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
    v.ytd += amt; if (!isReturnRow(r)) v.visits += 1;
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
    const visits = inYear.filter((r) => fromDay(r.date).getMonth() === m && !isReturnRow(r)).length;
    months.push({ month: d, parts: { v: total }, total, visits });
  }
  const ytd = months.reduce((s, m) => s + m.total, 0);
  const visits = inYear.filter((r) => !isReturnRow(r)).length;
  const monthTotal = months[state.month.getMonth()].total;
  const now = new Date();
  const shown = months.filter((m) => m.total > 0);

  const ids = new Set(all.map((r) => r.id));
  const itemCats = ITEMIZED;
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

    <div class="section-title">Privacy</div>
    <div class="form"><div class="field privacy-field">${icon("shield")}<span class="small">Card numbers (even the last 4 digits), bank and routing numbers, utility and other account numbers, Social Security numbers, birth dates and ID numbers are <b>removed before anything is saved</b>.</span></div>
      <button class="field link" data-action="privacy-clean" style="width:100%">Clean up everything already saved</button></div>
    <p class="footnote">Bills and documents that show an account or ID number aren't kept, only their store, amounts and items. In Outlook, bank and card statements, tax forms and sign-in codes are never read. Only the two of you can sign in, and pictures are private links that expire.</p>

    <div class="section-title">Data</div>
    <div class="form">
      <button class="field link" data-action="sync" style="width:100%">Sync now</button>
      <button class="field link" data-action="export" style="width:100%">Export receipts (CSV for Excel)</button>
      <button class="field link" data-action="export-items" style="width:100%">Export itemized purchases (CSV)</button>
    </div>
    <p class="footnote">${state.receipts.length} receipts saved.</p>
    <p></p><button class="btn danger" data-action="signout">Sign Out</button>
    <p class="credit">Created by Pinku Ben’s Industries<br>and Ohh Pinkesh Bhai’s Imagination</p>`;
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
  if (!d.existing && d.tripId === undefined && !state.tripsError) {
    const trip = tripForDate(d.date);
    d.tripId = trip?.id || null;
    d.tripAuto = !!trip;
  }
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
    ${d.riskyFile && !d.existing ? `<div class="hint privacy">${icon("shield")} For your privacy, this ${d.blobExt === "pdf" || d.sourceExt === "pdf" ? "PDF" : d.sourceExt === "html" ? "email" : "picture"} won't be saved: it shows an account, bank or ID number. The store, amounts and items are saved, with those numbers removed.</div>` : ""}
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
      <div class="field"><label style="flex:1">${icon("undo")} Return or refund</label>
        <label class="switch"><input type="checkbox" data-action="return-toggle" ${d.isReturn ? "checked" : ""}><span></span></label></div>
      ${carField(d)}
      ${tripFields(d)}
    </div>
    ${d.tripAuto && d.tripId && tripOf(d.tripId) ? `<p class="footnote">${icon("luggage")} Added to the trip <b>${esc(tripOf(d.tripId).name)}</b> because the date falls on it. Change it above if that's wrong.</p>` : ""}
    <div id="f-return">${returnBlock(d)}</div>
    <div class="section-title">Amounts</div>
    <div class="form">
      <div class="field"><label>Currency</label><select id="f-cur">${Object.entries(CURRENCIES).map(([code, name]) =>
        `<option value="${code}" ${code === (d.currency || "USD") ? "selected" : ""}>${code} · ${name}</option>`).join("")}</select></div>
      <div class="field"><label id="f-total-label"><b>${d.isReturn ? "Refund" : "Total"}</b></label><span class="prefix cur-sym">${esc(symbolFor(d.currency || "USD"))}</span><input id="f-total" inputmode="decimal" placeholder="0.00" value="${d.total ? Number(d.total).toFixed(2) : ""}"></div>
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
  linkByReceiptNumber(d);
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
  const bagsOnly = !types && !d.keepItems;
  if (bagsOnly && !(d.items || []).some((it) => !it.removed && it.item_type === "bags")) return "";
  const items = (d.items || []).filter((it) => !it.removed && (!bagsOnly || it.item_type === "bags"));
  const isGrocery = d.category === "grocery";
  const others = MOVABLE.includes(d.category) ? MOVABLE.filter((c) => c !== d.category) : [];
  const options = (sel) => Object.keys(types).map((k) => `<option value="${k}" ${sel === k ? "selected" : ""}>${types[k].title}</option>`).join("")
    + others.map((c) => { const t = typesFor(c); return `<optgroup label="Counts in ${esc(CATEGORIES[c].title)}">${Object.keys(t).filter((k) => k !== "bags").map((k) =>
      `<option value="${c}:${k}" ${sel === `${c}:${k}` ? "selected" : ""}>${esc(CATEGORIES[c].title)} · ${t[k].title}</option>`).join("")}</optgroup>`; }).join("");
  if (bagsOnly) {
    return `<div class="section-title">Bag fees</div><div class="form" id="f-items">${(d.items || []).map((it, i) => it.removed || it.item_type !== "bags" ? "" : `<div class="item-edit" data-row="${i}">
      <div class="grow"><div class="item-name">${esc(it.description)}</div><div class="small muted">Bag fee</div></div>
      <span class="num">${formatIn(it.total_price, d.currency || "USD")}</span>
      <button type="button" class="item-x" data-action="remove-item" data-idx="${i}" aria-label="Remove bag fee">${icon("x")}</button></div>`).join("")}</div>
      <p class="footnote">Bag fees show up in Insights under Restaurants &amp; Delivery.</p>`;
  }
  const itemsTotal = items.reduce((s, it) => s + Number(it.total_price || 0), 0);
  return `<div class="section-title">Items (${items.length})</div>
    <div class="form" id="f-items">${(d.items || []).map((it, i) => it.removed ? "" : `<div class="item-edit" data-row="${i}">
      <div class="grow"><div class="item-name">${esc(it.description)}</div>
        ${it.seller ? `<div class="small muted">Sold by ${esc(it.seller)}</div>` : ""}
        ${d.isReturn && it.matchName ? `<div class="small match">${icon("undo")} Matches ${esc(it.matchName)}</div>` : d.isReturn && d.returnOf ? `<div class="small muted">Not matched to an item on the purchase</div>` : ""}
        ${types ? `<select data-item-type="${i}" aria-label="${isGrocery ? "Food type" : "Houseware type"}">${options(it.item_type)}</select>` : ""}</div>
      ${types && !d.isReturn ? `<div class="item-price-edit">
        <span class="sign ${Number(it.total_price) < 0 ? "neg" : ""}">${Number(it.total_price) < 0 ? "−" : ""}${esc(symbolFor(d.currency || "USD"))}</span><input data-item-price="${i}" inputmode="decimal" aria-label="Price of ${esc(it.description)}" value="${Math.abs(Number(it.total_price) || 0).toFixed(2)}">
        <button type="button" class="coupon-toggle ${it.item_type === "coupons" ? "on" : ""}" data-action="toggle-coupon" data-idx="${i}" aria-pressed="${it.item_type === "coupons"}">${icon("ticket")} Coupon</button></div>`
        : `<span class="num">${d.isReturn ? "−" : ""}${formatIn(it.total_price, d.currency || "USD")}</span>`}
      <button type="button" class="item-x" data-action="remove-item" data-idx="${i}" aria-label="Remove item">${icon("x")}</button>
    </div>`).join("")}
      <div class="item-add"><input id="f-new-item" placeholder="Add an item" autocapitalize="sentences">
        <span class="prefix">${esc(symbolFor(d.currency || "USD"))}</span><input id="f-new-price" inputmode="decimal" placeholder="0.00">
        <button type="button" class="link" data-action="add-item">Add</button></div>
      ${types && !d.isReturn ? `<div class="coupon-add"><button type="button" class="btn small-btn" data-action="add-coupon">${icon("ticket")} Add coupon</button>
        <span class="small muted">Type its name and amount in the box above first, or tap to add one and fill it in.</span></div>` : ""}
    </div>
    <p class="footnote">${items.length ? `Items add up to ${formatIn(itemsTotal, d.currency || "USD")}${items.some((x) => x.item_type === "coupons") ? `, after ${formatIn(-items.filter((x) => x.item_type === "coupons").reduce((a, x) => a + Number(x.total_price || 0), 0), d.currency || "USD")} in coupons` : ""}. ` : ""}${types && !d.isReturn ? "Tap a price to fix it. Tap <b>Coupon</b> on any line that is a coupon or discount, and it becomes a negative amount. " : ""}${types ? `${isGrocery ? "Food types" : "Types"} are guessed from the item names. Change any that look wrong, or remove lines that aren't items.` : "Remove any lines that aren't items."}${others.length ? ` To count an item somewhere else (a sweater bought at Costco goes in Shopping), pick it under <b>Counts in…</b> in its list.` : ""}</p>`;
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
      ${r.trip_id && tripOf(r.trip_id) ? `<button class="field link-card" data-action="trip-open" data-id="${esc(r.trip_id)}"><label>${icon("luggage")} Trip</label><span class="grow" style="text-align:right">${esc(tripOf(r.trip_id).name)} · ${esc(TRIP_BUCKETS[tripBucket(r)].title)}</span>${icon("right")}</button>` : ""}
    </div><p></p>
    <div class="form">
      <div class="field"><label><b>Total</b></label><span style="flex:1;text-align:right" class="num"><b>${money(r.total)}</b></span></div>
      ${(r.currency || "USD") !== "USD" && r.original_total != null ? `<div class="field"><label>On the receipt</label><span style="flex:1;text-align:right" class="num">${formatIn(r.original_total, r.currency)}</span></div>
      <div class="field"><label>Rate used</label><span style="flex:1;text-align:right" class="num small">1 ${esc(r.currency)} = ${Number(r.exchange_rate || 0).toFixed(4)} USD</span></div>` : ""}
      ${Number(r.tax) > 0 ? `<div class="field"><label>Tax</label><span style="flex:1;text-align:right" class="num">${money(r.tax)}</span></div>
      <div class="field"><label>Before tax</label><span style="flex:1;text-align:right" class="num">${money(r.total - r.tax)}</span></div>` : ""}
    </div>
    ${detailReturns(r)}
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

// ── Food waste: how much of a grocery item was thrown out (none, ¼, ½, ¾ or all) and what that cost

const COUPON_COLOR = "#2e9e6a";
const WASTE_STEPS = [[0, "None"], [0.25, "¼"], [0.5, "½"], [0.75, "¾"], [1, "All"]];
const NOT_FOOD = new Set(["household", "bags"]);
/** Grocery food (not paper towels or bag fees) can be marked as wasted. */
function canWaste(i, r) {
  if (!have.waste || isReturnRow(r)) return false;
  const p = itemPlace(i, r);
  return p.cat === "grocery" && !NOT_FOOD.has(p.type) && Number(i.total_price) > 0;
}
const wastedOf = (i) => Math.min(1, Math.max(0, Number(i.wasted) || 0));
const wasteValue = (i) => Math.round(wastedOf(i) * (Number(i.total_price) || 0) * 100) / 100;
const wasteLabel = (f) => (WASTE_STEPS.find(([v]) => Math.abs(v - f) < 0.01) || [0, `${Math.round(f * 100)}%`])[1];
function wasteControl(i) {
  const f = wastedOf(i);
  return `<div class="waste-row" data-waste-row="${esc(i.id)}">
    <span class="small ${f ? "waste-on" : "muted"}">${icon("trash")} Wasted</span>
    <div class="waste-steps">${WASTE_STEPS.map(([v, t]) => `<button type="button" class="${Math.abs(v - f) < 0.01 ? "on" : ""}" data-action="waste-set" data-id="${esc(i.id)}" data-f="${v}" aria-label="Wasted ${t === "None" ? "none" : t}">${t}</button>`).join("")}</div>
    ${f ? `<span class="small num waste-on">−${money(wasteValue(i))}</span>` : ""}</div>`;
}
async function setWaste(id, f) {
  const i = state.items.find((x) => x.id === id);
  if (!i || !have.waste) return;
  const before = { wasted: i.wasted, wasted_at: i.wasted_at, wasted_by: i.wasted_by };
  const patch = f > 0 ? { wasted: f, wasted_at: new Date().toISOString(), wasted_by: prefs.name || null } : { wasted: null, wasted_at: null, wasted_by: null };
  Object.assign(i, patch);
  refreshWasteViews(id);
  const { error } = await sb.from("receipt_items").update(patch).eq("id", id);
  if (error) {
    Object.assign(i, before);
    refreshWasteViews(id);
    toast(/wasted/.test(error.message || "") ? "Run waste.sql in Supabase first (see the setup steps)." : `Couldn't save: ${error.message}`);
    return;
  }
  saveCache();
  toast(f > 0 ? `Marked ${wasteLabel(f)} wasted (${money(wasteValue(i))})` : "Not wasted");
}
function refreshWasteViews(id) {
  const i = state.items.find((x) => x.id === id);
  document.querySelectorAll(`[data-waste-row="${CSS.escape(id)}"]`).forEach((el) => { el.outerHTML = wasteControl(i); });
  if (state.tab === "insights" && state.insight === "groceries") { if (sheet.hidden) render(); else state.pendingRender = true; }
}

/** A list of recent groceries to mark what was thrown out. */
function openWasteLog() {
  const since = new Date(); since.setDate(since.getDate() - 45);
  const receipts = state.receipts.filter((r) => fromDay(r.date) >= startOfDay(since) && !isReturnRow(r)).sort(byNewest);
  const groups = receipts.map((r) => ({ r, items: state.items.filter((i) => i.receipt_id === r.id && canWaste(i, r)) })).filter((g) => g.items.length);
  openSheet(`<div class="inner">
    <div class="sheet-bar"><span></span><h2>Mark wasted food</h2><button class="link" data-action="close">Done</button></div>
    <p class="small muted" style="margin:0 4px 12px">Groceries from the last 45 days. For anything that went bad or got thrown out, pick how much: ¼, ½, ¾ or All. It saves right away for both of you. Pick <b>None</b> to undo.</p>
    ${groups.length ? groups.map(({ r, items }) => `<div class="section-title">${esc(storeName(r))} · ${fmtShort(fromDay(r.date))}</div>
      <div class="card">${items.map((i) => `<div class="row" style="padding:4px 0 0"><span class="desc">${esc(i.description)}</span><span class="num">${money(i.total_price)}</span></div>${wasteControl(i)}`).join("")}</div>`).join("")
      : `<div class="card empty">${icon("cart")}<h3>No grocery items in the last 45 days</h3><p class="muted small">Only grocery receipts with item details can be marked. Open a receipt and tap Edit to add items.</p></div>`}
  </div>`);
}

/** Groceries tab: what was thrown out, and what it cost. */
function wasteCard(receipts) {
  if (!have.waste) return `<div class="card"><h2>Food waste</h2><p class="small muted" style="margin:0">One setup step: in Supabase, open <b>SQL Editor</b>, paste the file <b>waste.sql</b> and click <b>Run</b>. Then you can mark food that went to waste.</p></div>`;
  const byId = new Map(receipts.map((r) => [r.id, r]));
  const food = state.items.filter((i) => byId.has(i.receipt_id) && canWaste(i, byId.get(i.receipt_id)));
  const wasted = food.filter((i) => wastedOf(i) > 0);
  const foodSpend = food.reduce((a, i) => a + (Number(i.total_price) || 0), 0);
  const lost = wasted.reduce((a, i) => a + wasteValue(i), 0);
  let html = `<div class="card"><div class="row"><h2 style="margin:0">Food waste</h2><button class="btn small-btn" data-action="waste-log">${icon("trash")} Mark wasted food</button></div>`;
  if (!wasted.length) {
    return html + `<p class="small muted" style="margin:10px 0 0">Nothing marked yet. When food goes bad or gets thrown out, tap <b>Mark wasted food</b> (or open the receipt) and pick how much: ¼, ½, ¾ or All. Track It works out what it cost.</p></div>`;
  }
  const pct = foodSpend > 0 ? (lost / foodSpend) * 100 : 0;
  const portions = wasted.reduce((a, i) => a + wastedOf(i), 0);
  html += `<div class="tiles" style="margin:12px 0 4px">
      <div class="tile"><span>Thrown out</span><b>${money(lost)}</b></div>
      <div class="tile"><span>Of food bought</span><b>${pct < 1 && pct > 0 ? "<1" : Math.round(pct)}%</b></div>
      <div class="tile"><span>Items</span><b>${wasted.length}</b></div>
      <div class="tile"><span>Whole items' worth</span><b>${portions % 1 ? portions.toFixed(2).replace(/0$/, "") : portions}</b></div>
    </div>`;
  // By food type
  const byType = {};
  for (const i of wasted) { const t = itemPlace(i, byId.get(i.receipt_id)).type; const k = FOOD_GROUPS[t] ? t : "other"; byType[k] = (byType[k] || 0) + wasteValue(i); }
  const keys = Object.keys(byType).sort((a, b) => byType[b] - byType[a]);
  html += `<div class="section-sub">By food type</div>${keys.map((k) => {
    const p = lost > 0 ? (byType[k] / lost) * 100 : 0;
    return `<div style="margin-bottom:10px"><div class="row"><span><i class="swatch" style="background:${FOOD_GROUPS[k].color}"></i>${FOOD_GROUPS[k].title}</span><span class="num"><b>${money(byType[k])}</b> <span class="muted small">${Math.round(p)}%</span></span></div>
      <div class="bar thin"><i style="width:${p}%;background:${FOOD_GROUPS[k].color}"></i></div></div>`;
  }).join("")}`;
  // Most wasted
  const byName = new Map();
  for (const i of wasted) {
    const key = String(i.description || "").trim().toLowerCase();
    const v = byName.get(key) || { name: String(i.description || "").trim(), times: 0, value: 0, amounts: [] };
    v.times++; v.value += wasteValue(i); v.amounts.push(wasteLabel(wastedOf(i)));
    byName.set(key, v);
  }
  const top = [...byName.values()].sort((a, b) => b.value - a.value).slice(0, 8);
  html += `<div class="section-sub">Most wasted</div>${top.map((v) => `<div class="row" style="padding:5px 0"><span><span class="desc">${esc(v.name)}</span>
    <div class="small muted">${v.times} ${v.times === 1 ? "time" : "times"} · ${v.amounts.slice(0, 4).join(", ")}${v.amounts.length > 4 ? "…" : ""}</div></span><span class="num waste-on">${money(v.value)}</span></div>`).join("")}`;
  // Last 6 months
  const now = new Date();
  const trend = [];
  for (let k = 5; k >= 0; k--) {
    const m = addMonths(startOfMonth(now), -k);
    let v = 0;
    for (const i of state.items) {
      if (!(wastedOf(i) > 0)) continue;
      const r = state.receipts.find((x) => x.id === i.receipt_id);
      if (r && canWaste(i, r) && sameMonth(fromDay(r.date), m)) v += wasteValue(i);
    }
    trend.push({ month: m, parts: { waste: v } });
  }
  if (trend.some((t) => t.parts.waste > 0)) html += `<div class="section-sub">Last 6 months</div>${stackedBars(trend, ["waste"], () => "var(--red)", "Value of food thrown out each month")}`;
  html += `<p class="small muted" style="margin:8px 0 0">Counted by when the food was bought. Cost = the item's price × how much was thrown out.</p></div>`;
  return html;
}

function detailItems(receiptId) {
  return `<div id="d-items">${detailItemsInner(receiptId)}</div>`;
}
function detailItemsInner(receiptId) {
  const items = state.items.filter((i) => i.receipt_id === receiptId);
  if (!items.length) return "";
  const r = state.receipts.find((x) => x.id === receiptId);
  const category = r ? categoryOf(r) : "grocery";
  const back = new Map();
  for (const x of state.items) if (x.return_of_item) back.set(x.return_of_item, x);
  return `<div class="section-title">Items (${items.length})</div><div class="card">${items.map((i) => {
    const f = typeInfo(category, i.item_type);
    const moved = splitType(i.item_type, category).cat !== category ? splitType(i.item_type, category).cat : "";
    const ret = back.get(i.id);
    const retDate = ret && state.receipts.find((x) => x.id === ret.receipt_id)?.date;
    return `<div class="row ${ret ? "returned" : ""}" style="padding:5px 0"><span><i class="swatch" style="background:${f.color}"></i><span class="desc">${esc(i.description)}</span>
      <span class="muted small">· ${f.title}${moved ? ` · counts in ${esc(CATEGORIES[moved].title)}` : ""}</span>${ret ? ` <span class="ret-tag">${icon("undo")} Returned${retDate ? ` ${fmtShort(fromDay(retDate))}` : ""}</span>` : ""}</span><span class="num">${money(i.total_price)}</span></div>
      ${r && canWaste(i, r) ? wasteControl(i) : ""}`;
  }).join("")}${r && items.some((i) => canWaste(i, r)) ? `<p class="small muted" style="margin:8px 0 0">Threw some of it out? Tap <b>Wasted</b> under the item and pick how much.</p>` : ""}</div>`;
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
  if (!(a?.total > 0) && !(a?.total < 0) && !(a?.items?.length) && !a?.merchant) return false;
  const text = a.text || "";
  const parsed = parseReceipt(text.split("\n"));
  const known = knownMerchant(text);
  d.merchant = known?.name || tidyName(a.merchant) || parsed.merchant || d.merchant || "";
  d.date = validDay(a.date) || (parsed.date ? toDay(parsed.date) : d.date);
  d.total = a.total > 0 ? a.total : 0;
  d.tax = a.tax ?? parsed.tax ?? 0;
  d.category = a.receiptType === "receipt.gas" ? "gas" : rideService(text) ? "rides" : a.tip > 0 ? "restaurant" : guessCategory(text);
  d.rawText = clean(text);
  d.riskyFile = riskyDocument(text);
  d.currency = isSupported(a.currency) ? a.currency.toUpperCase() : detectCurrency(text);
  d.items = (a.items || []).filter((i) => i.description).map((i) => ({
    description: tidyName(i.description), quantity: i.quantity ?? null,
    total_price: Number(i.totalPrice ?? (i.price != null ? i.price * (i.quantity || 1) : 0)) || 0,
    item_type: classifyItem(i.description, d.category),
  }));
  applyDelivery(d, `${text}\n${a.merchant || ""}`, a.merchant);
  applyAmazon(d, text);
  applyWegmans(d, text);
  finishReading(d, text, a.total);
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
  finishReading(d, d.rawText, null);
  d.riskyFile = riskyDocument(lines.join("\n"));
  d.rawText = clean(d.rawText);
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
  d.riskyFile = parts.some((p) => p.riskyFile);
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
    total: rideService(`${item.subject || ""}\n${text}`) ? (parseRide(text).total || p.total) : p.total,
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
      if (d.isRide) { /* Uber or Lyft ride: already sorted out */ }
      else if (hints.delivery) { d.category = "delivery"; d.merchant = hints.delivery; d.items = []; }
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
    const returnText = `${item.subject || ""}\n${item.body_text || ""}\n${d.rawText || ""}`;
    if (d.isReturn || readReturn(returnText).isReturn) applyReturn(d, returnText, null);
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
  if (d.isReturn && !state.returnsReady) return fail("Returns need one setup step first: in Supabase, run the file returns.sql in the SQL Editor.");
  const sign = d.isReturn ? -1 : 1;
  const id = d.existing?.id || crypto.randomUUID();
  const row = {
    merchant: $("#f-merchant").value.trim() || null,
    date: $("#f-date").value || toDay(new Date()),
    total: sign * usd(amount),
    tax: sign * usd(taxAmount),
    category: $("#f-cat .on")?.dataset.cat || "other",
    notes: clean($("#f-notes").value.trim()) || null,
    currency,
    exchange_rate: rate,
    original_total: currency === "USD" ? null : sign * amount,
    original_tax: currency === "USD" ? null : sign * taxAmount,
  };
  if (state.returnsReady) { row.is_return = !!d.isReturn; row.return_of = d.isReturn ? d.returnOf || null : null; }
  if (have.cars && $("#f-car")) row.car = row.category === "gas" ? $("#f-car").value || null : null;
  if (have.trips && !state.tripsError && $("#f-trip")) { row.trip_id = $("#f-trip").value || null; row.trip_kind = row.trip_id ? $("#f-trip-kind")?.value || null : null; }
  const bucket = sb.storage.from(CONFIG.imageBucket);
  showBusy("Saving…");
  try {
    const keepAll = ITEMIZED.has(row.category) || d.keepItems;
    const keptItems = (d.items || []).filter((i) => !i.removed && (keepAll || i.item_type === "bags")).map((i) => {
          const original = sign * Math.abs(Number(i.total_price) || 0) * (d.isReturn ? 1 : Math.sign(Number(i.total_price) || 1));
          const out = {
            id: i.id || crypto.randomUUID(), receipt_id: id, description: clean(i.description), quantity: i.quantity ?? null,
            original_price: currency === "USD" ? null : original, total_price: usd(original),
            item_type: (() => { const t = splitType(i.item_type, row.category); return !i.item_type ? classifyItem(i.description, row.category) : t.cat === row.category ? t.type : i.item_type; })(),
          };
          if (state.returnsReady) out.return_of_item = d.isReturn ? i.return_of_item || null : null;
          return out;
        });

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
        // Items keep their ids, so a return that points at one of them stays linked.
        const keep = keptItems.map((i) => i.id);
        let del = sb.from("receipt_items").delete().eq("receipt_id", id);
        if (keep.length) del = del.not("id", "in", `(${keep.join(",")})`);
        const gone = await del;
        if (gone.error) throw gone.error;
        state.items = state.items.filter((i) => i.receipt_id !== id || keep.includes(i.id));
        await insertItems(keptItems, true);
      }
    } else {
      myNewIds.add(id);
      let image_path = null;
      if (d.riskyFile) {
        // For privacy: this picture or PDF shows a bank, account or ID number, so only the amounts are kept.
      } else if (d.sourcePath) {
        image_path = photoPathFor(id, row, d.sourceExt || "pdf");
        const copied = await bucket.copy(d.sourcePath, image_path);
        if (copied.error) image_path = null;
      } else if (d.blob) {
        image_path = photoPathFor(id, row, d.blobExt || "jpg");
        const up = await bucket.upload(image_path, d.blob, { contentType: d.blobExt === "pdf" ? "application/pdf" : "image/jpeg", upsert: true });
        if (up.error) throw up.error;
        if (d.thumbBlob) await bucket.upload(`${id}/thumbnail.jpg`, d.thumbBlob, { contentType: "image/jpeg", upsert: true });
      }
      const full = { id, ...row, image_path, raw_text: clean(d.rawText) || null, added_by: whoAmI() || null };
      const { error } = await sb.from("receipts").insert(full);
      if (error) throw error;
      upsertLocal({ ...full, created_at: new Date().toISOString() });
      await insertItems(keptItems);
      if (d.inboxId) {
        await sb.from("inbox").update({ status: "saved", receipt_id: id, body_text: null }).eq("id", d.inboxId);
        state.inbox = state.inbox.filter((x) => x.id !== d.inboxId);
        // The email's own copies aren't needed any more (the receipt keeps its own copy, if any).
        const paths = [...(d.inboxItem?.files || []).map((f) => f.path), d.inboxItem?.html_path].filter(Boolean);
        if (paths.length) bucket.remove(paths);
      }
    }
    hideBusy();
    closeSheet();
    const linked = d.isReturn && d.returnOf && state.receipts.find((r) => r.id === d.returnOf);
    toast(d.isReturn ? `Return saved · ${money(row.total)}${linked ? ` · linked to ${storeName(linked)} ${fmtShort(fromDay(linked.date))}` : ""}`
      : d.existing ? "Receipt updated" : `Saved ${row.merchant || "receipt"} · ${money(row.total)}`);
    render();
    if (d.queued && shotQueue.length) setTimeout(nextShot, 700);
  } catch (error) {
    hideBusy();
    fail(`Couldn't save: ${error.message}`);
  }
}

async function insertItems(rows, upsert = false) {
  if (!rows.length) return;
  const q = sb.from("receipt_items");
  const { data, error } = await (upsert ? q.upsert(rows, { onConflict: "id" }) : q.insert(rows)).select(ITEM_COLUMNS);
  if (error) throw error;
  for (const row of data || rows) {
    const i = state.items.findIndex((x) => x.id === row.id);
    if (i >= 0) state.items[i] = row; else state.items.push(row);
  }
  saveCache();
}

async function deleteReceipt(id) {
  const r = state.receipts.find((x) => x.id === id);
  if (!r || !confirm(`Delete ${storeName(r)} (${money(r.total)}) for both of you?`)) return;
  closeSheet();
  state.receipts = state.receipts.filter((x) => x.id !== id);
  const goneItems = new Set(state.items.filter((i) => i.receipt_id === id).map((i) => i.id));
  state.items = state.items.filter((i) => i.receipt_id !== id);
  for (const x of state.receipts) if (x.return_of === id) x.return_of = null;
  for (const i of state.items) if (goneItems.has(i.return_of_item)) i.return_of_item = null;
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
  const rows = ["Date,Store,Category,Type,Total (USD),Tax (USD),Currency,Total on receipt,Exchange rate,Added By,Notes,Photo"];
  for (const r of [...state.receipts].sort((a, b) => (a.date < b.date ? -1 : 1))) {
    const cur = r.currency || "USD";
    rows.push([r.date, quote(storeName(r)), CATEGORIES[categoryOf(r)].title, isReturnRow(r) ? "Return" : "Purchase", Number(r.total).toFixed(2),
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
      const carRow = $("#f-car-row");
      if (carRow) carRow.hidden = draft.category !== "gas";
      const types = typesFor(draft.category);
      if (types) {
        for (const it of draft.items || []) {
          const t = splitType(it.item_type, draft.category);
          if (t.cat !== draft.category && MOVABLE.includes(draft.category)) continue;   // still moved to another category
          if (t.cat === draft.category && t.type !== it.item_type) { it.item_type = t.type; continue; }
          if (it.item_type === "bags") continue;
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
  if (action.startsWith("home-") || action === "go-home") { homeAction(action, el); return; }
  if (action.startsWith("return-") || action === "picker-close") { returnAction(action, el); return; }
  if (action.startsWith("trip-")) { tripAction(action, el); return; }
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
          notes: r.notes || "", rawText: "", note: "", keepItems: /^Amazon order/.test(r.notes || "") || isReturnRow(r),
          items: state.items.filter((i) => i.receipt_id === r.id).map((i) => {
            const price = Math.abs(Number(i.original_price ?? i.total_price) || 0);
            const o = i.return_of_item && state.items.find((x) => x.id === i.return_of_item);
            return { ...i, total_price: isReturnRow(r) ? price : Number(i.original_price ?? i.total_price), matchName: o?.description };
          }),
          itemsLoaded: true, isReturn: isReturnRow(r), returnOf: r.return_of || null, returnInfo: {},
          tripId: r.trip_id || null, tripKind: r.trip_kind || "", car: r.car || "",
        });
        if (isReturnRow(r)) {
          draft.total = Math.abs(Number(draft.total)); draft.tax = Math.abs(Number(draft.tax));
          findReturnCandidates(draft);
          openEditor(draft);
        }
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
    case "waste-set": setWaste(el.dataset.id, Number(el.dataset.f)); break;
    case "waste-log": openWasteLog(); break;
    case "month-pick": {
      const k = el.dataset.key;
      if (state.monthPick.has(k)) state.monthPick.delete(k); else state.monthPick.add(k);
      try { localStorage.setItem("rk-month-pick", JSON.stringify([...state.monthPick])); } catch { /* fine */ }
      render(); break;
    }
    case "month-pick-clear": case "month-pick-all": {
      const keys = [...document.querySelectorAll("[data-action=month-pick]")].map((b) => b.dataset.key);
      const all = el.dataset.action === "month-pick-all" && !keys.every((k) => state.monthPick.has(k));
      state.monthPick = new Set(all ? keys : []);
      try { localStorage.setItem("rk-month-pick", JSON.stringify([...state.monthPick])); } catch { /* fine */ }
      render(); break;
    }
    case "remove-item": {
      const idx = Number(el.dataset.idx);
      if (draft?.items?.[idx]) draft.items[idx].removed = true;
      refreshItemsEditor();
      break;
    }
    case "toggle-coupon": {
      const it = draft?.items?.[Number(el.dataset.idx)];
      if (!it) break;
      const v = Math.abs(Number(it.total_price) || 0);
      if (it.item_type === "coupons") { it.item_type = classifyItem(it.description, draft.category); if (it.item_type === "coupons") it.item_type = "other"; it.total_price = v; }
      else { it.item_type = "coupons"; it.total_price = -v; }
      refreshItemsEditor();
      break;
    }
    case "add-coupon": {
      if (!draft) break;
      const name = $("#f-new-item")?.value.trim() || "Coupon";
      const price = Math.abs(parseAmount($("#f-new-price")?.value) || 0);
      draft.items ||= [];
      draft.items.push({ description: name, quantity: null, total_price: -price, item_type: "coupons" });
      refreshItemsEditor();
      const last = document.querySelectorAll("#f-items [data-item-price]");
      const box = last[last.length - 1];
      if (box && !price) { box.value = ""; box.focus(); }
      break;
    }
    case "add-item": {
      const name = $("#f-new-item")?.value.trim();
      const price = parseAmount($("#f-new-price")?.value);
      if (!name || !draft) { $("#f-new-item")?.focus(); break; }
      draft.items ||= [];
      const type = (price || 0) < 0 ? "coupons" : classifyItem(name, draft.category);
      draft.items.push({ description: name, quantity: null, total_price: type === "coupons" ? -Math.abs(price || 0) : price || 0, item_type: type });
      refreshItemsEditor();
      $("#f-new-item")?.focus();
      break;
    }
    case "privacy-clean": privacyCleanup(true); break;
    case "signout":
      if (confirm("Sign out on this phone? Your receipts stay saved online.")) sb.auth.signOut();
      break;
  }
});

sheet.addEventListener("input", (event) => {
  if (["f-total", "f-rate"].includes(event.target.id)) updateUSD();
  const pi = event.target.dataset?.itemPrice;
  if (pi != null && draft?.items?.[Number(pi)]) {
    const it = draft.items[Number(pi)];
    const v = Math.abs(parseAmount(event.target.value) || 0);
    it.total_price = it.item_type === "coupons" ? -v : v;
  }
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
  if (idx != null && draft?.items?.[Number(idx)]) {
    const it = draft.items[Number(idx)];
    const was = it.item_type;
    it.item_type = event.target.value;
    const v = Math.abs(Number(it.total_price) || 0);
    if (it.item_type === "coupons" && !draft.isReturn) it.total_price = -v;
    else if (was === "coupons") it.total_price = v;
    if ((it.item_type === "coupons") !== (was === "coupons")) refreshItemsEditor();
  }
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
// Returns and refunds: read them, link them to the purchase, and subtract them everywhere
// ─────────────────────────────────────────────────────────────

const isReturnRow = (r) => !!r?.is_return || Number(r?.total) < 0;
const itemsOfReceipt = (id) => state.items.filter((i) => i.receipt_id === id);
function returnsOf(id) { return state.receipts.filter((r) => r.return_of === id); }
function returnedItemIds(exceptReceiptId) {
  return new Set(state.items.filter((i) => i.return_of_item && i.receipt_id !== exceptReceiptId).map((i) => i.return_of_item));
}

/** Clothing check, then return check, after any reading (Azure, phone, email). */
function carField(d) {
  if (!have.cars) return "";
  const car = d.car ?? (d.existing ? "" : defaultCar());
  return `<div class="field" id="f-car-row" ${d.category === "gas" ? "" : "hidden"}><label>${icon("car")} Car</label><select id="f-car">
    <option value="" ${!car ? "selected" : ""}>Not set</option>
    ${CAR_KEYS.map((k) => `<option value="${k}" ${car === k ? "selected" : ""}>${CARS[k].title}</option>`).join("")}</select></div>`;
}

function finishReading(d, text, rawTotal) {
  // Uber and Lyft rides (the tip can make them look like a restaurant).
  const ride = rideService(`${d.merchant || ""}\n${text || ""}`);
  if (ride && ["restaurant", "travel", "other", "rides"].includes(d.category)) {
    d.category = "rides";
    if (!d.merchant || /uber|lyft/i.test(d.merchant)) d.merchant = ride;
    d.items = [];
    // Uber shows "Total $0.00" on a family profile or when credits cover it: use what was actually paid.
    const r = parseRide(text);
    if (r.total > 0) d.total = r.total;   // what was charged, not the biggest line (Lyft has no "Total")
    if (r.date && r.date <= new Date()) d.date = toDay(r.date);
    if (d.rawText) d.rawText = scrubRideAddresses(d.rawText);
    if (r.paidBy && !/paid by/i.test(d.notes || "")) d.notes = [d.notes, `Paid by ${r.paidBy} (family profile)`].filter(Boolean).join("\n");
    d.isRide = true;
  }
  if (["grocery", "houseware", "other"].includes(d.category) && d.items?.length && mostlyShopping(d.items)) {
    d.category = "shopping";
    for (const it of d.items) it.item_type = classifyItem(it.description, "shopping");
  }
  // Liquor stores: groceries, and what's bought there is beer, wine or liquor.
  if (LIQUOR_STORE.test(`${d.merchant || ""}\n${String(text || "").split("\n").slice(0, 6).join(" ")}`) && ["other", "grocery", "restaurant"].includes(d.category)) {
    d.category = "grocery";
    const live = (d.items || []).filter((i) => !i.removed);
    if (!live.length && d.total > 0) d.items = [{ description: "Beer, wine & liquor", quantity: null, total_price: Number(d.total), item_type: "alcohol" }];
    else for (const it of live) if (["other", "drinks", "pantry"].includes(it.item_type || "other") && !/bag|deposit|ice\b|chips|snack/i.test(it.description || "")) it.item_type = "alcohol";
  }
  // Gas and car care: one line per service (gas, oil change, car wash…), so Insights can split them.
  if (d.category === "gas") {
    const live = (d.items || []).filter((i) => !i.removed);
    const kind = carKind(`${d.merchant || ""}\n${text || ""}`);
    if (!live.length && d.total > 0) d.items = [{ description: kind === "fuel" ? "Gas" : CAR_TYPES[kind].title, quantity: null, total_price: Number(d.total), item_type: kind }];
    else for (const it of live) if (!it.item_type || it.item_type === "other") it.item_type = classifyItem(it.description, "gas") === "other" ? kind : classifyItem(it.description, "gas");
  }
  // Travel: one line per flight, stay or rental, so trips can show flights and hotels separately.
  if (d.category === "travel") {
    const kind = travelKind(`${d.merchant || ""}\n${text || ""}`);
    const live = (d.items || []).filter((i) => !i.removed);
    if (!live.length && d.total > 0) d.items = [{ description: d.merchant || "Travel", quantity: null, total_price: Number(d.total), item_type: kind }];
    else for (const it of live) if (!it.item_type || it.item_type === "other") it.item_type = kind;
  }
  sortBagsAndMovedItems(d, text);
  applyReturn(d, text, rawTotal);
}

/** Bag fees get their own type, and on grocery receipts clothes and home goods count where they belong. */
function sortBagsAndMovedItems(d, text) {
  // Coupons and discounts: their own type, and always taken off (negative).
  if (!d.isReturn && (typesFor(d.category) || d.keepItems)) {
    for (const it of (d.items || []).filter((i) => !i.removed)) {
      const price = Number(it.total_price) || 0;
      if (it.item_type === "coupons" || isCoupon(it.description) || (price < 0 && !/return|refund/i.test(it.description || ""))) {
        it.item_type = "coupons";
        it.total_price = -Math.abs(price);
      }
    }
  }
  if (["grocery", "shopping", "restaurant", "delivery"].includes(d.category)) {
    const live = (d.items || []).filter((i) => !i.removed);
    for (const it of live) if (isBagFee(it.description)) it.item_type = "bags";
    for (const b of findBagFees(text)) {
      const have = (d.items || []).some((it) => !it.removed && it.item_type === "bags" && Math.abs(Number(it.total_price) - b.amount) < 0.01);
      if (!have) d.items = [...(d.items || []), { description: b.description, quantity: null, total_price: b.amount, item_type: "bags" }];
    }
  }
  if (d.category === "grocery") {
    for (const it of (d.items || []).filter((i) => !i.removed)) {
      if (["bags", "alcohol"].includes(it.item_type) || String(it.item_type || "").includes(":")) continue;
      const name = it.description || "";
      if (HOME_GOODS.test(name)) { const h = classifyHouseware(name); it.item_type = `houseware:${h === "other" ? "kitchen" : h}`; continue; }
      if (classifyFood(name) !== "other") continue;
      const c = classifyClothing(name);
      if (c !== "other" && c !== "bags") it.item_type = `shopping:${c}`;
    }
  }
}

function applyReturn(d, text, rawTotal) {
  const info = readReturn(text);
  if (!info.isReturn && !(rawTotal < 0)) return false;
  d.isReturn = true;
  d.returnInfo = info;
  d.dupWarning = "";
  const refund = info.refund ?? (rawTotal != null ? Math.abs(rawTotal) : null);
  if (refund) d.total = refund;
  if (d.tax) d.tax = Math.abs(d.tax);
  d.items = (d.items || []).map((i) => ({ ...i, total_price: Math.abs(Number(i.total_price) || 0) }))
    .filter((i) => !/refund|return\s*total|balance/i.test(i.description || ""));
  findReturnCandidates(d);
  const best = confidentMatch(d.candidates);
  if (best) linkReturn(d, best);
  d.note = best
    ? `Read as a return. It's linked to your ${storeName(best.receipt)} purchase from ${fmtShort(fromDay(best.receipt.date))} (${best.reasons.join(", ")}). The refund is taken off your spending.`
    : d.candidates.length ? "Read as a return. Pick the purchase it belongs to below, so the refund comes off the right items."
      : "Read as a return. No matching purchase was found, but the refund is still taken off your spending. You can link one below.";
  return true;
}

function findReturnCandidates(d) {
  d.candidates = findPurchase(
    { id: d.existing?.id, merchant: d.merchant, date: fromDay(d.date), total: Number(d.total) || 0, items: (d.items || []).filter((i) => !i.removed), info: d.returnInfo || {} },
    state.receipts, itemsOfReceipt, returnedItemIds(d.existing?.id),
  );
}

/** Links a return to a purchase: same category, and each returned item takes the purchase item's type. */
function linkReturn(d, cand) {
  const r = cand.receipt;
  d.returnOf = r.id;
  d.category = categoryOf(r);
  if (r.trip_id) { d.tripId = r.trip_id; d.tripAuto = false; }
  const orig = itemsOfReceipt(r.id);
  for (const it of d.items || []) { delete it.return_of_item; delete it.matchName; }
  const matched = cand.matched?.length ? cand.matched : matchItems((d.items || []).filter((i) => !i.removed), orig, returnedItemIds(d.existing?.id));
  const live = (d.items || []).filter((i) => !i.removed);
  for (const m of matched) {
    const it = live[m.ret], o = orig[m.orig];
    if (!it || !o) continue;
    it.return_of_item = o.id; it.item_type = o.item_type; it.matchName = o.description;
  }
  // A refund with no item lines (an email, say): add the items it pays back.
  if (!live.length && cand.byAmount?.length) {
    d.items = cand.byAmount.map((k) => ({ description: orig[k].description, quantity: orig[k].quantity ?? null, total_price: Math.abs(Number(orig[k].total_price) || 0),
      item_type: orig[k].item_type, return_of_item: orig[k].id, matchName: orig[k].description }));
  }
  if (orig.length && !ITEMIZED.has(d.category)) d.keepItems = true;
}

function unlinkReturn(d) {
  d.returnOf = null;
  for (const it of d.items || []) { delete it.return_of_item; delete it.matchName; }
}

/** Looks for the original receipt number (printed on the return) in the scanned text of saved receipts. */
async function linkByReceiptNumber(d) {
  const ref = d.returnInfo?.originalRef;
  if (!d.isReturn || d.returnOf || !ref || String(ref).length < 4) return;
  try {
    const { data } = await sb.from("receipts").select("id,merchant,date").ilike("raw_text", `%${ref}%`).limit(5);
    const hits = (data || []).filter((x) => x.id !== d.existing?.id && (!d.merchant || sameStore(d.merchant, x.merchant) || String(ref).length >= 8));
    if (hits.length !== 1 || draft !== d || d.returnOf) return;
    const r = state.receipts.find((x) => x.id === hits[0].id);
    if (!r || isReturnRow(r)) return;
    const cand = (d.candidates || []).find((c) => c.receipt.id === r.id) || { receipt: r, matched: null, byAmount: [], reasons: [] };
    linkReturn(d, cand);
    d.note = `Read as a return. Linked to your ${storeName(r)} purchase from ${fmtShort(fromDay(r.date))}: its receipt number ${ref} is printed on the return.`;
    refreshReturnUI();
    toast(`Linked to ${storeName(r)} · ${fmtShort(fromDay(r.date))} (same receipt number)`);
  } catch { /* fine: it can still be linked by hand */ }
}

function returnBlock(d) {
  if (!d.isReturn) return "";
  const linked = d.returnOf && state.receipts.find((r) => r.id === d.returnOf);
  let html = `<div class="section-title">Returned from</div>`;
  if (linked) {
    const matched = (d.items || []).filter((i) => !i.removed && i.return_of_item).length;
    html += `<div class="form"><div class="field link-card">${badge(categoryOf(linked))}<span class="grow"><b>${esc(storeName(linked))}</b>
      <span class="small muted">${fmtLong(fromDay(linked.date))} · ${money(linked.total)}${matched ? ` · ${matched} ${matched === 1 ? "item" : "items"} matched` : ""}</span></span>
      <button class="link" data-action="return-pick">Change</button></div></div>
      <p class="footnote">The refund comes off ${esc(CATEGORIES[categoryOf(linked)].title)}${matched ? " and off the matched items' types" : ""}. The purchase shows this return too.</p>`;
  } else {
    const c = d.candidates || [];
    html += `<div class="form">${c.length ? c.map((x) => `<button class="field link-card" data-action="return-link" data-id="${esc(x.receipt.id)}">${badge(categoryOf(x.receipt))}
        <span class="grow"><b>${esc(storeName(x.receipt))}</b><span class="small muted">${fmtShort(fromDay(x.receipt.date))} · ${money(x.receipt.total)} · ${esc(x.reasons.join(", "))}</span></span>
        <span class="link">Link</span></button>`).join("")
      : `<div class="field"><span class="small muted">No purchase found from ${esc(d.merchant || "this store")} yet.</span></div>`}
      <button class="field link" data-action="return-pick" style="width:100%">${icon("search")} Find the purchase…</button></div>
      <p class="footnote">Not linked yet. The refund still comes off your spending this month.</p>`;
  }
  return html;
}

function refreshReturnUI() {
  const box = $("#f-return");
  if (box && draft) box.innerHTML = returnBlock(draft);
  document.querySelectorAll("#f-cat button").forEach((b) => b.classList.toggle("on", b.dataset.cat === draft?.category));
  const label = $("#f-total-label");
  if (label) label.innerHTML = draft?.isReturn ? "<b>Refund</b>" : "<b>Total</b>";
  refreshItemsEditor();
}

/** A searchable list of purchases to link a return to. */
function openReturnPicker(query = "") {
  if (!draft) return;
  const store = draft.merchant || "";
  const q = query.trim().toLowerCase();
  const list = state.receipts.filter((r) => !isReturnRow(r) && r.id !== draft.existing?.id)
    .filter((r) => (q ? `${storeName(r)} ${r.date} ${Number(r.total).toFixed(2)} ${itemsOfReceipt(r.id).map((i) => i.description).join(" ")}`.toLowerCase().includes(q)
      : !store || sameStore(store, r.merchant)))
    .slice(0, 40);
  const pickerSheet = $("#picker");
  const html = `<div class="picker-card"><div class="sheet-bar"><button class="link" data-action="picker-close">Back</button><h2>Which purchase?</h2>
      <button class="link danger" data-action="return-unlink">No receipt</button></div>
    <label class="search">${icon("search")}<input id="picker-search" type="search" placeholder="Store, item, amount or date" value="${esc(query)}"></label>
    ${!q && store ? `<p class="small muted" style="margin:0 4px 8px">Showing ${esc(store)} purchases. Search to see others.</p>` : ""}
    <div class="list">${list.map((r) => `<button class="item" data-action="return-link" data-id="${esc(r.id)}">${badge(categoryOf(r))}
      <span class="grow"><div class="title">${esc(storeName(r))}</div><div class="small muted">${fmtShort(fromDay(r.date))} · ${itemsOfReceipt(r.id).length} items${returnsOf(r.id).length ? " · has a return" : ""}</div></span>
      <span class="amt">${money(r.total)}</span></button>`).join("") || `<div class="item"><span class="muted small">No purchases found.</span></div>`}</div></div>`;
  pickerSheet.innerHTML = html;
  pickerSheet.hidden = false;
}
function closeReturnPicker() { const p = $("#picker"); p.hidden = true; p.innerHTML = ""; }

function chooseReturnPurchase(id) {
  if (!draft) return;
  readDraftBasics();
  findReturnCandidates(draft);
  const r = state.receipts.find((x) => x.id === id);
  if (!r) return;
  const cand = draft.candidates.find((c) => c.receipt.id === id) || { receipt: r, matched: null, byAmount: [], reasons: [] };
  linkReturn(draft, cand);
  closeReturnPicker();
  refreshReturnUI();
}

/** Keeps what was typed (store, date, refund) before the return section is redrawn. */
function readDraftBasics() {
  if (!draft) return;
  draft.merchant = $("#f-merchant")?.value ?? draft.merchant;
  draft.date = $("#f-date")?.value || draft.date;
  const t = parseAmount($("#f-total")?.value);
  if (t != null) draft.total = Math.abs(t);
  draft.category = $("#f-cat .on")?.dataset.cat || draft.category;
}

function toggleReturn(on) {
  if (!draft) return;
  readDraftBasics();
  draft.isReturn = on;
  if (on) {
    draft.returnInfo ||= {};
    findReturnCandidates(draft);
    const best = confidentMatch(draft.candidates);
    if (best && !draft.returnOf) linkReturn(draft, best);
  } else unlinkReturn(draft);
  refreshReturnUI();
}

/** On a purchase: its returns, the items that went back, and what was really spent. */
function detailReturns(r) {
  if (isReturnRow(r)) {
    const orig = r.return_of && state.receipts.find((x) => x.id === r.return_of);
    return `<div class="section-title">Return</div><div class="form">
      ${orig ? `<button class="field link-card" data-action="open" data-id="${esc(orig.id)}">${badge(categoryOf(orig))}<span class="grow"><b>Returned from ${esc(storeName(orig))}</b>
        <span class="small muted">Bought ${fmtLong(fromDay(orig.date))} · ${money(orig.total)}</span></span>${icon("right")}</button>`
        : `<div class="field"><span class="small muted">Not linked to a purchase. Tap Edit to link it.</span></div>`}</div>`;
  }
  const rets = returnsOf(r.id);
  if (!rets.length) return "";
  const back = rets.reduce((s, x) => s + Math.abs(Number(x.total) || 0), 0);
  return `<div class="section-title">Returns</div><div class="form">
    ${rets.map((x) => `<button class="field link-card" data-action="open" data-id="${esc(x.id)}"><span class="ret-badge">${icon("undo")}</span><span class="grow"><b>Returned ${fmtShort(fromDay(x.date))}</b>
      <span class="small muted">${esc(itemsOfReceipt(x.id).map((i) => i.description).join(", ") || "Refund")}</span></span><span class="num">${money(x.total)}</span></button>`).join("")}
    <div class="field"><label><b>Spent after returns</b></label><span style="flex:1;text-align:right" class="num"><b>${money(Number(r.total) - back)}</b></span></div></div>`;
}

function returnAction(action, el) {
  switch (action) {
    case "return-toggle": toggleReturn(el.checked); return true;
    case "return-pick": readDraftBasics(); openReturnPicker(); return true;
    case "return-link": chooseReturnPurchase(el.dataset.id); return true;
    case "return-unlink": unlinkReturn(draft); closeReturnPicker(); refreshReturnUI(); return true;
    case "picker-close": closeReturnPicker(); return true;
  }
  return false;
}

sheet.addEventListener("change", (event) => {
  if (!draft?.isReturn || draft.returnOf || !["f-merchant", "f-date", "f-total"].includes(event.target.id)) return;
  readDraftBasics();
  findReturnCandidates(draft);
  const best = confidentMatch(draft.candidates);
  if (best) linkReturn(draft, best);
  refreshReturnUI();
});

document.addEventListener("input", (event) => {
  if (event.target.id === "picker-search") {
    const v = event.target.value, pos = event.target.selectionStart;
    openReturnPicker(v);
    const box = $("#picker-search");
    box.focus();
    try { box.setSelectionRange(pos, pos); } catch {}
  }
});

// ─────────────────────────────────────────────────────────────
// Trips: flights and hotels, plus everything else bought on the trip
// ─────────────────────────────────────────────────────────────

const TRIP_COLUMNS = "id,name,destination,start_date,end_date,notes,added_by,created_at,updated_at";
const TRIP_BUCKETS = {
  flights: { title: "Flights", icon: "plane", color: "var(--blue)" },
  hotels: { title: "Hotels & stays", icon: "bed", color: "var(--purple)" },
  transport: { title: "Car, rides, trains & gas", icon: "car", color: "var(--orange)" },
  restaurants: { title: "Restaurants & delivery", icon: "food", color: "var(--accent)" },
  food: { title: "Groceries & snacks", icon: "cart", color: "var(--green)" },
  liquor: { title: "Liquor & wine", icon: "wine", color: "var(--wine)" },
  gifts: { title: "Gifts", icon: "gift", color: "var(--pink)" },
  online: { title: "Online purchases", icon: "globe", color: "var(--teal)" },
  shopping: { title: "Shopping", icon: "shirt", color: "#b8863b" },
  activities: { title: "Tours & activities", icon: "ticket", color: "#6f9a55" },
  pharmacy: { title: "Pharmacy & doctors", icon: "pill", color: "var(--red)" },
  other: { title: "Other", icon: "bag", color: "var(--muted)" },
};
const TRIP_BUCKET_KEYS = Object.keys(TRIP_BUCKETS);
const TRAVEL_TO_BUCKET = { flights: "flights", fees: "flights", hotels: "hotels", transport: "transport", activities: "activities", other: "other" };

const tripOf = (id) => state.trips.find((t) => t.id === id);
const receiptsOnTrip = (id) => state.receipts.filter((r) => r.trip_id === id);
const tripNights = (t) => Math.max(0, Math.round((fromDay(t.end_date) - fromDay(t.start_date)) / 86400000));
const tripDates = (t) => {
  const a = fromDay(t.start_date), b = fromDay(t.end_date);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate() ? fmtShort(a)
    : `${fmtShort(a)} – ${fmtShort(b)}${b.getFullYear() !== new Date().getFullYear() ? `, ${b.getFullYear()}` : ""}`;
};

function isOnline(r) {
  return /^Amazon order/i.test(r.notes || "") || /amazon|etsy|ebay|shop\.app|\.com$/i.test(r.merchant || "") || fileExt(r.image_path) === "html";
}

/** What a receipt counts as on a trip. */
function tripBucket(r) {
  if (r.trip_kind && TRIP_BUCKETS[r.trip_kind]) return r.trip_kind;
  if (/\bgifts?\b/i.test(r.notes || "")) return "gifts";
  if (LIQUOR_STORE.test(r.merchant || "")) return "liquor";
  const c = categoryOf(r);
  if (c === "travel") return TRAVEL_TO_BUCKET[travelKind(`${r.merchant || ""} ${r.notes || ""}`)] || "other";
  if (c === "restaurant" || c === "delivery") return "restaurants";
  if (c === "grocery") return "food";
  if (c === "gas" || c === "rides") return "transport";
  if (c === "pharmacy") return "pharmacy";
  if (isOnline(r)) return "online";
  if (c === "shopping" || c === "houseware") return "shopping";
  return "other";
}

/** A trip's total and its split: flights and hotels on their own lines, then everything else. */
function tripCost(trip) {
  const rs = receiptsOnTrip(trip.id);
  const by = {}, count = {};
  const add = (k, v) => { by[k] = (by[k] || 0) + v; };
  for (const r of rs) {
    const total = Number(r.total) || 0;
    const items = categoryOf(r) === "travel" && !r.trip_kind ? itemsOfReceipt(r.id) : [];
    if (items.length) {
      // A travel package (flight + hotel): split it by its lines; taxes and fees follow the biggest line.
      let sum = 0, big = null;
      for (const i of items) {
        const k = TRAVEL_TO_BUCKET[i.item_type] || "other";
        const v = Number(i.total_price) || 0;
        add(k, v); sum += v;
        if (!big || Math.abs(v) > Math.abs(big.v)) big = { k, v };
      }
      if (big && Math.abs(total - sum) > 0.005) add(big.k, total - sum);
      count[big?.k || "other"] = (count[big?.k || "other"] || 0) + 1;
    } else {
      const k = tripBucket(r);
      add(k, total);
      count[k] = (count[k] || 0) + 1;
    }
  }
  const total = rs.reduce((s, r) => s + (Number(r.total) || 0), 0);
  return { total, by, count, receipts: rs };
}

function renderTrips() {
  let html = `<div class="top"><div><h1>Trips</h1>${liveBadge()}</div>
    <button class="add-btn" data-action="trip-new" aria-label="New trip">${icon("plus")}</button></div>`;
  if (state.tripsError) {
    html += `<div class="hint"><b>One more setup step:</b> in Supabase, open <b>SQL Editor</b>, paste the file <b>trips.sql</b> and click <b>Run</b>. Then reopen the app.<br><span class="small muted">${esc(state.tripsError)}</span></div>`;
  }
  const trips = [...state.trips].sort((a, b) => (a.start_date < b.start_date ? 1 : -1));
  if (!trips.length) {
    return html + `<div class="card empty">${icon("luggage")}<h3>No trips yet</h3>
      <p class="muted small">Make a trip with its dates. Track It gathers the flights, hotels, restaurants, groceries, liquor, gifts and online orders from those days, so you see what the whole trip cost.</p>
      <button class="btn" data-action="trip-new">${icon("plus")} New Trip</button></div>`;
  }
  const year = new Date().getFullYear();
  const thisYear = trips.filter((t) => fromDay(t.start_date).getFullYear() === year);
  const yearTotal = thisYear.reduce((s, t) => s + tripCost(t).total, 0);
  html += `<div class="tiles"><div class="tile"><span>Trips in ${year}</span><b>${thisYear.length}</b></div>
    <div class="tile"><span>Spent on trips in ${year}</span><b>${money(yearTotal)}</b></div></div>`;
  for (const t of trips) {
    const c = tripCost(t);
    const nights = tripNights(t);
    const keys = TRIP_BUCKET_KEYS.filter((k) => (c.by[k] || 0) > 0);
    html += `<button class="card trip-card" data-action="trip-open" data-id="${esc(t.id)}">
      <div class="row"><div><h2>${esc(t.name)}</h2><div class="small muted">${t.destination ? `${esc(t.destination)} · ` : ""}${tripDates(t)}${nights ? ` · ${nights} ${nights === 1 ? "night" : "nights"}` : ""}</div></div>
      <div class="num" style="text-align:right"><b class="trip-total">${money(c.total)}</b><div class="small muted">${c.receipts.length} receipts</div></div></div>
      ${c.total > 0 ? `<div class="stack-bar" style="margin-top:12px">${keys.map((k) => `<i style="width:${(c.by[k] / c.total) * 100}%;background:${TRIP_BUCKETS[k].color}"></i>`).join("")}</div>` : ""}
      <div class="trip-mini">${["flights", "hotels"].map((k) => `<span>${icon(TRIP_BUCKETS[k].icon)} ${TRIP_BUCKETS[k].title.split(" ")[0]} <b>${money(c.by[k] || 0)}</b></span>`).join("")}
        <span>${icon("food")} Food <b>${money((c.by.restaurants || 0) + (c.by.food || 0))}</b></span></div>
    </button>`;
  }
  return html;
}

function openTrip(id) {
  const t = tripOf(id);
  if (!t) return;
  const c = tripCost(t);
  const nights = tripNights(t), days = nights + 1;
  const keys = TRIP_BUCKET_KEYS.filter((k) => Math.abs(c.by[k] || 0) > 0.004);
  const groups = new Map();
  for (const r of c.receipts) {
    const k = categoryOf(r) === "travel" && itemsOfReceipt(r.id).length && !r.trip_kind ? TRAVEL_TO_BUCKET[itemsOfReceipt(r.id)[0].item_type] || "other" : tripBucket(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  openSheet(`<div class="inner">
    <div class="sheet-bar"><button class="link" data-action="close">Close</button><h2>${esc(t.name)}</h2><button class="link" data-action="trip-edit" data-id="${esc(t.id)}">Edit</button></div>
    <div class="card hero"><div class="muted small">${t.destination ? `${esc(t.destination)} · ` : ""}${tripDates(t)}${nights ? ` · ${nights} ${nights === 1 ? "night" : "nights"}` : ""}</div>
      <div class="big">${money(c.total)}</div>
      <div class="small muted">Whole trip · ${money(c.total / days)} a day${nights && c.by.hotels ? ` · hotel ${money(c.by.hotels / nights)} a night` : ""}</div>
      ${c.total > 0 ? `<div class="stack-bar" style="margin-top:12px">${keys.filter((k) => c.by[k] > 0).map((k) => `<i style="width:${(c.by[k] / c.total) * 100}%;background:${TRIP_BUCKETS[k].color}"></i>`).join("")}</div>` : ""}
    </div>
    <div class="card"><h2>What it cost</h2>
      ${keys.length ? keys.map((k) => `<div class="cat-row"><div class="row"><span class="cat-name" style="color:${TRIP_BUCKETS[k].color}">${icon(TRIP_BUCKETS[k].icon)}${TRIP_BUCKETS[k].title}</span>
        <span class="num"><b>${money(c.by[k])}</b>${c.total > 0 && c.by[k] > 0 ? ` <span class="muted small">${Math.round((c.by[k] / c.total) * 100)}%</span>` : ""}</span></div></div>`).join("")
        : `<p class="small muted">No receipts on this trip yet.</p>`}
    </div>
    <button class="btn secondary" data-action="trip-pick" data-id="${esc(t.id)}">${icon("plus")} Add receipts from these dates</button>
    ${[...groups.entries()].sort((a, b) => TRIP_BUCKET_KEYS.indexOf(a[0]) - TRIP_BUCKET_KEYS.indexOf(b[0])).map(([k, list]) => `<div class="section-title">${TRIP_BUCKETS[k].title}</div>
      <div class="list">${list.sort(byNewest).map((r) => `<button class="item" data-action="open" data-id="${esc(r.id)}">${badge(categoryOf(r))}
        <span class="grow"><div class="title">${esc(storeName(r))}</div><div class="small muted">${fmtShort(fromDay(r.date))}${r.notes ? ` · ${esc(String(r.notes).slice(0, 40))}` : ""}</div></span>
        ${amountLine(r)}</button>`).join("")}</div>`).join("")}
    ${t.notes ? `<div class="section-title">Notes</div><div class="card">${esc(t.notes)}</div>` : ""}
    <p class="footnote">Flights and hotels booked before the trip count too: tap <b>Add receipts from these dates</b> and tick them under "Booked before the trip". To mark something as a gift, open the receipt, tap Edit and set <b>On the trip, counts as</b> to Gifts (or write "gift" in its notes).</p>
  </div>`);
}

function openTripEditor(id) {
  const t = id ? tripOf(id) : null;
  const today = toDay(new Date());
  openSheet(`<div class="inner">
    <div class="sheet-bar"><button class="link" data-action="close">Cancel</button><h2>${t ? "Edit Trip" : "New Trip"}</h2><button class="link" data-action="trip-save" data-id="${esc(t?.id || "")}"><b>Save</b></button></div>
    <div class="form">
      <div class="field"><label>Name</label><input id="t-name" placeholder="e.g. Miami for Jaslin's birthday" value="${esc(t?.name || "")}" autocapitalize="words"></div>
      <div class="field"><label>Where</label><input id="t-dest" placeholder="City or place" value="${esc(t?.destination || "")}" autocapitalize="words"></div>
      <div class="field"><label>Leave</label><input id="t-start" type="date" value="${esc(t?.start_date || today)}"></div>
      <div class="field"><label>Return</label><input id="t-end" type="date" value="${esc(t?.end_date || today)}"></div>
    </div>
    <div class="section-title">Notes</div>
    <div class="form"><div class="field"><textarea id="t-notes" placeholder="Optional">${esc(t?.notes || "")}</textarea></div></div>
    <p class="footnote">${t ? "" : "After saving, you'll pick the receipts from these dates (and flights or hotels booked earlier)."}</p>
    <p id="t-error" class="error" hidden></p>
    <p></p><button class="btn" data-action="trip-save" data-id="${esc(t?.id || "")}">Save</button>
    ${t ? `<p></p><button class="btn danger" data-action="trip-delete" data-id="${esc(t.id)}">Delete Trip</button>` : ""}
  </div>`);
}

async function saveTrip(id) {
  const name = $("#t-name")?.value.trim();
  const start = $("#t-start")?.value, end = $("#t-end")?.value;
  const err = $("#t-error");
  const fail = (m) => { err.textContent = m; err.hidden = false; };
  if (!name) return fail("Give the trip a name.");
  if (!start || !end || end < start) return fail("Check the dates: the return can't be before you leave.");
  const row = { name, destination: $("#t-dest")?.value.trim() || null, start_date: start, end_date: end, notes: clean($("#t-notes")?.value.trim() || "") || null };
  showBusy("Saving…");
  try {
    let saved;
    if (id) {
      const { error } = await sb.from("trips").update(row).eq("id", id);
      if (error) throw error;
      saved = { ...tripOf(id), ...row };
    } else {
      saved = { id: crypto.randomUUID(), ...row, added_by: whoAmI() || null, created_at: new Date().toISOString() };
      const { error } = await sb.from("trips").insert(saved);
      if (error) throw error;
    }
    upsertTripLocal(saved);
    hideBusy();
    render();
    if (id) openTrip(id); else openTripPicker(saved.id, true);
  } catch (error) {
    hideBusy();
    fail(/trips|trip_id/.test(error.message || "") ? "Run trips.sql in Supabase first (SQL Editor → paste → Run)." : `Couldn't save: ${error.message}`);
  }
}

function upsertTripLocal(t) {
  const i = state.trips.findIndex((x) => x.id === t.id);
  if (i >= 0) state.trips[i] = { ...state.trips[i], ...t }; else state.trips.push(t);
  saveCache();
}

async function deleteTrip(id) {
  const t = tripOf(id);
  if (!t || !confirm(`Delete the trip "${t.name}"? Its receipts stay saved; they just won't be part of a trip.`)) return;
  const { error } = await sb.from("trips").delete().eq("id", id);
  if (error) { toast(`Couldn't delete: ${error.message}`); return; }
  state.trips = state.trips.filter((x) => x.id !== id);
  for (const r of state.receipts) if (r.trip_id === id) r.trip_id = null;
  saveCache();
  closeSheet();
  render();
  toast("Trip deleted");
}

// ── Choosing a trip's receipts

let tripPicking = null;   // { id, checked: Set }

function openTripPicker(id, isNew = false) {
  const t = tripOf(id);
  if (!t) return;
  const start = fromDay(t.start_date), end = fromDay(t.end_date);
  const from = new Date(start); from.setDate(from.getDate() - 2);
  const to = new Date(end); to.setDate(to.getDate() + 2);
  const booked = new Date(start); booked.setDate(booked.getDate() - 240);
  const free = (r) => !r.trip_id || r.trip_id === id;
  const during = state.receipts.filter((r) => free(r) && fromDay(r.date) >= from && fromDay(r.date) <= to).sort(byNewest);
  const before = state.receipts.filter((r) => free(r) && !during.includes(r) && fromDay(r.date) >= booked && fromDay(r.date) < from
    && (categoryOf(r) === "travel" || r.trip_id === id)).sort(byNewest);
  const inDates = (r) => fromDay(r.date) >= start && fromDay(r.date) <= end;
  tripPicking = { id, checked: new Set(state.receipts.filter((r) => r.trip_id === id || (isNew && (inDates(r) && free(r)))).map((r) => r.id)) };
  const row = (r) => `<label class="item pick-row"><input type="checkbox" data-trip-pick="${esc(r.id)}" ${tripPicking.checked.has(r.id) ? "checked" : ""}>
    ${badge(categoryOf(r))}<span class="grow"><div class="title">${esc(storeName(r))}</div><div class="small muted">${fmtShort(fromDay(r.date))} · ${CATEGORIES[categoryOf(r)].title}</div></span>
    ${amountLine(r)}</label>`;
  const p = $("#picker");
  p.innerHTML = `<div class="picker-card"><div class="sheet-bar"><button class="link" data-action="picker-close">Cancel</button><h2>${esc(t.name)}</h2>
      <button class="link" data-action="trip-pick-save"><b>Done</b></button></div>
    <p class="small muted" style="margin:0 4px 10px">Tick everything that was part of the trip. ${isNew ? "Receipts from the trip's dates are ticked for you." : ""}</p>
    <div class="section-title">During the trip · ${tripDates(t)}</div>
    <div class="list">${during.map(row).join("") || `<div class="item"><span class="muted small">No receipts from these dates yet.</span></div>`}</div>
    ${before.length ? `<div class="section-title">Booked before the trip (flights, hotels, cars)</div><div class="list">${before.map(row).join("")}</div>` : ""}
    <p></p><button class="btn" data-action="trip-pick-save">Done</button></div>`;
  p.hidden = false;
  p.scrollTop = 0;
}

async function saveTripPicks() {
  if (!tripPicking) return;
  const { id, checked } = tripPicking;
  const now = new Set(state.receipts.filter((r) => r.trip_id === id).map((r) => r.id));
  const add = [...checked].filter((x) => !now.has(x));
  const remove = [...now].filter((x) => !checked.has(x));
  showBusy("Saving…");
  try {
    if (add.length) { const { error } = await sb.from("receipts").update({ trip_id: id }).in("id", add); if (error) throw error; }
    if (remove.length) { const { error } = await sb.from("receipts").update({ trip_id: null, trip_kind: null }).in("id", remove); if (error) throw error; }
    for (const r of state.receipts) {
      if (add.includes(r.id)) r.trip_id = id;
      if (remove.includes(r.id)) { r.trip_id = null; r.trip_kind = null; }
    }
    saveCache();
    hideBusy();
    closeReturnPicker();
    tripPicking = null;
    render();
    openTrip(id);
  } catch (error) {
    hideBusy();
    toast(`Couldn't save: ${error.message}`);
  }
}

/** The trip a new receipt most likely belongs to: one whose dates include it. */
function tripForDate(day) {
  const d = fromDay(day);
  return state.trips.find((t) => d >= fromDay(t.start_date) && d <= fromDay(t.end_date)) || null;
}

function tripFields(d) {
  if (!state.trips.length || state.tripsError) return "";
  const kinds = [["", "Work it out"], ...TRIP_BUCKET_KEYS.map((k) => [k, TRIP_BUCKETS[k].title])];
  return `<div class="field"><label>${icon("luggage")} Trip</label><select id="f-trip">
      <option value="">Not part of a trip</option>${[...state.trips].sort((a, b) => (a.start_date < b.start_date ? 1 : -1)).map((t) =>
        `<option value="${esc(t.id)}" ${d.tripId === t.id ? "selected" : ""}>${esc(t.name)} · ${tripDates(t)}</option>`).join("")}</select></div>
    <div class="field" id="f-trip-kind-row" ${d.tripId ? "" : "hidden"}><label>On the trip, counts as</label><select id="f-trip-kind">
      ${kinds.map(([k, t]) => `<option value="${k}" ${(d.tripKind || "") === k ? "selected" : ""}>${t}</option>`).join("")}</select></div>`;
}

function tripAction(action, el) {
  switch (action) {
    case "trip-new": openTripEditor(null); return true;
    case "trip-edit": openTripEditor(el.dataset.id); return true;
    case "trip-save": saveTrip(el.dataset.id || null); return true;
    case "trip-delete": deleteTrip(el.dataset.id); return true;
    case "trip-open": openTrip(el.dataset.id); return true;
    case "trip-pick": openTripPicker(el.dataset.id); return true;
    case "trip-pick-save": saveTripPicks(); return true;
  }
  return false;
}

document.addEventListener("change", (event) => {
  const t = event.target;
  if (t.dataset?.tripPick && tripPicking) { if (t.checked) tripPicking.checked.add(t.dataset.tripPick); else tripPicking.checked.delete(t.dataset.tripPick); }
  if (t.id === "f-car" && draft) draft.car = t.value;
  if (t.id === "f-trip") { const row = $("#f-trip-kind-row"); if (row) row.hidden = !t.value; if (draft) draft.tripId = t.value || null; }
  if (t.id === "f-date" && draft && !draft.existing && draft.tripAuto !== false && $("#f-trip")) {
    const trip = tripForDate(t.value);
    draft.tripId = trip?.id || null;
    $("#f-trip").value = draft.tripId || "";
    const row = $("#f-trip-kind-row"); if (row) row.hidden = !draft.tripId;
  }
});

// ─────────────────────────────────────────────────────────────
// Privacy cleanup: removes card, bank, account and ID numbers from anything saved before the filter existed
// ─────────────────────────────────────────────────────────────

const PRIVACY_VERSION = "1";

async function privacyCleanup(manual = false) {
  if (!manual && localStorage.getItem("rk-privacy") === PRIVACY_VERSION) return;
  if (manual) showBusy("Cleaning up…");
  let changed = 0, filesRemoved = 0;
  const bucket = sb.storage.from(CONFIG.imageBucket);
  try {
    // Receipts: scanned text, notes, and files that show account numbers
    for (let from = 0; ; from += 500) {
      const { data, error } = await sb.from("receipts").select("id,raw_text,notes,image_path").range(from, from + 499);
      if (error) throw error;
      for (const r of data || []) {
        const fix = {};
        const raw = clean(r.raw_text || ""), notes = clean(r.notes || "");
        if ((r.raw_text || "") !== raw) fix.raw_text = raw || null;
        if ((r.notes || "") !== notes) fix.notes = notes || null;
        if (r.image_path && r.raw_text && riskyDocument(r.raw_text)) {
          await bucket.remove([r.image_path, `${r.id}/thumbnail.jpg`]);
          fix.image_path = null; filesRemoved++;
        }
        if (Object.keys(fix).length) {
          const { error: e } = await sb.from("receipts").update(fix).eq("id", r.id);
          if (!e) { changed++; const local = state.receipts.find((x) => x.id === r.id); if (local) Object.assign(local, fix); }
        }
      }
      if ((data || []).length < 500) break;
    }
    // Item names
    for (const i of state.items) {
      const d = clean(i.description || "");
      if (d !== (i.description || "")) { await sb.from("receipt_items").update({ description: d }).eq("id", i.id); i.description = d; changed++; }
    }
    // Inbox emails: clean the text; reviewed ones lose their stored copies
    const inbox = await sb.from("inbox").select("id,status,body_text,html_path,files");
    for (const m of inbox.data || []) {
      const fix = {};
      const body = clean(m.body_text || "");
      if (m.status !== "new") {
        const paths = [...(m.files || []).map((f) => f.path), m.html_path].filter(Boolean);
        if (paths.length) { await bucket.remove(paths); filesRemoved += paths.length; fix.files = []; fix.html_path = null; }
        if (m.body_text) fix.body_text = null;
      } else if (body !== (m.body_text || "")) fix.body_text = body;
      if (Object.keys(fix).length) { await sb.from("inbox").update(fix).eq("id", m.id); changed++; }
    }
    // Utility bills: the bill itself shows the account number
    for (const b of state.homeBills) {
      const fix = {};
      if (b.file_path && b.source === "electric") { await bucket.remove([b.file_path]); fix.file_path = null; filesRemoved++; }
      const notes = clean(b.notes || "");
      if (notes !== (b.notes || "")) fix.notes = notes;
      if (Object.keys(fix).length) { await sb.from("home_bills").update(fix).eq("id", b.id); Object.assign(b, fix); changed++; }
    }
    for (const t of state.trips) {
      const notes = clean(t.notes || "");
      if (notes !== (t.notes || "")) { await sb.from("trips").update({ notes }).eq("id", t.id); t.notes = notes; changed++; }
    }
    localStorage.setItem("rk-privacy", PRIVACY_VERSION);
    saveCache();
    if (manual) toast(changed || filesRemoved ? `Cleaned ${changed} ${changed === 1 ? "item" : "items"}${filesRemoved ? ` and removed ${filesRemoved} ${filesRemoved === 1 ? "file" : "files"}` : ""}` : "Nothing to clean: everything is already private");
  } catch (error) {
    if (manual) toast(`Couldn't finish the cleanup: ${error.message}`);
  } finally {
    if (manual) hideBusy();
    requestRender();
  }
}

// ─────────────────────────────────────────────────────────────
// Rent tab: rent statement (rent, parking, water, sewer, HVAC, fees) and Pepco electricity
// ─────────────────────────────────────────────────────────────

const HOME_COLUMNS = "id,month,source,vendor,total,lines,usage_kwh,usage_last_year,avg_temp,avg_temp_last_year,service_start,service_end,statement_date,due_date,details,notes,file_path,added_by,created_at,updated_at";
const HOME_SOURCES = { rent: "Rent statement", electric: "Pepco electric bill" };
const HOME_SAVED = { rent: "rent statement", electric: "Pepco bill" };
const UTILITY_KEYS = ["electric", "water", "sewer", "hvac", "trash", "fees", "other"];

function homeMonthKey(d) { return toDay(startOfMonth(d)); }
function billsIn(month) { return state.homeBills.filter((b) => sameMonth(fromDay(b.month), month)); }
function billLines(b) { return Array.isArray(b.lines) ? b.lines : []; }
const shortDay = (s) => (s ? fmtShort(fromDay(s)) : "");
const kwhFmt = (n) => `${Math.round(Number(n) || 0).toLocaleString()} kWh`;

function upsertHomeLocal(row) {
  const i = state.homeBills.findIndex((b) => b.id === row.id);
  if (i >= 0) state.homeBills[i] = { ...state.homeBills[i], ...row };
  else state.homeBills.push(row);
  state.homeBills.sort((a, b) => (a.month < b.month ? 1 : a.month > b.month ? -1 : a.source < b.source ? 1 : -1));
  saveCache();
}

/** One line per kind, with the pieces that make it up (Water + Water Base, a parking credit…). */
function homeBreakdown(bills) {
  const rows = new Map();
  for (const b of bills) {
    for (const l of billLines(b)) {
      const key = HOME_KINDS[l.key] ? l.key : "other";
      const r = rows.get(key) || { key, total: 0, parts: [], periods: new Set() };
      r.total = Math.round((r.total + Number(l.amount || 0)) * 100) / 100;
      r.parts.push(l);
      if (l.period) r.periods.add(l.period);
      rows.set(key, r);
    }
  }
  return HOME_KEYS.filter((k) => rows.has(k)).map((k) => rows.get(k));
}

function homeTrend(month, n = 12) {
  const out = [];
  for (let k = n - 1; k >= 0; k--) {
    const m = addMonths(month, -k);
    out.push({ month: m, ...homeTotals(billsIn(m)) });
  }
  return out;
}

function renderHome() {
  const month = state.homeMonth;
  const bills = billsIn(month);
  const { total } = homeTotals(bills);
  const prev = homeTotals(billsIn(addMonths(month, -1))).total;
  const rent = bills.find((b) => b.source === "rent");
  const elec = bills.find((b) => b.source === "electric");
  const isCurrent = sameMonth(month, new Date());

  let html = `<div class="top"><div><h1>Rent &amp; Bills</h1>${liveBadge()}</div>
    <button class="add-btn" data-action="home-add" aria-label="Add a bill">${icon("plus")}</button></div>`;
  if (state.homeError) {
    html += `<div class="hint"><b>One more setup step:</b> in Supabase, open <b>SQL Editor</b>, paste the file <b>home_bills.sql</b> and click <b>Run</b>. Then reopen the app.<br><span class="small muted">${esc(state.homeError)}</span></div>`;
  }
  html += `<div class="month">
    <button class="round" data-action="home-month" data-step="-1" aria-label="Previous month">${icon("left")}</button>
    <strong>${fmtMonth(month)}</strong>
    <button class="round" data-action="home-month" data-step="1" aria-label="Next month" ${isCurrent ? "disabled" : ""}>${icon("right")}</button>
  </div>`;

  html += `<div class="card hero"><div class="muted small">Home costs this month</div><div class="big">${money(total)}</div>`;
  if (prev > 0 && total > 0) {
    const diff = total - prev;
    html += `<div class="small muted">${Math.abs(diff) < 0.005 ? "Same as" : `${money(Math.abs(diff))} ${diff > 0 ? "more than" : "less than"}`} ${fmtMonth(addMonths(month, -1)).split(" ")[0]} (${money(prev)})</div>`;
  }
  html += `<div class="home-status">
    ${rent ? `<button class="chip done" data-action="home-open" data-id="${rent.id}">${icon("check")} Rent statement</button>`
      : `<button class="chip" data-action="home-add" data-kind="rent">${icon("plus")} Rent statement</button>`}
    ${elec ? `<button class="chip done" data-action="home-open" data-id="${elec.id}">${icon("check")} Pepco bill</button>`
      : `<button class="chip" data-action="home-add" data-kind="electric">${icon("plus")} Pepco bill</button>`}
  </div>`;
  if (rent?.details?.payment) {
    const p = rent.details.payment;
    html += `<div class="small muted" style="margin-top:8px">Paid ${money(p.amount)} on ${shortDay(p.date)}${rent.details.checks ? " · matches the charges" : ""}</div>`;
  }
  html += `</div>`;

  if (!bills.length) {
    html += `<div class="card empty">${icon("building")}<h3>Nothing for ${fmtMonth(month).split(" ")[0]} yet</h3>
      <p class="muted small">Add screenshots of the apartment's <b>Recent Activity</b> page and your <b>Pepco</b> bill (PDF or screenshot). Track It sorts out rent, parking, water, sewer, HVAC and electricity.</p>
      <button class="btn" data-action="home-add">${icon("plus")} Add a Bill</button></div>`;
  } else {
    html += `<div class="card"><h2>Breakdown</h2>`;
    for (const r of homeBreakdown(bills)) {
      const k = HOME_KINDS[r.key];
      const parts = r.parts.length > 1 ? r.parts.map((p) => `${p.amount < 0 ? "Credit" : esc(p.label)} ${money(p.amount)}`).join(" · ") : "";
      const pct = total > 0 ? (r.total / total) * 100 : 0;
      const periods = [...r.periods].map((p) => (/^\d{1,2}\/\d{4}$/.test(p) ? "" : p)).filter(Boolean);
      html += `<div class="cat-row"><div class="row"><span class="cat-name" style="color:${k.color}">${icon(k.icon)}${k.title}</span>
        <span class="num"><b>${money(r.total)}</b>${pct >= 1 ? ` <span class="muted small">${Math.round(pct)}%</span>` : ""}</span></div>
        ${parts || periods.length ? `<div class="small muted">${[parts, periods.length ? `for ${periods.join(", ")}` : ""].filter(Boolean).join(" · ")}</div>` : ""}</div>`;
    }
    html += `</div>`;
  }

  if (elec) html += electricCard(elec);
  const trend = homeTrend(month);
  if (trend.some((t) => UTILITY_KEYS.some((k) => t.by[k] > 0))) html += `<div class="card"><h2>Utilities &amp; fees, last 12 months</h2>${homeTrendChart(trend)}
    <p class="small muted" style="margin:8px 0 0">Rent and parking are left out so the smaller bills are easy to compare.</p></div>`;
  const usage = electricHistory(month);
  if (usage.some((u) => u.kwh != null)) html += `<div class="card"><h2>Electricity use, last 12 months</h2>${usageChart(usage)}</div>`;

  const all = state.homeBills.slice(0, 12);
  if (all.length) {
    html += `<div class="card"><h2>Saved statements</h2>${all.map((b) => `<button class="row home-bill" data-action="home-open" data-id="${b.id}">
      <span class="cat-name" style="color:${HOME_KINDS[b.source === "electric" ? "electric" : "rent"].color}">${icon(b.source === "electric" ? "bolt" : "building")}
      <span class="menu-text"><span style="color:var(--text)">${esc(HOME_SOURCES[b.source] || "Bill")}</span><span class="small muted">${fmtMonth(fromDay(b.month))}${b.file_path ? " · file saved" : ""}</span></span></span>
      <span class="num">${money(b.total)}</span></button>`).join("")}</div>`;
  }
  return html;
}

function electricCard(b) {
  const d = b.details || {};
  const kwh = Number(b.usage_kwh) || 0;
  const days = d.days || (b.service_start && b.service_end ? Math.round((fromDay(b.service_end) - fromDay(b.service_start)) / 86400000) + 1 : null);
  let html = `<div class="card"><h2>${icon("bolt")} Electricity · Pepco</h2>`;
  if (kwh) {
    const last = Number(b.usage_last_year) || 0;
    const change = d.change_pct != null && last ? d.change_pct : last ? Math.round(((kwh - last) / last) * 100) : null;
    html += `<div class="row"><div><div class="big" style="font-size:34px">${kwhFmt(kwh)}</div>
      <div class="small muted">${d.bill_month ? `${fmtMonth(fromDay(d.bill_month))} use` : "Used"}${b.service_start ? ` · ${shortDay(b.service_start)} – ${shortDay(b.service_end)}` : ""}${days ? ` (${days} days)` : ""}</div></div>
      ${change != null ? `<span class="pill ${change <= 0 ? "good" : "bad"}">${change > 0 ? "+" : ""}${change}% vs last year</span>` : ""}</div>`;
    html += `<div class="stats">
      ${last ? `<div><b>${kwhFmt(last)}</b><span>Same month last year</span></div>` : ""}
      <div><b>${money(b.total / kwh)}</b><span>Per kWh, all in</span></div>
      ${days ? `<div><b>${(kwh / days).toFixed(1)} kWh</b><span>Per day · ${money(b.total / days)}</span></div>` : ""}
      ${b.avg_temp != null ? `<div><b>${Math.round(b.avg_temp)}°</b><span>Avg temp${b.avg_temp_last_year != null ? ` (last year ${Math.round(b.avg_temp_last_year)}°)` : ""}</span></div>` : ""}
    </div>`;
  }
  const parts = [["Supply", d.supply, "var(--purple)"], ["Delivery", d.delivery, "var(--blue)"], ["Taxes & surcharges", d.taxes, "var(--muted)"]].filter((p) => p[1] > 0);
  if (parts.length) {
    const sum = parts.reduce((s, p) => s + p[1], 0);
    html += `<div class="stack-bar">${parts.map((p) => `<i style="width:${(p[1] / sum) * 100}%;background:${p[2]}"></i>`).join("")}</div>
      <div class="legend">${parts.map((p) => `<span><i style="background:${p[2]}"></i>${p[0]} ${money(p[1])}</span>`).join("")}</div>`;
  }
  html += `<div class="row small" style="margin-top:12px"><span class="muted">${b.due_date ? `Due ${fmtLong(fromDay(b.due_date))}` : ""}</span><b class="num">${money(b.total)}</b></div>`;
  html += `<div class="row-btns"><button class="btn secondary" data-action="home-open" data-id="${b.id}">See the bill</button></div></div>`;
  return html;
}

/** kWh by the month it was used (Pepco's bill month), with last year's figure from the same bill. */
function electricHistory(month) {
  const byUse = new Map();
  for (const b of state.homeBills) {
    if (b.source !== "electric" || b.usage_kwh == null) continue;
    const used = b.details?.bill_month ? fromDay(b.details.bill_month) : addMonths(fromDay(b.month), -1);
    byUse.set(homeMonthKey(used), b);
  }
  const out = [];
  for (let k = 11; k >= 0; k--) {
    const m = addMonths(month, -k - 1);
    const b = byUse.get(homeMonthKey(m));
    out.push({ month: m, kwh: b ? Number(b.usage_kwh) : null, last: b?.usage_last_year != null ? Number(b.usage_last_year) : null });
  }
  return out;
}

function homeTrendChart(trend) {
  const W = 340, H = 180, L = 50, R = 6, T = 10, B = 22;
  const util = (t) => UTILITY_KEYS.reduce((s, k) => s + Math.max(0, t.by[k] || 0), 0);
  const top = niceMax(Math.max(...trend.map(util)));
  const slot = (W - L - R) / trend.length;
  const bw = Math.min(18, slot * 0.62);
  const y = (v) => T + (1 - v / top) * (H - T - B);
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Home costs by month">`;
  for (const t of [0, top / 2, top]) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)"/>
      <text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${money(t).replace(/\.00$/, "")}</text>`;
  }
  const used = new Set();
  trend.forEach((t, i) => {
    const cx = L + slot * i + slot / 2;
    let base = 0;
    for (const k of UTILITY_KEYS) {
      const v = t.by[k];
      if (v > 0) {
        used.add(k);
        svg += `<rect x="${cx - bw / 2}" y="${y(base + v)}" width="${bw}" height="${Math.max(0, y(base) - y(base + v))}" fill="${HOME_KINDS[k].color}" rx="1.5"/>`;
        base += v;
      }
    }
    if (i % 2 === trend.length % 2 || trend.length <= 6) svg += `<text x="${cx}" y="${H - 6}" text-anchor="middle">${t.month.toLocaleDateString(undefined, { month: "short" })}</text>`;
  });
  return svg + `</svg><div class="legend">${UTILITY_KEYS.filter((k) => used.has(k)).map((k) => `<span><i style="background:${HOME_KINDS[k].color}"></i>${HOME_KINDS[k].title}</span>`).join("")}</div>`;
}

function usageChart(usage) {
  const W = 340, H = 170, L = 44, R = 6, T = 12, B = 22;
  const top = niceMax(Math.max(...usage.map((u) => Math.max(u.kwh || 0, u.last || 0))));
  const slot = (W - L - R) / usage.length;
  const bw = Math.min(16, slot * 0.6);
  const y = (v) => T + (1 - v / top) * (H - T - B);
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Electricity use by month, with last year's use">`;
  for (const t of [0, top / 2, top]) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)"/><text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${Math.round(t)}</text>`;
  }
  usage.forEach((u, i) => {
    const cx = L + slot * i + slot / 2;
    if (u.kwh != null) {
      svg += `<rect x="${cx - bw / 2}" y="${y(u.kwh)}" width="${bw}" height="${y(0) - y(u.kwh)}" fill="var(--amber)" rx="2"/>`;
      svg += `<text x="${cx}" y="${y(u.kwh) - 4}" text-anchor="middle" style="font-size:9px">${Math.round(u.kwh)}</text>`;
    }
    if (u.last != null) svg += `<line x1="${cx - bw / 2 - 2}" x2="${cx + bw / 2 + 2}" y1="${y(u.last)}" y2="${y(u.last)}" stroke="var(--text)" stroke-width="2" opacity="0.55"/>`;
    if (i % 2 === 1) svg += `<text x="${cx}" y="${H - 6}" text-anchor="middle">${u.month.toLocaleDateString(undefined, { month: "short" })}</text>`;
  });
  return svg + `</svg><div class="legend"><span><i style="background:var(--amber)"></i>kWh used</span><span><i style="background:var(--text);opacity:.55;height:3px;vertical-align:3px"></i>Same month last year</span></div>`;
}

// ── Adding a bill

let homeKindWanted = null;

function openHomeAddMenu(kind) {
  homeKindWanted = kind || null;
  const title = kind === "electric" ? "Add the Pepco bill" : kind === "rent" ? "Add the rent statement" : "Add a rent statement or Pepco bill";
  openSheet(`<div class="menu-card"><div class="group">
      <div class="menu-title">${title}</div>
      <button data-action="home-pick" data-accept="shots">${icon("images")} <span class="menu-text"><span>Screenshots</span><span class="small muted">Pick one or more; they're joined top to bottom</span></span></button>
      <button data-action="home-pick" data-accept="file">${icon("file")} <span class="menu-text"><span>PDF file</span><span class="small muted">For example the Pepco bill saved to Files</span></span></button>
      <button data-action="home-pick" data-accept="camera">${icon("camera")} Take a Photo</button>
      <button data-action="home-manual">${icon("pencil")} Enter Manually</button>
    </div><button class="cancel" data-action="close">Cancel</button></div>`, "menu");
}

function pickHome(accept) {
  const input = $("#pick-home");
  input.value = "";
  input.accept = accept === "file" ? "application/pdf,image/*" : "image/*";
  input.multiple = accept === "shots";
  if (accept === "camera") input.setAttribute("capture", "environment"); else input.removeAttribute("capture");
  input.click();
}

async function handleHomeFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  closeSheet();
  const pdf = files.find((f) => /pdf/i.test(f.type) || /\.pdf$/i.test(f.name));
  showBusy(pdf ? "Reading the bill…" : files.length > 1 ? `Joining ${files.length} screenshots…` : "Reading the bill…");
  try {
    let blob, ext, previewURL = null, text = "", how = "";
    if (pdf) {
      if (pdf.size > 4 * 1024 * 1024) throw new Error("that PDF is over 4 MB, too big for Azure's free reader");
      blob = pdf; ext = "pdf";
    } else {
      const ordered = files.sort((a, b) => a.lastModified - b.lastModified || a.name.localeCompare(b.name, undefined, { numeric: true }));
      const source = ordered.length > 1 ? (await stitchScreenshots(ordered)).blob : ordered[0];
      const prepared = await prepareImage(source, ordered.length > 1 ? { width: 1100, height: 9800 } : { width: 1600, height: 6000 });
      blob = prepared.blob; ext = "jpg"; previewURL = prepared.previewURL;
    }
    showBusy("Reading the bill…");
    if (prefs.useAzure) {
      try { text = (await readWithAzure(blob))?.text || ""; how = "Read by Azure."; }
      catch (error) { how = `Smart reading wasn't available (${error.message}), so this was read on your phone.`; }
    }
    if (!text && ext !== "pdf") {
      showBusy("Reading on your phone…");
      text = (await readOnPhone(blob)).join("\n");
      how ||= "Read on your phone.";
    }
    hideBusy();
    openHomeEditor(homeDraftFromText(text, { blob, ext, previewURL, how }));
  } catch (error) {
    hideBusy();
    toast(`Couldn't read that: ${error.message}`);
  }
}

function homeDraftFromText(text, extra) {
  const kind = isPepco(text) ? "electric" : isRentStatement(text) ? "rent" : (homeKindWanted || "rent");
  const d = { existing: null, source: kind, month: homeMonthKey(state.homeMonth), lines: [], details: {}, notes: "", ...extra };
  // Utility bills show the account number and address, so the bill itself isn't kept: only what it says.
  d.riskyFile = kind === "electric" || riskyDocument(text);
  if (kind === "electric") {
    const p = parsePepco(text);
    Object.assign(d, {
      month: p.month ? toDay(p.month) : d.month, vendor: "Pepco",
      lines: p.total != null ? p.lines : [{ key: "electric", label: "Pepco electricity", amount: 0, period: "" }],
      usage_kwh: p.kwh, usage_last_year: p.lastYearKwh, avg_temp: p.temp ?? null, avg_temp_last_year: p.lastYearTemp ?? null,
      service_start: p.start ? toDay(p.start) : "", service_end: p.end ? toDay(p.end) : "",
      statement_date: p.issued ? toDay(p.issued) : "", due_date: p.due ? toDay(p.due) : "",
      details: { supply: p.supply, delivery: p.delivery, taxes: p.taxes, days: p.days, bill_month: p.billMonth ? toDay(p.billMonth) : null, change_pct: p.changePct },
    });
    const missing = [p.total == null && "the amount", p.kwh == null && "the kWh used"].filter(Boolean);
    d.note = `${extra.how} Read as a Pepco bill${missing.length ? `, but couldn't find ${missing.join(" or ")}. Please type it in.` : `: ${kwhFmt(p.kwh)}, due ${p.due ? fmtShort(p.due) : "?"}. It's filed under the month it's due.`}`;
  } else {
    const r = parseRentStatement(text);
    Object.assign(d, {
      month: r.month ? toDay(r.month) : d.month, vendor: "Apartment",
      lines: r.lines.length ? r.lines : [{ key: "rent", label: "Apartment Rent", amount: 0, period: "" }],
      statement_date: r.date ? toDay(r.date) : "",
      details: { payment: r.payment ? { amount: r.payment.amount, date: toDay(r.payment.date) } : null, checks: r.checks, balance: r.balance },
    });
    d.note = !r.lines.length ? `${extra.how} Couldn't find the charges. Please type them in, or try clearer screenshots.`
      : r.checks ? `${extra.how} Found ${r.lines.length} charges for ${fmtMonth(r.month)}. They add up to the ${money(r.payment.amount)} payment.`
      : `${extra.how} Found ${r.lines.length} charges for ${fmtMonth(r.month)}. Check the amounts${r.payment ? `: they don't add up to the ${money(r.payment.amount)} payment` : ""}.`;
  }
  return d;
}

function newHomeDraft(kind) {
  const base = { existing: null, source: kind, month: homeMonthKey(state.homeMonth), details: {}, notes: "", note: "" };
  return kind === "electric"
    ? { ...base, vendor: "Pepco", lines: [{ key: "electric", label: "Pepco electricity", amount: 0, period: "" }] }
    : { ...base, vendor: "Apartment", lines: [
      { key: "rent", label: "Apartment Rent", amount: 0, period: "" }, { key: "parking", label: "Parking", amount: 0, period: "" },
      { key: "water", label: "Water", amount: 0, period: "" }, { key: "sewer", label: "Sewer", amount: 0, period: "" },
      { key: "hvac", label: "HVAC", amount: 0, period: "" }] };
}

// ── Review and edit

let homeDraft = null;

function openHomeEditor(d) {
  homeDraft = d;
  const isElec = d.source === "electric";
  const img = (d.previewURL ? `<img class="receipt-img" src="${d.previewURL}" alt="The bill">` : d.ext === "pdf" && !d.riskyFile ? `<div class="hint">${icon("file")} The PDF is saved with this bill.</div>` : "")
    + (d.riskyFile && !d.existing && d.blob ? `<div class="hint privacy">${icon("shield")} For your privacy, the bill itself won't be saved (it shows your account number). The amounts and usage are saved.</div>` : "");
  const num = (v) => (v == null || v === "" ? "" : v);
  openSheet(`<div class="inner">
    <div class="sheet-bar"><button class="link" data-action="close">Cancel</button><h2>${d.existing ? "Edit" : "New"} ${isElec ? "Pepco Bill" : "Rent Statement"}</h2><button class="link" data-action="home-save"><b>Save</b></button></div>
    ${img}
    ${d.note ? `<div class="hint">${esc(d.note)}</div>` : ""}
    <div class="form">
      <div class="field"><label>Type</label><select id="h-source">
        <option value="rent" ${!isElec ? "selected" : ""}>Rent statement</option><option value="electric" ${isElec ? "selected" : ""}>Pepco electric bill</option></select></div>
      <div class="field"><label>Month paid</label><input id="h-month" type="month" value="${esc(String(d.month).slice(0, 7))}"></div>
    </div>
    <div class="section-title">${isElec ? "Amount" : "Charges"}</div>
    <div class="form" id="h-lines">${homeLinesHTML(d)}</div>
    <div class="small muted footnote" id="h-sum"></div>
    ${isElec ? `<div class="section-title">Usage</div><div class="form">
      <div class="field"><label>kWh used</label><input id="h-kwh" inputmode="decimal" value="${esc(num(d.usage_kwh))}"></div>
      <div class="field"><label>Last year</label><input id="h-kwh-last" inputmode="decimal" placeholder="kWh, same month" value="${esc(num(d.usage_last_year))}"></div>
      <div class="field"><label>Used in</label><input id="h-bill-month" type="month" value="${esc(String(d.details?.bill_month || "").slice(0, 7))}"></div>
      <div class="field"><label>From</label><input id="h-start" type="date" value="${esc(d.service_start || "")}"></div>
      <div class="field"><label>To</label><input id="h-end" type="date" value="${esc(d.service_end || "")}"></div>
      <div class="field"><label>Due date</label><input id="h-due" type="date" value="${esc(d.due_date || "")}"></div>
      <div class="field"><label>Avg temp °F</label><input id="h-temp" inputmode="decimal" value="${esc(num(d.avg_temp))}"></div>
      <div class="field"><label>Last year °F</label><input id="h-temp-last" inputmode="decimal" value="${esc(num(d.avg_temp_last_year))}"></div>
      <div class="field"><label>Supply</label><span class="prefix">$</span><input id="h-supply" inputmode="decimal" value="${esc(num(d.details?.supply))}"></div>
      <div class="field"><label>Delivery</label><span class="prefix">$</span><input id="h-delivery" inputmode="decimal" value="${esc(num(d.details?.delivery))}"></div>
      <div class="field"><label>Taxes</label><span class="prefix">$</span><input id="h-taxes" inputmode="decimal" value="${esc(num(d.details?.taxes))}"></div>
    </div>` : ""}
    <div class="section-title">Notes</div>
    <div class="form"><div class="field"><textarea id="h-notes" placeholder="Optional">${esc(d.notes || "")}</textarea></div></div>
    <p></p><button class="btn" data-action="home-save">Save</button>
    ${d.existing ? `<p></p><button class="btn danger" data-action="home-delete" data-id="${d.existing.id}">Delete</button>` : ""}
  </div>`);
  updateHomeSum();
}

function homeLinesHTML(d) {
  const opts = (sel) => HOME_KEYS.map((k) => `<option value="${k}" ${k === sel ? "selected" : ""}>${HOME_KINDS[k].title}</option>`).join("");
  return d.lines.map((l, i) => `<div class="field home-line">
      <div class="home-line-main"><input data-hl="label" data-i="${i}" value="${esc(l.label)}" placeholder="Charge">
        <select data-hl="key" data-i="${i}">${opts(l.key)}</select>${l.period ? `<span class="small muted">${esc(l.period)}</span>` : ""}</div>
      <span class="prefix">$</span><input class="home-amt" data-hl="amount" data-i="${i}" inputmode="decimal" value="${Number(l.amount || 0).toFixed(2)}">
      <button class="icon-btn" data-action="home-remove-line" data-i="${i}" aria-label="Remove">${icon("x")}</button></div>`).join("")
    + `<button class="field link" data-action="home-add-line" style="width:100%">${icon("plus")} Add a charge</button>`;
}

function readHomeLines() {
  if (!homeDraft) return;
  sheet.querySelectorAll("[data-hl]").forEach((el) => {
    const l = homeDraft.lines[Number(el.dataset.i)];
    if (!l) return;
    if (el.dataset.hl === "amount") l.amount = parseAmount(el.value) ?? 0;
    else l[el.dataset.hl] = el.value;
  });
}

function updateHomeSum() {
  readHomeLines();
  const el = $("#h-sum");
  if (!el || !homeDraft) return;
  const sum = homeDraft.lines.reduce((s, l) => s + Number(l.amount || 0), 0);
  const pay = homeDraft.details?.payment;
  el.textContent = `Total ${money(sum)}${pay ? ` · payment ${money(pay.amount)}${Math.abs(pay.amount - sum) < 0.015 ? " ✓" : ""}` : ""}. A minus sign is a credit (like the parking discount).`;
}

function homeField(id) { const v = $(`#${id}`)?.value; return v == null || v === "" ? null : v; }

async function saveHomeDraft() {
  const d = homeDraft;
  if (!d) return;
  readHomeLines();
  const month = homeField("h-month");
  if (!month) { toast("Pick the month."); return; }
  const source = $("#h-source")?.value || d.source;
  const lines = d.lines.filter((l) => l.label.trim() || Number(l.amount)).map((l) => ({ key: l.key, label: l.label.trim() || HOME_KINDS[l.key].title, amount: Number(l.amount) || 0, period: l.period || "" }));
  const total = Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
  const monthDay = `${month}-01`;
  const clash = state.homeBills.find((b) => b.month === monthDay && b.source === source && b.id !== d.existing?.id);
  if (clash && !confirm(`There's already a ${HOME_SOURCES[source].toLowerCase()} for ${fmtMonth(fromDay(monthDay))}. Replace it?`)) return;
  const id = d.existing?.id || clash?.id || crypto.randomUUID();
  const n = (v) => (v == null ? null : parseAmount(v));
  const details = { ...(d.details || {}) };
  const row = { id, month: monthDay, source, vendor: source === "electric" ? "Pepco" : (d.vendor || "Apartment"), total, lines, notes: clean(homeField("h-notes") || ""),
    statement_date: d.statement_date || null, added_by: d.existing?.added_by || whoAmI() || null };
  if (source === "electric") {
    Object.assign(row, {
      usage_kwh: n(homeField("h-kwh")), usage_last_year: n(homeField("h-kwh-last")), avg_temp: n(homeField("h-temp")), avg_temp_last_year: n(homeField("h-temp-last")),
      service_start: homeField("h-start"), service_end: homeField("h-end"), due_date: homeField("h-due"),
    });
    const bm = homeField("h-bill-month");
    Object.assign(details, { supply: n(homeField("h-supply")), delivery: n(homeField("h-delivery")), taxes: n(homeField("h-taxes")), bill_month: bm ? `${bm}-01` : null });
    if (row.service_start && row.service_end) details.days = Math.round((fromDay(row.service_end) - fromDay(row.service_start)) / 86400000) + 1;
    if (row.usage_kwh !== d.usage_kwh || row.usage_last_year !== d.usage_last_year) details.change_pct = null;
  }
  row.details = details;
  showBusy("Saving…");
  try {
    if (d.blob && !d.riskyFile) {
      const path = `home/${id}/${source === "electric" ? "Pepco" : "Rent"}_${month}.${d.ext || "jpg"}`;
      const up = await sb.storage.from(CONFIG.imageBucket).upload(path, d.blob, { contentType: d.ext === "pdf" ? "application/pdf" : "image/jpeg", upsert: true });
      if (up.error) throw up.error;
      row.file_path = path;
    }
    if (clash && clash.id !== id) {
      await sb.from("home_bills").delete().eq("id", clash.id);
      state.homeBills = state.homeBills.filter((x) => x.id !== clash.id);
    }
    const { data, error } = await sb.from("home_bills").upsert(row, { onConflict: "id" }).select(HOME_COLUMNS).single();
    if (error) throw error;
    upsertHomeLocal(data);
    hideBusy();
    closeSheet();
    homeDraft = null;
    state.homeMonth = startOfMonth(fromDay(monthDay));
    render();
    toast(`Saved the ${HOME_SAVED[source]} · ${money(total)}`);
  } catch (error) {
    hideBusy();
    toast(/home_bills/.test(error.message || "") ? "Run home_bills.sql in Supabase first (see the Rent tab)." : `Couldn't save: ${error.message}`);
  }
}

async function deleteHomeBill(id) {
  const b = state.homeBills.find((x) => x.id === id);
  if (!b || !confirm(`Delete this ${HOME_SOURCES[b.source]?.toLowerCase() || "bill"} for ${fmtMonth(fromDay(b.month))}?`)) return;
  const { error } = await sb.from("home_bills").delete().eq("id", id);
  if (error) { toast(`Couldn't delete: ${error.message}`); return; }
  if (b.file_path) sb.storage.from(CONFIG.imageBucket).remove([b.file_path]);
  state.homeBills = state.homeBills.filter((x) => x.id !== id);
  saveCache();
  closeSheet();
  render();
  toast("Deleted");
}

function editHomeBill(id) {
  const b = state.homeBills.find((x) => x.id === id);
  if (!b) return;
  openHomeEditor({ ...b, existing: b, lines: billLines(b).map((l) => ({ ...l })), details: { ...(b.details || {}) }, note: "" });
}

function openHomeBill(id) {
  const b = state.homeBills.find((x) => x.id === id);
  if (!b) return;
  const isElec = b.source === "electric";
  openSheet(`<div class="inner">
    <div class="sheet-bar"><button class="link" data-action="close">Close</button><h2>${isElec ? "Pepco Bill" : "Rent Statement"}</h2><button class="link" data-action="home-edit" data-id="${b.id}">Edit</button></div>
    <div class="card"><div class="muted small">${fmtMonth(fromDay(b.month))}${b.added_by ? ` · added by ${esc(b.added_by)}` : ""}</div><div class="big">${money(b.total)}</div>
      ${isElec && b.usage_kwh ? `<div class="small muted">${kwhFmt(b.usage_kwh)}${b.due_date ? ` · due ${shortDay(b.due_date)}` : ""}</div>` : ""}</div>
    <div class="form">${billLines(b).map((l) => `<div class="field"><label style="flex:1">${esc(l.label)}${l.period ? `<br><span class="small muted">${esc(l.period)}</span>` : ""}</label><span class="num">${money(l.amount)}</span></div>`).join("")}</div>
    ${b.notes ? `<p class="footnote">${esc(b.notes)}</p>` : ""}
    ${b.file_path ? `<div class="section-title">The ${/\.pdf$/i.test(b.file_path) ? "PDF" : "screenshot"}</div><div id="home-file" class="receipt-view"><div class="spinner"></div></div>` : ""}
  </div>`);
  if (b.file_path) loadHomeFile(b.file_path);
}

async function loadHomeFile(path) {
  const box = $("#home-file");
  const url = await imageURL(path);
  if (!box?.isConnected) return;
  if (!url) { box.innerHTML = `<p class="muted">Couldn't load the file. Check your connection.</p>`; return; }
  box.innerHTML = /\.pdf$/i.test(path)
    ? `<div class="pdf-open"><iframe class="doc-frame" title="The bill" src="${url}"></iframe><a class="btn secondary" href="${url}" target="_blank" rel="noopener">Open PDF</a></div>`
    : `<img src="${url}" alt="The statement" data-action="zoom">`;
}

function homeAction(action, el) {
  switch (action) {
    case "home-add": openHomeAddMenu(el.dataset.kind); return true;
    case "home-pick": pickHome(el.dataset.accept); return true;
    case "home-manual": closeSheet(); openHomeEditor(newHomeDraft(homeKindWanted || "rent")); return true;
    case "home-month": state.homeMonth = addMonths(state.homeMonth, Number(el.dataset.step)); render(); return true;
    case "home-open": openHomeBill(el.dataset.id); return true;
    case "home-edit": editHomeBill(el.dataset.id); return true;
    case "home-save": saveHomeDraft(); return true;
    case "home-delete": deleteHomeBill(el.dataset.id); return true;
    case "go-home": state.tab = "home"; state.homeMonth = startOfMonth(state.month); window.scrollTo(0, 0); render(); return true;
    case "home-remove-line":
      readHomeLines();
      homeDraft?.lines.splice(Number(el.dataset.i), 1);
      $("#h-lines").innerHTML = homeLinesHTML(homeDraft); updateHomeSum(); return true;
    case "home-add-line":
      readHomeLines();
      homeDraft?.lines.push({ key: homeDraft.source === "electric" ? "electric" : "other", label: "", amount: 0, period: "" });
      $("#h-lines").innerHTML = homeLinesHTML(homeDraft); updateHomeSum();
      sheet.querySelector(`[data-hl="label"][data-i="${homeDraft.lines.length - 1}"]`)?.focus(); return true;
  }
  return false;
}

sheet.addEventListener("input", (event) => { if (event.target.dataset?.hl === "amount") updateHomeSum(); });
sheet.addEventListener("change", (event) => {
  const t = event.target;
  if (t.dataset?.hl) updateHomeSum();
  if (t.id === "h-source" && homeDraft) {
    readHomeLines();
    homeDraft.source = t.value;
    homeDraft.month = `${homeField("h-month") || String(homeDraft.month).slice(0, 7)}-01`;
    if (t.value === "electric" && !homeDraft.lines.some((l) => l.key === "electric")) homeDraft.lines = newHomeDraft("electric").lines;
    openHomeEditor(homeDraft);
  }
});
$("#pick-home").addEventListener("change", (e) => handleHomeFiles(e.target.files));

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
