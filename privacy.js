// Track It: privacy filter.
// Removes numbers that could be used to steal money or an identity before anything is saved:
// card numbers (full or partly hidden, including the last 4 digits), bank account and routing numbers,
// utility, phone, insurance and other account numbers, Social Security numbers, dates of birth,
// driver's licence and passport numbers, and PINs.
// Amounts, dates, store names, items, and receipt or order numbers (needed to match returns) are kept.

const GONE = "[removed]";
const CARD_GONE = "card ••••";

function luhn(digits) {
  let sum = 0, alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
}

const CARD_BRANDS = String.raw`visa|master\s?card|mc|amex|american[\s_]express|discover|diners|jcb|debit|credit|card|chase|citi|capital one|apple card`;
const LABELS = String.raw`(?:account|acct|a\/c|customer|member(?:ship)?|policy|subscriber|service|meter|billing|loan|mortgage|routing|aba|iban|swift|bic|sort code|card|cardholder|ssn|social security|tax ?id|tin|itin|ein|driver'?s? licen[cs]e|dl|licen[cs]e|passport|national id|id card|insurance|medicare|medicaid|member id|group|rx bin|pcn|pin|cvv|cvc|security code|routing)`;

/**
 * Cleans text before it is saved. Returns { text, found: Set of what was removed }.
 * `found` tells the app whether to keep a file: bank, account and ID numbers mean "don't keep the original".
 */
export function redact(input) {
  let text = String(input ?? "");
  const found = new Set();
  if (!text) return { text, found };

  // Social Security numbers (123-45-6789)
  text = text.replace(/\b(?!000|666|9\d\d)\d{3}[- ](?!00)\d{2}[- ](?!0000)\d{4}\b/g, (m, i, s) => {
    const before = s.slice(Math.max(0, i - 40), i);
    if (/(phone|tel|fax|call|order|receipt|trans|invoice|confirmation|#)\s*:?\s*$/i.test(before)) return m;
    found.add("ssn"); return GONE;
  });

  // Full card numbers: 15–16 digits (spaces or dashes allowed) that pass the card check
  text = text.replace(/\b(?:\d[ -]?){14,18}\d\b/g, (m, i, s) => {
    const digits = m.replace(/\D/g, "");
    if (digits.length < 15 || digits.length > 19 || !/^[3-6]/.test(digits) || !luhn(digits)) return m;
    const before = s.slice(Math.max(0, i - 30), i);
    if (/(receipt|order|trans(action)?|invoice|confirmation|tracking|upc|sku|item|barcode)\s*(#|no\.?|number|id)?\s*:?\s*$/i.test(before)) return m;
    found.add("card"); return CARD_GONE;
  });

  // Labelled numbers: Account# 5504 0560 934, Routing 021000021, Meter# 4ED312387831, Member ID W12345678…
  text = text.replace(new RegExp(String.raw`\b(${LABELS})\b(\s*(?:#|no\.?|number|num|id|nbr)?\s*[:#.]?\s*)((?=[A-Z0-9 -]*\d)[A-Z0-9](?:[A-Z0-9-]| (?=[A-Z0-9-]*\d))*[A-Z0-9])`, "gi"), (m, label, sep, value) => {
    const digits = value.replace(/\D/g, "");
    if (digits.length < 4) return m;                               // "Card 1" or "Group 2" isn't an account number
    if (/^(pin|cvv|cvc|security code)$/i.test(label) && digits.length > 6) return m;
    found.add(/routing|aba|iban|swift|bic|sort code|account|acct|a\/c|loan|mortgage/i.test(label) ? "bank" : /ssn|social|tax|tin|itin|ein|licen|dl|passport|national|id card/i.test(label) ? "id" : "account");
    return `${label}${sep}${GONE}`;
  });

  // Partly hidden cards: ************1008, XXXX1008, ending in 1008, AMEX 0000000000-0 1008
  text = text.replace(/[*xX•·.#]{4,}[\s-]*\d{2,6}\b/g, () => { found.add("card"); return CARD_GONE; });
  text = text.replace(/\b(ending|ends|ending in|last\s*(?:4|four)(?:\s*digits)?)\s*(in|with|:)?\s*\d{4}\b/gi, () => { found.add("card"); return CARD_GONE; });
  text = text.replace(new RegExp(String.raw`\b(${CARD_BRANDS})\b([^\n\d]{0,14})(\d{4})\b(?!\s*[-/.]\d)`, "gi"), (m, brand, mid, last4, i, s) => {
    if (/total|tax|\$|amount|due|balance|points/i.test(mid)) return m;
    if (/^(credit|debit|card)$/i.test(brand) && !/[*x•#]|ending|no|number|#|:/i.test(mid)) return m;
    found.add("card"); return `${brand}${mid}••••`;
  });

  // Dates of birth
  text = text.replace(/\b(date of birth|birth ?date|d\.?o\.?b\.?|born)\s*:?\s*\d{1,4}[\/.-]\d{1,2}[\/.-]\d{1,4}/gi, (m, label) => { found.add("id"); return `${label}: ${GONE}`; });

  // IBAN (GB29 NWBK 6016 1331 9268 19)
  text = text.replace(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?\b/g, (m) => {
    if (m.replace(/\s/g, "").length < 15) return m;
    found.add("bank"); return GONE;
  });

  return { text, found };
}

/** Just the cleaned text. */
export function clean(text) { return redact(text).text; }

/** True when the text shows bank, account or ID numbers, so the original file shouldn't be kept. */
export function riskyDocument(text) {
  const { found } = redact(text);
  return found.has("bank") || found.has("account") || found.has("id") || found.has("ssn");
}

/** Emails that should never be read into the app: bank and card statements, tax forms, sign-in codes. */
export const NEVER_IMPORT = /(verification|security|one[- ]time|login|sign[- ]in|2fa|two[- ]factor|authentication)\s*(code|pin|passcode|link)|reset (your )?password|password reset|bank statement|account statement|credit card statement|card statement|statement is (ready|available)[^\n]{0,40}(bank|card|checking|savings|credit)|(checking|savings|brokerage|retirement|401\s?k|ira) (account|statement)|direct deposit|wire transfer|w-?2\b|1099|tax (form|document|return)|social security|ssn|identity verification|verify your identity/i;
