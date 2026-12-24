// Turns receipt text into store / date / total / tax / category.
// Used for the category on every receipt, and as the full reader when Azure is off.

const AMOUNT_RE = /(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})(?!\d)/g;

export function amounts(line) {
  const out = [];
  for (const m of line.matchAll(AMOUNT_RE)) {
    out.push(parseFloat(`${m[1].replace(/,/g, "")}.${m[2]}`));
  }
  return out;
}

function findTotal(lines) {
  const strong = ["grand total", "amount due", "balance due", "total due", "total amount", "amount paid"];
  const candidates = [];
  lines.forEach((line, i) => {
    const lower = line.toLowerCase();
    const isSub = /sub[\s-]?total/.test(lower);
    const isTotal = strong.some((s) => lower.includes(s)) ||
      (lower.includes("total") && !isSub && !lower.includes("tax") && !lower.includes("saving") &&
        !lower.includes("items") && !lower.includes("%"));
    if (!isTotal) return;
    let found = amounts(line);
    if (!found.length && i + 1 < lines.length) found = amounts(lines[i + 1]);
    candidates.push(...found);
  });
  if (candidates.length) return Math.max(...candidates);
  const all = lines.flatMap(amounts).filter((v) => v < 10000);
  return all.length ? Math.max(...all) : null;
}

function findTax(lines) {
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (!lower.includes("tax") || /before tax|pre-?tax/.test(lower)) continue;
    const found = amounts(line);
    if (found.length) return found[found.length - 1];
  }
  return null;
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };

function makeDate(y, m, d) {
  const date = new Date(y, m, d);
  const earliest = new Date(2000, 0, 1);
  const latest = new Date(Date.now() + 86400000);
  if (date.getFullYear() !== y || date.getMonth() !== m || date.getDate() !== d) return null;
  if (date < earliest || date > latest) return null;
  return date;
}

function findDate(lines) {
  for (const line of lines) {
    for (const m of line.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
      const d = makeDate(+m[1], +m[2] - 1, +m[3]);
      if (d) return d;
    }
    for (const m of line.matchAll(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/g)) {
      let year = +m[3];
      if (year < 100) year += 2000;
      const d = makeDate(year, +m[1] - 1, +m[2]);
      if (d) return d;
    }
    for (const m of line.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b/gi)) {
      const d = makeDate(+m[3], MONTHS[m[1].toLowerCase()], +m[2]);
      if (d) return d;
    }
  }
  return null;
}

function prettify(text) {
  const t = text.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
  if (t !== t.toUpperCase()) return t;
  return t.toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase());
}

function findMerchant(lines) {
  const skip = ["welcome", "receipt", "thank", "tel", "phone", "www", ".com", "invoice", "order #"];
  for (const line of lines.slice(0, 8)) {
    const lower = line.toLowerCase();
    const letters = (line.match(/\p{L}/gu) || []).length;
    if (letters < 3 || letters / Math.max(line.length, 1) <= 0.5) continue;
    if (skip.some((s) => lower.includes(s))) continue;
    if (/\d{3}[\s.\-)]*\d{3}[\s.\-]*\d{4}/.test(lower)) continue;
    if (amounts(line).length) continue;
    return prettify(line);
  }
  return null;
}

