// Track It: reading return receipts and refunds, and finding the purchase they belong to.
// Pure functions, so they can be tested without a phone.

const MONEY = String.raw`\(?-?\s?\$?\s?(\d{1,3}(?:,\d{3})*\.\d{2}|\d+\.\d{2})\)?-?`;
const num = (s) => Number(String(s).replace(/[^0-9.]/g, ""));
const round2 = (n) => Math.round(n * 100) / 100;

const STRONG = /\b(return receipt|returns? (?:receipt|transaction|slip|summary)|merchandise return|refund (?:receipt|total|amount|issued|summary|subtotal)|total refund|amount refunded|refunded to|refund to (?:your|original|visa|mastercard|amex|card)|credited to|store credit|merchandise credit|your refund|refund for your return|we(?:'|’)ve issued (?:your|a) refund|return (?:received|processed|complete)|item(?:s)? returned|returned item|exchange receipt|rtn|return\s*:|orig(?:inal)?\.?\s*trans|returns? summary|returns? total|refund requested|return tax|total items returned)/i;
const RETURN_HEADING = /^\s*\**\s*returns?\s*\**\s*$/im;   // a line that just says RETURN or RETURNS
const WEAK = /\b(return(?:ed|s)?|refund(?:ed)?|credit)\b/i;
const NEGATIVE_TOTAL = new RegExp(String.raw`\b(total|balance|amount|refund|tender)\b[^\n]{0,25}?(-\s?\$?\s?\d[\d,]*\.\d{2}|\(\$?\d[\d,]*\.\d{2}\)|\$?\d[\d,]*\.\d{2}-)`, "i");

function parseDate(s) {
  const m = String(s || "").match(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const d = new Date(y, Number(m[1]) - 1, Number(m[2]));
    return isNaN(d) ? null : d;
  }
  const w = String(s || "").match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/i);
  if (w) return new Date(Number(w[3]), "janfebmaraprmayjunjulaugsepoctnovdec".indexOf(w[1].toLowerCase().slice(0, 3)) / 3, Number(w[2]));
  return null;
}

/**
 * Is this a return or refund, and what does it say about the original purchase?
 * Returns { isReturn, refund, originalDate, originalRef, orderNumber }.
 */
export function readReturn(text) {
  const t = String(text || "");
  const strong = STRONG.test(t) || RETURN_HEADING.test(t);
  // A negative total counts only on its own line (not "TOTAL SAVINGS 5.00-"), and "returns accepted
  // within 90 days" on an ordinary receipt doesn't make it a return.
  // The biggest negative "total" line that isn't tax, a subtotal or savings: "Total -$188.68", "Total 234.05-".
  const negLines = t.split("\n").filter((l) => NEGATIVE_TOTAL.test(l) && !/sav(e|ed|ing)|discount|coupon|promo|off\b|points|reward|tax|sub\s*-?total/i.test(l));
  const negLine = negLines.sort((a, b) => num(b.match(NEGATIVE_TOTAL)[2]) - num(a.match(NEGATIVE_TOTAL)[2]))[0];
  const negative = !!negLine;
  const weak = WEAK.test(t.replace(/return(s)?\s*(policy|by|within|accepted|allowed|period|window|info)[^\n]*/gi, "").replace(/\b(credit card|debit\/credit|credit\s*:?\s*\*)/gi, ""));
  const isReturn = strong || (negative && weak);
  let refund = null;
  const labelled = t.match(new RegExp(String.raw`(?:refund total|total refund|amount refunded|refund amount|total credit|returns? total|total returns?|refund)\s*:?\s*(?:of\s*)?${MONEY}`, "i"));
  if (labelled) refund = num(labelled[1]);
  else if (negLine) refund = num(negLine.match(NEGATIVE_TOTAL)[2]);
  // Where the original purchase is printed:
  //   Macy's:          "Orig Trans ID 10/09/26 033-0450-1296"
  //   Aveda:           "Return / Store: 21938 / Date: 11/8/26 / Trans: 6535" under each item
  //   Nordstrom Rack:  "RETURNS / Receipt 6626700520621117264"
  const origLine = t.match(/orig(?:inal)?\.?\s*trans(?:action)?\.?\s*(?:id|#|no\.?)?\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})?\s*([0-9][0-9\-]{5,})?/i);
  const block = t.match(/\breturn\s*\n\s*store:?\s*(\d+)\s*\n\s*date:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s*\n\s*trans:?\s*(\d+)/i);
  const rackReceipt = t.match(/returns?\s*\n\s*receipt\s*#?:?\s*(\d{8,})/i);
  const od = t.match(/orig(?:inal)?\.?\s*(?:purchase|trans(?:action)?|sale|receipt|order)?\s*date\s*:?\s*([^\n]{6,20})/i)
    || t.match(/(?:purchased|ordered|bought)\s+on\s*:?\s*([^\n]{6,20})/i);
  const ref = t.match(/orig(?:inal)?\.?\s*(?:trans(?:action)?|receipt|order|ref(?:erence)?|invoice)\s*(?:#|no\.?|number|id)?\s*:?\s*([A-Z0-9][A-Z0-9\-]{3,})/i);
  const order = t.match(/\b(\d{3}-\d{7}-\d{7})\b/);
  const originalDate = (origLine?.[1] && parseDate(origLine[1])) || (block && parseDate(block[2])) || (od ? parseDate(od[1]) : null);
  const originalRef = origLine?.[2] || rackReceipt?.[1] || (block ? block[3] : null) || (ref && !/^\d{1,2}$/.test(ref[1]) ? ref[1] : null);
  return {
    isReturn, refund: refund != null ? round2(refund) : null,
    originalDate, originalRef, originalStore: block ? block[1] : null,
    orderNumber: order ? order[1] : null,
  };
}

// ── Matching a return to its purchase

function norm(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }

/** 0–1: how alike two names are (edit distance, plus shared words for reordered names). */
export function nameSimilarity(a, b) {
  a = norm(a); b = norm(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  const edit = 1 - prev[b.length] / Math.max(a.length, b.length);
  const wa = new Set(a.split(" ").filter((w) => w.length > 1)), wb = new Set(b.split(" ").filter((w) => w.length > 1));
  const shared = [...wa].filter((w) => wb.has(w)).length;
  const words = wa.size && wb.size ? shared / Math.min(wa.size, wb.size) : 0;
  return Math.max(edit, words * 0.95);
}

export function sameStore(a, b) {
  const x = norm(a).replace(/\b(the|inc|store|stores|com|llc|co)\b/g, "").replace(/\s+/g, ""), y = norm(b).replace(/\b(the|inc|store|stores|com|llc|co)\b/g, "").replace(/\s+/g, "");
  if (!x || !y) return false;
  return x === y || (Math.min(x.length, y.length) >= 3 && (x.includes(y) || y.includes(x))) || nameSimilarity(x, y) >= 0.8;
}

const near = (a, b, tol = 0.011) => Math.abs(Math.abs(a) - Math.abs(b)) < tol;

/** Pairs each returned item with an item on the purchase. Returns [{ ret, orig, score }]. */
export function matchItems(retItems, origItems, alreadyReturned = new Set()) {
  const pairs = [];
  retItems.forEach((ri, a) => origItems.forEach((oi, b) => {
    if (alreadyReturned.has(oi.id)) return;
    const sim = nameSimilarity(ri.description, oi.description);
    const price = near(ri.total_price, oi.total_price);
    if (sim >= 0.55 || (price && sim >= 0.3)) pairs.push({ a, b, score: sim + (price ? 0.5 : 0) });
  }));
  pairs.sort((x, y) => y.score - x.score);
  const usedA = new Set(), usedB = new Set(), out = [];
  for (const p of pairs) {
    if (usedA.has(p.a) || usedB.has(p.b)) continue;
    usedA.add(p.a); usedB.add(p.b);
    out.push({ ret: p.a, orig: p.b, score: p.score });
  }
  return out;
}

/** With no item lines (an emailed refund, say), which purchase items add up to the refund (with or without tax)? */
export function itemsForAmount(refund, origItems, taxRate = 0, alreadyReturned = new Set()) {
  const list = origItems.map((it, i) => ({ it, i })).filter(({ it }) => !alreadyReturned.has(it.id) && Number(it.total_price) > 0);
  const fits = (sum) => near(sum, refund, 0.02) || near(sum * (1 + taxRate), refund, 0.03);
  for (const x of list) if (fits(Number(x.it.total_price))) return [x.i];
  for (let p = 0; p < list.length; p++) for (let q = p + 1; q < list.length; q++) {
    if (fits(Number(list[p].it.total_price) + Number(list[q].it.total_price))) return [list[p].i, list[q].i];
  }
  return [];
}

/**
 * Finds the purchases a return most likely belongs to.
 *   ret: { merchant, date (Date), total (positive refund), items: [{ description, total_price }], info: readReturn(...) }
 *   receipts: saved receipts; itemsOf(id) gives a receipt's items; returnedIds: purchase items already returned.
 * Returns up to 5 candidates, best first: { receipt, score, matched: [{ ret, orig }], reasons: [] }.
 */
export function findPurchase(ret, receipts, itemsOf, returnedIds = new Set()) {
  const out = [];
  const retDate = ret.date || new Date();
  for (const r of receipts) {
    if (r.is_return || Number(r.total) <= 0 || r.id === ret.id) continue;
    const rDate = new Date(`${r.date}T12:00:00`);
    const days = Math.round((retDate - rDate) / 86400000);
    if (days < -1 || days > 400) continue;
    const reasons = [];
    let score = 0;
    const info = ret.info || {};
    const notes = `${r.notes || ""} ${r.merchant || ""}`;
    if (info.orderNumber && notes.includes(info.orderNumber)) { score += 100; reasons.push(`same order #${info.orderNumber}`); }
    if (info.originalRef && notes.toUpperCase().includes(String(info.originalRef).toUpperCase())) { score += 80; reasons.push("same receipt number"); }
    const store = sameStore(ret.merchant, r.merchant);
    if (store) { score += 40; reasons.push("same store"); }
    else if (score < 80) continue;
    if (info.originalDate) {
      const od = Math.abs(Math.round((info.originalDate - rDate) / 86400000));
      if (od === 0) { score += 40; reasons.push("purchase date on the return matches"); }
      else if (od > 2) score -= 25;
    }
    score += Math.max(0, 10 - days / 18);
    const items = itemsOf(r.id) || [];
    const matched = matchItems(ret.items || [], items, returnedIds);
    for (const m of matched) score += 25 + (near(ret.items[m.ret].total_price, items[m.orig].total_price) ? 10 : 0);
    if (matched.length) reasons.push(`${matched.length} ${matched.length === 1 ? "item matches" : "items match"}`);
    let byAmount = [];
    if (!matched.length && ret.total > 0 && items.length) {
      const taxRate = Number(r.tax) > 0 && Number(r.total) > Number(r.tax) ? Number(r.tax) / (Number(r.total) - Number(r.tax)) : 0;
      byAmount = itemsForAmount(ret.total, items, taxRate, returnedIds);
      if (byAmount.length) { score += 30; reasons.push("refund matches item prices"); }
    }
    if (ret.total > Number(r.total) + 0.02) score -= 40;
    else if (near(ret.total, r.total, 0.02)) { score += 8; reasons.push("refund equals the purchase total"); }
    out.push({ receipt: r, score: Math.round(score), matched, byAmount, reasons, days });
  }
  return out.filter((c) => c.score >= 40).sort((a, b) => b.score - a.score).slice(0, 5);
}

/** The best candidate if it's clearly the one; otherwise null (the person picks). */
export function confidentMatch(candidates) {
  const [a, b] = candidates;
  if (!a) return null;
  if (a.score >= 60 && (!b || a.score - b.score >= 15)) return a;
  return null;
}
