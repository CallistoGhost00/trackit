// Track It: reading rent statements (the apartment's "Recent Activity" screen) and Pepco bills.
// Pure functions, so they can be tested without a phone.

export const HOME_KINDS = {
  rent:    { title: "Rent",        icon: "building", color: "var(--accent)" },
  parking: { title: "Parking",     icon: "car",      color: "var(--blue)" },
  electric:{ title: "Electricity", icon: "bolt",     color: "var(--amber)" },
  water:   { title: "Water",       icon: "drop",     color: "var(--teal)" },
  sewer:   { title: "Sewer",       icon: "pipe",     color: "var(--green)" },
  hvac:    { title: "HVAC",        icon: "fan",      color: "var(--orange)" },
  trash:   { title: "Trash",       icon: "bag",      color: "var(--purple)" },
  fees:    { title: "Fees",        icon: "receipt",  color: "var(--purple)" },
  other:   { title: "Other",       icon: "list",     color: "var(--blue)" },
};
export const HOME_KEYS = Object.keys(HOME_KINDS);

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const round2 = (n) => Math.round(n * 100) / 100;
const num = (s) => Number(String(s).replace(/,/g, ""));

/** Which kind of charge a rent-statement line is. */
export function homeKind(label) {
  const l = String(label || "").toLowerCase();
  if (/payment|paid by|credit card|\beft\b|ach\b|refund/.test(l)) return "payment";
  if (/fee|admin|late charge|convenience/.test(l)) return "fees";
  if (/\brent\b/.test(l)) return "rent";
  if (/parking|garage|car ?port/.test(l)) return "parking";
  if (/sewer/.test(l)) return "sewer";
  if (/water/.test(l)) return "water";
  if (/hvac|heat|cooling|\bac\b/.test(l)) return "hvac";
  if (/electric|pepco|power/.test(l)) return "electric";
  if (/trash|refuse|waste|valet/.test(l)) return "trash";
  return "other";
}

/** "TUESDAY, DECEMBER 1, 2026" → Date, or null. */
function headerDate(line) {
  const m = line.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(20\d{2})\b/i);
  if (!m) return null;
  return new Date(Number(m[3]), MONTHS.indexOf(m[1].toLowerCase().slice(0, 3)), Number(m[2]));
}

// "+ $3,618.00", "– $125.00", "-$1.80", "$15.15"
const MONEY = /([+\-–—−~]?)\s*\$\s*(\d{1,3}(?:,\d{3})*(?:\.\d{2})|\d+\.\d{2})/;

export function isRentStatement(text) {
  const t = String(text || "");
  return /apartment rent|recent activity|resident services|account balance/i.test(t) && /(rent|parking|water|sewer)/i.test(t) && !/pepco/i.test(t);
}

/**
 * Reads the apartment portal's "Recent Activity" list.
 * Returns { month, date, lines, total, payment, balance, checks }.
 * Charges are taken from the newest day that has charges (and the rest of that month).
 */