const KNOWN = [
  // Delivery apps come first: their receipts also name the restaurant.
  ["uber eats", "Uber Eats", "delivery"], ["ubereats", "Uber Eats", "delivery"], ["doordash", "DoorDash", "delivery"],
  ["door dash", "DoorDash", "delivery"], ["dashpass", "DoorDash", "delivery"],
  ["whole foods", "Whole Foods", "grocery"], ["trader joe", "Trader Joe's", "grocery"], ["kroger", "Kroger", "grocery"],
  ["publix", "Publix", "grocery"], ["walmart", "Walmart", "grocery"], ["aldi", "Aldi", "grocery"],
  ["safeway", "Safeway", "grocery"], ["costco", "Costco", "grocery"], ["target", "Target", "grocery"],
  ["wegmans", "Wegmans", "grocery"], ["food lion", "Food Lion", "grocery"], ["stop & shop", "Stop & Shop", "grocery"],
  ["shoprite", "ShopRite", "grocery"], ["h-e-b", "H-E-B", "grocery"], ["heb", "H-E-B", "grocery"],
  ["meijer", "Meijer", "grocery"], ["sprouts", "Sprouts", "grocery"], ["harris teeter", "Harris Teeter", "grocery"],
  ["winn-dixie", "Winn-Dixie", "grocery"], ["albertsons", "Albertsons", "grocery"], ["hannaford", "Hannaford", "grocery"],
  ["market basket", "Market Basket", "grocery"], ["sam's club", "Sam's Club", "grocery"], ["lidl", "Lidl", "grocery"],
  ["hy-vee", "Hy-Vee", "grocery"], ["vons", "Vons", "grocery"], ["ralphs", "Ralphs", "grocery"],
  ["fred meyer", "Fred Meyer", "grocery"], ["giant eagle", "Giant Eagle", "grocery"], ["piggly wiggly", "Piggly Wiggly", "grocery"],
  ["instacart", "Instacart", "grocery"],
  ["starbucks", "Starbucks", "restaurant"], ["mcdonald", "McDonald's", "restaurant"], ["chick-fil-a", "Chick-fil-A", "restaurant"],
  ["chipotle", "Chipotle", "restaurant"], ["dunkin", "Dunkin'", "restaurant"], ["taco bell", "Taco Bell", "restaurant"],
  ["panera", "Panera", "restaurant"], ["burger king", "Burger King", "restaurant"], ["domino's", "Domino's", "restaurant"],
  ["pizza hut", "Pizza Hut", "restaurant"], ["papa john", "Papa John's", "restaurant"], ["olive garden", "Olive Garden", "restaurant"],
  ["applebee", "Applebee's", "restaurant"], ["chili's", "Chili's", "restaurant"], ["outback", "Outback", "restaurant"],
  ["texas roadhouse", "Texas Roadhouse", "restaurant"], ["five guys", "Five Guys", "restaurant"], ["shake shack", "Shake Shack", "restaurant"],
  ["sweetgreen", "Sweetgreen", "restaurant"], ["panda express", "Panda Express", "restaurant"], ["cracker barrel", "Cracker Barrel", "restaurant"],
  ["ihop", "IHOP", "restaurant"], ["denny's", "Denny's", "restaurant"], ["popeyes", "Popeyes", "restaurant"],
  ["buffalo wild wings", "Buffalo Wild Wings", "restaurant"], ["jersey mike", "Jersey Mike's", "restaurant"],
  ["jimmy john", "Jimmy John's", "restaurant"], ["raising cane", "Raising Cane's", "restaurant"],
  ["cheesecake factory", "Cheesecake Factory", "restaurant"], ["wendy's", "Wendy's", "restaurant"],
  ["doordash", "DoorDash", "restaurant"], ["uber eats", "Uber Eats", "restaurant"], ["grubhub", "Grubhub", "restaurant"],
  ["shell", "Shell", "gas"], ["exxon", "Exxon", "gas"], ["mobil", "Mobil", "gas"], ["chevron", "Chevron", "gas"],
  ["sunoco", "Sunoco", "gas"], ["speedway", "Speedway", "gas"], ["sheetz", "Sheetz", "gas"], ["wawa", "Wawa", "gas"],
  ["circle k", "Circle K", "gas"], ["marathon", "Marathon", "gas"], ["citgo", "Citgo", "gas"], ["valero", "Valero", "gas"],
  ["texaco", "Texaco", "gas"], ["7-eleven", "7-Eleven", "gas"], ["quiktrip", "QuikTrip", "gas"], ["racetrac", "RaceTrac", "gas"],
  ["love's", "Love's", "gas"], ["pilot", "Pilot", "gas"], ["casey's", "Casey's", "gas"], ["cumberland farms", "Cumberland Farms", "gas"],
  ["bp", "BP", "gas"], ["arco", "ARCO", "gas"], ["phillips 66", "Phillips 66", "gas"], ["conoco", "Conoco", "gas"],
  ["jiffy lube", "Jiffy Lube", "gas"], ["valvoline", "Valvoline", "gas"], ["take 5", "Take 5 Oil Change", "gas"], ["midas", "Midas", "gas"],
  ["meineke", "Meineke", "gas"], ["firestone", "Firestone", "gas"], ["pep boys", "Pep Boys", "gas"], ["goodyear", "Goodyear", "gas"],
  ["discount tire", "Discount Tire", "gas"], ["mr. tire", "Mr. Tire", "gas"], ["mr tire", "Mr. Tire", "gas"], ["ntb", "NTB", "gas"],
  ["tires plus", "Tires Plus", "gas"], ["les schwab", "Les Schwab", "gas"], ["monro", "Monro", "gas"], ["mavis", "Mavis Tires", "gas"],
  ["autozone", "AutoZone", "gas"], ["advance auto", "Advance Auto Parts", "gas"], ["o'reilly auto", "O'Reilly Auto Parts", "gas"], ["napa auto", "NAPA Auto Parts", "gas"],
  ["mister car wash", "Mister Car Wash", "gas"], ["mr. wash", "Mr. Wash", "gas"], ["waterway", "Waterway Car Wash", "gas"],
  ["safelite", "Safelite", "gas"], ["caliber collision", "Caliber Collision", "gas"], ["maaco", "Maaco", "gas"], ["sheehy", "Sheehy", "gas"],
  ["home depot", "The Home Depot", "houseware"], ["lowe's", "Lowe's", "houseware"], ["homegoods", "HomeGoods", "houseware"],
  ["ikea", "IKEA", "houseware"], ["wayfair", "Wayfair", "houseware"], ["bed bath", "Bed Bath & Beyond", "houseware"],
  ["crate & barrel", "Crate & Barrel", "houseware"], ["pottery barn", "Pottery Barn", "houseware"], ["williams sonoma", "Williams Sonoma", "houseware"],
  ["at home", "At Home", "houseware"], ["ace hardware", "Ace Hardware", "houseware"], ["menards", "Menards", "houseware"],
  ["kirkland's", "Kirkland's", "houseware"],
  ["the container store", "The Container Store", "houseware"], ["dollar tree", "Dollar Tree", "houseware"],
  ["old navy", "Old Navy", "shopping"], ["banana republic", "Banana Republic", "shopping"], ["gap factory", "Gap Factory", "shopping"],
  ["gap", "Gap", "shopping"], ["h&m", "H&M", "shopping"], ["zara", "Zara", "shopping"], ["uniqlo", "Uniqlo", "shopping"],
  ["nike", "Nike", "shopping"], ["adidas", "Adidas", "shopping"], ["under armour", "Under Armour", "shopping"],
  ["lululemon", "Lululemon", "shopping"], ["athleta", "Athleta", "shopping"], ["j.crew", "J.Crew", "shopping"], ["j crew", "J.Crew", "shopping"],
  ["madewell", "Madewell", "shopping"], ["nordstrom rack", "Nordstrom Rack", "shopping"], ["nordstrom", "Nordstrom", "shopping"],
  ["macy's", "Macy's", "shopping"], ["macys", "Macy's", "shopping"], ["kohl's", "Kohl's", "shopping"], ["kohls", "Kohl's", "shopping"],
  ["jcpenney", "JCPenney", "shopping"], ["ross dress", "Ross", "shopping"], ["ross stores", "Ross", "shopping"],
  ["burlington", "Burlington", "shopping"], ["tj maxx", "TJ Maxx", "shopping"], ["t.j.maxx", "TJ Maxx", "shopping"], ["tjmaxx", "TJ Maxx", "shopping"],
  ["marshalls", "Marshalls", "shopping"], ["foot locker", "Foot Locker", "shopping"], ["dsw", "DSW", "shopping"],
  ["famous footwear", "Famous Footwear", "shopping"], ["skechers", "Skechers", "shopping"], ["new balance", "New Balance", "shopping"],
  ["american eagle", "American Eagle", "shopping"], ["aerie", "Aerie", "shopping"], ["abercrombie", "Abercrombie & Fitch", "shopping"],
  ["hollister", "Hollister", "shopping"], ["levi's", "Levi's", "shopping"], ["victoria's secret", "Victoria's Secret", "shopping"],
  ["hanes", "Hanes", "shopping"], ["bombas", "Bombas", "shopping"], ["carter's", "Carter's", "shopping"], ["children's place", "The Children's Place", "shopping"],
  ["primark", "Primark", "shopping"], ["forever 21", "Forever 21", "shopping"], ["men's wearhouse", "Men's Wearhouse", "shopping"],
  ["lands' end", "Lands' End", "shopping"], ["l.l.bean", "L.L.Bean", "shopping"], ["llbean", "L.L.Bean", "shopping"],
  ["columbia sportswear", "Columbia", "shopping"], ["the north face", "The North Face", "shopping"], ["patagonia", "Patagonia", "shopping"],
  ["ann taylor", "Ann Taylor", "shopping"], ["loft", "LOFT", "shopping"], ["talbots", "Talbots", "shopping"], ["chico's", "Chico's", "shopping"],
  ["express factory", "Express", "shopping"], ["vineyard vines", "Vineyard Vines", "shopping"], ["ralph lauren", "Ralph Lauren", "shopping"],
  ["tommy hilfiger", "Tommy Hilfiger", "shopping"], ["calvin klein", "Calvin Klein", "shopping"], ["converse", "Converse", "shopping"],
  ["vans", "Vans", "shopping"], ["crocs", "Crocs", "shopping"], ["clarks", "Clarks", "shopping"], ["allbirds", "Allbirds", "shopping"],
  ["shein", "SHEIN", "shopping"], ["saks", "Saks", "shopping"], ["bloomingdale", "Bloomingdale's", "shopping"], ["dillard", "Dillard's", "shopping"],
  ["going going gone", "Going, Going, Gone!", "shopping"], ["going, going, gone", "Going, Going, Gone!", "shopping"], ["dick's sporting", "Dick's Sporting Goods", "shopping"],
  ["chubbies", "Chubbies", "shopping"], ["birkenstock", "Birkenstock", "shopping"],
  // Makeup, skin and hair care
  ["aveda", "Aveda", "shopping"], ["sephora", "Sephora", "shopping"], ["ulta", "Ulta Beauty", "shopping"], ["mac cosmetics", "MAC Cosmetics", "shopping"],
  ["bath & body works", "Bath & Body Works", "shopping"], ["bath and body works", "Bath & Body Works", "shopping"], ["lush", "Lush", "shopping"],
  ["kiehl's", "Kiehl's", "shopping"], ["clinique", "Clinique", "shopping"], ["estee lauder", "Estée Lauder", "shopping"], ["origins", "Origins", "shopping"],
  ["glossier", "Glossier", "shopping"], ["fenty", "Fenty Beauty", "shopping"], ["benefit cosmetics", "Benefit", "shopping"], ["sally beauty", "Sally Beauty", "shopping"],
  ["the body shop", "The Body Shop", "shopping"], ["l'occitane", "L'Occitane", "shopping"], ["lancome", "Lancôme", "shopping"], ["bluemercury", "Bluemercury", "shopping"],
  // Pharmacy, doctors and treatment
  ["cvs", "CVS Pharmacy", "pharmacy"], ["walgreens", "Walgreens", "pharmacy"], ["rite aid", "Rite Aid", "pharmacy"], ["duane reade", "Duane Reade", "pharmacy"],
  ["minuteclinic", "MinuteClinic", "pharmacy"], ["urgent care", "Urgent Care", "pharmacy"], ["patient first", "Patient First", "pharmacy"],
  ["quest diagnostics", "Quest Diagnostics", "pharmacy"], ["labcorp", "Labcorp", "pharmacy"], ["kaiser permanente", "Kaiser Permanente", "pharmacy"],
  ["medstar", "MedStar Health", "pharmacy"], ["pharmacy", "Pharmacy", "pharmacy"], ["lenscrafters", "LensCrafters", "pharmacy"], ["warby parker", "Warby Parker", "pharmacy"],
  ["dental", "Dentist", "pharmacy"], ["orthodont", "Orthodontist", "pharmacy"], ["dermatology", "Dermatology", "pharmacy"], ["physical therapy", "Physical Therapy", "pharmacy"],
  ["goodrx", "GoodRx", "pharmacy"], ["capsule pharmacy", "Capsule", "pharmacy"],
  // Travel: flights, hotels, cars and trains
  ["american airlines", "American Airlines", "travel"], ["delta air", "Delta Air Lines", "travel"], ["delta.com", "Delta Air Lines", "travel"],
  ["united airlines", "United Airlines", "travel"], ["united.com", "United Airlines", "travel"], ["southwest airlines", "Southwest Airlines", "travel"],
  ["southwest.com", "Southwest Airlines", "travel"], ["jetblue", "JetBlue", "travel"], ["alaska airlines", "Alaska Airlines", "travel"],
  ["spirit airlines", "Spirit Airlines", "travel"], ["frontier airlines", "Frontier Airlines", "travel"], ["air canada", "Air Canada", "travel"],
  ["british airways", "British Airways", "travel"], ["lufthansa", "Lufthansa", "travel"], ["emirates", "Emirates", "travel"], ["qatar airways", "Qatar Airways", "travel"],
  ["air india", "Air India", "travel"], ["air france", "Air France", "travel"], ["virgin atlantic", "Virgin Atlantic", "travel"], ["etihad", "Etihad", "travel"],
  ["marriott", "Marriott", "travel"], ["hilton", "Hilton", "travel"], ["hyatt", "Hyatt", "travel"], ["westin", "Westin", "travel"], ["sheraton", "Sheraton", "travel"],
  ["ritz-carlton", "Ritz-Carlton", "travel"], ["four seasons", "Four Seasons", "travel"], ["holiday inn", "Holiday Inn", "travel"], ["hampton inn", "Hampton Inn", "travel"],
  ["embassy suites", "Embassy Suites", "travel"], ["doubletree", "DoubleTree", "travel"], ["courtyard", "Courtyard", "travel"], ["fairfield inn", "Fairfield Inn", "travel"],
  ["residence inn", "Residence Inn", "travel"], ["intercontinental", "InterContinental", "travel"], ["kimpton", "Kimpton", "travel"], ["wyndham", "Wyndham", "travel"],
  ["best western", "Best Western", "travel"], ["airbnb", "Airbnb", "travel"], ["vrbo", "Vrbo", "travel"], ["booking.com", "Booking.com", "travel"],
  ["expedia", "Expedia", "travel"], ["hotels.com", "Hotels.com", "travel"], ["priceline", "Priceline", "travel"],
  ["hertz", "Hertz", "travel"], ["avis", "Avis", "travel"], ["enterprise rent", "Enterprise", "travel"], ["national car", "National", "travel"],
  ["alamo", "Alamo", "travel"], ["sixt", "Sixt", "travel"], ["turo", "Turo", "travel"], ["amtrak", "Amtrak", "travel"], ["lyft", "Lyft", "rides"], ["uber", "Uber", "rides"],
];

/** Liquor stores: their own line in a trip's cost. */
export const LIQUOR_STORE = /liquor|wine (&|and) spirits|spirits|total wine|bevmo|abc store|alcohol beverage services|\babs\b.*(montgomery|county)|montgomery county (abs|alcohol|liquor)|county (abs|alcohol beverage)|beer (&|and) wine|bottle shop|package store/i;

const RESTAURANT = ["server", "table", "guest", "guests", "gratuity", "tip", "dine in", "dine-in", "take out", "takeout",
  "to go", "carryout", "entree", "appetizer", "beer", "wine", "cocktail", "restaurant", "grill", "cafe", "pizza",
  "burger", "tacos", "sushi", "kitchen", "diner", "bistro"];
const GROCERY = ["produce", "grocery", "groceries", "dairy", "deli", "bakery", "meat", "lb", "bananas", "milk", "eggs",
  "bread", "organic", "frozen", "ebt", "snap", "bag fee", "you saved", "member savings", "loyalty", "supermarket",
  "market", "foods"];

const GAS = ["gallons", "gal", "unleaded", "fuel", "diesel", "pump", "premium", "regular", "price/gal", "ppg",
  "oil change", "synthetic oil", "tire rotation", "car wash", "alignment", "brake pads", "wiper blades", "state inspection", "emissions test", "vin", "odometer", "mileage"];
const PHARMACY = ["rx", "prescription", "pharmacy", "pharmacist", "copay", "co-pay", "patient", "clinic", "medical", "physician",
  "urgent care", "diagnosis", "dds", "ibuprofen", "acetaminophen", "tylenol", "advil"];
