// Currency support: receipts can be in any of these currencies.
// Every total is also saved in US dollars, so budgets and dashboards are always in USD.
// Exchange rates come from Frankfurter (frankfurter.dev), a free service that publishes
// official central-bank rates (European Central Bank) for each business day.

export const CURRENCIES = {
  USD: "US dollar", EUR: "Euro", GBP: "British pound", CAD: "Canadian dollar", MXN: "Mexican peso",
  JPY: "Japanese yen", CHF: "Swiss franc", AUD: "Australian dollar", NZD: "New Zealand dollar",
  CNY: "Chinese yuan", HKD: "Hong Kong dollar", SGD: "Singapore dollar", KRW: "South Korean won",
  INR: "Indian rupee", PHP: "Philippine peso", THB: "Thai baht", IDR: "Indonesian rupiah", MYR: "Malaysian ringgit",
  BRL: "Brazilian real", ZAR: "South African rand", ILS: "Israeli shekel", TRY: "Turkish lira",
  SEK: "Swedish krona", NOK: "Norwegian krone", DKK: "Danish krone", ISK: "Icelandic króna",
  PLN: "Polish złoty", CZK: "Czech koruna", HUF: "Hungarian forint", RON: "Romanian leu", BGN: "Bulgarian lev",
};

export function isSupported(code) {
  return Boolean(code && CURRENCIES[String(code).toUpperCase()]);
}

export function symbolFor(code) {
  try {
    const parts = new Intl.NumberFormat("en-US", { style: "currency", currency: code, currencyDisplay: "narrowSymbol" }).formatToParts(0);
    return parts.find((p) => p.type === "currency")?.value || code;
  } catch {
    return code;
  }
}

export function formatIn(amount, code = "USD") {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: code, currencyDisplay: "narrowSymbol" }).format(Number(amount) || 0);
  } catch {
    return `${(Number(amount) || 0).toFixed(2)} ${code}`;
  }
}

/** Best guess at a receipt's currency from its text (used when Azure doesn't say). */
export function detectCurrency(text) {
  const t = String(text || "");
  const codes = t.toUpperCase().match(/\b(EUR|GBP|CAD|MXN|JPY|CHF|AUD|NZD|CNY|RMB|HKD|SGD|KRW|INR|PHP|THB|BRL|ZAR|SEK|NOK|DKK|PLN|CZK|HUF)\b/);
  if (codes) return codes[1] === "RMB" ? "CNY" : codes[1];
  if (/€/.test(t)) return "EUR";
  if (/£/.test(t)) return "GBP";
  if (/C\$|CA\$/.test(t)) return "CAD";
  if (/MX\$|M\.N\./.test(t)) return "MXN";
  if (/¥|円/.test(t)) return "JPY";
  if (/₹/.test(t)) return "INR";
  if (/₩/.test(t)) return "KRW";
  if (/R\$/.test(t)) return "BRL";
  return "USD";
}

function cacheGet(key) {
  try { return JSON.parse(localStorage.getItem(`rk-rate-${key}`) || "null"); } catch { return null; }
}
function cacheSet(key, value) {
  try { localStorage.setItem(`rk-rate-${key}`, JSON.stringify(value)); } catch { /* fine */ }
}

/**
 * How many US dollars one unit of `code` was worth on `day` (yyyy-mm-dd).
 * Weekends and holidays use the previous business day's rate.
 * Returns { rate, day } or throws if no rate could be found.
 */
export async function rateToUSD(code, day) {
  code = String(code || "USD").toUpperCase();
  if (code === "USD") return { rate: 1, day };
  const today = new Date().toISOString().slice(0, 10);
  const when = !day || day > today ? "latest" : day;
  const key = `${code}-${when}`;
  const cached = when !== "latest" && cacheGet(key);
  if (cached) return cached;

  const sources = [
    `https://api.frankfurter.dev/v1/${when}?base=${code}&symbols=USD`,
    `https://api.frankfurter.app/${when}?from=${code}&to=USD`,
  ];
  for (const url of sources) {
    try {
      const response = await fetch(url);
      if (!response.ok) continue;
      const data = await response.json();
      const rate = Number(data?.rates?.USD);
      if (rate > 0) {
        const result = { rate, day: data.date || when };
        if (when !== "latest") cacheSet(key, result);
        return result;
      }
    } catch { /* try the next source */ }
  }
  throw new Error(`No exchange rate found for ${code}`);
}