export function parseRentStatement(text) {
  const raw = String(text || "").split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const entries = [];       // { date, label, amount, sign }
  let date = null, label = [], balance = null;
  const bal = String(text).match(/balance is\s*\$?\s*(-?[\d,]+\.\d{2})/i);
  if (bal) balance = num(bal[1]);

  for (const line of raw) {
    const d = headerDate(line);
    if (d && /day\b|,\s*20\d{2}/i.test(line) && !MONEY.test(line)) { date = d; label = []; continue; }
    if (/balance is|account balance|recent activity|^\$?0\.00$/i.test(line)) { label = []; continue; }
    const m = line.match(MONEY);
    if (m) {
      const before = line.slice(0, m.index).trim();
      const name = [...label, before].filter(Boolean).join(" ").replace(/\s+[+\-–—−~]$/, "").trim();
      label = [];
      if (!name || !date) continue;
      const sign = /[\-–—−~]/.test(m[1]) ? -1 : 1;
      entries.push({ date, label: name, amount: num(m[2]), sign });
      continue;
    }
    if (/^\d{1,2}:\d{2}$/.test(line)) continue;   // the phone's clock
    label.push(line);
    if (label.length > 3) label.shift();
  }

  // Screenshots overlap: the same line seen twice on the same day is counted once.
  const seen = new Set();
  const unique = entries.filter((e) => {
    const k = `${e.date.toDateString()}|${e.label.toLowerCase()}|${e.sign * e.amount}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const charges = unique.filter((e) => homeKind(e.label) !== "payment");
  const payments = unique.filter((e) => homeKind(e.label) === "payment");
  if (!charges.length) return { month: null, date: null, lines: [], total: 0, payment: null, balance, checks: false };

  const newest = charges.reduce((a, e) => (e.date > a ? e.date : a), charges[0].date);
  const month = new Date(newest.getFullYear(), newest.getMonth(), 1);
  const inMonth = charges.filter((e) => e.date.getFullYear() === month.getFullYear() && e.date.getMonth() === month.getMonth());

  // The payment made right after these charges usually equals them exactly.
  const after = payments.filter((p) => p.date >= newest).sort((a, b) => a.date - b.date)[0] || null;
  const sumOf = (list) => round2(list.reduce((s, e) => s + e.sign * e.amount, 0));
  let checks = false;
  if (after) {
    if (Math.abs(sumOf(inMonth) - after.amount) < 0.015) checks = true;
    else {
      // A minus sign can get lost in the scan (a parking credit, say). Try flipping one line.
      for (const e of inMonth) {
        e.sign *= -1;
        if (Math.abs(sumOf(inMonth) - after.amount) < 0.015) { checks = true; break; }
        e.sign *= -1;
      }
    }
  }

  const lines = inMonth.map((e) => {
    const period = (e.label.match(/(\d{1,2}\/\d{1,2}\/\d{2,4}\s*[-–]\s*\d{1,2}\/\d{1,2}\/\d{2,4})/) || e.label.match(/\((\d{1,2}\/\d{4})\)/) || [])[1] || "";
    const clean = e.label.replace(/\s*[-–]\s*\d{1,2}\/\d{1,2}\/\d{2,4}\s*[-–]\s*\d{1,2}\/\d{1,2}\/\d{2,4}/, "")
      .replace(/\s*\(\d{1,2}\/\d{4}\)/, "").replace(/\s*[-–]\s*$/, "").trim();
    return { key: homeKind(e.label), label: clean, amount: round2(e.sign * e.amount), period: period.replace(/\s*[-–]\s*/, " – ") };
  });
  return {
    month, date: newest, lines, total: sumOf(inMonth),
    payment: after ? { amount: after.amount, date: after.date, label: after.label } : null,
    balance, checks,
  };
}

export function isPepco(text) {
  return /pepco/i.test(String(text || "")) && /(kwh|amount due|electric)/i.test(String(text || ""));
}

function shortDate(s) {
  const m = String(s || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!m) return null;
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return new Date(y, Number(m[1]) - 1, Number(m[2]));
}

function moneyAfter(text, re) {
  const m = text.match(new RegExp(re.source + String.raw`[^$\d\n]{0,40}\n?[^$\d\n]{0,20}\$\s*(-?[\d,]+\.\d{2})`, "i"));
  return m ? num(m[m.length - 1]) : null;
}

/**
 * Reads a Pepco electric bill (PDF, photo or screenshot).
 * Returns { total, due, issued, start, end, days, kwh, lastYearKwh, changePct, temp, lastYearTemp,
 *           supply, delivery, taxes, month, billMonth, lines }.
 */
export function parsePepco(text) {
  const t = String(text || "").replace(/\r/g, "");
  const out = { vendor: "Pepco" };
  out.total = moneyAfter(t, /amount due/) ?? moneyAfter(t, /total amount due/) ?? moneyAfter(t, /service period total/) ?? moneyAfter(t, /new charges/);
  const due = t.match(/due date[^\d\n]{0,20}\n?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i);
  out.due = due ? shortDate(due[1]) : null;
  const issued = t.match(/issued\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i);
  out.issued = issued ? shortDate(issued[1]) : null;
  const svc = t.match(/service from\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s*to\s*(\d{1,2}\/\d{1,2}\/\d{2,4})(?:\s*\((\d+)\s*days?\))?/i)
    || t.match(/billing period:?\s*([a-z]{3}\w*\.? \d{1,2},? \d{4})\s*to\s*([a-z]{3}\w*\.? \d{1,2},? \d{4})/i);
  if (svc) {
    out.start = shortDate(svc[1]) || headerDate(svc[1]);
    out.end = shortDate(svc[2]) || headerDate(svc[2]);
    out.days = svc[3] ? Number(svc[3]) : (out.start && out.end ? Math.round((out.end - out.start) / 86400000) : null);
  }
  const bm = t.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+(20\d{2})\b/i);
  out.billMonth = bm ? new Date(Number(bm[2]), MONTHS.indexOf(bm[1].slice(0, 3).toLowerCase()), 1) : null;

  // kWh used: the number that appears most often before "kWh X" (each charge line repeats it).
  const counts = {};
  for (const m of t.matchAll(/(\d[\d,]*)\s*kwh\s*[x×*]/gi)) counts[num(m[1])] = (counts[num(m[1])] || 0) + 1;
  let kwh = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  kwh = kwh ? Number(kwh[0]) : null;
  if (kwh == null) {
    const use = t.match(/use \(kwh\)[^\n]*?(\d[\d,]*)\s*$/im);
    if (use) kwh = num(use[1]);
  }
  // Only the first page was read: the chart shows last year's use, then this year's ("240 186").
  const pct0 = t.match(/([+\-–−])\s*(\d{1,3})\s*%/);
  if (kwh == null && pct0) {
    const p = (/[+]/.test(pct0[1]) ? 1 : -1) * Number(pct0[2]) / 100;
    const nums = [...t.slice(pct0.index).matchAll(/(?<![\d.$/])(\d{2,4})(?![\d.%/°])/g)].map((m) => Number(m[1])).slice(0, 8);
    for (let i = 0; i + 1 < nums.length && kwh == null; i++) {
      const [a, b] = [nums[i], nums[i + 1]];
      if (a > 0 && b < 10000 && Math.abs((b - a) / a - p) < 0.012) kwh = b;
    }
  }
  out.kwh = kwh;

  // Change from last year ("−23%") and last year's use.
  const pct = t.match(/([+\-–−])\s*(\d{1,3})\s*%/);
  out.changePct = pct ? (/[+]/.test(pct[1]) ? 1 : -1) * Number(pct[2]) : null;
  out.lastYearKwh = null;
  if (kwh && out.changePct != null && out.changePct > -100) {
    const expected = kwh / (1 + out.changePct / 100);
    const near = [...t.matchAll(/(?<![\d.$/])(\d{2,4})(?![\d.%/°])/g)].map((m) => Number(m[1]))
      .filter((n) => n !== kwh && Math.abs(n - expected) / expected < 0.04)
      .sort((a, b) => Math.abs(a - expected) - Math.abs(b - expected));
    out.lastYearKwh = near.length ? near[0] : Math.round(expected);
  }

  // Average temperature: "52° 55°" (last year, this year). "+3°" is the change, skipped.
  const temps = [...t.matchAll(/(^|[^+\-–\d])(\d{1,3})\s*°/g)].map((m) => Number(m[2]));
  if (temps.length >= 2) { out.lastYearTemp = temps[0]; out.temp = temps[1]; }
  else if (temps.length === 1) out.temp = temps[0];

  out.supply = moneyAfter(t, /\bsupply\b/);
  out.delivery = moneyAfter(t, /\bdelivery\b/);
  out.taxes = moneyAfter(t, /taxes\s*&\s*surcharges/);
  out.previous = moneyAfter(t, /previous balance/);

  // Paid in the month it's due.
  const paidIn = out.due || out.issued || out.end;
  out.month = paidIn ? new Date(paidIn.getFullYear(), paidIn.getMonth(), 1) : null;
  const period = out.start && out.end ? `${fmt(out.start)} – ${fmt(out.end)}` : "";
  out.lines = [{ key: "electric", label: "Pepco electricity", amount: out.total ?? 0, period }];
  return out;
}

function fmt(d) { return `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(2)}`; }

/** Totals by kind for a month's bills. */
export function homeTotals(bills) {
  const by = {};
  for (const b of bills) for (const l of b.lines || []) by[l.key] = round2((by[l.key] || 0) + Number(l.amount || 0));
  const total = round2(Object.values(by).reduce((a, b) => a + b, 0));
  return { by, total };
}