const TRAVEL = ["flight", "airline", "airlines", "boarding", "itinerary", "e-ticket", "eticket", "hotel", "resort", "check-in", "check-out",
  "nights", "room rate", "folio", "car rental", "rental car", "pnr", "confirmation code", "baggage", "seat"];
const BEAUTY = ["makeup", "mascara", "lipstick", "foundation", "concealer", "moisturizer", "serum", "cleanser", "shampoo", "conditioner",
  "fragrance", "perfume", "cologne", "skincare", "skin care", "cosmetics", "beauty"];
const CLOTHING = ["shirt", "tee", "t-shirt", "jeans", "pants", "dress", "skirt", "sweater", "hoodie", "jacket", "coat", "socks",
  "sock", "underwear", "boxer", "brief", "bra", "leggings", "shoes", "sneaker", "sneakers", "boots", "sandals", "apparel",
  "clothing", "size", "sz", "fitting room", "mens", "womens", "kids", "pajama", "shorts", "blouse"];
const HOUSEWARE = ["hardware", "lumber", "furniture", "bedding", "cookware", "kitchenware", "decor", "towels", "lamp",
  "curtain", "storage", "garden", "paint", "tools", "appliance", "rug", "pillow"];

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasWord(word, text) {
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(word)}($|[^\\p{L}\\p{N}])`, "iu").test(text);
}

export function knownMerchant(text) {
  const flat = String(text || "").replace(/\s+/g, " ");   // names printed over two lines ("NORDSTROM / RACK")
  for (const [key, name, category] of KNOWN) {
    if (hasWord(key, flat)) return { name, category };
  }
  return null;
}

export function guessCategory(text) {
  const known = knownMerchant(text);
  if (known) return known.category;
  if (LIQUOR_STORE.test(String(text || "").split("\n").slice(0, 6).join(" "))) return "grocery";
  const scores = [
    ["gas", GAS.filter((w) => hasWord(w, text)).length * 2],
    ["restaurant", RESTAURANT.filter((w) => hasWord(w, text)).length],
    ["grocery", GROCERY.filter((w) => hasWord(w, text)).length],
    ["houseware", HOUSEWARE.filter((w) => hasWord(w, text)).length],
    ["shopping", CLOTHING.filter((w) => hasWord(w, text)).length + BEAUTY.filter((w) => hasWord(w, text)).length],
    ["pharmacy", PHARMACY.filter((w) => hasWord(w, text)).length * 1.5],
    ["travel", TRAVEL.filter((w) => hasWord(w, text)).length * 1.5],
  ].sort((a, b) => b[1] - a[1]);
  return scores[0][1] > 0 ? scores[0][0] : "other";
}

// ── Grocery items and food types

// Bag fees (carryout bag charges and county bag taxes): their own type in Groceries, Shopping and Restaurants.
const BAG_WORDS = ["bag fee", "bag fees", "bag tax", "bag charge", "bag levy", "paper bag", "paper bags", "plastic bag", "plastic bags",
  "carryout bag", "carry out bag", "carry-out bag", "checkout bag", "reusable bag", "disposable bag", "bag deposit", "shopping bag", "bags @"];
const BAG_LINE = /\b(bag(s)?\s*(fee|tax|charge|levy|deposit)|(paper|plastic|carry[- ]?out|checkout|reusable|disposable|shopping)\s+bags?)\b/i;
const NOT_A_BAG = /trash|garbage|zip|ziploc|sandwich|freezer|storage|lawn|leaf|chip|tea bag|bagel|bag of/i;
/** Bag fee lines in receipt text: [{ description, amount }]. */
export function findBagFees(text) {
  const lines = String(text || "").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!BAG_LINE.test(l) || NOT_A_BAG.test(l)) continue;
    let m = l.match(/(-)?\$?\s?(\d{1,3}\.\d{2})\s*-?[A-Z]?\s*$/);
    if (!m && i + 1 < lines.length) m = lines[i + 1].trim().match(/^(-)?\$?\s?(\d{1,3}\.\d{2})\b/);
    if (!m) continue;
    const amount = Number(m[2]) * (m[1] ? -1 : 1);
    if (amount <= 0 || amount > 5) continue;
    const description = l.replace(/(-)?\$?\s?\d{1,3}\.\d{2}.*$/, "").trim() || "Bag fee";
    if (!out.some((b) => b.description === description && b.amount === amount)) out.push({ description, amount });
  }
  return out;
}
export const isBagFee = (description) => BAG_LINE.test(String(description || "")) && !NOT_A_BAG.test(String(description || ""));

// Things bought at a grocery store that belong somewhere else (Costco): kitchen and home goods.
export const HOME_GOODS = /\b(tupperware|rubbermaid|pyrex|glasslock|glass ?lock|snapware|oxo|food storage|storage containers?|container set|meal prep|prep containers?|cookware|bakeware|knife set|knife block|cutting board|dinnerware|flatware|mixing bowls?|measuring cups?|cast iron|nonstick|non-stick|skillet|sauce ?pan|stock ?pot|dutch oven|kitchenaid|instant pot|air fryer|blender|toaster|coffee maker|keurig|water bottle|tumbler|hydro ?flask|stanley|yeti|mug set|glassware|wine glasses|bath towels?|bath sheet|hand towels?|bed sheets?|sheet set|pillows?|comforter|duvet|blanket|throw|hangers|storage bin|lamp|shower curtain|bath mat|rug|picture frame)\b/i;

// Beer, wine and liquor: a food type in Groceries, with its own split.
export const ALCOHOL_TYPES = {
  beer: { title: "Beer", color: "#c99a00" },
  wine: { title: "Wine", color: "#7a2e4a" },
  spirits: { title: "Spirits & Liquor", color: "#8a5a2b" },
  seltzer: { title: "Hard Seltzer & Cider", color: "#3f9fc4" },
  other: { title: "Other Alcohol", color: "#9b9085" },
};
const ALCOHOL_WORDS = {
  beer: ["beer", "ipa", "lager", "pilsner", "stout", "porter", "pale ale", "wheat ale", "amber ale", "craft beer", "bud light", "budweiser", "coors",
    "miller lite", "michelob", "corona", "modelo", "heineken", "stella artois", "guinness", "blue moon", "sam adams", "samuel adams",
    "yuengling", "dos equis", "pacifico", "sierra nevada", "dogfish", "goose island", "lagunitas", "kona", "6pk btl", "12pk can", "malt beverage"],
  wine: ["wine", "cabernet", "cab sauv", "merlot", "pinot", "chardonnay", "sauvignon", "riesling", "rose wine", "rosé", "prosecco", "champagne",
    "moscato", "malbec", "zinfandel", "syrah", "shiraz", "sangria", "red blend", "white blend", "bordeaux", "chianti", "rioja", "brut",
    "barefoot", "josh cellars", "kendall jackson", "la crema", "meiomi", "apothic", "19 crimes", "yellow tail", "sutter home", "kim crawford", "sake", "vermouth"],
  spirits: ["vodka", "whiskey", "whisky", "bourbon", "scotch", "tequila", "mezcal", "spiced rum", "white rum", "dark rum", "brandy", "cognac", "liqueur",
    "soju", "tito's", "titos", "smirnoff", "grey goose", "absolut", "ketel one", "jack daniel", "jameson", "crown royal", "johnnie walker",
    "maker's mark", "bulleit", "jim beam", "patron", "don julio", "casamigos", "jose cuervo", "bacardi", "captain morgan", "malibu",
    "hennessy", "tanqueray", "bombay sapphire", "hendrick", "beefeater", "baileys", "kahlua", "fireball", "aperol", "campari", "triple sec", "1.75l", "750ml"],
  seltzer: ["hard seltzer", "white claw", "truly", "high noon", "bon & viv", "vizzy", "topo chico hard", "hard cider", "cider", "angry orchard", "twisted tea", "hard lemonade", "mike's hard", "smirnoff ice", "hard kombucha"],
};
/** Beer, wine, spirits or hard seltzer, from an item name. */
export function alcoholKind(description) { return classifyWith(ALCOHOL_WORDS, description); }

export const FOOD_GROUPS = {
  produce: { title: "Produce", color: "#6f9a55" },
  meat: { title: "Meat & Seafood", color: "#b8544a" },
  dairy: { title: "Dairy & Eggs", color: "#6b8fb0" },
  bakery: { title: "Bakery & Bread", color: "#b8863b" },
  pantry: { title: "Pantry", color: "#8c6f9c" },
  frozen: { title: "Frozen", color: "#5a9fa6" },
  snacks: { title: "Snacks & Sweets", color: "#c4728a" },
  drinks: { title: "Drinks", color: "#cf7d45" },
  alcohol: { title: "Beer, Wine & Liquor", color: "#7a2e4a" },
  bags: { title: "Bag Fees", color: "#a3a18a" },
  flowers: { title: "Flowers & Plants", color: "#d0679b" },
  deli: { title: "Deli & Prepared", color: "#8d6e5a" },
  household: { title: "Household & Personal", color: "#7d86b0" },
  other: { title: "Other Food", color: "#9b9085" },
};

const FOOD_WORDS = {
  produce: ["produce", "banana", "apple", "lettuce", "romaine", "tomato", "onion", "potato", "avocado", "avo", "berr", "strawb",
    "blueb", "raspb", "grape", "lemon", "lime", "orange", "carrot", "celery", "pepper", "broccoli", "spinach", "kale", "cucumber",
    "cuke", "mushroom", "garlic", "cilantro", "parsley", "salad", "fruit", "veg", "squash", "zucchini", "corn", "peach", "pear",
    "melon", "cherr", "mango", "pineapple", "cabbage", "cauliflower", "asparagus", "green bean", "herb", "ginger", "kiwi", "plum"],
  meat: ["chicken", "chkn", "chix", "beef", "steak", "pork", "bacon", "sausage", "turkey", "ham", "ground", "grnd", "salmon",
    "shrimp", "fish", "tuna", "cod", "tilapia", "lamb", "meat", "wings", "brst", "breast", "thigh", "ribs", "brisket", "hot dog",
    "meatball", "crab", "lobster", "scallop", "seafood", "veal", "drumstick", "tenderloin", "sirloin", "ribeye"],
  dairy: ["pepper jack", "chocolate milk", "milk", "mlk", "whl", "skim", "2%", "1%", "oat milk", "almond milk", "sour cream", "cream cheese", "cheese", "chs", "chdr", "cheddar", "mozz", "parm", "yogurt", "yogrt", "ygrt", "butter", "cream", "egg",
    "half & half", "creamer", "cottage", "kefir", "dairy", "brie", "feta"],
  bakery: ["bread", "bagel", "bun", "rolls", "tortilla", "muffin", "croissant", "cake", "donut", "baguette", "pita", "bakery",
    "brioche", "english muffin", "pie", "cupcake", "loaf", "naan"],
  pantry: ["bbq", "barbecue", "rice", "pasta", "spaghetti", "penne", "sauce", "cereal", "flour", "sugar", "oil", "olive oil", "beans", "soup",
    "canned", "peanut butter", "jam", "jelly", "spice", "salt", "oats", "oatmeal", "honey", "syrup", "ketchup", "mayo",
    "mustard", "dressing", "broth", "stock", "noodle", "quinoa", "vinegar", "wine vinegar", "cooking wine", "beer batter", "beer-battered", "salsa", "seasoning", "baking", "vanilla", "lentil"],
  frozen: ["frozen", "frz", "frzn", "ice cream", "popsicle", "waffles", "frozen pizza", "gelato", "sorbet", "tater tots"],
  snacks: ["tortilla chips", "chip", "chips", "cracker", "cookie", "candy", "chocolate", "choc", "snack", "popcorn", "pretzel", "granola bar",
    "nuts", "almonds", "cashew", "gummy", "trail mix", "jerky", "doritos", "cheez", "oreo", "goldfish"],
  drinks: ["water", "soda", "juice", "coffee", "tea", "sparkling", "seltzer", "cola", "coke", "pepsi",
    "sprite", "kombucha", "drink", "lemonade", "gatorade", "energy", "la croix", "lacroix", "oj", "ginger ale", "ginger beer", "root beer", "tonic", "club soda"],
  alcohol: [...ALCOHOL_WORDS.beer, ...ALCOHOL_WORDS.wine, ...ALCOHOL_WORDS.spirits, ...ALCOHOL_WORDS.seltzer, "alcohol", "liquor", "spirits", "bottle deposit wine"],
  deli: ["deli", "rotisserie", "sandwich", "sushi", "prepared", "hummus", "dip", "salami", "turkey breast deli", "sliced", "pizza"],
  household: ["paper towel", "toilet", "tissue", "detergent", "soap", "shampoo", "conditioner", "toothpaste", "trash bag",
    "garbage bag", "foil", "plastic wrap", "napkin", "cleaner", "dish", "diaper", "wipes", "batteries", "bleach", "lotion",
    "deodorant", "razor", "sponge", "ziploc", "zip bag", "pet food", "dog food", "cat food", "litter", "vitamin", "medicine",
    "bottle deposit"],
  bags: BAG_WORDS,
  flowers: ["flowers", "flower", "bouquet", "roses", "dozen roses", "rose bouquet", "tulips", "lilies", "lily", "orchid", "orchids", "sunflowers",
    "carnations", "peonies", "peony", "hydrangea", "daisies", "alstroemeria", "chrysanthemum", "mums", "poinsettia",
    "floral", "florist", "greenery", "eucalyptus", "stems", "potted plant", "house plant", "houseplant", "plants", "succulent",
    "succulents", "fern", "bonsai", "flower pot", "plant pot", "potting soil", "wreath", "christmas tree", "amaryllis", "gerbera", "baby's breath"],
};

export function classifyFood(description) {
  return classifyWith(FOOD_WORDS, description);
}

// ── Houseware items and types

export const HOUSE_TYPES = {
  kitchen: { title: "Kitchen & Dining", color: "#cf7d45" },
  cleaning: { title: "Cleaning & Laundry", color: "#5a9fa6" },
  bath: { title: "Bath", color: "#6b8fb0" },
  bedding: { title: "Bedding & Linens", color: "#8c6f9c" },
  decor: { title: "Decor & Lighting", color: "#c4728a" },
  furniture: { title: "Furniture", color: "#8d6e5a" },
  storage: { title: "Storage & Organizing", color: "#5f9479" },
  tools: { title: "Tools & Hardware", color: "#7d86b0" },
  garden: { title: "Garden & Outdoor", color: "#6f9a55" },
  electronics: { title: "Electronics & Small Appliances", color: "#6a7bb5" },
  other: { title: "Other Houseware", color: "#9b9085" },
};

const HOUSE_WORDS = {
  kitchen: ["pan", "skillet", "pot", "knife", "knives", "plate", "plates", "cup", "cups", "mug", "mugs", "utensil", "spatula",
    "bowl", "bowls", "glass", "glasses", "cookware", "bakeware", "baking sheet", "cutting board", "kettle", "flatware",
    "fork", "spoon", "dinnerware", "colander", "whisk", "tongs", "food storage", "tumbler", "water bottle", "placemat", "kitchen"],
  cleaning: ["cleaner", "cleaning", "mop", "broom", "sponge", "detergent", "bleach", "vacuum", "duster", "laundry", "hamper",
    "trash can", "wastebasket", "dish soap", "scrub", "wipes", "gloves", "lint", "iron", "ironing", "swiffer", "lysol", "clorox"],
  bath: ["towel", "towels", "bath", "shower", "shower curtain", "shower liner", "toilet", "soap dispenser", "toothbrush holder", "bath mat", "plunger", "vanity", "washcloth"],
  bedding: ["sheet", "sheets", "pillow", "pillows", "blanket", "duvet", "comforter", "quilt", "mattress", "curtain", "curtains",
    "drape", "throw", "linen", "bedspread", "pillowcase", "bed skirt"],
  decor: ["frame", "candle", "candles", "vase", "wall art", "mirror", "rug", "lamp", "decor", "wreath", "clock", "faux",
    "artificial", "lights", "string light", "lantern", "figurine", "ornament", "doormat"],
  furniture: ["chair", "table", "desk", "shelf", "shelves", "bookcase", "sofa", "couch", "dresser", "nightstand", "stool",
    "bench", "cabinet", "ottoman", "bed frame", "headboard", "futon", "tv stand"],
  storage: ["bin", "bins", "basket", "baskets", "box", "boxes", "organizer", "hanger", "hangers", "container", "containers",
    "drawer", "rack", "tote", "hook", "hooks", "caddy"],
  tools: ["screw", "screws", "drill", "hammer", "tape", "bulb", "light bulb", "nail", "nails", "paint", "brush", "wrench",
    "pliers", "screwdriver", "glue", "caulk", "lumber", "anchor", "ladder", "filter", "batteries", "battery", "lock", "hinge",
    "sandpaper", "toolbox", "level", "saw", "outlet", "switch", "pipe", "fitting"],
  garden: ["hose", "soil", "potting", "seed", "seeds", "planter", "mulch", "grill", "patio", "outdoor", "garden", "fertilizer",
    "plant", "plants", "flower", "flowers", "shovel", "rake", "sprinkler", "bird", "lawn", "weed", "pots"],
  electronics: ["cable", "charger", "hdmi", "usb", "extension cord", "power strip", "speaker", "smart plug", "remote",
    "toaster", "blender", "mixer", "coffee maker", "air fryer", "microwave", "fan", "heater", "humidifier", "appliance"],
};

/** Length of the longest word from the table found in the description (0 if none). */
function matchLength(table, description) {
  const text = ` ${String(description || "").toLowerCase()} `;
  let best = 0;
  for (const words of Object.values(table)) {
    for (const w of words) if (w.length > best && new RegExp(`(^|[^a-z])${escapeRe(w)}`).test(text)) best = w.length;
  }
  return best;
}

function classifyWith(table, description) {
  const text = ` ${String(description || "").toLowerCase()} `;
  let best = "other", bestLen = 0;
  for (const [group, words] of Object.entries(table)) {
    for (const w of words) {
      if (w.length > bestLen && new RegExp(`(^|[^a-z])${escapeRe(w)}`).test(text)) {
        best = group;
        bestLen = w.length;
      }
    }
  }
  return best;
}

export function classifyHouseware(description) {
  return classifyWith(HOUSE_WORDS, description);
}

// ── Clothing items and types

export const CLOTHING_TYPES = {
  tops: { title: "Tops & Shirts", color: "#c4728a" },
  bottoms: { title: "Pants, Jeans & Shorts", color: "#6b8fb0" },
  dresses: { title: "Dresses & Skirts", color: "#b8544a" },
  outerwear: { title: "Jackets & Coats", color: "#8d6e5a" },
  sweaters: { title: "Sweaters & Hoodies", color: "#cf7d45" },
  shoes: { title: "Shoes", color: "#5f9479" },
  underwear: { title: "Underwear & Bras", color: "#8c6f9c" },
  socks: { title: "Socks & Tights", color: "#5a9fa6" },
  sleep: { title: "Sleep & Lounge", color: "#7d86b0" },
  active: { title: "Activewear & Swim", color: "#6f9a55" },
  accessories: { title: "Accessories & Ties", color: "#b8863b" },
  clothes: { title: "Other Clothes", color: "#a48a6c" },
  makeup: { title: "Makeup", color: "#d0607e" },
  skincare: { title: "Skin Care", color: "#e09a7a" },
  haircare: { title: "Hair Care & Grooming", color: "#7a9e9a" },
  fragrance: { title: "Fragrance", color: "#a57fc0" },
  bags: { title: "Bag Fees", color: "#a3a18a" },
  other: { title: "Other Shopping", color: "#9b9085" },
};
export const SHOPPING_TYPES = CLOTHING_TYPES;

const CLOTHING_WORDS = {
  bags: BAG_WORDS,
  tops: ["shirt", "t-shirt", "tshirt", "tee", "tees", "polo", "blouse", "tank", "cami", "henley", "button down", "button-down",
    "oxford", "tunic", "bodysuit", "crew neck", "crewneck", "v-neck", "turtleneck", "ss tee", "ls tee", "jersey"],
  bottoms: ["pant", "pants", "jean", "jeans", "denim", "chino", "chinos", "khaki", "trouser", "trousers", "shorts", "chubbies", "lined short",
    "jogger", "joggers", "cargo", "slacks", "corduroy", "capri", "overalls"],
  dresses: ["dress", "dresses", "skirt", "skort", "romper", "jumpsuit", "gown", "maxi", "midi"],
  outerwear: ["jacket", "coat", "parka", "puffer", "vest", "blazer", "windbreaker", "raincoat", "anorak", "fleece jacket", "peacoat", "trench"],
  sweaters: ["sweater", "cardigan", "hoodie", "hoody", "sweatshirt", "pullover", "quarter zip", "1/4 zip", "fleece", "crew sweat"],
  shoes: ["shoe", "shoes", "sneaker", "sneakers", "boot", "boots", "sandal", "sandals", "loafer", "loafers", "heel", "heels",
    "flats", "slipper", "slippers", "clog", "clogs", "trainer", "trainers", "slides", "flip flop", "running shoe",
    "oxfords", "mule", "mules", "cleats", "air max", "air force", "ultraboost", "birkenstock", "arizona", "flip flop", "flip-flop", "reef"],
  underwear: ["underwear", "boxer", "boxers", "brief", "briefs", "trunk", "trunks", "panty", "panties", "bikini brief", "thong",
    "bra", "bralette", "undershirt", "boxer brief", "hipster", "shapewear", "undies", "bxr", "brf"],
  socks: ["sock", "socks", "sck", "no show", "no-show", "crew sock", "ankle sock", "tights", "hosiery", "stockings", "leg warmer"],
  sleep: ["pajama", "pajamas", "pj", "pjs", "sleep", "sleepwear", "robe", "nightgown", "lounge", "loungewear", "sleep shirt"],
  active: ["legging", "leggings", "yoga", "athletic", "sports bra", "gym", "workout", "track pant", "swim", "swimsuit",
    "bikini", "trunks swim", "rash guard", "compression", "dri-fit", "dri fit"],
  accessories: ["beanie", "scarf", "glove", "gloves", "mittens", "belt", "purse", "wallet", "sunglasses",
    "jewelry", "earring", "necklace", "bracelet", "headband", "umbrella", "backpack", "tote bag", "tie", "ties", "neckwear", "nckwr",
    "bow tie", "pocket square", "cufflink", "suspenders"],
  clothes: ["garment", "apparel", "clothing", "outfit", "uniform", "suit", "suits", "onesie", "kids clothes", "baby clothes"],
  makeup: ["makeup", "make-up", "mascara", "lipstick", "lip gloss", "lip liner", "lip stain", "foundation", "concealer", "eyeliner", "eye liner",
    "eyeshadow", "eye shadow", "blush", "bronzer", "primer", "setting spray", "setting powder", "highlighter", "brow", "cosmetic",
    "nail polish", "palette", "contour", "tinted", "bb cream", "cc cream"],
  skincare: ["skin care", "skincare", "moisturizer", "moisturiser", "cleanser", "face wash", "serum", "toner", "sunscreen", "spf",
    "retinol", "eye cream", "face cream", "night cream", "face mask", "sheet mask", "exfoliat", "peel", "lip balm", "body lotion",
    "body wash", "hand cream", "hyaluronic", "vitamin c serum", "micellar", "facial", "lotion"],
  haircare: ["shampoo", "conditioner", "hair", "styling", "pomade", "grooming", "clay", "paste", "gel", "mousse", "hairspray", "hair spray",
    "tonic", "thickening", "volumizing", "invati", "detangl", "dry shampoo", "beard", "shave", "shaving", "aftershave", "razor", "wax"],
  fragrance: ["perfume", "cologne", "fragrance", "eau de", "parfum", "body mist", "edt", "edp"],
};

export function classifyClothing(description) {
  return classifyWith(CLOTHING_WORDS, description);
}

/** How sure we are that an item is clothing (length of the matching word; 0 = no match). */
export function clothingScore(description) {
  return matchLength(CLOTHING_WORDS, description);
}

/**
 * True when most of a receipt's items are clothing. Lets a Target, Costco or Amazon receipt that is all
 * socks and shirts land in Clothing even though the store usually sells groceries.
 */
export function mostlyShopping(items) {
  const list = (items || []).filter((i) => i.description);
  if (!list.length) return false;
  let clothes = 0, all = 0;
  for (const i of list) {
    const amt = Math.abs(Number(i.total_price) || 0) || 1;
    all += amt;
    const c = matchLength(CLOTHING_WORDS, i.description), f = matchLength(FOOD_WORDS, i.description), h = matchLength(HOUSE_WORDS, i.description);
    if (c > 0 && c > f && c >= h) clothes += amt;
  }
  return clothes / all >= 0.6;
}

// ── Pharmacy: medicine, doctors and treatment

export const PHARMACY_TYPES = {
  prescriptions: { title: "Prescriptions", color: "#b8544a" },
  medicine: { title: "Medicine (over the counter)", color: "#6b8fb0" },
  vitamins: { title: "Vitamins & Supplements", color: "#6f9a55" },
  firstaid: { title: "First Aid & Tests", color: "#cf7d45" },
  treatment: { title: "Doctors & Treatments", color: "#8c6f9c" },
  dentalvision: { title: "Dental & Vision", color: "#5a9fa6" },
  personal: { title: "Personal Care", color: "#c4728a" },
  other: { title: "Other Health", color: "#9b9085" },
};

const PHARMACY_WORDS = {
  prescriptions: ["rx", "rx#", "prescription", "refill", "pharmacy", "dispensed", "generic", "brand name", "insurance paid", "your copay"],
  medicine: ["tylenol", "advil", "ibuprofen", "acetaminophen", "aspirin", "aleve", "naproxen", "motrin", "excedrin", "claritin", "zyrtec",
    "allegra", "benadryl", "mucinex", "dayquil", "nyquil", "sudafed", "robitussin", "cough", "cold & flu", "cold and flu", "flu", "allergy",
    "antacid", "tums", "pepto", "imodium", "laxative", "pain relief", "medicine", "tablets", "caplets", "capsules", "liquid gels",
    "eye drops", "nasal spray", "flonase", "hydrocortisone", "antihistamine", "decongestant", "sleep aid", "zzzquil", "midol", "lozenge"],
  vitamins: ["vitamin", "multivitamin", "supplement", "fish oil", "omega", "probiotic", "melatonin", "zinc", "magnesium", "calcium",
    "protein powder", "collagen", "elderberry", "biotin", "iron", "gummies", "electrolyte"],
  firstaid: ["bandage", "band-aid", "band aid", "gauze", "thermometer", "first aid", "ointment", "neosporin", "peroxide", "alcohol wipes",
    "heating pad", "ice pack", "brace", "test kit", "covid", "rapid test", "pregnancy test", "hand sanitizer", "blood pressure", "compression sock"],
  treatment: ["office visit", "copay", "co-pay", "consultation", "exam", "urgent care", "lab", "labs", "x-ray", "xray", "mri", "ct scan",
    "physical therapy", "therapy", "vaccine", "vaccination", "flu shot", "immunization", "procedure", "specialist", "telehealth",
    "doctor", "clinic", "patient responsibility", "visit", "treatment", "injection", "infusion", "blood work", "screening", "dermatology"],
  dentalvision: ["dental", "dentist", "teeth cleaning", "orthodont", "invisalign", "glasses", "eyeglasses", "contacts", "contact lens",
    "eye exam", "frames", "lenses", "optometr", "retainer"],
  personal: ["toothpaste", "toothbrush", "floss", "mouthwash", "deodorant", "razor", "shampoo", "soap", "lotion", "sunscreen", "tampons", "pads",
    "diapers", "wipes", "makeup", "cosmetic", "nail"],
};

export function classifyPharmacy(description) { return classifyWith(PHARMACY_WORDS, description); }

// ── Travel: flights, hotels, cars and trains

export const TRAVEL_TYPES = {
  flights: { title: "Flights", color: "#4f6f8f" },
  hotels: { title: "Hotels & Stays", color: "#8c6f9c" },
  transport: { title: "Car Rental, Rides & Trains", color: "#cf7d45" },
  fees: { title: "Bags, Seats & Fees", color: "#b8863b" },
  activities: { title: "Tours & Activities", color: "#6f9a55" },
  other: { title: "Other Travel", color: "#9b9085" },
};

const TRAVEL_WORDS = {
  flights: ["flight", "airfare", "air fare", "airline", "airlines", "air lines", "e-ticket", "eticket", "ticket", "boarding", "fare",
    "economy", "business class", "first class", "basic economy", "main cabin", "round trip", "one way", "nonstop", "jetblue", "delta", "united",
    "southwest", "american airlines", "alaska", "spirit", "frontier", "air canada", "british airways", "lufthansa", "emirates", "qatar", "air india"],
  hotels: ["hotel", "room", "nights", "night stay", "room rate", "resort", "suite", "lodging", "accommodation", "inn", "stay", "folio",
    "occupancy tax", "resort fee", "airbnb", "vrbo", "marriott", "hilton", "hyatt", "westin", "sheraton", "booking.com", "hotels.com"],
  transport: ["car rental", "rental car", "rental", "hertz", "avis", "enterprise", "national", "alamo", "sixt", "turo", "uber", "lyft",
    "taxi", "cab", "ride", "train", "amtrak", "rail", "metro", "subway", "bus", "shuttle", "ferry", "toll", "parking", "fuel service"],
  fees: ["baggage", "bag fee", "checked bag", "seat selection", "seat upgrade", "upgrade", "change fee", "wifi", "wi-fi", "travel insurance", "trip protection"],
  activities: ["tour", "tours", "excursion", "museum", "tickets", "admission", "park pass", "attraction", "show", "concert", "ski", "lift ticket", "spa"],
};

export function classifyTravel(description) { return classifyWith(TRAVEL_WORDS, description); }

/** Flight, hotel or car from a whole travel receipt (store name and text). */
export function travelKind(text) {
  const t = String(text || "").toLowerCase();
  if (/airline|air lines|airways|flight|boarding|e-?ticket|airfare|jetblue|\bdelta\b|united airlines|southwest|\bfare\b/.test(t)) return "flights";
  if (/hotel|resort|\binn\b|suites?\b|airbnb|vrbo|marriott|hilton|hyatt|westin|sheraton|lodging|room rate|nights?\b|folio|booking\.com|hotels\.com/.test(t)) return "hotels";
  if (/rental|hertz|avis|enterprise|alamo|sixt|turo|\buber\b|\blyft\b|taxi|amtrak|rail|train|shuttle|ferry/.test(t)) return "transport";
  if (/tour|museum|admission|excursion|tickets?/.test(t)) return "activities";
  return "other";
}

/** The item types used for a receipt category, or null if that category isn't itemized. */
// ── Gas & car maintenance

export const CAR_TYPES = {
  fuel: { title: "Gas", color: "#c99a00" },
  oil: { title: "Oil Change", color: "#8a5a2b" },
  wash: { title: "Car Wash", color: "#3f9fc4" },
  tire_rotation: { title: "Tire Rotation", color: "#5b7d4c" },
  tire_repair: { title: "Tire Repair", color: "#c26a3d" },
  tires: { title: "New Tires", color: "#4c5a66" },
  brakes: { title: "Brakes", color: "#b8544a" },
  battery: { title: "Battery", color: "#6a5acd" },
  inspection: { title: "Inspection & Emissions", color: "#2e9e6a" },
  repair: { title: "Repairs & Parts", color: "#8c6f9c" },
  other: { title: "Other Car", color: "#9b9085" },
};

const CAR_WORDS = {
  fuel: ["gas", "fuel", "unleaded", "regular", "plus", "premium", "diesel", "gallons", "gal", "pump", "e10", "e85", "super", "mid-grade", "midgrade"],
  oil: ["oil change", "oil & filter", "oil and filter", "synthetic", "full synthetic", "synthetic blend", "conventional oil", "motor oil", "oil filter", "lube", "5w-30", "5w30", "0w-20", "0w20", "5w-20", "10w-30"],
  wash: ["car wash", "wash", "detail", "detailing", "wax", "vacuum", "interior clean", "unlimited wash", "wash club", "ceramic", "undercarriage"],
  tire_rotation: ["tire rotation", "rotate tires", "rotation", "rotate & balance", "rotate and balance", "balance", "tire balance"],
  tire_repair: ["tire repair", "flat repair", "flat tire", "patch", "plug", "puncture", "valve stem", "tpms", "tire pressure sensor"],
  tires: ["new tire", "tires", "tire", "michelin", "bridgestone", "goodyear tire", "pirelli", "continental", "all season", "all-season", "mount and balance", "mount & balance", "tire disposal"],
  brakes: ["brake", "brakes", "brake pads", "rotors", "brake fluid", "calipers"],
  battery: ["battery", "batteries", "jump start", "alternator", "starter"],
  inspection: ["inspection", "state inspection", "emissions", "emission test", "smog", "safety inspection", "diagnostic", "check engine"],
  repair: ["repair", "labor", "parts", "alignment", "wiper", "wipers", "wiper blades", "air filter", "cabin filter", "spark plug", "coolant", "antifreeze", "transmission", "fluid", "headlight", "bulb", "windshield", "glass", "body work", "collision", "towing", "tow", "ac recharge", "a/c"],
};
export function classifyCar(description) { return classifyWith(CAR_WORDS, description); }

/** What a gas station or car shop receipt was for, from its store name and text (when there are no item lines). */
export function carKind(text) {
  const t = String(text || "").toLowerCase();
  if (/jiffy lube|valvoline|take 5|oil change|synthetic oil|oil & filter/.test(t)) return "oil";
  if (/car wash|mister car wash|mr\. wash|waterway|wash club|detailing/.test(t)) return "wash";
  if (/tire rotation|rotate (and|&) balance|rotate tires/.test(t)) return "tire_rotation";
  if (/flat repair|tire repair|plug (and|&) patch|puncture/.test(t)) return "tire_repair";
  if (/discount tire|mr\.? tire|ntb|tires plus|les schwab|mavis|new tires?\b/.test(t)) return "tires";
  if (/brake/.test(t)) return "brakes";
  if (/inspection|emissions|smog/.test(t)) return "inspection";
  if (/midas|meineke|firestone|pep boys|monro|autozone|advance auto|o'reilly|napa|safelite|collision|maaco|repair|labor/.test(t)) return "repair";
  if (/gallons?|\bgal\b|unleaded|fuel|diesel|pump|price\/gal|shell|exxon|mobil|chevron|sunoco|speedway|sheetz|wawa|circle k|marathon|citgo|valero|texaco|7-eleven|bp\b|costco gas|sam's (club )?fuel/.test(t)) return "fuel";
  return "other";
}

export function typesFor(category) {
  if (category === "gas") return CAR_TYPES;
  if (category === "grocery") return FOOD_GROUPS;
  if (category === "houseware") return HOUSE_TYPES;
  if (category === "shopping" || category === "clothing") return SHOPPING_TYPES;
  if (category === "pharmacy") return PHARMACY_TYPES;
  if (category === "travel") return TRAVEL_TYPES;
  return null;
}

/** Sorts one line item into the types for its category. */
export function classifyItem(description, category) {
  if (isCoupon(description)) return "coupons";
  if (category === "grocery") return classifyFood(description);
  if (category === "houseware") return classifyHouseware(description);
  if (category === "shopping" || category === "clothing") return classifyClothing(description);
  if (category === "pharmacy") return classifyPharmacy(description);
  if (category === "travel") return classifyTravel(description);
  if (category === "gas") return classifyCar(description);
  return "other";
}

const NOT_ITEMS = /(sub[\s-]?total|total|tax|balance|change|cash|visa|master|amex|debit|credit|card|tender|payment|savings|you saved|discount|coupon|points|reward|auth|approval|ref #|tip)/i;

/** Best-effort item lines from on-phone reading (Azure returns items directly). */
export function parseItems(rawLines) {
  const items = [];
  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line) continue;
    // Coupons and discounts stay, as negative lines ("MFR COUPON 1.00-", "Digital Coupon -$2.00").
    if (isCoupon(line) && !/total|you saved|saved today|savings (summary|this trip)|balance|points|rewards? (balance|earned)/i.test(line)) {
      const c = line.match(/^(.*?[A-Za-z].*?)\s+(-|−)?\s?\$?(\d{1,4}\.\d{2})\s*(-|CR)?\s*[A-Z]{0,2}$/i);
      if (c && Number(c[3]) > 0) { items.push({ description: c[1].replace(/\s{2,}/g, " ").trim(), total_price: -Number(c[3]), quantity: null, coupon: true }); continue; }
    }
    if (NOT_ITEMS.test(line)) continue;
    const m = line.match(/^(.*?[A-Za-z].*?)\s+\$?(\d{1,4}\.\d{2})\s*-?\s*[A-Z]{0,2}$/);
    if (!m) continue;
    const description = m[1].replace(/^\d{4,}\s+/, "").replace(/\s{2,}/g, " ").trim();
    const price = parseFloat(m[2]);
    if (description.length < 2 || !(price > 0)) continue;
    items.push({ description, total_price: price, quantity: null });
  }
  return items.slice(0, 120);
}

export function parseReceipt(rawLines) {
  const lines = rawLines.map((l) => l.trim()).filter(Boolean);
  const text = lines.join("\n");
  const known = knownMerchant(text);
  return {
    merchant: known?.name ?? findMerchant(lines),
    date: findDate(lines),
    total: findTotal(lines),
    tax: findTax(lines),
    category: known?.category ?? guessCategory(text),
  };
}


// ── Texted and emailed receipt messages

const RESTAURANT_LINKS = /toasttab\.com|grubhub\.com|seamless\.com|chownow\.com|olo\.com|opentable\.com|spoton\.com|resy\.com/i;

/**
 * Hints from a short message such as "Receipt for Order #74 at Sixty Vines - Gaithersburg: https://…".
 * Returns { merchant, restaurant }: the store name without its location, and whether the link is a restaurant system.
 */
export function messageHints(text) {
  const t = String(text || "");
  const m = t.match(/\b(?:receipt|order|purchase|shopping|visit|visiting|dining|dined|eating)\b[^\n]*?\bat\s+(.+?)(?::\s|:$|[!.]\s|[!.]?$|\n|\s+https?:)/im);
  let merchant = "";
  if (m) {
    merchant = m[1].replace(/https?:\S+/g, "").split(/\s+[-–—|]\s+/)[0].replace(/[!.:,]+$/, "").trim();
    if (merchant.length > 60 || merchant.length < 2) merchant = "";
  }
  return { merchant, restaurant: RESTAURANT_LINKS.test(t), delivery: deliveryOrder(t).service };
}

// ── Uber and Lyft rides

const RIDE_WORDS = /thanks for (riding|taking a ride)|you rode with|ride with lyft|your (uber |lyft )?(trip|ride)\b|trip (fare|with)|\bbase fare\b|uber ?x\b|uber (xl|comfort|black|green|pool|share)\b|lyft (xl|standard|shared|preferred|lux|priority)\b|\bpickup\b.*\bdrop.?off\b|\bwait time\b|booking fee/i;
const RIDE_STRONG = /thanks for riding|you rode with|ride with lyft|trip fare|\bbase fare\b|uber ?x\b/i;

/** "Uber" or "Lyft" when the text is a ride receipt (not an Uber Eats order), else "". */
export function rideService(text) {
  const t = String(text || "");
  const lyft = /\blyft\b/i.test(t), uber = /\buber\b/i.test(t);
  if (!lyft && !uber) return "";
  const eats = deliveryOrder(t).service;
  if (eats && !RIDE_STRONG.test(t)) return "";
  if (!eats && !RIDE_WORDS.test(t) && !/^\s*(uber|lyft)\b/i.test(t.split("\n").slice(0, 4).join("\n"))) return "";
  if (lyft && uber) return t.search(/\blyft\b/i) < t.search(/\buber\b/i) ? "Lyft" : "Uber";
  return lyft ? "Lyft" : "Uber";
}

/**
 * Reads an Uber or Lyft ride receipt. Uber prints "Total $0.00" when the ride went on a family profile
 * or was covered by credits, so the real cost comes from the payment line or the fare lines.
 * Returns { total, fare, tip, paid, paidBy }.
 */
export function parseRide(text) {
  const lines = String(text || "").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const AMT = /(-|−)?\s?\$\s?(\d{1,3}(?:,\d{3})*\.\d{2})/;
  const num = (m) => (m[1] ? -1 : 1) * Number(m[2].replace(/,/g, ""));
  const pairs = [];
  let section = "fare";
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^payments?$/i.test(l) || /^paid (by|with)\b/i.test(l) && !AMT.test(l)) { section = "pay"; if (/^paid by/i.test(l)) pairs.push({ label: l, amount: null, section }); continue; }
    if (/^(switch payment|download pdf|report lost item|contact support|you rode with|rate (your|or tip)|map data|privacy|help)\b/i.test(l)) { if (section === "pay") section = "end"; }
    const m = l.match(AMT);
    if (!m) continue;
    let label = l.replace(AMT, "").replace(/[•·:]+/g, " ").trim();
    if (!label && i > 0 && !AMT.test(lines[i - 1])) label = lines[i - 1];
    pairs.push({ label, amount: num(m), section });
  }
  const isTotal = (p) => /^total\b/i.test(p.label);
  const earned = (p) => /credits? earned|you earned|points|rewards? earned/i.test(p.label);
  const totalPair = pairs.find((p) => isTotal(p) && p.section === "fare");
  const parts = pairs.filter((p) => p.section === "fare" && !isTotal(p) && !earned(p) && p.amount != null && !/apple pay|google pay|paypal|venmo|visa|master ?card|amex|american express|discover|card ending/i.test(p.label)
    && /fare|fee|surcharge|toll|tip|wait|tax|airport|distance|time|minimum|promotion|discount|savings|credit|adjustment|reservation|cancellation|service/i.test(p.label)
    && !/subtotal/i.test(p.label));
  const round = (v) => Math.round(v * 100) / 100;
  const fare = round(parts.reduce((a, p) => a + p.amount, 0));
  const tip = round(parts.filter((p) => /\btip\b/i.test(p.label)).reduce((a, p) => a + p.amount, 0));
  // What was charged: the Payments section, or a payment line anywhere ("Apple Pay (MasterCard) $14.41").
  const PAY = /apple pay|google pay|paypal|venmo|\bvisa\b|master ?card|\bamex\b|american express|discover|debit|credit card|card ending|lyft cash|uber cash|gift card|\bcash\b/i;
  const payLines = pairs.filter((p) => p.amount > 0 && !isTotal(p) && (p.section === "pay" || PAY.test(p.label)));
  const paid = round(payLines.reduce((a, p) => a + p.amount, 0));
  const who = pairs.find((p) => /^paid by\s+(.+)/i.test(p.label));
  const paidBy = who ? who.label.replace(/^paid by\s+/i, "").replace(AMT, "").trim() : "";
  const shown = totalPair ? totalPair.amount : null;
  const total = shown > 0 ? shown : paid > 0 ? paid : fare > 0 ? fare : 0;
  // The day of the ride: "…ON DECEMBER 12, 2026 AT 8:40 PM" or "Dec 21, 2026 2:07 PM" (not the forwarding header's date).
  let date = null;
  for (const l of lines) {
    if (/^(sent|date|from|to|subject|cc)\s*:/i.test(l)) continue;
    const m = l.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b/i);
    if (m) { const d = new Date(`${m[1].slice(0, 3)} ${m[2]} ${m[3]}`); if (!isNaN(d)) { date = d; break; } }
  }
  return { total, shown, fare, tip, paid, paidBy, date };
}

/** Takes pickup and drop-off addresses out of ride receipt text before it's saved. */
export function scrubRideAddresses(text) {
  return String(text || "").split("\n").map((l) => {
    if (/^\s*(pickup|pick-up|pick up|drop-?off|destination|from|to)\b.*\d{1,6}\s+\w+/i.test(l) && !/@/.test(l)) return l.replace(/(\b(pickup|pick-up|pick up|drop-?off|destination|from|to)\b[^\d]*)\d.*$/i, "$1[address removed]");
    if (/your ride to\b/i.test(l)) return l.replace(/(your ride to)\s+.*?(\s+on\s+\w+ \d{1,2},?\s+\d{4}.*)?$/i, (_, a, b) => `${a} [address removed]${b || ""}`);
    if (/^\s*\d{1,6}\s+[\w .'-]+\b(st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way|ct|court|pl|place|pike|hwy|highway|ter|terrace|cir|circle|pkwy|parkway)\b\.?(\s+(nw|ne|sw|se|n|s|e|w))?\b/i.test(l)) return "[address removed]";
    return l;
  }).join("\n");
}

// ── Uber Eats and DoorDash

/**
 * Finds a delivery app in receipt text. Returns { service, place }: "Uber Eats" or "DoorDash" (or ""),
 * and the restaurant the order came from, when the receipt says so.
 */
export function deliveryOrder(text) {
  const t = String(text || "");
  const service = /uber\s*eats|ubereats\.com/i.test(t) ? "Uber Eats" : /door\s*dash|dashpass|dasher/i.test(t) ? "DoorDash" : "";
  if (!service) return { service: "", place: "" };
  const m = t.match(/(?:order(?:ed)? from|your order (?:from|with)|receipt for your order from|here'?s your receipt for|thanks for ordering from)[:\s]+([^\n]{2,60})/i);
  let place = m ? m[1].replace(/[.!,]+$/, "").replace(/\s+(on|at)\s+\w+day.*$/i, "").trim() : "";
  if (/uber|doordash/i.test(place)) place = "";
  return { service, place };
}

// ── Amazon orders (app screenshots, printable invoices and order emails)

const AMZ_MONTHS = "january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec";
const AMAZON_NOT_ITEM = new RegExp([
  "^sold by", "^supplied by", "^condition", "^qty", "^quantity", "^share this item", "^track package", "^buy it again",
  "^cancel items?", "^ask product question", "^write a .*review", "^return", "^get product support", "^view (invoice|your item|order)",
  "^order (summary|placed|#|number|details|total)", "^item\\(s\\) subtotal", "^shipping", "^free shipping", "^total before tax",
  "^estimated tax", "^tax", "^grand total", "^payment", "^ship to", "^arriving", "^delivered", "^shipped", "^items ordered",
  "^price$", "^hide details", "^show details", "^amazon", "^search", "^your orders", "^\\$", "^-\\$", "^\\d+ of:?$",
].join("|"), "i");

const amzMoney = (s) => {
  const m = String(s).match(/(-)?\$\s?([\d,]+\.\d{2})/);
  return m ? Number(m[2].replace(/,/g, "")) * (m[1] ? -1 : 1) : null;
};

/** Is this an Amazon order (screenshot, invoice or email)? */
export function isAmazon(text) {
  const t = String(text || "");
  return /\bamazon(\.com)?\b/i.test(t) && /order/i.test(t) || /\border\s*#?\s*:?\s*\d{3}-\d{7}-\d{7}\b/i.test(t) ||
    /\b\d{3}-\d{7}-\d{7}\b/.test(t) && /(grand total|order total|item\(s\) subtotal)/i.test(t);
}

/**
 * Reads an Amazon order. Returns { orderNumber, date, subtotal, shipping, tax, total, items: [{ description, quantity, total_price, seller }], wholeFoods }.
 * Works on the order page in the Amazon app, the printable invoice and order emails.
 */
export function parseAmazon(text) {
  const lines = String(text || "").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const all = lines.join("\n");
  const find = (re) => { for (const l of lines) { const m = l.match(re); if (m) return m; } return null; };
  const amountAfter = (re) => {
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      const here = amzMoney(lines[i].replace(re, ""));
      if (here != null) return here;
      if (i + 1 < lines.length && /^-?\$/.test(lines[i + 1])) return amzMoney(lines[i + 1]);   // label and amount on separate lines
    }
    return null;
  };

  const orderNumber = (all.match(/\b(\d{3}-\d{7}-\d{7})\b/) || [])[1] || "";
  const placed = find(new RegExp(`(?:order placed|ordered on|order date|placed on)[:\\s]*((?:${AMZ_MONTHS})\\.? \\d{1,2},? \\d{4})`, "i"))
    || find(new RegExp(`((?:${AMZ_MONTHS})\\.? \\d{1,2},? \\d{4})`, "i"));
  const date = placed ? new Date(placed[1].replace(/\./, "")) : null;

  const total = amountAfter(/^grand total\s*:?/i) ?? amountAfter(/^(order total|total for this order)\s*:?/i) ?? amountAfter(/^total\s*:?(?!\s*before)/i);
  const tax = amountAfter(/^(estimated tax to be collected|estimated tax|tax collected|sales tax|tax)\s*:?/i);
  const subtotal = amountAfter(/^item\(s\) subtotal\s*:?/i);
  const shipping = (amountAfter(/^shipping (&|and) handling\s*:?/i) || 0) + (amountAfter(/^free shipping\s*:?/i) || 0);

  // Items: a price line, with the product title in the lines just above it (skipping "Sold by", "Qty" and buttons).
  const items = [];
  const stop = lines.findIndex((l) => /^(order summary|item\(s\) subtotal|subtotal|payment (method|information))/i.test(l));
  const end = stop === -1 ? lines.length : stop;
  for (let i = 0; i < end; i++) {
    const line = lines[i];
    const price = /^\$\s?[\d,]+\.\d{2}$/.test(line) ? amzMoney(line) : (line.match(/^(?:price|item price)\s*:?\s*(\$[\d,]+\.\d{2})$/i) ? amzMoney(line) : null);
    if (price == null || price <= 0) continue;
    let title = "", seller = "", qty = null;
    for (let j = i - 1; j >= Math.max(0, i - 6); j--) {
      const l = lines[j];
      if (/^\$/.test(l) && j < i - 1) break;                                  // the previous item's price
      const sold = l.match(/^(?:sold|supplied) by:?\s*(.+?)(\s*\(seller profile\))?$/i);
      if (sold) { seller ||= sold[1].trim(); continue; }
      const q = l.match(/^(?:qty|quantity)\s*:?\s*(\d+)/i) || l.match(/^(\d+) of:\s*(.*)$/i);
      if (q) { qty = Number(q[1]); if (q[2]) { title = q[2]; break; } continue; }
      if (AMAZON_NOT_ITEM.test(l) || l.length < 6) continue;
      title = l;
      // A title broken over two lines: join it with the line above when that one isn't a label.
      if (j > 0 && !AMAZON_NOT_ITEM.test(lines[j - 1]) && !/\$/.test(lines[j - 1]) && lines[j - 1].length > 25 && !/[.…]$/.test(lines[j - 1])) {
        title = `${lines[j - 1]} ${l}`;
      }
      break;
    }
    if (!title) continue;
    title = title.replace(/\s*(\.\.\.|…)$/, "").trim();
    if (items.some((x) => x.description === title && x.total_price === price)) continue;
    items.push({ description: title, quantity: qty, total_price: qty && qty > 1 && !/each/i.test(line) ? price : price, seller });
  }

  return {
    orderNumber, date: date && !isNaN(date) ? date : null, subtotal, shipping: shipping || 0, tax, total, items,
    wholeFoods: /whole foods/i.test(all), fresh: /amazon fresh/i.test(all),
  };
}

const FOOD_SIZE = /\b\d+(\.\d+)?\s?(fl\.? ?oz|oz|ounces?|lbs?|pounds?|g|grams?|kg|ml|l|liters?|ct|count)\b/i;

/** Is an Amazon item food (true), household goods (false), or neither (null)? */
function amazonItemIsFood(description) {
  const food = matchLength(FOOD_WORDS, description) + (FOOD_SIZE.test(description) ? 6 : 0);
  const house = matchLength(HOUSE_WORDS, description);
  if (!food && !house) return null;
  return food > house;
}

/** The category for an Amazon order, from what was bought: grocery, houseware or other. */
export function amazonCategory(items, text = "") {
  if (/whole foods|amazon fresh/i.test(text)) return "grocery";
  if (mostlyShopping(items)) return "shopping";
  let food = 0, house = 0;
  for (const i of items || []) {
    const f = amazonItemIsFood(i.description);
    if (f === true) food += Number(i.total_price) || 1;
    if (f === false) house += Number(i.total_price) || 1;
  }
  if (!food && !house) return "other";
  return food > house ? "grocery" : "houseware";
}

// ── Wegmans (and similar grocery receipts)
//
// Wegmans receipts call the total "BALANCE"; the only "TOTAL" is the savings summary at the bottom.
// Shoppers Club discounts ("SC 23389 ... 0.99-F") belong to the item just above them, digital
// coupons sit under "COUPONS", and every price ends in a tax flag (F = food). Item names are short:
// WB = Wegmans brand, WBO = Wegmans Organic, BNLS = boneless, CKN = chicken, and so on.

const WEG_WORDS = [
  [/^WEG(?!MANS)(?=[A-Z])/, "Wegmans "], [/^WBO\b/, "Wegmans Organic"], [/^WB\b/, "Wegmans"], [/^KH\b/, "Wegmans"],
  [/\bORG\b/, "Organic"], [/\bBNLS\b/, "Boneless"], [/\bSKNLS\b/, "Skinless"], [/\bCHCKN\b|\bCKN\b|\bCHKN\b|\bCHIX\b/, "Chicken"],
  [/\bCHS\b/, "Cheese"], [/\bMLK\b/, "Milk"], [/\bOTB\b/, "Off the Bone"], [/\bFP\b/, "Family Pack"],
  [/\bP&O\b/, "Peppers & Onions"], [/\bBRST\b/, "Breast"], [/\bGRND\b/, "Ground"], [/\bSAU\b|\bSCE\b/, "Sauce"],
  [/\bVEG\b/, "Vegetable"], [/\bBNCH\b/, "Bunch"], [/\bYGRT\b|\bYOGRT\b/, "Yogurt"], [/\bHI-PRO\b/, "Hi-Protein"],
  [/\bPKG\b/, "Package"], [/\bLG\b/, "Large"], [/\bSM\b/, "Small"], [/^GL\b/, ""],
];

/** Turns "WB CHCKN WING FP" into "Wegmans Chicken Wing Family Pack". */
export function expandGroceryName(name) {
  let s = String(name || "").trim().toUpperCase();
  for (const [re, word] of WEG_WORDS) s = s.replace(re, word.toUpperCase());
  return s.replace(/\s+/g, " ").toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase()).replace(/\bOf\b|\bThe\b/g, (w) => w.toLowerCase()).replace(/\bBbq\b/g, "BBQ").trim();
}

const PRICE_ONLY = /^\$?(\d{1,4}\.\d{2})\s*(-)?\s*[A-Z]{0,2}$/;            // "3.99 F", "0.99-F", "11.25"
const PRICE_END = /^(.*?\S)\s+\$?(\d{1,4}\.\d{2})\s*(-)?\s*[A-Z]{0,2}$/;    // "WB MEMPHIS BBQ 2.99 F"
const QTY_LINE = /^(\d+(?:\.\d+)?)\s*(?:lb|lbs|kg|oz)?\s*@\s*\$?(\d+\.\d{2})/i;   // "2 @ 1.99", "1.42 lb @ 5.99 /lb"
const NOT_ITEM = /^(-+|\*+)$|^(sc|wc|mc)$|coupons?$|^op#|^\d{1,2}\/\d{1,2}\/\d{2,4}|phone|\(\d{3}\)|rockville|pike|^tax\b/i;
const END_OF_ITEMS = /^\**\s*(balance|tax|subtotal|sub total|total due|amount due)\b|savings summary|credit card|debit|american express|visa|mastercard/i;

function amountNear(lines, re) {
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    const here = lines[i].match(/(\d{1,5}\.\d{2})/);
    if (here) return Number(here[1]);
    const next = (lines[i + 1] || "").match(/^\$?\s*(\d{1,5}\.\d{2})/);
    if (next) return Number(next[1]);
  }
  return null;
}

/**
 * Reads a Wegmans-style receipt from its text. Returns { total, tax, date, items: [{ description, total_price, quantity, discount }], checks }
 * where checks is true when the items (after discounts and coupons) plus tax add up to the total.
 */
export function parseWegmans(text) {
  const lines = String(text || "").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const summary = lines.findIndex((l) => /savings summary/i.test(l));
  const body = summary === -1 ? lines : lines.slice(0, summary);           // never read the savings "TOTAL"

  const total = amountNear(body, /^\**\s*balance\b/i) ?? amountNear(body, /^(credit card|debit card|debit|ebt|cash)\b/i) ??
    amountNear(body, /^\**\s*total\b/i);
  const tax = amountNear(body, /^tax\b/i) ?? 0;
  const dm = body.join("\n").match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
  const date = dm ? new Date(Number(dm[3].length === 2 ? `20${dm[3]}` : dm[3]), Number(dm[1]) - 1, Number(dm[2])) : null;

  // The item area: after the store header (first date / OP# line), before the balance.
  let start = body.findIndex((l) => /\bop#|\b\d{1,2}\/\d{1,2}\/\d{2}\b/i.test(l));
  start = start === -1 ? 0 : start + 1;
  let end = body.findIndex((l, i) => i >= start && END_OF_ITEMS.test(l));
  if (end === -1) end = body.length;

  // Reading order varies: a name and its price can be on one line, or on separate lines
  // (even all names first, then all prices). Names and prices are paired up in order.
  const entries = [];
  const names = [], prices = [];
  let inCoupons = false, pendingQty = null;
  const flush = () => {
    while (names.length && prices.length) {
      const n = names.shift(), p = prices.shift();
      entries.push({ name: n.name, coupon: n.coupon, qty: n.qty, amount: p.amount, negative: p.negative });
    }
  };
  for (const line of body.slice(start, end)) {
    if (/^-*\s*coupons\s*-*$/i.test(line)) { flush(); inCoupons = true; continue; }
    const q = line.match(QTY_LINE);
    if (q) { pendingQty = Number(q[1]); continue; }
    const po = line.match(PRICE_ONLY);
    if (po) { prices.push({ amount: Number(po[1]), negative: !!po[2] }); flush(); continue; }
    const pe = line.match(PRICE_END);
    if (pe && !NOT_ITEM.test(pe[1])) {
      flush();
      entries.push({ name: pe[1], coupon: inCoupons, qty: pendingQty, amount: Number(pe[2]), negative: !!pe[3] });
      pendingQty = null;
      continue;
    }
    if (NOT_ITEM.test(line) || line.length < 3) continue;
    names.push({ name: line, coupon: inCoupons, qty: pendingQty });
    pendingQty = null;
    flush();
  }
  flush();

  // Discounts go onto the item above them; coupons stay as their own (negative) lines.
  const items = [];
  for (const e of entries) {
    const name = e.name.replace(/^(SC|WC|MC)\s+(\d{3,7}\s+)?/i, "").trim();
    const isShoppersClub = /^SC\b/i.test(e.name) || (e.negative && !e.coupon && /^\d{3,7}\s/.test(name));
    if (e.negative && !e.coupon && items.length && (isShoppersClub || /^\d{3,7}\b/.test(e.name))) {
      const prev = items[items.length - 1];
      prev.total_price = Math.round((prev.total_price - e.amount) * 100) / 100;
      prev.discount = Math.round(((prev.discount || 0) + e.amount) * 100) / 100;
      continue;
    }
    if (e.negative || e.coupon) {
      items.push({ description: `Coupon: ${expandGroceryName(name.replace(/^DIG\s+CPN\s+/i, ""))}`, total_price: -e.amount, quantity: null, coupon: true });
      continue;
    }
    items.push({ description: expandGroceryName(name), total_price: e.amount, quantity: e.qty ?? null });
  }
  const sum = items.reduce((s, i) => s + i.total_price, 0) + (tax || 0);
  const checks = total != null && items.length > 0 && Math.abs(sum - total) < 0.015;
  return { total, tax, date, items, checks };
}


// ── Coupons and discounts: their own line type everywhere items are kept, always a negative amount.
export const COUPON_TYPE = { title: "Coupons", color: "#2e9e6a" };
for (const t of [FOOD_GROUPS, HOUSE_TYPES, CLOTHING_TYPES, PHARMACY_TYPES, TRAVEL_TYPES, CAR_TYPES]) t.coupons = COUPON_TYPE;
const COUPON_WORDS = /\b(coupons?|cpn|e-?coupon|digital (coupon|deal)|mfr|mfg|manufacturer|store coupon|discount|disc\b|promo|promotion|savings?|you saved|instant savings|markdown|rebate|bonus buy|club (price|card|savings)|member (savings|price|discount)|loyalty|reward|price (adj|adjustment|match)|employee discount|voucher|bogo|buy one get)|\d+% off|\$?\d+(\.\d\d)? off\b/i;
/** A coupon or discount line: "MFR COUPON", "Instant Savings", "$2 OFF", "Shoppers Club savings". */
export function isCoupon(description) {
  const d = String(description || "");
  return COUPON_WORDS.test(d) && !/coupon book|discount tire|savings bond|reward card purchase/i.test(d);
}
