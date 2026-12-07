const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const cheerio = require('cheerio');

// ---------------------------------------------------------------------------
// Welsh-language acts list (curated, case-insensitive lookup)
// ---------------------------------------------------------------------------

function loadWelshActs() {
  try {
    const p = path.join(__dirname, 'welsh-acts.json');
    return new Set(JSON.parse(fs.readFileSync(p, 'utf8')).map((s) => s.toLowerCase().trim()));
  } catch { return new Set(); }
}

const WELSH_ACTS = loadWelshActs();

const GOTO = { waitUntil: 'domcontentloaded', timeout: 90_000 };
const SKIP_ENRICH = process.env.SCRAPE_NO_ENRICH === '1';
const ENRICH_CONCURRENCY = Math.min(8, Math.max(1, Number(process.env.SCRAPE_ENRICH_CONCURRENCY || 3)));

// ---------------------------------------------------------------------------
// Page navigation helper
// ---------------------------------------------------------------------------

async function gotoAndSettle(page, url, contentSelector) {
  await page.goto(url, GOTO);
  await page.waitForLoadState('load').catch(() => {});
  if (contentSelector) {
    try {
      await page.waitForSelector(contentSelector, { state: 'attached', timeout: 45_000 });
    } catch (_) {
      /* venue may genuinely have no matching nodes */
    }
  }
}

// ---------------------------------------------------------------------------
// Genre / category inference
// ---------------------------------------------------------------------------

/**
 * Text signals that map to a genre label.
 * Order matters — more specific patterns first.
 */
const GENRE_SIGNALS = [
  [/\bpunk\b/i, 'Punk'],
  [/\bhip[- ]?hop\b/i, 'Hip-hop'],
  [/\brap\b|\bgrime\b/i, 'Rap'],
  [/\bmetal\b|\bheavy metal\b|\bdeath metal\b|\bblack metal\b/i, 'Metal'],
  [/\bhard\s*rock\b/i, 'Hard Rock'],
  [/\bfolk\b|\bacoustic\b/i, 'Folk'],
  [/\bjazz\b/i, 'Jazz'],
  [/\bsoul\b/i, 'Soul'],
  [/\br\s*[&and]+\s*b\b/i, 'R&B'],
  [/\belectronic\b|\btechno\b|\bhouse\s*music\b|\bdrum\s*[&and]+\s*bass\b|\bd[&']?n[&']?b\b/i, 'Electronic'],
  [/\bcountry\b/i, 'Country'],
  [/\bclassical\b|\borchestra\b|\bsymphony\b|\bphilharmonic\b|\bopera\b|\bchamber\b/i, 'Classical'],
  [/\bregga[e]?\b|\bska\b/i, 'Reggae'],
  [/\bblues\b/i, 'Blues'],
  [/\bindier?\b/i, 'Indie'],
  [/\bpop\b/i, 'Pop'],
  [/\brock\b/i, 'Rock'],
  [/\bambi[ae]nt\b/i, 'Ambient'],
  [/\bgospel\b/i, 'Gospel'],
  [/\bcountry\b/i, 'Country'],
  [/\bworld\s*music\b/i, 'World Music'],
];

// ─── WMC availability helpers ────────────────────────────────────────────────

const WMC_AVAILABILITY_TIERS = {
  'good availability':                 { label: 'GOOD AVAILABILITY',              range: '0-30%',  lo: 0,   hi: 30,  mid: 15  },
  'moderate availability':             { label: 'MODERATE AVAILABILITY',          range: '31-60%', lo: 31,  hi: 60,  mid: 46  },
  'limited availability':              { label: 'LIMITED AVAILABILITY',           range: '61-90%', lo: 61,  hi: 90,  mid: 76  },
  'only wheelchair seating available': { label: 'ONLY WHEELCHAIR SEATING AVAILABLE', range: '91-99%', lo: 91, hi: 99, mid: 95  },
  'sold out':                          { label: 'SOLD OUT',                       range: '100%',   lo: 100, hi: 100, mid: 100 },
};

// Ordered scarcest → most available. The headline tier for a multi-night run
// is the scarcest tier seen on any night (a run where only one night is down
// to wheelchair seats is still "selling out" from a buyer's perspective).
const WMC_AVAILABILITY_RANK = [
  'sold out',
  'only wheelchair seating available',
  'limited availability',
  'moderate availability',
  'good availability',
];

const WMC_SUB_VENUES = [
  { match: 'cabaret',        label: 'Cabaret'        },
  { match: 'hoddinott hall', label: 'Hoddinott Hall'  },
  { match: 'weston studio',  label: 'Weston Studio'   },
  { match: 'dance house',    label: 'Dance House'     },
];

function wmcParseSubVenue(rawPrefix) {
  if (!rawPrefix) return null;
  const lower = rawPrefix.toLowerCase().trim();
  for (const { match, label } of WMC_SUB_VENUES) {
    if (lower.includes(match)) return label;
  }
  return null;
}

/**
 * Turn the per-performance availability read from a WMC /performances page into
 * a single headline tier plus a per-night breakdown.
 *
 * Accepts either an array of raw label strings (back-compat) or an array of
 * `{ date, label }` objects (preferred — lets us report which night is scarce).
 *
 * The headline `availability` / `availabilityRange` come from the scarcest tier
 * seen on any night. Critically, `availabilityEstimate` is clamped INTO that
 * headline tier's own range, so the estimate can never contradict the range it
 * is shown alongside (previously a "91-99%" run could report an 82% estimate —
 * a cross-night average that fell below its own stated range).
 */
function wmcComputeAvailability(entries) {
  if (!entries || !entries.length) return null;

  // Normalise to { date, label } — tolerate plain strings from older callers.
  const rows = entries
    .map((e) => (typeof e === 'string' ? { date: null, label: e } : e))
    .filter((e) => e && e.label);
  if (!rows.length) return null;

  const matchTier = (label) => {
    const lower = String(label).toLowerCase().trim();
    for (const [key, tier] of Object.entries(WMC_AVAILABILITY_TIERS)) {
      if (lower.includes(key)) return { key, tier };
    }
    return null;
  };

  // One entry per performance that we could classify.
  const perf = rows
    .map((r) => {
      const m = matchTier(r.label);
      if (!m) return null;
      return {
        date:                 r.date || null,
        availability:         m.tier.label,
        availabilityRange:    m.tier.range,
        availabilityEstimate: m.tier.mid,
        _key:                 m.key,
        _tier:                m.tier,
      };
    })
    .filter(Boolean);
  if (!perf.length) return null;

  // Headline tier = scarcest across all nights (worst-first by rank).
  let bestTier = null;
  for (const rank of WMC_AVAILABILITY_RANK) {
    const hit = perf.find((p) => p._key === rank);
    if (hit) { bestTier = hit._tier; break; }
  }
  if (!bestTier) {
    bestTier = perf.map((p) => p._tier).sort((a, b) => b.mid - a.mid)[0];
  }

  // Cross-night occupancy stats from tier midpoints.
  const mids   = perf.map((p) => p._tier.mid);
  const avgMid = Math.round(mids.reduce((a, b) => a + b, 0) / mids.length);
  const minMid = Math.min(...mids);
  const maxMid = Math.max(...mids);

  // Keep the headline estimate INSIDE the headline tier's range so the two
  // numbers stay consistent (e.g. an "only wheelchair" run reports 91-99% and
  // an estimate that is also ≥91, not a lower cross-night average).
  const availabilityEstimate = Math.min(Math.max(avgMid, bestTier.lo), bestTier.hi);

  // How many nights sit in each tier — a compact, human-readable breakdown.
  const tierCounts = {};
  for (const p of perf) tierCounts[p.availability] = (tierCounts[p.availability] || 0) + 1;

  return {
    availability:         bestTier.label,
    availabilityRange:    bestTier.range,
    availabilityEstimate,
    seatingAggregate: {
      avgOccupancyPct:      avgMid,
      minOccupancyPct:      minMid,
      maxOccupancyPct:      maxMid,
      performancesWithData: perf.length,
      tierCounts,
    },
    performances: perf.map(({ _key, _tier, ...rest }) => rest),
  };
}
// ─── WMC popularity scoring ──────────────────────────────────────────────────

/**
 * Weekday demand weights for WMC.
 * Mid-week shows are harder to fill organically, so a sold-out Tuesday
 * implies stronger real demand than a sold-out Saturday.
 */
const WMC_WEEKDAY_WEIGHTS = {
  0: 0.70, // Sunday
  1: 1.00, // Monday
  2: 1.00, // Tuesday
  3: 0.95, // Wednesday
  4: 0.90, // Thursday
  5: 0.75, // Friday
  6: 0.60, // Saturday
};

/**
 * Derive a popularity score (0–100) and human-readable label for a single
 * WMC event using only data available from the current scrape.
 *
 * Inputs used:
 *   ev.availabilityEstimate  — % of seats sold (0 = empty, 100 = sold out)
 *   ev.date                  — raw date string from the production card
 *   ev.scrapedAt             — ISO timestamp set at scrape time (reference)
 *
 * Returns { popularityScore, popularityLabel } or null fields if the date
 * cannot be resolved (graceful degradation — no score is better than a wrong one).
 *
 * Algorithm:
 *   demandScore     = availabilityEstimate / 100           (0–1)
 *   leadMultiplier  = 0.4 + 0.6 * (daysUntil / 365)       (0.4–1.0, clamped)
 *   weekdayWeight   = WMC_WEEKDAY_WEIGHTS[dayOfWeek]       (0.6–1.0)
 *   raw             = demandScore * leadMultiplier * weekdayWeight * 100
 *   popularityScore = clamp(round(raw), 0, 100)
 */
function wmcComputePopularity(ev) {
  // Require a numeric availability estimate
  const estimate = ev.availabilityEstimate;
  if (estimate == null || Number.isNaN(Number(estimate))) {
    return { popularityScore: null, popularityLabel: null };
  }

  // ── 1. Resolve event date ──────────────────────────────────────────────────
  const scrapedAt = ev.scrapedAt || new Date().toISOString();
  const refDate   = new Date(scrapedAt);

  let eventDate = null;

  // Try the raw date string from the production card (e.g. "Fri 20 Jun" or
  // "20 Jun – 6 Jul 2025"). We reuse the same parse helpers used elsewhere.
  const rawDate = String(ev.date || '').trim();
  if (rawDate) {
    // Range: take the start date
    const range =
      tryParseUkRangeTwoDaysOneMonthYear(rawDate) ||
      tryParseSameMonthDayRange(rawDate)           ||
      tryParseDayMonthRangeYear(rawDate);
    if (range) {
      eventDate = range.start;
    } else {
      eventDate =
        tryParseShortUkDayMonYear(rawDate)                   ||
        tryParseDdMmYyyy(rawDate)                             ||
        tryParseWeekdayOrdinalMonthYear(rawDate)              ||
        tryParseOrdinalMonthOptionalYear(rawDate, scrapedAt)  ||
        tryParseMonthDayAtTime(rawDate, scrapedAt)            ||
        tryParseDayOrdinalMonthNoYear(rawDate, scrapedAt);
    }
  }

  // If the listing date is missing a year, also try the URL
  if (!eventDate && ev.url) {
    eventDate = tryParseDateFromListingUrl(ev.url, scrapedAt);
  }

  if (!eventDate || Number.isNaN(eventDate.getTime())) {
    // Cannot safely compute lead-time — return null scores rather than noise
    return { popularityScore: null, popularityLabel: null };
  }

  // ── 2. Lead-time component ─────────────────────────────────────────────────
  const msPerDay   = 86_400_000;
  const daysUntil  = Math.max(0, (eventDate.getTime() - refDate.getTime()) / msPerDay);
  const leadNorm   = Math.min(daysUntil, 365) / 365;      // 0 (imminent) → 1 (≥1 year away)
  const leadMultiplier = 0.7 + 0.3 * leadNorm;   // range: 0.70 – 1.00

  // ── 3. Weekday weight ──────────────────────────────────────────────────────
  const dayOfWeek     = eventDate.getDay();                // 0=Sun … 6=Sat
  const weekdayWeight = WMC_WEEKDAY_WEIGHTS[dayOfWeek] ?? 0.85;

  // ── 4. Demand pressure ────────────────────────────────────────────────────
  const hasLimitedOrWorse  = /limited|wheelchair|sold.?out/i.test(ev.availability || '');
  const isAtLeastMonthAway = daysUntil >= 30;
  const flooredEstimate    = (hasLimitedOrWorse && isAtLeastMonthAway)
    ? Math.max(Number(estimate), 60)
    : Number(estimate);
  const demandScore        = flooredEstimate / 100;

  // ── 5. Composite ──────────────────────────────────────────────────────────
  const raw            = demandScore * leadMultiplier * weekdayWeight * 100;
  let popularityScore = Math.min(100, Math.max(0, Math.round(raw)));
  if (/wheelchair|sold.?out/i.test(ev.availability || '')) popularityScore = Math.max(popularityScore, 80);

  // ── 6. Human-readable label ───────────────────────────────────────────────
  let popularityLabel;
  if      (popularityScore >= 75) popularityLabel = 'Very high demand';
  else if (popularityScore >= 50) popularityLabel = 'High demand';
  else if (popularityScore >= 30) popularityLabel = 'Moderate demand';
  else if (popularityScore >= 15) popularityLabel = 'Low demand';
  else                            popularityLabel = 'Very low demand';

  return { popularityScore, popularityLabel };
}

/**
 * Extract genre labels from any block of text by scanning against GENRE_SIGNALS.
 * Returns a deduplicated array.
 */
function extractGenreSignalsFromText(text) {
  if (!text || typeof text !== 'string') return [];
  const found = [];
  const seen = new Set();
  for (const [re, label] of GENRE_SIGNALS) {
    if (re.test(text) && !seen.has(label)) {
      seen.add(label);
      found.push(label);
    }
  }
  return found;
}

/**
 * Infer a single genre string from the event title alone (legacy helper kept
 * for the finalizeEvent fallback chain).
 */
function inferGenreFromTitle(title) {
  if (!title) return '';
  const t = title.toLowerCase();
  const pairs = [
    [/tribute|experience|vs the|sound of |celebrating /, 'Tribute / Covers'],
    [/\bdj\b| vs | b2b |club night|retro electro/, 'DJ / Club'],
    [/opera|ballet|orchestra|symphony|philharmonic/, 'Classical'],
    [/wrestling|wwe|mma|boxing|fc\b|rugby|match\b/, 'Sports'],
    [/comedy|stand[- ]?up|comedian/, 'Comedy'],
    [/musical|panto|pantomime|broadway/, 'Musical Theatre'],
  ];
  for (const [re, g] of pairs) if (re.test(t)) return g;
  return '';
}

/**
 * Determine the single primary category for an event.
 *
 * Rules applied in priority order:
 *   1. Explicit schema/listing category field (most reliable when present)
 *   2. Content signals across all text blobs (description, title, details…)
 *   3. Venue assumption as a last resort (least reliable)
 *
 * Default for music-first venues (Globe, Tramshed, Clwb, Depot, SU) = 'Music'.
 * Default for everything else = 'Other'.
 */
function inferPrimaryCategory(ev) {
  // --- 1. Explicit category field (New Theatre provides these via Trafalgar) ---
  const cat = String(ev.category || '').toLowerCase().trim();
  if (cat) {
    if (/comedy/.test(cat)) return 'Comedy';
    if (/musical/.test(cat)) return 'Musical Theatre';
    if (/opera|ballet|dance/.test(cat)) return 'Theatre';
    if (/play\b|drama|theatre/.test(cat)) return 'Theatre';
    if (/film|cinema/.test(cat)) return 'Film';
    if (/family/.test(cat)) return 'Family';
    if (/sport|wrestling|boxing|mma/.test(cat)) return 'Sports';
    if (/music/.test(cat)) return 'Music';
    if (/other|talk|lecture|event/.test(cat)) return 'Other';
  }

  // --- 2. Content signals ---
  const blob = [
    ev.title,
    ev.description,
    ev.shortDescription,
    ev.details,
    ev.genre,
    ev.subcategory,
    ev.eventKeywords,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  // Comedy — check before Theatre so stand-up at theatres is correct
  if (/\bstand[- ]?up\b|\bcomedian\b|\bcomedy\s*(show|night|tour|gig|special)|\blive\s*comedy\b/.test(blob)) return 'Comedy';
  if (/\bcomedy\b/.test(blob) && !/\bmusical\s*comedy\b/.test(blob)) return 'Comedy';

  // Theatre / performing arts
  if (/\bmusical\b|\bpanto\b|\bpantomime\b|\bbroadway\b|\bwest\s*end\b/.test(blob)) return 'Musical Theatre';
  if (/\bopera\b|\bballet\b/.test(blob)) return 'Theatre';
  if (/\bplay\b|\bdrama\b|\btheatre\s*company\b|\bstage\s*show\b/.test(blob)) return 'Theatre';

  // Sports
  if (/\bwrestling\b|\bwwe\b|\bmma\b|\bboxing\b|\bfc\b|\brugby\b/.test(blob)) return 'Sports';

  // Film
  if (/\bfilm\b|\bcinema\b|\bscreening\b/.test(blob)) return 'Film';

  // Family
  if (/\bfamily\s*(show|event|fun|friendly)\b|\bchildren['\u2019]?s\b|\bkids\b/.test(blob)) return 'Family';

  // --- 3. Venue assumption (last resort) ---
  const venue = String(ev.venue || '').toLowerCase();

  // Music-first venues — default to Music
  if (/globe\s*cardiff|tramshed|clwb\s*ifor|depot\s*cardiff|cardiff\s*su|utilita|fuel|gate|jacobs\s*basement/.test(venue)) return 'Music';

  // Arts/theatre venues — default to Theatre only if no music signals
  if (/new\s*theatre|millennium\s*centre|wmc|the\s*gate/.test(venue)) return 'Theatre';

  return 'Other';
}

// ---------------------------------------------------------------------------
// Price helpers
// ---------------------------------------------------------------------------

function numPrice(v) {
  if (v == null) return NaN;
  if (typeof v === 'number' && !Number.isNaN(v)) return v;
  const s = String(v).trim();

  // Bail out if this looks like a range string — let normalizeOffers handle
  // ranges at a higher level; blindly stripping gives garbage like 20.5023
  if (/\d\s*[-–]\s*[£$€]?\s*\d/.test(s)) return NaN;

  // Handle European comma decimals: "16,50" → 16.50
  // Only treat comma as decimal if it's followed by exactly 2 digits at end
  const euroComma = s.replace(/^[^0-9]*/, '').match(/^(\d+),(\d{2})$/);
  if (euroComma) return Number(`${euroComma[1]}.${euroComma[2]}`);

  // Standard strip — safe now that ranges are caught above
  const n = Number(s.replace(/[^0-9.]/g, ''));
  return Number.isNaN(n) ? NaN : n;
}

function normalizeOffers(offers) {
  if (!offers) return {};
  const list = Array.isArray(offers) ? offers : [offers];
  let low = null;
  let high = null;
  let currency = null;

  for (const o of list) {
    if (!o || typeof o !== 'object') continue;
    const typ = o['@type'];
    const types = Array.isArray(typ) ? typ : typ ? [typ] : [];
    if (types.includes('AggregateOffer') || typ === 'AggregateOffer') {
      if (o.lowPrice != null) {
        const lp = numPrice(o.lowPrice);
        if (!Number.isNaN(lp)) low = low == null ? lp : Math.min(low, lp);
      }
      if (o.highPrice != null) {
        const hp = numPrice(o.highPrice);
        if (!Number.isNaN(hp)) high = high == null ? hp : Math.max(high, hp);
      }
      currency = o.priceCurrency || currency;
    }
    const ps = o.priceSpecification;
    if (ps) {
      const pss = Array.isArray(ps) ? ps : [ps];
      for (const spec of pss) {
        if (!spec || typeof spec !== 'object') continue;
        const p = numPrice(spec.price);
        if (!Number.isNaN(p)) {
          low = low == null ? p : Math.min(low, p);
          high = high == null ? p : Math.max(high, p);
          currency = spec.priceCurrency || o.priceCurrency || currency;
        }
      }
    }
    if (o.price != null) {
      const p = numPrice(o.price);
      if (!Number.isNaN(p)) {
        low = low == null ? p : Math.min(low, p);
        high = high == null ? p : Math.max(high, p);
        currency = o.priceCurrency || currency;
      }
    }
  }
  return { low, high, currency };
}

function scrapePriceFromVisibleText(text) {
  if (!text || text.length > 25_000) return {};
  const from =
    text.match(/\b(?:tickets?|entry|admission|price|from)\s*:?\s*from\s*£\s*(\d+(?:\.\d+)?)/i) ||
    text.match(/\bfrom\s*£\s*(\d+(?:\.\d+)?)/i) ||
    text.match(/\bstarting\s+at\s*£\s*(\d+(?:\.\d+)?)/i) ||
    text.match(/\b(?:tickets?|prices?)\s+from\s*£\s*(\d+(?:\.\d+)?)/i);
  if (from) return { label: `from £${from[1]}`, low: Number(from[1]), currency: 'GBP' };
  const range = text.match(/£\s*(\d+(?:\.\d+)?)\s*[-–]\s*£\s*(\d+(?:\.\d+)?)/);
  if (range) return { label: `£${range[1]}–£${range[2]}`, low: Number(range[1]), high: Number(range[2]), currency: 'GBP' };
  const single = text.match(/£\s*(\d+(?:\.\d+)?)/);
  if (single) return { label: `£${single[1]}`, low: Number(single[1]), currency: 'GBP' };
  return {};
}

// ---------------------------------------------------------------------------
// Page enrichment (visits individual ticket pages)
// ---------------------------------------------------------------------------

async function fetchPageEnrichment(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 65_000 });
  await page.waitForLoadState('load').catch(() => {});
  const host = (() => {
    try { return new URL(url).hostname; } catch { return ''; }
  })();
  if (host.includes('tixr.com')) {
    // Tixr is a SPA — the ticket picker rows ([data-product-state]) are fetched
    // via XHR after load. A blind wait races that request and can evaluate an
    // empty picker (missing the sold-out state entirely), so wait for a real
    // ticket row to render before reading it. Fall through if it never appears.
    await page
      .waitForSelector('[data-product-state], .event-ticket-picker .ticket', { timeout: 20_000 })
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 1_500));
  } else await new Promise((r) => setTimeout(r, 900));

  return page.evaluate(() => {
    const meta = (sel) => document.querySelector(sel)?.getAttribute('content')?.trim() || '';

    const eventTypes = new Set([
      'Event', 'MusicEvent', 'TheaterEvent', 'TheatreEvent',
      'ComedyEvent', 'Festival', 'SportsEvent', 'DanceEvent',
    ]);

    function typesOf(node) {
      const t = node['@type'];
      return Array.isArray(t) ? t : t ? [t] : [];
    }

    const eventNodes = [];
    const graphOfferNodes = [];
    const breadcrumbTrails = [];
    const VISIT_CAP = 900;
    let visits = 0;

    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 18 || visits >= VISIT_CAP) return;
      visits++;
      if (Array.isArray(node)) { for (const x of node) walk(x, depth + 1); return; }
      const types = typesOf(node);
      if (types.some((x) => eventTypes.has(x))) eventNodes.push(node);
      if (types.some((x) => x === 'Offer' || x === 'AggregateOffer')) {
        const name = String(node.name || '').toLowerCase();
        if (!/merch|t[-]?shirt|hoodie|programme|parking|bundle\s+only|poster|vinyl|cd\b/.test(name)) {
          graphOfferNodes.push(node);
        }
      }
      if (types.includes('BreadcrumbList') && node.itemListElement) {
        const names = [];
        const els = Array.isArray(node.itemListElement) ? node.itemListElement : [node.itemListElement];
        for (const el of els) {
          if (!el || typeof el !== 'object') continue;
          let n = '';
          if (el.name) n = String(el.name).trim();
          else if (el.item && typeof el.item === 'object' && el.item.name) n = String(el.item.name).trim();
          if (n) names.push(n);
        }
        if (names.length >= 2) breadcrumbTrails.push(names.join(' > '));
      }
      for (const k of Object.keys(node)) {
        if (k === '@context') continue;
        const v = node[k];
        if (v && typeof v === 'object') walk(v, depth + 1);
      }
    }

    const scripts = [...document.querySelectorAll('script[type="application/ld+json"]')];
    for (const s of scripts) {
      try { walk(JSON.parse(s.textContent), 0); } catch { /* ignore */ }
    }

    const score = (e) =>
      [e.description, e.startDate, e.endDate, e.image, e.offers, e.location, e.performer].filter(Boolean).length;
    const best = eventNodes.sort((a, b) => score(b) - score(a))[0] || null;

    function performerGenresOf(evLike) {
      if (!evLike) return '';
      const perf = evLike.performer;
      const list = Array.isArray(perf) ? perf : perf ? [perf] : [];
      const g = [];
      for (const p of list) {
        if (!p || typeof p !== 'object') continue;
        if (p.genre) {
          if (Array.isArray(p.genre)) {
            for (const x of p.genre) { const s = String(x || '').trim(); if (s) g.push(s); }
          } else {
            const s = String(p.genre || '').trim();
            if (s) g.push(s);
          }
        }
      }
      return [...new Set(g)].join(', ');
    }

    function performerNamesOf(evLike) {
      if (!evLike) return [];
      const perf = evLike.performer;
      const list = Array.isArray(perf) ? perf : perf ? [perf] : [];
      const names = [];
      for (const p of list) {
        if (p == null) continue;
        if (typeof p === 'string') { const s = p.trim(); if (s) names.push(s); continue; }
        if (typeof p === 'object' && p.name) { const s = String(p.name).trim(); if (s) names.push(s); }
      }
      const seen = new Set();
      const out = [];
      for (const n of names) { const k = n.toLowerCase(); if (seen.has(k)) continue; seen.add(k); out.push(n); }
      return out;
    }

    const ogDesc = meta('meta[property="og:description"]') || meta('meta[name="description"]');
    const ogImageRaw = meta('meta[property="og:image"]');
    const twitterImageRaw = meta('meta[name="twitter:image"]') || meta('meta[property="twitter:image"]') || '';
    const ogTitle = meta('meta[property="og:title"]');

    function absolutizeImageUrl(u) {
      const s = String(u || '').trim();
      if (!s || s.startsWith('data:')) return '';
      if (s.startsWith('//')) return `https:${s}`;
      try { return new URL(s, document.baseURI || location.href).href; } catch { return s; }
    }

    function collectLdImageUrls(val, bucket) {
      if (val == null) return;
      if (typeof val === 'string') { const a = absolutizeImageUrl(val); if (a) bucket.push(a); return; }
      if (Array.isArray(val)) { for (const x of val) collectLdImageUrls(x, bucket); return; }
      if (typeof val === 'object') {
        if (typeof val.url === 'string') collectLdImageUrls(val.url, bucket);
        if (typeof val.contentUrl === 'string') collectLdImageUrls(val.contentUrl, bucket);
      }
    }

    let description = '';
    let genre = '';
    let startDate = '';
    let endDate = '';
    const imageCandidateList = [];
    let offersFromEvent = null;
    let eventKeywords = '';
    let musicGenresFromSchema = [];
    let performerNames = [];

    if (best) {
      if (typeof best.description === 'string') description = best.description.trim();
      const g = best.genre;
      genre = Array.isArray(g) ? g.filter(Boolean).join(', ') : typeof g === 'string' ? g.trim() : '';
      const pg = performerGenresOf(best);

      const musicSet = new Set();
      const addFrom = (val) => {
        if (val == null) return;
        if (Array.isArray(val)) { for (const x of val) addFrom(x); return; }
        const s = String(val).trim();
        if (!s) return;
        for (const part of s.split(/[;,]/g)) { const q = String(part || '').trim(); if (q) musicSet.add(q); }
      };
      addFrom(g);
      addFrom(pg);
      musicGenresFromSchema = [...musicSet];
      performerNames = performerNamesOf(best);

      if (pg) {
        const parts = [...new Set([...genre.split(/,\s*/), ...pg.split(/,\s*/)].map((s) => s.trim()).filter(Boolean))];
        genre = parts.join(', ');
      }
      if (typeof best.keywords === 'string' && best.keywords.trim()) {
        eventKeywords = best.keywords.trim().slice(0, 220);
      }
      if (best.startDate) startDate = String(best.startDate);
      if (best.endDate) endDate = String(best.endDate);
      collectLdImageUrls(best.image, imageCandidateList);
      offersFromEvent = best.offers || null;
    }

    if (ogImageRaw) { const u = absolutizeImageUrl(ogImageRaw); if (u) imageCandidateList.push(u); }
    if (twitterImageRaw) { const u = absolutizeImageUrl(twitterImageRaw); if (u) imageCandidateList.push(u); }

    const imageSeen = new Set();
    const imageUrls = [];
    for (const u of imageCandidateList) {
      const key = String(u).toLowerCase();
      if (imageSeen.has(key)) continue;
      imageSeen.add(key);
      imageUrls.push(u);
    }
    const imageUrl = imageUrls[0] || '';

    if (!startDate) {
      const t =
        document.querySelector('time[datetime]') ||
        document.querySelector('[itemprop="startDate"][datetime]') ||
        document.querySelector('meta[itemprop="startDate"]');
      const raw = t?.getAttribute?.('datetime') || t?.getAttribute?.('content') || '';
      if (raw) startDate = String(raw).trim();
    }

    let breadcrumbTrail = '';
    for (const tr of breadcrumbTrails) { if (tr.length > breadcrumbTrail.length) breadcrumbTrail = tr; }

    let microLow = null;
    let microHigh = null;
    let microCur = '';
    for (const el of document.querySelectorAll('[itemprop="price"]')) {
      const raw = el.getAttribute('content') || el.textContent || '';
      const n = parseFloat(String(raw).replace(/[^0-9.]/g, ''));
      if (!Number.isNaN(n) && n > 0) {
        microLow = microLow == null ? n : Math.min(microLow, n);
        microHigh = microHigh == null ? n : Math.max(microHigh, n);
      }
    }
    const curEl = document.querySelector('[itemprop="priceCurrency"]');
    if (curEl) microCur = (curEl.getAttribute('content') || '').trim();

    const bodyText = (document.body?.innerText || '').slice(0, 20_000);

    // ── Tixr.com: sold-out / waitlist detection + price extraction ────────────
    // Each ticket row carries data-product-state (and data-product-display-state).
    // A row has no buyable inventory when it is sold out OR waitlist-only:
    //   - sold out: either state attribute is SOLD_OUT/CLOSED, or a "Sold Out"
    //     badge is shown (Tixr isn't consistent about which signal it sets).
    //   - waitlist: the row carries a "Waitlist" badge / viewWaitlistTag action
    //     (typically alongside a QUEUED state) — you can only join a waitlist.
    // The event is effectively sold out when EVERY row is one of the above (and
    // at least one row exists). If any of those rows is a waitlist row, we flag
    // it so the event is labelled "WAITLIST AVAILABLE" rather than "SOLD OUT".
    const tixrRows = Array.from(document.querySelectorAll('[data-product-state]'));
    const UNAVAILABLE_STATES = new Set(['SOLD_OUT', 'CLOSED']);
    const rowBadgeText = (el) => {
      const badge = el.querySelector('.tag.badge, .card-badge, [action="viewWaitlistTag"]');
      return badge ? (badge.getAttribute('data-text') || badge.textContent || '') : '';
    };
    const rowIsWaitlist = (el) =>
      !!el.querySelector('[action="viewWaitlistTag"]') || /waitlist/i.test(rowBadgeText(el));
    const rowIsSoldOut = (el) => {
      const state = el.getAttribute('data-product-state');
      const displayState = el.getAttribute('data-product-display-state');
      if (UNAVAILABLE_STATES.has(state) || UNAVAILABLE_STATES.has(displayState)) return true;
      return /sold\s*out/i.test(rowBadgeText(el));
    };
    const rowHasNoInventory = (el) => rowIsSoldOut(el) || rowIsWaitlist(el);
    const tixrSoldOut = tixrRows.length > 0 && tixrRows.every(rowHasNoInventory);
    const tixrWaitlist = tixrSoldOut && tixrRows.some(rowIsWaitlist);
    // Extract the face-value price from rows you can still act on (open or
    // waitlist — a waitlist row still shows the price you'd pay). Skip only
    // genuinely sold-out rows. Prefer the base price from .itemization
    // "(£X.XX + fees)" over the all-in .price text so we report face value.
    let tixrPriceLow = null;
    let tixrPriceHigh = null;
    for (const row of tixrRows) {
      if (rowIsSoldOut(row)) continue;
      let price = null;
      const itemization = row.querySelector('.itemization');
      if (itemization) {
        const m = (itemization.innerText || '').match(/£(\d+(?:\.\d+)?)/);
        if (m) price = parseFloat(m[1]);
      }
      if (price == null) {
        const priceEl = row.querySelector('.price');
        if (priceEl) {
          const m = (priceEl.innerText || '').match(/£(\d+(?:\.\d+)?)/);
          if (m) price = parseFloat(m[1]);
        }
      }
      if (price != null && !isNaN(price) && price > 0) {
        tixrPriceLow  = tixrPriceLow  == null ? price : Math.min(tixrPriceLow,  price);
        tixrPriceHigh = tixrPriceHigh == null ? price : Math.max(tixrPriceHigh, price);
      }
    }

    // seetickets.com: sold out when every .v2-price-status says "not available"
    // AND a waiting-list sign-up is present.
    const priceStatuses = Array.from(document.querySelectorAll('.v2-price-status'));
    const hasWaitingList = !!(document.querySelector('.waiting-list-btn') || document.querySelector('#triggerSubscribe'));
    const seeTicketsSoldOut = priceStatuses.length > 0 && hasWaitingList &&
      priceStatuses.every((el) => /tickets\s+not\s+available/i.test(el.innerText || ''));

    const soldOut = tixrSoldOut || seeTicketsSoldOut;

    return {
      description: description || '',
      shortDescription: ogDesc || '',
      genre,
      musicGenresFromSchema,
      imageUrl,
      imageUrls,
      startDate,
      endDate,
      offersFromEvent,
      offersFromGraph: graphOfferNodes.slice(0, 48),
      breadcrumbTrail,
      eventKeywords,
      performerNames,
      microdataPrice:
        microLow != null && !Number.isNaN(microLow)
          ? { low: microLow, high: microHigh != null && !Number.isNaN(microHigh) ? microHigh : microLow, currency: microCur || 'GBP' }
          : null,
      ogTitle,
      bodySnippet: bodyText,
      soldOut,
      waitlist: tixrWaitlist,
      tixrPrice: tixrPriceLow != null ? { low: tixrPriceLow, high: tixrPriceHigh ?? tixrPriceLow } : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Offer / price merging
// ---------------------------------------------------------------------------

function mergeOffersIntoEvent(ev, offersRaw) {
  if (!offersRaw) return ev;
  const { low, high, currency } = normalizeOffers(offersRaw);
  const out = { ...ev };
  if (low != null && !Number.isNaN(low)) {
    out.ticketPriceFrom = out.ticketPriceFrom == null || Number.isNaN(out.ticketPriceFrom)
      ? low : Math.min(out.ticketPriceFrom, low);
  }
  if (high != null && !Number.isNaN(high)) {
    out.ticketPriceTo = out.ticketPriceTo == null || Number.isNaN(out.ticketPriceTo)
      ? high : Math.max(out.ticketPriceTo, high);
  }
  if (currency) out.ticketCurrency = currency;
  return out;
}

function mergeAllOfferBlobsIntoEvent(ev, blobs) {
  const flat = [];
  for (const b of blobs) {
    if (b == null) continue;
    if (Array.isArray(b)) { for (const x of b) { if (x != null && typeof x === 'object') flat.push(x); } }
    else if (typeof b === 'object') flat.push(b);
  }
  if (!flat.length) return ev;
  return mergeOffersIntoEvent(ev, flat);
}

// ---------------------------------------------------------------------------
// Date parsing helpers
// ---------------------------------------------------------------------------

function localNoon(y, m0, d) { return new Date(y, m0, d, 12, 0, 0); }
function startOfLocalDay(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }

function inferYearForMonthDay(scrapedAt, month0, day) {
  const ref = scrapedAt ? new Date(scrapedAt) : new Date();
  const r0 = startOfLocalDay(ref);
  let y = ref.getFullYear();
  let cand = startOfLocalDay(localNoon(y, month0, day));
  if (cand < r0) {
    const daysPast = (r0 - cand) / 86400000;
    if (daysPast <= 31) return y;
    return y + 1;
  }
  return y;
}

function parseMonthToken(tok) {
  if (!tok) return -1;
  const t = String(tok).toLowerCase().replace(/\./g, '');
  const map = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 };
  const k = t.length >= 3 ? t.slice(0, 3) : t;
  if (map[k] != null) return map[k];
  const full = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  for (let i = 0; i < 12; i++) { if (full[i].startsWith(t)) return i; }
  return -1;
}

function formatUkLongDate(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return '';
  try {
    return d.toLocaleDateString('en-GB', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/London',
    });
  } catch { return ''; }
}

function tryParseIsoToDate(iso) {
  if (!iso || typeof iso !== 'string') return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function tryParseShortUkDayMonYear(s) {
  const m = String(s).match(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:day)?\s+(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})\b/i);
  if (!m) return null;
  const mo = parseMonthToken(m[3]);
  if (mo < 0) return null;
  const d = localNoon(Number(m[4]), mo, Number(m[2]));
  return Number.isNaN(d.getTime()) ? null : d;
}

function tryParseUkRangeTwoDaysOneMonthYear(s) {
  const m = String(s).match(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:day)?\s+(\d{1,2})\s*[-–]\s*(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:day)?\s+(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})\b/i);
  if (!m) return null;
  const mo = parseMonthToken(m[5]);
  if (mo < 0) return null;
  const y = Number(m[6]);
  const d1 = localNoon(y, mo, Number(m[2]));
  const d2 = localNoon(y, mo, Number(m[4]));
  if (Number.isNaN(d1.getTime()) || Number.isNaN(d2.getTime())) return null;
  return { start: d1, end: d2 };
}

function tryParseDdMmYyyy(s) {
  const m = String(s).match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (!m) return null;
  const d = localNoon(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  return Number.isNaN(d.getTime()) ? null : d;
}

function tryParseDayOrdinalMonthNoYear(line, scrapedAt) {
  const m = String(line).trim().match(/^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\s*$/i);
  if (!m) return null;
  const mo = parseMonthToken(m[3]);
  if (mo < 0) return null;
  const day = Number(m[2]);
  const y = inferYearForMonthDay(scrapedAt, mo, day);
  const d = localNoon(y, mo, day);
  return Number.isNaN(d.getTime()) ? null : d;
}

function tryParseOrdinalMonthOptionalYear(s, scrapedAt) {
  const m = String(s).match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|January|February|March|April|May|June|July|August|September|October|November|December)[a-z]*(?:\s+(\d{4}))?\b/i);
  if (!m) return null;
  const mo = parseMonthToken(m[2]);
  if (mo < 0) return null;
  const day = Number(m[1]);
  const y = m[3] ? Number(m[3]) : inferYearForMonthDay(scrapedAt, mo, day);
  const d = localNoon(y, mo, day);
  return Number.isNaN(d.getTime()) ? null : d;
}

function tryParseMonthDayAtTime(s, scrapedAt) {
  const m = String(s).match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|January|February|March|April|May|June|July|August|September|October|November|December)[a-z]*\s+(\d{1,2})\b/i);
  if (!m) return null;
  const mo = parseMonthToken(m[1]);
  if (mo < 0) return null;
  const day = Number(m[2]);
  const y = inferYearForMonthDay(scrapedAt, mo, day);
  const d = localNoon(y, mo, day);
  return Number.isNaN(d.getTime()) ? null : d;
}

function tryParseDayMonthRangeYear(s) {
  const m = String(s).match(/(\d{1,2})\s+([A-Za-z]+)\s*[-–]\s*(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/i);
  if (!m) return null;
  const m1 = parseMonthToken(m[2]);
  const m2 = parseMonthToken(m[4]);
  const y = Number(m[5]);
  if (m1 < 0 || m2 < 0) return null;
  const d1 = localNoon(y, m1, Number(m[1]));
  const d2 = localNoon(y, m2, Number(m[3]));
  if (Number.isNaN(d1.getTime()) || Number.isNaN(d2.getTime())) return null;
  return { start: d1, end: d2 };
}

function tryParseSameMonthDayRange(s) {
  const m = String(s).match(/(\d{1,2})\s*[-–]\s*(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/i);
  if (!m) return null;
  const mo = parseMonthToken(m[3]);
  const y = Number(m[4]);
  if (mo < 0) return null;
  const d1 = localNoon(y, mo, Number(m[1]));
  const d2 = localNoon(y, mo, Number(m[2]));
  if (Number.isNaN(d1.getTime()) || Number.isNaN(d2.getTime())) return null;
  return { start: d1, end: d2 };
}

function tryParseWeekdayOrdinalMonthYear(s) {
  const m = String(s).match(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\s+(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\s+(\d{4})\b/i);
  if (!m) return null;
  const mo = parseMonthToken(m[3]);
  if (mo < 0) return null;
  const d = localNoon(Number(m[4]), mo, Number(m[2]));
  return Number.isNaN(d.getTime()) ? null : d;
}

function firstMeaningfulLine(text) {
  if (!text) return '';
  const line = String(text).split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return line || '';
}

function formatRangeLong(a, b) {
  const fa = formatUkLongDate(a);
  const fb = formatUkLongDate(b);
  if (!fa || !fb) return fa || fb;
  if (a.getTime() === b.getTime()) return fa;
  return `${fa} – ${fb}`;
}

function tryParseDateFromListingUrl(url, scrapedAt) {
  if (!url || typeof url !== 'string') return null;
  const u = url.toLowerCase();
  const m1 = u.match(/(\d{1,2})-(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)-(\d{4})\b/);
  if (m1) {
    const mo = parseMonthToken(m1[2]);
    if (mo < 0) return null;
    const d = localNoon(Number(m1[3]), mo, Number(m1[1]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const m2 = u.match(/(\d{1,2})-(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?:-tickets|-[a-z0-9-]*tickets)/);
  if (m2) {
    const mo = parseMonthToken(m2[2]);
    if (mo < 0) return null;
    const day = Number(m2[1]);
    const y = inferYearForMonthDay(scrapedAt, mo, day);
    const d = localNoon(y, mo, day);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function deriveHumanEventDate(ev) {
  const scrapedAt = ev.scrapedAt || '';
  const rawDate = ev.date != null ? String(ev.date).trim() : '';
  const weakListingDate = rawDate && !/\d{4}/.test(rawDate);
  const blobs = [
    ev.eventStartDate,
    ...(weakListingDate ? [] : rawDate ? [rawDate] : []),
    firstMeaningfulLine(ev.details),
    firstMeaningfulLine(ev.description),
    firstMeaningfulLine(ev.shortDescription),
    ...(weakListingDate ? [rawDate] : []),
  ].filter(Boolean);

  const isoStart = tryParseIsoToDate(ev.eventStartDate);
  const isoEnd = tryParseIsoToDate(ev.eventEndDate);
  if (isoStart) {
    if (isoEnd && isoEnd.getTime() !== isoStart.getTime()) {
      const s0 = startOfLocalDay(isoStart);
      const s1 = startOfLocalDay(isoEnd);
      if (s0.getTime() !== s1.getTime()) return formatRangeLong(isoStart, isoEnd);
    }
    return formatUkLongDate(isoStart);
  }

  const urlDate = tryParseDateFromListingUrl(ev.url, scrapedAt);
  if (urlDate) return formatUkLongDate(urlDate);

  for (const raw of blobs) {
    const s = String(raw).trim();
    if (!s) continue;
    const r1 = tryParseUkRangeTwoDaysOneMonthYear(s.replace(/\s+/g, ' '));
    if (r1) return formatRangeLong(r1.start, r1.end);
    const r2 = tryParseDayMonthRangeYear(s);
    if (r2) return formatRangeLong(r2.start, r2.end);
    const r3 = tryParseSameMonthDayRange(s);
    if (r3) return formatRangeLong(r3.start, r3.end);
    const dShort = tryParseShortUkDayMonYear(s);
    if (dShort) return formatUkLongDate(dShort);
    const dSlash = tryParseDdMmYyyy(s);
    if (dSlash) return formatUkLongDate(dSlash);
    const gateDt = tryParseWeekdayOrdinalMonthYear(s);
    if (gateDt) return formatUkLongDate(gateDt);
    const dOrd = tryParseOrdinalMonthOptionalYear(s, scrapedAt);
    if (dOrd) return formatUkLongDate(dOrd);
    const dMonDay = tryParseMonthDayAtTime(s, scrapedAt);
    if (dMonDay) return formatUkLongDate(dMonDay);
    const dLine = tryParseDayOrdinalMonthNoYear(firstMeaningfulLine(s) || s, scrapedAt);
    if (dLine) return formatUkLongDate(dLine);
  }

  for (const raw of blobs) {
    const s = String(raw).trim();
    if (/\d{4}/.test(s) && s.length >= 8) return s;
  }

  const hay = [ev.title, rawDate, ev.details, ev.description, ev.shortDescription].filter(Boolean).join('\n');
  const h = hay.replace(/\s+/g, ' ');
  const rRange = tryParseUkRangeTwoDaysOneMonthYear(h);
  if (rRange) return formatRangeLong(rRange.start, rRange.end);
  const rDm = tryParseDayMonthRangeYear(hay);
  if (rDm) return formatRangeLong(rDm.start, rDm.end);
  const rSame = tryParseSameMonthDayRange(hay);
  if (rSame) return formatRangeLong(rSame.start, rSame.end);
  const dS = tryParseShortUkDayMonYear(h);
  if (dS) return formatUkLongDate(dS);
  const dSlash = tryParseDdMmYyyy(h);
  if (dSlash) return formatUkLongDate(dSlash);

  return '';
}

// ---------------------------------------------------------------------------
// Genre / music genre helpers
// ---------------------------------------------------------------------------

function tidyBreadcrumbTrail(raw) {
  let t = String(raw || '').trim();
  if (!t) return '';
  const noise = /^(home|events|what'?s\s*on|ticket(s)?|shop|store)\s*>\s*/i;
  for (let i = 0; i < 6 && noise.test(t); i++) t = t.replace(noise, '');
  return t.replace(/^>\s*|\s*>$/g, '').trim();
}

const GENERIC_LISTING_CATEGORIES = new Set([
  "what's on", 'whats on', 'events', 'home', 'tickets', 'ticket',
  'box office', 'venue', 'live music', 'music', 'whatson', 'what\u2019s on',
]);

function categoryAsGenreHint(raw) {
  const c = String(raw || '').trim();
  if (!c) return '';
  const low = c.toLowerCase().replace(/\s+/g, ' ');
  if (GENERIC_LISTING_CATEGORIES.has(low)) return '';
  return c;
}

function subcategoryLineAsGenreHint(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 72 || />/.test(s)) return '';
  return s.split(';')[0].trim();
}

function splitGenreStringToMusicGenres(genreString) {
  if (!genreString || typeof genreString !== 'string') return [];
  const parts = genreString.split(/[,;]/g).map((s) => String(s || '').trim()).filter(Boolean);
  return parts.slice(0, 12);
}

function unionMusicGenres(existing, incoming) {
  const out = [];
  const seen = new Set();
  const add = (s) => {
    if (s == null) return;
    const str = String(s).trim();
    if (!str) return;
    const k = str.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push(str);
  };
  for (const s of existing || []) add(s);
  for (const s of incoming || []) add(s);
  return out;
}

// ---------------------------------------------------------------------------
// MusicBrainz genre lookup
// ---------------------------------------------------------------------------

function normalizeArtistNameForMb(name) {
  if (!name) return '';
  return String(name).replace(/\s+/g, ' ').trim();
}

function extractMusicBrainzGenreNames(mbArtistJson) {
  if (!mbArtistJson || typeof mbArtistJson !== 'object') return [];
  const list = Array.isArray(mbArtistJson.genres)
    ? mbArtistJson.genres
    : Array.isArray(mbArtistJson.tags) ? mbArtistJson.tags : [];
  const out = [];
  const seen = new Set();
  for (const g of list) {
    if (g == null) continue;
    const name = typeof g === 'string' ? g : g.name || g.genre || g.tag || '';
    const s = String(name || '').trim();
    if (!s) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

// Genre tags on MusicBrainz that indicate a Welsh-language artist
const MB_WELSH_LANGUAGE_TAGS = new Set([
  'canu pop cymraeg',
  'welsh language',
  'cerdd dant',
  'caneuon gwerin cymraeg',
  'welsh folk',
  'cymraeg',
  'welsh hip hop',
  'welsh language music',
  'welsh language rock',
  'welsh psychedelia',
]);

/**
 * Fetch genres AND Welsh-language signal for a single artist from MusicBrainz.
 * Returns { genres: string[], isWelshLanguage: boolean }.
 * Results are cached by lowercased artist name.
 */
async function fetchMusicBrainzArtistData(artistName, cacheByKey, mbUserAgent) {
  const raw = normalizeArtistNameForMb(artistName);
  if (!raw) return { genres: [], isWelshLanguage: false };
  const key = raw.toLowerCase();
  if (cacheByKey.has(key)) return cacheByKey.get(key);
  const p = (async () => {
    try {
      const q = `artist:${raw}`;
      const searchUrl = `https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(q)}&fmt=json&limit=1`;
      const searchRes = await axios.get(searchUrl, { headers: { 'User-Agent': mbUserAgent }, timeout: 15_000 });
      const mbid = searchRes?.data?.artists?.[0]?.id;
      if (!mbid) return { genres: [], isWelshLanguage: false };
      const artistUrl = `https://musicbrainz.org/ws/2/artist/${mbid}?inc=genres+tags+area&fmt=json`;
      const artistRes = await axios.get(artistUrl, { headers: { 'User-Agent': mbUserAgent }, timeout: 15_000 });
      const data = artistRes?.data;
      const genres = extractMusicBrainzGenreNames(data);

      // Welsh-language signal: any MB tag/genre name overlapping with known Welsh tags
      const allTagNames = [
        ...( Array.isArray(data?.genres) ? data.genres : [] ),
        ...( Array.isArray(data?.tags)   ? data.tags   : [] ),
      ].map((t) => String(t?.name || t?.tag || t || '').toLowerCase().trim()).filter(Boolean);

      const isWelshLanguage = allTagNames.some((t) => MB_WELSH_LANGUAGE_TAGS.has(t));

      return { genres, isWelshLanguage };
    } catch { return { genres: [], isWelshLanguage: false }; }
  })();
  cacheByKey.set(key, p);
  return p;
}

// Kept for callers that only need genres (backwards-compatible shim)
async function fetchMusicBrainzGenresForArtistName(artistName, cacheByKey, mbUserAgent) {
  const { genres } = await fetchMusicBrainzArtistData(artistName, cacheByKey, mbUserAgent);
  return genres;
}

// ---------------------------------------------------------------------------
// Image URL helpers
// ---------------------------------------------------------------------------

const IMAGE_TRACKING_PARAMS = new Set([
  'utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id',
  'fbclid','gclid','mc_cid','mc_eid','msclkid','_ga','ref',
]);

function normalizeHotlinkImageUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s || s.startsWith('data:')) return '';
  if (s.startsWith('//')) s = `https:${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    for (const k of [...u.searchParams.keys()]) {
      const lk = k.toLowerCase();
      if (IMAGE_TRACKING_PARAMS.has(lk) || lk.startsWith('utm_')) u.searchParams.delete(k);
    }
    u.hash = '';
    return u.toString();
  } catch { return s; }
}

function dedupeHotlinkImageUrls(urls) {
  const out = [];
  const seen = new Set();
  for (const raw of urls || []) {
    const n = normalizeHotlinkImageUrl(raw);
    if (!n) continue;
    const k = n.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(n);
  }
  return out;
}

function mergeHotlinkImagesIntoEvent(ev, en) {
  const listingPool = [];
  if (ev.imageUrl) listingPool.push(ev.imageUrl);
  if (Array.isArray(ev.imageUrls)) listingPool.push(...ev.imageUrls);
  const detailPool = [];
  if (en?.imageUrl) detailPool.push(en.imageUrl);
  if (Array.isArray(en?.imageUrls)) detailPool.push(...en.imageUrls);
  const listing = dedupeHotlinkImageUrls(listingPool);
  const detail = dedupeHotlinkImageUrls(detailPool);
  const out = { ...ev };
  if (detail.length) {
    out.imageUrl = detail[0];
    out.imageUrls = dedupeHotlinkImageUrls([...detail, ...listing]).slice(0, 16);
    return out;
  }
  if (listing.length) {
    if (!String(out.imageUrl || '').trim()) out.imageUrl = listing[0];
    out.imageUrls = listing.slice(0, 16);
    return out;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Enrichment merging
// ---------------------------------------------------------------------------

function mergeEnrichmentIntoEvent(ev, en) {
  if (!en) return ev;
  let out = { ...ev };

  const desc = (en.description || '').trim();
  const shortD = (en.shortDescription || '').trim();
  if (desc && desc.length > (out.description || '').length) out.description = desc;
  if (shortD) {
    out.shortDescription = shortD;
    if (!out.description) out.description = shortD;
  }
  if (en.genre && !out.genre) out.genre = en.genre;

  // Schema-derived music genres
  const schemaMusicGenres = Array.isArray(en.musicGenresFromSchema) ? en.musicGenresFromSchema : [];
  if (schemaMusicGenres.length) {
    const existing = Array.isArray(out.musicGenres) ? out.musicGenres : [];
    const merged = unionMusicGenres(existing, schemaMusicGenres);
    if (merged.length) out.musicGenres = merged;
  }


  out = mergeHotlinkImagesIntoEvent(out, en);

  if (en.startDate) out.eventStartDate = en.startDate;
  if (en.endDate) out.eventEndDate = en.endDate;

  out = mergeAllOfferBlobsIntoEvent(out, [en.offersFromEvent, en.offersFromGraph]);

  if (en.microdataPrice && en.microdataPrice.low != null && !Number.isNaN(en.microdataPrice.low)) {
    const low = en.microdataPrice.low;
    const high = en.microdataPrice.high;
    if (out.ticketPriceFrom == null || Number.isNaN(out.ticketPriceFrom)) {
      out.ticketPriceFrom = low;
      if (high != null && !Number.isNaN(high) && high !== low) out.ticketPriceTo = high;
      out.ticketCurrency = en.microdataPrice.currency || out.ticketCurrency || 'GBP';
    }
  }

  if (en.soldOut && !out.availability) {
    // A waitlist-only event has no buyable inventory (100% gone) but still lets
    // people join a waitlist, so surface that distinction rather than a flat
    // "SOLD OUT".
    out.availability         = en.waitlist ? 'WAITLIST AVAILABLE' : 'SOLD OUT';
    out.availabilityRange    = '100%';
    out.availabilityEstimate = 100;
  }

  const trail = tidyBreadcrumbTrail(en.breadcrumbTrail);
  if (trail && !out.subcategory) out.subcategory = trail;
  if (en.eventKeywords && !out.eventKeywords) out.eventKeywords = String(en.eventKeywords).trim();

  if (out.ticketPriceFrom == null && en.bodySnippet) {
    const vis = scrapePriceFromVisibleText(en.bodySnippet);
    if (vis.low != null) {
      out.ticketPriceFrom = vis.low;
      if (vis.high != null) out.ticketPriceTo = vis.high;
      out.ticketCurrency = vis.currency || 'GBP';
      out.ticketPriceLabel = vis.label;
    }
  }

  // tixr.com face-value price (last resort — used when no structured price found)
  if (out.ticketPriceFrom == null && en.tixrPrice) {
    out.ticketPriceFrom = en.tixrPrice.low;
    if (en.tixrPrice.high !== en.tixrPrice.low) out.ticketPriceTo = en.tixrPrice.high;
    out.ticketCurrency = out.ticketCurrency || 'GBP';
  }

  return out;
}

function tryAttachPriceFromListingText(ev) {
  if (ev.ticketPriceFrom != null && !Number.isNaN(ev.ticketPriceFrom)) return ev;
  const blob = [ev.details, ev.description, ev.shortDescription, ev.title].filter(Boolean).join('\n');
  const vis = scrapePriceFromVisibleText(blob);
  if (vis.low == null) return ev;
  return {
    ...ev,
    ticketPriceFrom: vis.low,
    ...(vis.high != null ? { ticketPriceTo: vis.high } : {}),
    ticketCurrency: vis.currency || ev.ticketCurrency || 'GBP',
    ticketPriceLabel: vis.label || ev.ticketPriceLabel,
  };
}

// ---------------------------------------------------------------------------
// Tag helpers
// ---------------------------------------------------------------------------

function addTag(ev, tag) {
  const existing = Array.isArray(ev.tags) ? ev.tags : [];
  if (existing.includes(tag)) return ev;
  return { ...ev, tags: [...existing, tag] };
}

// ---------------------------------------------------------------------------
// Event finalisation
// ---------------------------------------------------------------------------

function finalizeEvent(ev) {
  // --- Build musicGenres array ---
  let musicGenres = Array.isArray(ev.musicGenres) ? [...ev.musicGenres] : [];

  // Supplement from genre string if musicGenres is empty
  if (!musicGenres.length && ev.genre) {
    musicGenres = splitGenreStringToMusicGenres(ev.genre);
  }

  // Supplement from title signals if still empty
  if (!musicGenres.length) {
    const titleSignals = extractGenreSignalsFromText(ev.title);
    if (titleSignals.length) musicGenres = titleSignals;
  }


  // --- Build genre string (human-readable) ---
  const musicGenreHint = musicGenres.length ? musicGenres.join(', ') : '';
  const genre = (
    ev.genre ||
    musicGenreHint ||
    categoryAsGenreHint(ev.category) ||
    ''
  ).trim();

  // --- Primary category (uses the improved function) ---
  const primaryCategory = inferPrimaryCategory({ ...ev, genre, musicGenres });

  // For non-music events, clear musicGenres to avoid noise
  // (e.g. a comedy show description mentioning "rock music" as context)
  const cleanedMusicGenres = primaryCategory === 'Music' ? musicGenres : [];

  const description =
    (ev.description || '').trim() ||
    (ev.shortDescription || '').trim() ||
    (ev.details || '').trim() ||
    '';

  let next = {
    ...ev,
    primaryCategory,
    ...(genre ? { genre } : {}),
    ...(description ? { description } : {}),
    ...(cleanedMusicGenres.length ? { musicGenres: cleanedMusicGenres } : {}),
  };

  // Remove musicGenres key entirely for non-music events to keep JSON clean
  if (primaryCategory !== 'Music') delete next.musicGenres;

  const date = deriveHumanEventDate(next);
  if (date) next.date = date;

  next = tryAttachPriceFromListingText(next);

  if (next.ticketPriceFrom != null && !next.ticketPriceLabel) {
    const cur = next.ticketCurrency || 'GBP';
    const sym = cur === 'GBP' ? '£' : `${cur} `;
    next.ticketPriceLabel =
      next.ticketPriceTo != null && next.ticketPriceTo !== next.ticketPriceFrom
        ? `${sym}${next.ticketPriceFrom}–${sym}${next.ticketPriceTo}`
        : `${sym}${next.ticketPriceFrom}`;
  }

  next = mergeHotlinkImagesIntoEvent(next, null);

  return next;
}

// ---------------------------------------------------------------------------
// Enrichment pipeline
// ---------------------------------------------------------------------------

async function enrichAllEvents(context, allEvents) {
  if (SKIP_ENRICH) {
    console.log('\nSkipping detail enrichment (SCRAPE_NO_ENRICH=1).');
    return allEvents.map(finalizeEvent);
  }

  const gateListing = 'https://www.thegate.org.uk/whats-on';
  const uniqueUrls = [
    ...new Set(
      allEvents
        .map((e) => e.url)
        .filter((u) => u && /^https?:\/\//i.test(u) && u.split('?')[0] !== gateListing)
        // Stage & Stem's own pages (listing / generic book-a-table) have nothing
        // event-specific to enrich; its per-event DesignMyNight links still do.
        .filter((u) => !/stageandstem\.com/i.test(u))
    ),
  ];

  console.log(`\nEnriching ${uniqueUrls.length} unique ticket URLs (concurrency ${ENRICH_CONCURRENCY})...`);
  const cache = new Map();
  const queue = [...uniqueUrls];
  let done = 0;

  async function worker() {
    const page = await context.newPage();
    try {
      while (queue.length) {
        const url = queue.shift();
        try {
          const raw = await fetchPageEnrichment(page, url);
          cache.set(url, raw);
        } catch { cache.set(url, null); }
        done++;
        if (done % 40 === 0 || done === uniqueUrls.length) {
          console.log(`  enriched ${done}/${uniqueUrls.length}`);
        }
      }
    } finally { await page.close(); }
  }

  await Promise.all(Array.from({ length: ENRICH_CONCURRENCY }, () => worker()));

  const WANT_MUSICBRAINZ = process.env.SCRAPE_MUSICBRAINZ === '1';
  const mbUserAgent = process.env.SCRAPE_MUSICBRAINZ_USER_AGENT || 'cardiff-gigs/1.0 (music genre enrichment)';
  const mbCacheByKey = new Map();
  const MUSICBRAINZ_CONCURRENCY = 3;

  const merged = new Array(allEvents.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: MUSICBRAINZ_CONCURRENCY }, async () => {
      while (i < allEvents.length) {
        const idx = i++;
        const ev = allEvents[idx];
        const en = ev.url ? cache.get(ev.url) : null;
        let out = mergeEnrichmentIntoEvent(ev, en);

        const performerNames = en && Array.isArray(en.performerNames) ? en.performerNames : [];

        // Welsh-acts file check (no MB needed — runs always)
        const welshByList = performerNames.some((n) => WELSH_ACTS.has(n.toLowerCase().trim()));
        if (welshByList) out = addTag(out, 'Welsh Language');

        if (WANT_MUSICBRAINZ && performerNames.length) {
          const needsGenres = !Array.isArray(out.musicGenres) || out.musicGenres.length === 0;
          let mergedGenres = Array.isArray(out.musicGenres) ? out.musicGenres : [];
          const names = performerNames.slice(0, 3);
          for (const n of names) {
            const { genres, isWelshLanguage } = await fetchMusicBrainzArtistData(n, mbCacheByKey, mbUserAgent);
            if (isWelshLanguage) out = addTag(out, 'Welsh Language');
            if (needsGenres) {
              mergedGenres = unionMusicGenres(mergedGenres, genres);
              if (mergedGenres.length >= 8) break;
            }
          }
          if (mergedGenres.length) out.musicGenres = mergedGenres;
        }

        merged[idx] = finalizeEvent(out);
      }
    })
  );

  return merged;
}

// ---------------------------------------------------------------------------
// Venue scrapers
// ---------------------------------------------------------------------------

async function scrapeGlobe(context) {
  console.log('Scraping The Globe...');
  const page = await context.newPage();
  await gotoAndSettle(page, 'https://www.globecardiff.co.uk/listings/', 'article.elementor-post');
  const events = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('article.elementor-post')).map((item) => {
      let imageUrl = '';
      const img = item.querySelector('.elementor-post__thumbnail img, .elementor-post__card img, figure img, img[src], img[data-src], img[data-lazy-src]');
      if (img) {
        const raw = img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || '';
        if (raw && !raw.startsWith('data:')) {
          try { imageUrl = new URL(raw, location.href).href; } catch { imageUrl = raw.trim(); }
        }
      }
      return {
        title: item.querySelector('h3.elementor-post__title a')?.innerText.trim() || '',
        details: item.querySelector('.elementor-post__excerpt p')?.innerText.trim() || '',
        url: item.querySelector('h3.elementor-post__title a')?.href || '',
        venue: 'The Globe Cardiff',
        scrapedAt: new Date().toISOString(),
        ...(imageUrl ? { imageUrl } : {}),
      };
    }).filter((e) => e.title);
  });
  await page.close();
  console.log(`  Globe: ${events.length} events`);
  return events;
}
// WMC moved to a new site (Basker CMS + Tessitura) around 2026-11-19. The old
// Angular listing at /en/whats-on/events now redirects to a "featured" page,
// and the full "Everything" listing is drawn client-side from this JSON feed,
// with one row per performance.
const WMC_ORIGIN = 'https://www.wmc.org.uk';
const WMC_INSTANCES_API = `${WMC_ORIGIN}/api/event-instances.json?locale=en`;

/** "Thu 5 Nov 2026" style parts in Europe/London. */
function wmcLondonDateParts(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const fmt = (opts) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', ...opts }).format(d);
  return {
    weekday: fmt({ weekday: 'long' }),
    day:     fmt({ day: 'numeric' }),
    month:   fmt({ month: 'long' }),
    year:    fmt({ year: 'numeric' }),
    time:    fmt({ hour: 'numeric', minute: '2-digit', hour12: true }).replace(/\s+/g, '').toLowerCase(),
    ymdhm:   new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).format(d) + ':00',
  };
}

/**
 * Availability label for one performance, using the same rule as the WMC
 * site's own bundle: remaining seats as a share of the venue's capacity
 * (<10% limited, <40% moderate, otherwise good), and 0 seats = sold out.
 * Returns null when there's no usable signal (not on sale / no capacity).
 */
function wmcInstanceAvailabilityLabel(inst) {
  const raw = inst?.tessitura?.availability;
  if (raw == null || raw === '') return null;
  const seats = parseInt(raw, 10);
  if (Number.isNaN(seats)) return null;
  if (inst.bookingStatus === 'comingSoon') return null;
  if (seats <= 0) return 'sold out';
  const capacity = parseInt(inst?.event?.venue?.attributes?.custom?.capacity || 0, 10);
  if (!capacity) return null;
  const pct = (seats / capacity) * 100;
  if (pct < 10) return 'limited availability';
  if (pct < 40) return 'moderate availability';
  return 'good availability';
}

async function wmcFetchEventPage(context, url) {
  const res = await context.request.get(url, { timeout: 30_000 });
  if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
  const $ = cheerio.load(await res.text());
  const paragraphs = [];
  $('.content-blocks .rich-text__body').find('h2, h3, p, li').each((_, el) => {
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    if (t) paragraphs.push(t);
  });
  return {
    description: paragraphs.join('\n\n'),
    headerVenue: $('.event-header__venue').first().text().replace(/\s+/g, ' ').trim(),
  };
}

async function scrapeWMC(context) {
  console.log('Scraping WMC...');

  let docs = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await context.request.get(WMC_INSTANCES_API, { timeout: 60_000 });
      if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
      const body = await res.json();
      docs = Array.isArray(body?.docs) ? body.docs : [];
      if (body?.hasNextPage) {
        console.warn(`  WMC: feed reports more pages (totalDocs=${body.totalDocs}, limit=${body.limit}); only page 1 read`);
      }
      if (docs.length) break;
      throw new Error('empty feed');
    } catch (err) {
      console.log(`  WMC: feed attempt ${attempt} failed: ${err.message}`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 3_000));
    }
  }

  // Group performances by parent event, dropping past performances and
  // events WMC hides from its own What's On listing.
  const nowMs = Date.now();
  const byEvent = new Map();
  for (const inst of docs) {
    const ev = inst?.event;
    if (!ev?.id || !ev.url || inst._status !== 'published') continue;
    if (ev.attributes?.custom?.hide_in_whats_on === true) continue;
    const startMs = Date.parse(inst.startDate);
    if (!Number.isNaN(startMs) && startMs < nowMs - 3 * 3600_000) continue;
    if (!byEvent.has(ev.id)) byEvent.set(ev.id, { ev, instances: [] });
    byEvent.get(ev.id).instances.push(inst);
  }

  const scrapedAt = new Date().toISOString();
  const events = [];
  for (const { ev, instances } of byEvent.values()) {
    instances.sort((a, b) => Date.parse(a.startDate) - Date.parse(b.startDate));
    // Run dates come from the event itself (covers performances already past),
    // falling back to the instances we kept.
    const startIso = ev.startDate || instances[0]?.startDate;
    const endIso   = ev.endDate   || instances[instances.length - 1]?.startDate;
    const s = startIso && wmcLondonDateParts(startIso);
    const e = endIso && wmcLondonDateParts(endIso);
    let date = '';
    if (s) {
      date = `${s.weekday} ${s.day} ${s.month} ${s.year}`;
      if (e && `${e.day} ${e.month} ${e.year}` !== `${s.day} ${s.month} ${s.year}`) {
        date += ` – ${e.weekday} ${e.day} ${e.month} ${e.year}`;
      }
    }

    const imageSrc = ev.image?.url || ev.image?.src || '';
    const venueTitle = ev.venue?.title || '';
    const out = {
      title:     String(ev.title || instances[0]?.displayTitle || '').trim(),
      date,
      url:       new URL(ev.url, WMC_ORIGIN).href,
      venue:     'Wales Millennium Centre',
      scrapedAt,
      ...(imageSrc ? { imageUrl: `${imageSrc}?w=600&h=400` } : {}),
      ...(s ? { eventStartDate: s.ymdhm } : {}),
      ...(e ? { eventEndDate: e.ymdhm } : {}),
    };
    if (!out.title) continue;
    const subVenue = wmcParseSubVenue(venueTitle);
    if (subVenue) out.subVenue = subVenue;
    out._instances = instances;
    events.push(out);
  }

  console.log(`  WMC: ${events.length} events (${docs.length} performances in feed), fetching descriptions...`);

  // ── Descriptions: event pages are server-rendered, no browser needed ──────
  const DESC_CONCURRENCY = 4;
  for (let i = 0; i < events.length; i += DESC_CONCURRENCY) {
    await Promise.all(events.slice(i, i + DESC_CONCURRENCY).map(async (event) => {
      try {
        const pageData = await wmcFetchEventPage(context, event.url);
        event.description = pageData.description;
        if (!event.subVenue) {
          const subVenue = wmcParseSubVenue(pageData.headerVenue);
          if (subVenue) event.subVenue = subVenue;
        }
      } catch (err) {
        console.warn(`  WMC: could not scrape description for ${event.url}: ${err.message}`);
        event.description = '';
      }
    }));
  }

  // ── Availability straight from the feed's per-performance seat counts ─────
  for (const event of events) {
    const instances = event._instances;
    delete event._instances;
    const entries = instances
      .map((inst) => {
        const label = wmcInstanceAvailabilityLabel(inst);
        if (!label) return null;
        const p = wmcLondonDateParts(inst.startDate);
        const date = p ? `${p.weekday.slice(0, 3)} ${p.day} ${p.month.slice(0, 3)} ${p.year}, ${p.time}` : null;
        return { date, label };
      })
      .filter(Boolean);
    const computed = wmcComputeAvailability(entries);
    if (computed) {
      event.availability         = computed.availability;
      event.availabilityRange    = computed.availabilityRange;
      event.availabilityEstimate = computed.availabilityEstimate;
      if (computed.seatingAggregate) event.seatingAggregate = computed.seatingAggregate;
      if (computed.performances && computed.performances.length > 1) {
        event.performances = computed.performances;
      }
    } else if (instances.length && instances.every((inst) => inst.bookingStatus === 'comingSoon')) {
      event.availability         = 'COMING SOON';
      event.availabilityRange    = null;
      event.availabilityEstimate = null;
    } else {
      event.availability         = 'UNKNOWN';
      event.availabilityRange    = null;
      event.availabilityEstimate = null;
    }
    Object.assign(event, wmcComputePopularity(event));
  }

  const withAvailability = events.filter((e) => e.availabilityEstimate != null).length;
  const withSubVenue     = events.filter((e) => e.subVenue).length;
  const withDescription  = events.filter((e) => e.description).length;
  console.log(`  WMC: done. ${withAvailability}/${events.length} with availability, ${withSubVenue}/${events.length} with sub-venue, ${withDescription}/${events.length} with description.`);
  return events;
}

// ─── New Theatre availability + popularity helpers ────────────────────────────

/**
 * NT weekday demand weights.
 * Trafalgar Tickets shows have more Saturday matinees than WMC, so Saturday
 * is bumped slightly vs the WMC table.
 */
const NT_WEEKDAY_WEIGHTS = {
  0: 0.70, // Sunday
  1: 1.00, // Monday
  2: 1.00, // Tuesday
  3: 0.95, // Wednesday
  4: 0.90, // Thursday
  5: 0.75, // Friday
  6: 0.70, // Saturday (higher than WMC — more matinees fill naturally)
};

// Fixed estimate for events where seating is intentionally skipped
// (all-green status, no "selling fast" flag).
const NT_GOOD_ONLY_ESTIMATE = 40;

// Max individual booking pages to visit per event when seating IS scraped.
// Singin'-in-the-Rain data shows variance across a 15-perf run is ≤14 pts,
// so 8 samples captures the spread without visiting every page.
const NT_MAX_SEATING_PAGES = 8;

// Concurrency for detail + seating pages within scrapeNewTheatre.
const NT_DETAIL_CONCURRENCY = 5;

function ntOccupancyToLabel(pct) {
  if (pct == null) return null;
  if (pct >= 100)  return 'sold out';
  if (pct >= 85)   return 'limited';
  return 'good';
}

/**
 * Derive availability fields from seating scrape results.
 * Mirrors the deriveAvailabilityFields logic from debug.js.
 */
function ntDeriveAvailabilityFields(performances, sellingFast, seatingResults, skippedSeating) {
  const occMap = new Map();
  for (const s of seatingResults) {
    if (s.seating?.occupancyPct != null) occMap.set(s.bookingUrl, s.seating.occupancyPct);
  }

  const enriched = performances.map(p => {
    const occ          = occMap.get(p.bookingUrl) ?? null;
    const derivedLabel = ntOccupancyToLabel(occ);
    return {
      ...p,
      occupancyPct:       occ,
      statusLabel:        p.statusLabel || derivedLabel || '',
      derivedStatusLabel: derivedLabel,
    };
  });

  const occs      = enriched.map(p => p.occupancyPct).filter(v => v != null);
  const allLabels = enriched.map(p => p.statusLabel).filter(Boolean);
  const allSoldOut = allLabels.length > 0 && allLabels.every(l => l === 'sold out');
  const hasLimited = allLabels.some(l => l === 'limited') ||
                     (occs.length > 0 && Math.max(...occs) >= 85);

  let availabilityEstimate, availabilityRange, availability;

  if (occs.length > 0) {
    availabilityEstimate = Math.round(occs.reduce((a, b) => a + b, 0) / occs.length);
    const lo = Math.floor(availabilityEstimate / 10) * 10;
    const hi = Math.min(100, lo + 10);
    availabilityRange    = `${lo}-${hi}%`;
    const worstLabel     = ntOccupancyToLabel(Math.max(...occs));
    const suffix         = sellingFast ? ' - SELLING FAST' : '';
    availability         = (allSoldOut ? 'SOLD OUT' : (worstLabel || 'GOOD').toUpperCase()) + suffix;

  } else if (skippedSeating) {
    availabilityEstimate = NT_GOOD_ONLY_ESTIMATE;
    availabilityRange    = '20-50%';
    availability         = 'GOOD';

  } else if (allSoldOut) {
    availability = 'SOLD OUT'; availabilityEstimate = 100; availabilityRange = '100%';
  } else if (hasLimited) {
    availabilityEstimate = sellingFast ? 87 : 78;
    availabilityRange    = '75-90%';
    availability         = sellingFast ? 'LIMITED - SELLING FAST' : 'LIMITED';
  } else {
    availabilityEstimate = 50;
    availabilityRange    = '40-60%';
    availability         = 'GOOD - SELLING FAST';
  }

  const seatingAggregate = occs.length > 0 ? {
    avgOccupancyPct:      availabilityEstimate,
    maxOccupancyPct:      Math.max(...occs),
    minOccupancyPct:      Math.min(...occs),
    totalAvailable:       seatingResults.reduce((a, s) => a + (s.seating?.available || 0), 0),
    totalOccupied:        seatingResults.reduce((a, s) => a + (s.seating?.occupied  || 0), 0),
    performancesWithData: occs.length,
  } : null;

  return { availability, availabilityRange, availabilityEstimate, sellingFast, seatingAggregate, performances: enriched };
}

/**
 * Compute popularity score (0–100) for a New Theatre event.
 * Uses the same algorithm as wmcComputePopularity but with NT weekday weights
 * and ISO startDate from JSON-LD rather than raw listing date strings.
 *
 * For multi-performance events, pass the highest availabilityEstimate (worst
 * supply pressure) so the score reflects peak demand, not the average.
 */
function ntComputePopularity(ev) {
  const estimate = ev.availabilityEstimate;
  if (estimate == null || Number.isNaN(Number(estimate))) {
    return { popularityScore: null, popularityLabel: null };
  }

  const scrapedAt = ev.scrapedAt || new Date().toISOString();
  const refDate   = new Date(scrapedAt);

  // Prefer ISO startDate from JSON-LD; fall back to raw listing date helpers
  let eventDate = null;
  const isoStart = ev.eventStartDate || ev.jsonLdStartDate;
  if (isoStart) {
    const d = new Date(isoStart);
    if (!Number.isNaN(d.getTime())) eventDate = d;
  }
  if (!eventDate) {
    const rawDate = String(ev.date || '').trim();
    if (rawDate) {
      const range =
        tryParseUkRangeTwoDaysOneMonthYear(rawDate) ||
        tryParseSameMonthDayRange(rawDate)           ||
        tryParseDayMonthRangeYear(rawDate);
      eventDate = range ? range.start : (
        tryParseShortUkDayMonYear(rawDate)                   ||
        tryParseDdMmYyyy(rawDate)                             ||
        tryParseWeekdayOrdinalMonthYear(rawDate)              ||
        tryParseOrdinalMonthOptionalYear(rawDate, scrapedAt)  ||
        tryParseMonthDayAtTime(rawDate, scrapedAt)            ||
        tryParseDayOrdinalMonthNoYear(rawDate, scrapedAt)
      );
    }
  }
  if (!eventDate && ev.url) eventDate = tryParseDateFromListingUrl(ev.url, scrapedAt);
  if (!eventDate || Number.isNaN(eventDate.getTime())) {
    return { popularityScore: null, popularityLabel: null };
  }

  const msPerDay       = 86_400_000;
  const daysUntil      = Math.max(0, (eventDate.getTime() - refDate.getTime()) / msPerDay);
  const leadNorm       = Math.min(daysUntil, 365) / 365;
  const leadMultiplier = 0.7 + 0.3 * leadNorm;

  const dayOfWeek     = eventDate.getDay();
  const weekdayWeight = NT_WEEKDAY_WEIGHTS[dayOfWeek] ?? 0.85;

  const hasLimitedOrWorse  = /limited|sold.?out/i.test(ev.availability || '');
  const isAtLeastMonthAway = daysUntil >= 30;
  const flooredEstimate    = (hasLimitedOrWorse && isAtLeastMonthAway)
    ? Math.max(Number(estimate), 60)
    : Number(estimate);
  const demandScore = flooredEstimate / 100;

  const raw = demandScore * leadMultiplier * weekdayWeight * 100;
  let popularityScore = Math.min(100, Math.max(0, Math.round(raw)));
  if (/sold.?out/i.test(ev.availability || '')) popularityScore = Math.max(popularityScore, 80);

  let popularityLabel;
  if      (popularityScore >= 75) popularityLabel = 'Very high demand';
  else if (popularityScore >= 50) popularityLabel = 'High demand';
  else if (popularityScore >= 30) popularityLabel = 'Moderate demand';
  else if (popularityScore >= 15) popularityLabel = 'Low demand';
  else                            popularityLabel = 'Very low demand';

  return { popularityScore, popularityLabel };
}

/**
 * Scrape a single Trafalgar booking/seating page and return seat counts.
 * Returns isCalendarFlow=true when the page uses a date-picker flow with no
 * seat map (which means we cannot get occupancy from it).
 */
async function ntScrapeSeatingPage(context, bookingUrl) {
  const page = await context.newPage();
  try {
    await page.goto(bookingUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });

    // Wait for real seat elements before concluding it's a calendar-flow page
    let seatsFound = false;
    try {
      await page.waitForSelector('.seat.clk, .seat.occ', { timeout: 20_000 });
      seatsFound = true;
    } catch (_) {}

    await new Promise(r => setTimeout(r, 1_500));

    const counts = await page.evaluate((seatsFound) => {
      const hasCalendar    = !!document.getElementById('calendar-hallview');
      const isCalendarFlow = !seatsFound && hasCalendar;
      const all = [...document.querySelectorAll('[class]')].filter(el =>
        (el.getAttribute('class') || '').includes('seat')
      );
      let available = 0, occupied = 0, other = 0;
      for (const el of all) {
        const cls = el.getAttribute('class') || '';
        if      (cls.includes('clk')) available++;
        else if (cls.includes('occ')) occupied++;
        else                          other++;
      }
      const total = available + occupied;
      return {
        isCalendarFlow,
        available, occupied, total, other,
        occupancyPct: total > 0 ? Math.round((occupied / total) * 100) : null,
        pageTitle: document.title || '',
      };
    }, seatsFound);

    await page.close();
    return { bookingUrl, ...counts, error: null };
  } catch (err) {
    try { await page.close(); } catch (_) {}
    return { bookingUrl, isCalendarFlow: false, available: 0, occupied: 0, total: 0, occupancyPct: null, error: err.message };
  }
}

/**
 * Scrape the Trafalgar event detail page for a single event URL.
 * Returns { sellingFast, jsonLd, performances }.
 */
async function ntScrapeEventDetail(context, eventUrl) {
  const page = await context.newPage();
  try {
    await page.goto(eventUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await new Promise(r => setTimeout(r, 2_000));

    // Scroll to reveal all performance rows
    await page.evaluate(async () => {
      for (let i = 0; i < 10; i++) {
        window.scrollBy(0, 500);
        await new Promise(r => setTimeout(r, 150));
      }
    });
    await new Promise(r => setTimeout(r, 600));

    const result = await page.evaluate(() => {
      const sellingFast = /selling\s+fast/i.test(document.body.innerText || '');

      let jsonLd = null;
      try {
        const el = document.getElementById('structured-data-event');
        if (el) jsonLd = JSON.parse(el.textContent);
      } catch (_) {}

      // ── React payload sold-out detection ────────────────────────────────────
      // Trafalgar's JSON-LD keeps availability as InStock even when sold out.
      // The authoritative sold-out state is in the __next_f streaming payload
      // (Tixly data): "SoldOut":true / "SaleStatusText":"SoldOut" /
      // "hasAllDatesSoldOut":true. We scan inline scripts for these signals.
      let payloadSoldOut = false;
      try {
        for (const s of document.querySelectorAll('script:not([src])')) {
          const t = s.textContent || '';
          if (/"SoldOut"\s*:\s*true/.test(t) ||
              /"SaleStatusText"\s*:\s*"SoldOut"/.test(t) ||
              /"hasAllDatesSoldOut"\s*:\s*true/.test(t)) {
            payloadSoldOut = true;
            break;
          }
        }
      } catch (_) {}

      // ── Page-level sold-out banner ───────────────────────────────────────────
      // Matches the specific card-header banner inside event-tag-card-wrapper:
      // <div class="px-lg pt-xs pb-xl bg-gradient-to-r ..."><div ...>Sold out</div></div>
      const bannerSoldOut = [...document.querySelectorAll('[data-testid="event-tag-card-wrapper"]')]
        .some(el => /^\s*sold\s*out\s*$/i.test(
          (el.querySelector(':scope > div:first-child > div')?.innerText ||
           el.querySelector(':scope > div:first-child')?.innerText || '')
        ));

      const pageSoldOut = payloadSoldOut || bannerSoldOut;

      const isRealTicketUrl = href =>
        href.includes('buyingflow/tickets/') &&
        !href.includes('/membership/') &&
        !href.includes('/priority-');

      const seen = new Set(), performances = [];
      for (const a of document.querySelectorAll('a[href*="booking.trafalgartickets.com"]')) {
        const href = (a.getAttribute('href') || '').split('?')[0];
        if (!isRealTicketUrl(href) || seen.has(href)) continue;
        seen.add(href);
        const timeEl  = a.querySelector('span.text-md');
        const time    = timeEl ? timeEl.innerText.trim() : '';

        // Status: try the sibling span first, then fall back to dot colour.
        // (deep-red = sold out, amber/yellow = limited, green = good)
        const statusSpan = a.querySelector('[data-testid="status-indicator"] ~ span, [data-testid="status-indicator"] + span');
        const dotEl      = a.querySelector('[data-testid="status-indicator"]');
        const dotClass   = dotEl ? (dotEl.getAttribute('class') || '') : '';
        let statusLabel  = statusSpan ? statusSpan.innerText.trim().toLowerCase() : '';
        if (!statusLabel) {
          if (dotClass.includes('bg-deep-red'))                                     statusLabel = 'sold out';
          else if (dotClass.includes('bg-amber') || dotClass.includes('bg-yellow')) statusLabel = 'limited';
          else if (dotClass.includes('bg-emerald') || dotClass.includes('bg-green')) statusLabel = 'good';
        }
        // If the page-level sold-out signal fired and this performance still has
        // no explicit status (Trafalgar leaves the link rendered but Remaining=0),
        // override it to sold out.
        if (!statusLabel && pageSoldOut) statusLabel = 'sold out';

        const priceBadges = [...a.querySelectorAll('.bg-emerald-green-500\\/5')];
        let price = '';
        for (const b of priceBadges) {
          const t = (b.innerText || '').trim();
          if (t && !['good', 'limited', 'sold out'].includes(t.toLowerCase())) { price = t; break; }
        }
        const noteEl = a.querySelector('.text-slate-500');
        performances.push({ time, price, statusLabel, dotClass, bookingUrl: href, note: noteEl?.innerText.trim() || '' });
      }
      return { sellingFast, pageSoldOut, jsonLd, performances };
    });

    await page.close();

    // Merge JSON-LD offers into performances (adds schemaAvailability + schemaPrice,
    // and appends any JSON-LD-only entries not found in the DOM listing)
    const offerMap = new Map();
    if (result.jsonLd?.offers) {
      for (const o of [].concat(result.jsonLd.offers)) {
        const url = (o.url || '').split('?')[0];
        if (url) offerMap.set(url, o);
      }
    }
    const enriched = result.performances.map(p => ({
      ...p,
      schemaAvailability: offerMap.get(p.bookingUrl)?.availability || null,
      schemaPrice: offerMap.get(p.bookingUrl)?.price ? Number(offerMap.get(p.bookingUrl).price) : null,
    }));
    for (const [url, offer] of offerMap) {
      if (!enriched.find(p => p.bookingUrl === url)) {
        const schemaAvail = offer.availability || '';
        const schemaStatusLabel =
          schemaAvail.includes('SoldOut')          ? 'sold out' :
          schemaAvail.includes('LimitedAvailability') ? 'limited'  : '';
        enriched.push({
          time: '', price: `£${offer.price}`, bookingUrl: url,
          statusLabel: schemaStatusLabel, schemaAvailability: schemaAvail,
          schemaPrice: Number(offer.price), dotClass: '', note: '',
          _source: 'jsonld-only',
        });
      }
    }

    // pageSoldOut: two cases to handle:
    //   1. No booking links at all — synthesise a sentinel entry.
    //   2. Booking links exist but Trafalgar hasn't updated the dot/span status
    //      (link is rendered but Remaining=0 in Tixly data). Override any
    //      performances that still have an empty statusLabel.
    if (result.pageSoldOut) {
      if (enriched.length === 0) {
        enriched.push({ time: '', price: '', bookingUrl: '', statusLabel: 'sold out', dotClass: '', note: '', _source: 'page-banner' });
      } else {
        for (const p of enriched) {
          if (!p.statusLabel) p.statusLabel = 'sold out';
        }
      }
    }

    return { sellingFast: result.sellingFast, pageSoldOut: result.pageSoldOut, jsonLd: result.jsonLd, performances: enriched, error: null };
  } catch (err) {
    try { await page.close(); } catch (_) {}
    return { sellingFast: false, jsonLd: null, performances: [], error: err.message };
  }
}

// ─── New Theatre listing pagination ───────────────────────────────────────────

const NT_LISTING_URL = 'https://trafalgartickets.com/new-theatre-cardiff/en-GB/whats-on';
const NT_EVENT_ANCHOR = 'a[href*="/new-theatre-cardiff/en-GB/event/"]';
/** Safety cap on listing page navigations. */
const NT_MAX_LISTING_PAGES = 40;

/** How many event links the listing page currently renders. */
async function ntCountListingEvents(page) {
  return page.$$eval(NT_EVENT_ANCHOR, (els) => els.length).catch(() => 0);
}

/**
 * Read the "Showing 10 of 121 events" counter rendered beside the Load more
 * link. Returns null if the wording changes, in which case callers fall back
 * to following the pagination links blindly.
 */
async function ntReadListingTotal(page) {
  const m = (await page.content()).match(/Showing\s+(\d+)\s+of\s+(\d+)\s+events/i);
  if (!m) return null;
  const shown = Number(m[1]);
  const total = Number(m[2]);
  if (!shown || !total) return null;
  return { shown, total };
}

/**
 * Get every event onto the listing page.
 *
 * The listing is server-paginated: it renders a page of events plus an
 * `<a href="?page=N" rel="next">Load more</a>` link, and each page renders
 * *every* event up to that page (page=2 → 20 events), so navigating to the
 * last page yields the whole listing in a single document.
 *
 * Prefer jumping straight there using the "Showing X of Y events" counter,
 * and fall back to walking the rel="next" links when that counter or the
 * cumulative behaviour is not there any more.
 */
async function ntLoadFullListing(page) {
  let count = await ntCountListingEvents(page);
  const counter = await ntReadListingTotal(page);

  if (counter && counter.total > counter.shown) {
    const lastPage = Math.ceil(counter.total / counter.shown);
    if (lastPage > 1 && lastPage <= NT_MAX_LISTING_PAGES) {
      await gotoAndSettle(page, `${NT_LISTING_URL}?page=${lastPage}`, NT_EVENT_ANCHOR);
      await new Promise((r) => setTimeout(r, 1_500));
      count = await ntCountListingEvents(page);
      if (count >= counter.total) {
        console.log(`  New Theatre: listing page ${lastPage} holds all ${count} events`);
        return count;
      }
      // Pages are no longer cumulative — restart from the first page so the
      // link walk below still collects everything it can.
      console.log(
        `  New Theatre: page ${lastPage} rendered ${count}/${counter.total} events, ` +
        `walking Load more links instead`
      );
      await gotoAndSettle(page, NT_LISTING_URL, NT_EVENT_ANCHOR);
      await new Promise((r) => setTimeout(r, 1_500));
      count = await ntCountListingEvents(page);
    }
  }

  let pages = 0;
  for (let i = 0; i < NT_MAX_LISTING_PAGES; i++) {
    const next = await page
      .$eval('a[rel="next"], a[href*="?page="]:has-text("Load more")', (a) => a.getAttribute('href'))
      .catch(() => null);
    if (!next) break;
    await gotoAndSettle(page, new URL(next, page.url()).href, NT_EVENT_ANCHOR);
    await new Promise((r) => setTimeout(r, 1_500));
    const after = await ntCountListingEvents(page);
    if (after <= count) break; // pagination stopped yielding new rows
    count = after;
    pages++;
  }

  const total = (await ntReadListingTotal(page))?.total;
  console.log(
    `  New Theatre: listing loaded via ${pages} Load more link(s) — ` +
    `${count}${total ? ` of ${total}` : ''} events`
  );
  return count;
}

async function scrapeNewTheatre(context) {
  console.log('Scraping New Theatre...');
  const page = await context.newPage();
  await gotoAndSettle(page, NT_LISTING_URL, 'body');
  await new Promise((r) => setTimeout(r, 2_000));

  // Dismiss cookie banner if present
  try {
    const cookieBtn = await page.$('button:has-text("Accept Cookies"), button:has-text("Allow Cookies"), button:has-text("Accept All")');
    if (cookieBtn && await cookieBtn.isVisible()) {
      await cookieBtn.click();
      await new Promise((r) => setTimeout(r, 1_000));
      console.log('  New Theatre: dismissed cookie banner');
    }
  } catch (_) {}

  await ntLoadFullListing(page);

  // ── Step 1: collect listing-page data (title, date, price, image, url) ──────
  const domEvents = await page.evaluate((anchorSelector) => {
    const seen = new Set();
    const out = [];
    const anchors = [...document.querySelectorAll(anchorSelector)];
    for (const a of anchors) {
      const href = a.getAttribute('href') || '';
      const url = (href.startsWith('http') ? href : `https://trafalgartickets.com${href}`).split('?')[0];
      if (seen.has(url)) continue;
      const t = (a.innerText || '').replace(/\u00a0/g, ' ');
      const fromIdx = t.search(/\bfrom\s+£/i);
      const head = fromIdx >= 0 ? t.slice(0, fromIdx) : t;
      const ti = head.indexOf('###');
      let category = '';
      let title = '';
      if (ti >= 0) {
        category = head.slice(0, ti).replace(/\s+/g, ' ').trim();
        title = head.slice(ti + 3).replace(/\s+/g, ' ').trim();
      } else {
        title = a.querySelector('h2, h3, h4')?.innerText?.replace(/\s+/g, ' ').trim() || '';
      }
      const compact = head.replace(/\s+/g, ' ').trim();
      let date = '';
      const rangeM = compact.match(/\b((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:day)?\s+\d{1,2}\s*[-–]\s*(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:day)?\s+\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4})\b/i);
      if (rangeM) date = rangeM[1];
      if (!date) {
        const singleM = compact.match(/\b((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:day)?\s+\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4})\b/i);
        if (singleM) date = singleM[1];
      }
      let ticketPriceFrom = null;
      let ticketPriceLabel = '';
      const pm = t.match(/from\s+£\s*([\d.]+)/i);
      if (pm) { ticketPriceFrom = Number(pm[1]); ticketPriceLabel = `from £${pm[1]}`; }
      if (!title || !date) continue;
      seen.add(url);
      let imageUrl = '';
      const imgEl = a.querySelector('img[src], img[data-src], img[data-lazy-src]');
      if (imgEl) {
        const raw = imgEl.getAttribute('src') || imgEl.getAttribute('data-src') || imgEl.getAttribute('data-lazy-src') || '';
        if (raw && !raw.startsWith('data:')) {
          try { imageUrl = new URL(raw, location.href).href; } catch { imageUrl = raw.trim(); }
        }
      }
      const row = {
        title, date, url,
        venue: 'New Theatre Cardiff',
        scrapedAt: new Date().toISOString(),
      };
      if (imageUrl) row.imageUrl = imageUrl;
      if (category) row.category = category;
      if (ticketPriceFrom != null && !Number.isNaN(ticketPriceFrom)) {
        row.ticketPriceFrom = ticketPriceFrom;
        row.ticketCurrency = 'GBP';
        row.ticketPriceLabel = ticketPriceLabel;
      }
      out.push(row);
    }
    return out;
  }, NT_EVENT_ANCHOR);

  const html = await page.content();
  await page.close();

  // ── Step 2: apply inline JSON meta (categories, promoter, hero images) ───────
  const metaByGroupId = new Map();
  for (const match of html.matchAll(/\{\\?"eventGroupId\\?":\d+.*?\}/g)) {
    try {
      const obj = JSON.parse(match[0].replace(/\\"/g, '"').replace(/\\u0026/g, '&'));
      if (obj.eventGroupId == null || !obj.name) continue;
      const prev = metaByGroupId.get(obj.eventGroupId) || {};
      metaByGroupId.set(obj.eventGroupId, { ...prev, ...obj });
    } catch (_) {}
  }

  const slugToId = new Map();
  for (const [gid, obj] of metaByGroupId) {
    const slug = (obj.slugUrl || obj.urlSlug || '').toString();
    if (slug) slugToId.set(slug, gid);
  }

  function applyNewTheatreMeta(row, obj) {
    const cats = Array.isArray(obj.categories) ? obj.categories.filter(Boolean) : [];
    if (cats.length && !row.category) row.category = cats[0];
    if (cats.length > 1) row.subcategory = cats.slice(1).join('; ');
    if (obj.price != null && !Number.isNaN(Number(obj.price)) && row.ticketPriceFrom == null) {
      row.ticketPriceFrom = Number(obj.price);
      row.ticketCurrency = 'GBP';
      row.ticketPriceLabel = `from £${obj.price}`;
    }
    if (obj.subVenue) row.subVenue = obj.subVenue;
    if (obj.promoter) row.promoter = obj.promoter;
    if (cats.length === 1 && cats[0] && !row.genre) row.genre = cats[0];
    let metaImg = '';
    if (typeof obj.image === 'string' && obj.image.trim()) metaImg = obj.image.trim();
    else if (typeof obj.imageUrl === 'string' && obj.imageUrl.trim()) metaImg = obj.imageUrl.trim();
    else if (typeof obj.heroImage === 'string' && obj.heroImage.trim()) metaImg = obj.heroImage.trim();
    if (metaImg && !row.imageUrl) row.imageUrl = metaImg;
  }

  for (const row of domEvents) {
    const mid = row.url.match(/\/event\/(\d+)(?:\?|$)/);
    if (mid) { const o = metaByGroupId.get(Number(mid[1])); if (o) applyNewTheatreMeta(row, o); }
    const tail = row.url.split('/event/')[1];
    if (tail) {
      const slugKey = tail.split('?')[0];
      const gid = slugToId.get(slugKey);
      if (gid != null) { const o = metaByGroupId.get(gid); if (o) applyNewTheatreMeta(row, o); }
    }
    const byName = [...metaByGroupId.values()].find(
      (o) => o.name && row.title &&
        String(o.name).trim().toLowerCase() === String(row.title).trim().toLowerCase()
    );
    if (byName) applyNewTheatreMeta(row, byName);
  }

  console.log(`  New Theatre: ${domEvents.length} events found, fetching availability...`);

  // ── Step 3: per-event detail + tiered seating scrape ─────────────────────────
  // Build URL list (one per listing event)
  const eventUrls = domEvents.map(e => e.url);

  // Build a lookup so we can write results back to the original row objects
  const rowByUrl = new Map(domEvents.map(e => [e.url, e]));

  // Concurrent processing: detail page → conditional seating pages
  const queue = [...eventUrls];
  let doneCount = 0;
  let seatingAttempted = 0;
  let seatingSkipped = 0;

  async function processOneEvent() {
    while (queue.length) {
      const eventUrl = queue.shift();
      const row = rowByUrl.get(eventUrl);
      if (!row) continue;

      // Fetch detail page (performances + JSON-LD)
      const detail = await ntScrapeEventDetail(context, eventUrl);
      doneCount++;
      if (doneCount % 20 === 0 || doneCount === eventUrls.length) {
        console.log(`  New Theatre: detail ${doneCount}/${eventUrls.length}`);
      }

      if (detail.error || !detail.performances.length) {
        // No performance data — leave availability fields absent; finalizeEvent handles it
        continue;
      }

      // Attach JSON-LD dates and images from detail page
      if (detail.jsonLd) {
        if (detail.jsonLd.startDate && !row.eventStartDate) row.eventStartDate = detail.jsonLd.startDate;
        if (detail.jsonLd.endDate   && !row.eventEndDate)   row.eventEndDate   = detail.jsonLd.endDate;
        if (Array.isArray(detail.jsonLd.image) && detail.jsonLd.image.length) {
          if (!row.imageUrl) row.imageUrl = detail.jsonLd.image[0];
          row.imageUrls = detail.jsonLd.image;
        }
        // Widen price range using all offers
        if (detail.jsonLd.offers) {
          const prices = [].concat(detail.jsonLd.offers)
            .map(o => Number(o.price))
            .filter(p => !Number.isNaN(p) && p > 0);
          if (prices.length) {
            const minP = Math.min(...prices);
            const maxP = Math.max(...prices);
            if (row.ticketPriceFrom == null || minP < row.ticketPriceFrom) row.ticketPriceFrom = minP;
            if (maxP > (row.ticketPriceTo || 0)) row.ticketPriceTo = maxP;
            if (!row.ticketCurrency) row.ticketCurrency = 'GBP';
            if (!row.ticketPriceLabel) row.ticketPriceLabel = `from £${minP}`;
          }
        }
      }

      const validPerfs = detail.performances.filter(p => p.bookingUrl);
      const hasLimited = validPerfs.some(p => p.statusLabel === 'limited' || p.statusLabel === 'sold out');

      // Tiered gating: skip seating when all performances are "good" with no "selling fast"
      const skipSeating = !hasLimited && !detail.sellingFast;

      if (skipSeating) {
        seatingSkipped++;
        const avail = ntDeriveAvailabilityFields(validPerfs, false, [], true);
        row.availability         = avail.availability;
        row.availabilityRange    = avail.availabilityRange;
        row.availabilityEstimate = avail.availabilityEstimate;
      } else {
        seatingAttempted++;

        // Select which booking pages to visit (capped + deduplicated)
        const seenUrls  = new Set();
        const toScrape  = [];
        for (const p of validPerfs) {
          if (!seenUrls.has(p.bookingUrl)) {
            seenUrls.add(p.bookingUrl);
            toScrape.push(p);
            if (toScrape.length >= NT_MAX_SEATING_PAGES) break;
          }
        }

        const seatingResults    = [];
        let calendarFlowSeen = false;
        for (const perf of toScrape) {
          const seating = await ntScrapeSeatingPage(context, perf.bookingUrl);
          if (seating.isCalendarFlow) { calendarFlowSeen = true; break; }
          seatingResults.push({ ...perf, seating });
        }

        const avail = ntDeriveAvailabilityFields(
          validPerfs, detail.sellingFast, seatingResults,
          calendarFlowSeen && seatingResults.length === 0
        );

        row.availability         = avail.availability;
        row.availabilityRange    = avail.availabilityRange;
        row.availabilityEstimate = avail.availabilityEstimate;
        if (avail.seatingAggregate) row.seatingAggregate = avail.seatingAggregate;
      }

      // Popularity score — use max occupancy across performances as the demand signal
      const maxOcc = row.seatingAggregate?.maxOccupancyPct ?? row.availabilityEstimate;
      Object.assign(row, ntComputePopularity({
        ...row,
        availabilityEstimate: maxOcc,
      }));
    }
  }

  await Promise.all(
    Array.from({ length: NT_DETAIL_CONCURRENCY }, () => processOneEvent())
  );

  const withAvailability = domEvents.filter(e => e.availability).length;
  console.log(
    `  New Theatre: done. ${withAvailability}/${domEvents.length} with availability, ` +
    `${seatingAttempted} seating scraped, ${seatingSkipped} skipped (all-good).`
  );

  return domEvents;
}

async function scrapeTramshed(context) {
  console.log('Scraping Tramshed...');
  const page = await context.newPage();
  await gotoAndSettle(page, 'https://www.tramshedcardiff.com/', 'article.elementor-post');
  const events = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('article.elementor-post')).map((item) => {
      let imageUrl = '';
      const img = item.querySelector('.elementor-post__thumbnail img, .elementor-post__card img, figure img, img[src], img[data-src], img[data-lazy-src]');
      if (img) {
        const raw = img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || '';
        if (raw && !raw.startsWith('data:')) {
          try { imageUrl = new URL(raw, location.href).href; } catch { imageUrl = raw.trim(); }
        }
      }
      return {
        title: item.querySelector('h3.elementor-post__title a')?.innerText.trim() || '',
        details: item.querySelector('.elementor-post__excerpt p')?.innerText.trim() || '',
        url: item.querySelector('h3.elementor-post__title a')?.href || '',
        venue: 'Tramshed Cardiff',
        scrapedAt: new Date().toISOString(),
        ...(imageUrl ? { imageUrl } : {}),
      };
    }).filter((e) => e.title);
  });
  await page.close();
  console.log(`  Tramshed: ${events.length} events`);
  return events;
}

async function scrapeUtilitaArena(context) {
  console.log('Scraping Utilita Arena...');
  const page = await context.newPage();
  await gotoAndSettle(
    page,
    'https://www.livenation.co.uk/utilita-arena-cardiff-tickets-vdp3915',
    'li[data-testid="aedp-event"]'
  );
  await new Promise((r) => setTimeout(r, 2_000));

  const events = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('li[data-testid="aedp-event"]')).map((item) => {
      const titleEl = item.querySelector('h4[data-testid="aedp-event-information-block-venuedetails"]');
      const timeEl = item.querySelector('time[datetime]');
      const timesEl = item.querySelector('p[data-testid="aedp-event-information-block-times"]');
      const supportEl = item.querySelector('p[data-testid="aedp-event-information-support-artists"]');
      const linkEl = item.querySelector('a');

      const title = titleEl?.innerText?.trim() || '';
      const datetime = timeEl?.getAttribute('datetime') || '';
      const times = timesEl?.innerText?.trim() || '';
      const support = supportEl?.innerText?.trim() || '';
      const href = linkEl?.getAttribute('href') || '';
      const url = href.startsWith('http') ? href : `https://www.livenation.co.uk${href}`;

      let imageUrl = '';
      const img = item.querySelector('img[src], img[data-src]');
      if (img) {
        const raw = img.getAttribute('src') || img.getAttribute('data-src') || '';
        if (raw && !raw.startsWith('data:')) {
          try { imageUrl = new URL(raw, location.href).href; } catch { imageUrl = raw.trim(); }
        }
      }

      return {
        title,
        date: datetime,
        details: [times, support].filter(Boolean).join(' • '),
        url,
        venue: 'Utilita Arena Cardiff',
        scrapedAt: new Date().toISOString(),
        ...(imageUrl ? { imageUrl } : {}),
      };
    }).filter((e) => e.title && e.url);
  });

  await page.close();
  console.log(`  Utilita Arena: ${events.length} events`);
  return events;
}


async function scrapeDepot(context) {
  console.log('Scraping Depot...');
  const page = await context.newPage();

  await page.goto('https://depotcardiff.com/events/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.waitForLoadState('load').catch(() => {});

  // Wait broadly for any recognisable event container
  await page.waitForSelector(
    [
      'li.fusion-layout-column',
      '.fusion-layout-column',
      'article.tribe_events_cat',
      'article.type-tribe_events',
      '.tribe-events-pro-grid__event',
      '.tribe-common-l-container',
      'article[class*="event"]',
      '.event-item',
      '.events-list__item',
    ].join(', '),
    { state: 'attached', timeout: 20_000 }
  ).catch(() => {});

  // Scroll to trigger lazy-loads
  await page.evaluate(async () => {
    await new Promise((resolve) => {
      let total = 0;
      const timer = setInterval(() => {
        window.scrollBy(0, 400);
        total += 400;
        if (total >= document.body.scrollHeight) { clearInterval(timer); resolve(); }
      }, 300);
    });
  });
  await new Promise(r => setTimeout(r, 3_000));

  // Extended selector audit including tribe and common WP event patterns
  const selectorAudit = await page.evaluate(() => {
    const checks = [
      'li.fusion-layout-column',
      '.fusion-layout-column',
      'article[class*="tribe"]',
      'article.type-tribe_events',
      '.tribe-events-pro-grid__event',
      '.tribe-common-l-container article',
      'article[class*="event"]',
      '.event-item',
      '.events-list__item',
      'a[href*="/event/"]',
      'a[href*="/events/"]',
      'a[href*="seetickets"]',
      'a[href*="ticketweb"]',
      'a[href*="eventbrite"]',
    ];
    return checks.map(sel => ({ sel, count: document.querySelectorAll(sel).length }));
  });
  console.log('  Depot selector audit:', JSON.stringify(selectorAudit));

  // Page structure dump to diagnose unknown layouts
  const pageDump = await page.evaluate(() => {
    const bodyText = (document.body?.innerText || '').slice(0, 800).replace(/\s+/g, ' ');
    const allLinks = Array.from(document.querySelectorAll('a[href]'))
      .map(a => a.getAttribute('href') || '')
      .filter(h => h && !h.startsWith('#') && !h.startsWith('javascript'))
      .slice(0, 40);
    const tagClasses = {};
    for (const tag of ['article', 'li', 'div', 'section']) {
      const els = document.querySelectorAll(tag + '[class]');
      const cls = new Set();
      for (const el of els) for (const c of el.classList) cls.add(c);
      if (cls.size) tagClasses[tag] = [...cls].slice(0, 30).join(' ');
    }
    return { bodyText, allLinks, tagClasses };
  });
  console.log('  Depot body snippet:', pageDump.bodyText);
  console.log('  Depot all links (sample):', pageDump.allLinks);
  console.log('  Depot element classes:', JSON.stringify(pageDump.tagClasses));

  const events = await page.evaluate(() => {
    function extractItem(item, linkSel) {
      let imageUrl = '';
      const img = item.querySelector('img[src], img[data-src], img[data-lazy-src]');
      if (img) {
        const raw = img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || '';
        if (raw && !raw.startsWith('data:')) {
          try { imageUrl = new URL(raw, location.href).href; } catch { imageUrl = raw.trim(); }
        }
      }
      const link = item.querySelector(linkSel) || item.querySelector('a[href]');
      const title = item.querySelector('h2 a, h3 a, h2, h3, .tribe-event-url, .event-title')?.innerText?.trim()
        || link?.innerText?.trim() || '';
      const dateEl = item.querySelector(
        '.tribe-event-date-start, time, .event-date, .date, p[class*="date"], span[class*="date"]'
      );
      return {
        title,
        date: dateEl?.innerText?.trim() || dateEl?.getAttribute('datetime') || '',
        url: link?.href || '',
        venue: 'Depot Cardiff',
        scrapedAt: new Date().toISOString(),
        ...(imageUrl ? { imageUrl } : {}),
      };
    }

    // Try selectors in priority order
    const strategies = [
      // Old Avada layout
      { sel: 'li.fusion-layout-column', linkSel: 'a[href*="/event/"]' },
      { sel: '.fusion-layout-column:not(.fusion-layout-column .fusion-layout-column)', linkSel: 'a[href]' },
      // The Events Calendar (tribe) layouts
      { sel: 'article.type-tribe_events', linkSel: 'a.url, a[href*="/event"]' },
      { sel: '.tribe-events-pro-grid__event', linkSel: 'a' },
      { sel: '.tribe-common-l-container article', linkSel: 'a' },
      // Generic WP event patterns
      { sel: 'article[class*="event"]', linkSel: 'a[href]' },
      { sel: '.event-item', linkSel: 'a[href]' },
      { sel: '.events-list__item', linkSel: 'a[href]' },
    ];

    for (const { sel, linkSel } of strategies) {
      const items = Array.from(document.querySelectorAll(sel));
      if (items.length > 0) {
        return items.map(item => extractItem(item, linkSel)).filter(e => e.title);
      }
    }
    return [];
  });

  await page.close();

  // Strip "SOLD OUT:" prefix from titles and set availability fields
  for (const ev of events) {
    if (/^sold\s*out\s*:/i.test(ev.title)) {
      ev.title               = ev.title.replace(/^sold\s*out\s*:\s*/i, '').trim();
      ev.availability        = 'SOLD OUT';
      ev.availabilityRange   = '100%';
      ev.availabilityEstimate = 100;
    }
  }

  console.log(`  Depot: ${events.length} events`);
  return events;
}
 


async function scrapeCardiffSU(context) {
  console.log('Scraping Cardiff SU...');
  const page = await context.newPage();
  await gotoAndSettle(page, 'https://www.cardiffstudents.com/whatson/live-music/', 'div.event_item, .msl_eventlist');
  const events = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('div.event_item')).map((item) => {
      let imageUrl = '';
      const img = item.querySelector('img[src], img[data-src]');
      if (img) {
        const raw = img.getAttribute('src') || img.getAttribute('data-src') || '';
        if (raw && !raw.startsWith('data:')) {
          try { imageUrl = new URL(raw, location.href).href; } catch { imageUrl = raw.trim(); }
        }
      }
      return {
        title: item.querySelector('a.msl_event_name')?.innerText.trim() || '',
        date: item.querySelector('dd.msl_event_time')?.innerText.trim() || '',
        location: item.querySelector('dd.msl_event_location')?.innerText.trim() || '',
        url: 'https://www.cardiffstudents.com' + (item.querySelector('a.msl_event_name')?.getAttribute('href') || ''),
        venue: 'Cardiff SU',
        scrapedAt: new Date().toISOString(),
        ...(imageUrl ? { imageUrl } : {}),
      };
    }).filter((e) => e.title);
  });
  await page.close();
  console.log(`  Cardiff SU: ${events.length} events`);
  return events;
}

async function scrapeTheGate(context) {
  console.log('Scraping The Gate...');

  const page = await context.newPage();

  await gotoAndSettle(
    page,
    'https://www.thegate.org.uk/whats-on',
    '.sqs-html-content'
  );

  const events = await page.evaluate(() => {

    const dateLike = (t) =>
      t &&
      /\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i.test(t) &&
      /\d{4}/.test(t);

    function cleanText(t) {
      return t?.replace(/\s+/g, ' ').trim() || '';
    }

    function pickDate(block) {
      const trySelectors = [
        'p strong u',
        'p u strong',
        'p span[style*="text-decoration:underline"] strong',
        'p span[style*="text-decoration: underline"] strong',
      ];

      for (const sel of trySelectors) {
        const el = block.querySelector(sel);
        const t = cleanText(el?.innerText);

        if (dateLike(t)) return t;
      }

      for (const el of block.querySelectorAll('p.sqsrte-large strong')) {
        const t = cleanText(el.innerText);

        if (dateLike(t)) return t;
      }

      return '';
    }

    function pickDescription(block) {
      const paras = Array.from(
        block.querySelectorAll('p:not(.sqsrte-large)')
      )
        .map(p => cleanText(p.innerText))
        .filter(t =>
          t &&
          !dateLike(t) &&
          t.length > 30
        );

      return paras.join(' ') || '';
    }

    function pickSupport(block) {
      const paras = Array.from(
        block.querySelectorAll('p.sqsrte-large')
      )
        .map(p => cleanText(p.innerText))
        .filter(t =>
          t &&
          !dateLike(t)
        );

      return paras.join(', ') || '';
    }

    function getFeBlock(node) {
      while (node && !node.classList?.contains('fe-block')) {
        node = node.parentElement;
      }

      return node;
    }

    function isEventStartBlock(sib) {
      return !!sib.querySelector(
        '.sqs-html-content h1, .sqs-html-content h2, .sqs-html-content h3, .sqs-html-content h4'
      );
    }

    function findAssociatedData(textBlock) {

      const feBlock = getFeBlock(textBlock);

      if (!feBlock || !feBlock.parentElement) {
        return {
          imageUrl: '',
          url: 'https://www.thegate.org.uk/whats-on'
        };
      }

      const siblings = Array.from(feBlock.parentElement.children);
      const idx = siblings.indexOf(feBlock);

      let imageUrl = '';
      let url = '';

      // Search FORWARD first
      for (let i = idx; i < siblings.length; i++) {

        const sib = siblings[i];

        // Stop at next event
        if (
          i !== idx &&
          isEventStartBlock(sib)
        ) {
          break;
        }

        // Find ticket URL
        if (!url) {
          const a = sib.querySelector(`
            a[href*="gigantic"],
            a[href*="ticketmaster"],
            a[href*="seetickets"],
            a[href*="eventbrite"]
          `);

          if (a?.href) {
            url = a.href;
          }
        }

        // Find image
        if (!imageUrl) {

          const img = sib.querySelector(
            'img[data-src], img[src]'
          );

          if (img) {

            const src =
              img.getAttribute('data-src') ||
              img.getAttribute('src') ||
              '';

            if (
              src &&
              !src.startsWith('data:')
            ) {
              imageUrl = src;
            }
          }

          // Background image fallback
          if (!imageUrl) {

            const bgEl = sib.querySelector(
              '[style*="background-image"]'
            );

            if (bgEl) {

              const style =
                bgEl.getAttribute('style') || '';

              const match = style.match(
                /background-image:\s*url\(["']?(.*?)["']?\)/
              );

              if (match?.[1]) {
                imageUrl = match[1];
              }
            }
          }
        }
      }

      // Fallback backward search
      if (!imageUrl || !url) {

        for (let i = idx - 1; i >= 0; i--) {

          const sib = siblings[i];

          // Stop at previous event
          if (isEventStartBlock(sib)) {
            break;
          }

          if (!url) {

            const a = sib.querySelector(`
              a[href*="gigantic"],
              a[href*="ticketmaster"],
              a[href*="seetickets"],
              a[href*="eventbrite"]
            `);

            if (a?.href) {
              url = a.href;
            }
          }

          if (!imageUrl) {

            const img = sib.querySelector(
              'img[data-src], img[src]'
            );

            if (img) {

              const src =
                img.getAttribute('data-src') ||
                img.getAttribute('src') ||
                '';

              if (
                src &&
                !src.startsWith('data:')
              ) {
                imageUrl = src;
              }
            }
          }
        }
      }

      return {
        imageUrl,
        url: url || 'https://www.thegate.org.uk/whats-on'
      };
    }

    return Array.from(
      document.querySelectorAll('.sqs-html-content')
    )
      .map(block => {

        const title = cleanText(
          block.querySelector('h2, h3, h4')?.innerText
        );

        const date = pickDate(block);

        if (!title || !date) {
          return null;
        }

        const description = pickDescription(block);

        const support = pickSupport(block);

        const {
          imageUrl,
          url
        } = findAssociatedData(block);

        return {
          title,
          date,

          ...(description
            ? { description }
            : {}),

          ...(support
            ? { support }
            : {}),

          ...(imageUrl
            ? { imageUrl }
            : {}),

          url,

          venue: 'The Gate Cardiff',

          scrapedAt: new Date().toISOString(),
        };
      })
      .filter(e => e && e.title && e.date);
  });

  await page.close();

  console.log(`  The Gate: ${events.length} events`);

  return events;
}

const FUEL_EVENTS_URL = 'https://www.fuelrockclub.co.uk/events/';
// Site pages that live at /<slug>/ like event pages but aren't events.
const FUEL_NON_EVENT_SLUGS = new Set([
  'about', 'contact', 'news', 'events', 'store', 'shop', 'home', 'gallery',
  'privacy-policy', 'cookie-policy', 'terms', 'terms-and-conditions', 'accessibility',
]);

/**
 * Parse the upcoming events off fuelrockclub.co.uk/events/.
 *
 * The page is built in Elementor: upcoming events are widget blocks (date as
 * DD/MM/YYYY, a heading, a blurb and an "EVENT DETAILS & TICKETS" button, all
 * linking to /<slug>/), followed by a posts grid of
 * <article class="... category-past-events ..."> for events that have
 * already happened. Neither has stable class names to hang selectors on, so
 * work from the links: each upcoming event is the largest block around its
 * link that holds no other event's link.
 */
function parseFuelEvents(html, { baseUrl = FUEL_EVENTS_URL, today = new Date() } = {}) {
  const $ = cheerio.load(html);
  const host = new URL(baseUrl).host;
  const pad = (n) => String(n).padStart(2, '0');
  const todayYmd = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();

  function eventHref(raw) {
    if (!raw) return null;
    let u;
    try { u = new URL(raw, baseUrl); } catch { return null; }
    if (u.host !== host) return null;
    const segs = u.pathname.split('/').filter(Boolean);
    if (segs.length !== 1 || FUEL_NON_EVENT_SLUGS.has(segs[0].toLowerCase())) return null;
    return `${u.origin}/${segs[0]}/`;
  }

  const anchorsByHref = new Map();
  $('a[href]').each((_, a) => {
    const href = eventHref($(a).attr('href'));
    if (!href) return;
    if (!anchorsByHref.has(href)) anchorsByHref.set(href, []);
    anchorsByHref.get(href).push(a);
  });

  const holdsOtherEvent = (el, href) =>
    $(el).find('a[href]').toArray().some((a) => {
      const h = eventHref($(a).attr('href'));
      return h && h !== href;
    });

  const events = [];
  for (const [href, anchors] of anchorsByHref) {
    if (anchors.some((a) => $(a).closest('[class*="past-event"]').length)) continue;

    const cardFor = (a) => {
      let card = a;
      for (let p = a.parent; p && p.type === 'tag' && p.name !== 'body'; p = p.parent) {
        if (holdsOtherEvent(p, href)) break;
        card = p;
      }
      return card;
    };
    // Usually one wrapper holds the whole event. If the widgets are flat
    // siblings instead, the date can sit in a block of its own just before
    // the link blocks, so fall back to those (back to the previous event).
    const linkBlocks = [...new Set(anchors.map(cardFor))];
    const $card = $(linkBlocks);
    const dateRe = /(?<!\d)(\d{1,2})\/(\d{1,2})\/(\d{4})(?!\d)/;
    const textOf = (els) => clean(els.map((el) => $(el).text()).join(' '));
    let m = textOf(linkBlocks).match(dateRe);
    for (let s = $(linkBlocks[0]).prev(); !m && s.length; s = s.prev()) {
      if (eventHref(s.attr('href')) || holdsOtherEvent(s[0], href)) break;
      m = textOf([s[0]]).match(dateRe);
    }
    if (!m) continue; // nav/footer links end up here: no date in their block
    const ymd = `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
    if (ymd < todayYmd) continue;

    const isButton = (t) => !t || /^(event details|tickets|more info|read more|book|buy)/i.test(t) || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(t);
    // Prefer a heading that links to the event, then any heading in its block.
    const headings = $card.find('h1, h2, h3, h4, h5, h6').toArray();
    const linksHere = (h) => $(h).find('a[href]').toArray().some((a) => eventHref($(a).attr('href')) === href);
    let title = [...headings.filter(linksHere), ...headings]
      .map((h) => clean($(h).text())).find((t) => !isButton(t)) || '';
    if (!title) {
      title = anchors.map((a) => clean($(a).text())).filter((t) => !isButton(t))
        .sort((a, b) => b.length - a.length)[0] || '';
    }
    if (!title) continue;

    let imageUrl = '';
    for (const img of $card.find('img').toArray()) {
      const $img = $(img);
      const raw = $img.attr('data-src') || $img.attr('data-lazy-src') || $img.attr('src')
        || ($img.attr('srcset') || '').split(/\s+/)[0] || '';
      if (raw && !raw.startsWith('data:')) {
        try { imageUrl = new URL(raw, baseUrl).href; } catch { imageUrl = raw; }
        break;
      }
    }

    events.push({
      title,
      date: `${pad(m[1])}/${pad(m[2])}/${m[3]}`,
      eventStartDate: ymd, // detail-page enrichment replaces this with the full start time
      url: href,
      imageUrl,
      venue: 'Fuel Rock Club',
    });
  }
  return events;
}

/**
 * Pull doors time, ages, price and ticket link from a Fuel event page. The
 * pages carry no event schema, just text like
 * "DOORS:19:30 AGES: All ages -18+ from 10pm TICKETS £4.40+booking".
 */
function parseFuelEventPage(html) {
  const $ = cheerio.load(html);
  $('script, style, noscript, header, footer, nav').remove();
  // Keep block boundaries as spaces so "19:30</p><p>AGES" doesn't glue together.
  $('p, div, li, br, h1, h2, h3, h4, h5, h6, td, section, article').each((_, el) => { $(el).after(' '); });
  const text = $('body').text().replace(/\s+/g, ' ');
  const out = {};
  const doors = text.match(/\bdoors\s*:?\s*(\d{1,2})[:.](\d{2})\s*([ap]\.?m)?/i);
  if (doors) {
    let h = Number(doors[1]);
    if (doors[3] && /p/i.test(doors[3]) && h < 12) h += 12;
    out.doors = `${String(h).padStart(2, '0')}:${doors[2]}`;
  }
  const ages = text.match(/\bages?\s*:\s*(.+?)(?=\s+(?:tickets?|doors|price|entry)\b|$)/i);
  if (ages) out.ages = ages[1].trim().slice(0, 80);
  const price = text.match(/\btickets?\s*:?\s*£\s*(\d+(?:\.\d{1,2})?)\s*(\+\s*booking(?:\s*fee)?)?/i);
  if (price) {
    out.ticketPriceFrom = Number(price[1]);
    out.ticketPriceLabel = `£${price[1]}${price[2] ? ' + booking fee' : ''}`;
  } else if (/\b(free entry|free admission|entry:?\s*free)\b/i.test(text)) {
    out.ticketPriceFrom = 0;
    out.ticketPriceLabel = 'Free';
  }
  // Only the ticket line counts: bios say things like "their first show sold out".
  if (/\btickets?\s*:?\s*sold\s*out\b/i.test(text)) out.soldOut = true;
  const ticket = $('a[href]').toArray().map((a) => $(a).attr('href'))
    .find((h) => /^https?:\/\//i.test(h) && !/fuelrockclub\.co\.uk|bigcartel|facebook|instagram|twitter|x\.com|tiktok|google/i.test(h)
      && /ticket|universe\.com|skiddle|eventbrite|dice\.fm|seetickets|fatsoma|wegottickets|ticketweb|gigantic|ticketsource/i.test(h));
  if (ticket) out.ticketUrl = ticket;
  return out;
}

async function scrapeFuel(context) {
  console.log('Scraping Fuel Rock Club...');
  const page = await context.newPage();
  try {
    await gotoAndSettle(page, FUEL_EVENTS_URL, 'a[href*="fuelrockclub.co.uk/"]');
    // Elementor lazy-loads widgets as they scroll into view.
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 800) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 150));
      }
    }).catch(() => {});
    await page.waitForTimeout(1_000);

    const scrapedAt = new Date().toISOString();
    const events = parseFuelEvents(await page.content()).map((e) => ({ ...e, scrapedAt }));

    // Doors time, price and ages only appear on each event's own page.
    for (const ev of events) {
      try {
        const res = await context.request.get(ev.url, { timeout: 30_000 });
        if (!res.ok()) continue;
        const info = parseFuelEventPage(await res.text());
        if (info.doors) ev.eventStartDate = `${ev.eventStartDate} ${info.doors}:00`;
        if (info.ticketPriceFrom != null) {
          ev.ticketPriceFrom = info.ticketPriceFrom;
          ev.ticketCurrency = 'GBP';
          ev.ticketPriceLabel = info.ticketPriceLabel;
        }
        const details = [info.doors && `Doors ${info.doors}`, info.ages && `Ages: ${info.ages}`, info.soldOut && 'Sold out'].filter(Boolean).join(' · ');
        if (details) ev.details = details;
        if (info.ticketUrl) ev.ticketUrl = info.ticketUrl;
      } catch (err) {
        console.log(`  Fuel: couldn't read ${ev.url}: ${err.message}`);
      }
    }

    if (!events.length) {
      const snippet = await page.evaluate(() => (document.body?.innerText || '').slice(0, 800).replace(/\s+/g, ' '));
      console.log('  Fuel: no upcoming events parsed. Body snippet:', snippet);
    }
    console.log(`  Fuel: ${events.length} upcoming events`);
    return events;
  } finally {
    await page.close();
  }
}
 


async function scrapePrincipality(context) {
  console.log('Scraping Principality Stadium...');
  const page = await context.newPage();
  await gotoAndSettle(page, 'https://www.principalitystadium.wales/events-and-ticket-information/', 'div.event-aggregator-item');
  await new Promise(r => setTimeout(r, 2_000));

  const events = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('div.event-aggregator-item')).map(item => {
      const titleEl = item.querySelector('.event-item-title h4 a');
      const dateEl = item.querySelector('.event-item-info span');
      const descEl = item.querySelector('.event-item-desc p');
      const linkEl = item.querySelector('a.event-item-link');
      const img = item.querySelector('img.sotic_images');
      const raw = img?.getAttribute('src') || '';
      const cats = Array.from(item.querySelectorAll('.event-item-category li a'))
        .map(a => a.innerText.trim()).join(', ');
      return {
        title: titleEl?.innerText.trim() || '',
        date: dateEl?.innerText.trim() || '',
        description: descEl?.innerText.trim() || '',
        category: cats,
        url: linkEl?.href || titleEl?.href || '',
        imageUrl: raw && !raw.startsWith('data:') ? raw : '',
        venue: 'Principality Stadium',
        scrapedAt: new Date().toISOString(),
      };
    }).filter(e => e.title);
  });

  await page.close();
  console.log(`  Principality: ${events.length} events`);
  return events;
}

// ─── Sherman Theatre availability helpers ─────────────────────────────────────

/**
 * Sherman weekday demand weights.
 * Sherman is a mid-size civic theatre; mid-week shows in a smaller space
 * imply stronger interest than equivalent weekend ones.
 */
const SHERMAN_WEEKDAY_WEIGHTS = {
  0: 0.70, // Sunday
  1: 1.00, // Monday
  2: 1.00, // Tuesday
  3: 0.95, // Wednesday
  4: 0.90, // Thursday
  5: 0.75, // Friday
  6: 0.70, // Saturday
};

/**
 * Scrape a Spektrix seat-map page for Sherman Theatre.
 *
 * The /book-online/XXXXX wrapper page embeds a CROSS-ORIGIN iframe at
 *   https://tickets.shermantheatre.co.uk/shermantheatre/website/chooseseats.aspx?EventInstanceId=XXXXX
 * page.evaluate() cannot reach inside a cross-origin iframe, so we derive
 * the Spektrix URL directly and navigate there instead.
 *
 * Seat images use class "Seat" (unavailable) vs "SeatSelectable" (available).
 * Returns { available, occupied, total, occupancyPct, error }.
 */
function shermanBuildSpektrixUrl(bookingUrl) {
  const match = (bookingUrl || '').match(/\/book-online\/(\d+)/);
  if (!match) return null;
  return `https://tickets.shermantheatre.co.uk/shermantheatre/website/chooseseats.aspx?EventInstanceId=${match[1]}&resize=true`;
}

async function shermanScrapeSeatingPage(context, bookingUrl) {
  const spektrixUrl = shermanBuildSpektrixUrl(bookingUrl);
  if (!spektrixUrl) {
    return { available: 0, occupied: 0, total: 0, occupancyPct: null, error: `Cannot derive Spektrix URL from ${bookingUrl}` };
  }
  const page = await context.newPage();
  try {
    await page.goto(spektrixUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });

    // Wait for the Spektrix seating area to render.
    // .SeatingArea is present for both allocated and unallocated seating.
    // For allocated seating the seat images appear inside it.
    let seatsFound = false;
    try {
      await page.waitForSelector('.SeatingArea', { timeout: 20_000 });
      // Give seat images a moment to render after the container appears
      await new Promise(r => setTimeout(r, 2_000));
      // Check if any seat images actually loaded inside it
      seatsFound = await page.evaluate(() =>
        document.querySelectorAll('img').length > 5
      );
    } catch (_) {}

    await new Promise(r => setTimeout(r, 1_500));

    const counts = await page.evaluate((seatsFound) => {
      if (!seatsFound) {
        // Check if there's a seating area at all (might be general admission / unallocated)
        const hasSeatingArea = !!document.querySelector('.SeatingArea, .SeatingSelector');
        return { available: 0, occupied: 0, total: 0, occupancyPct: null, unallocated: !hasSeatingArea, error: 'no seat images found' };
      }

      let available = 0, occupied = 0;
      for (const img of document.querySelectorAll('img')) {
        const cn = img.getAttribute('classname') || '';
        if (cn.includes('SeatSelectable')) {
          available++;
        } else if (cn.includes('Seat') && !cn.includes('SeatSelectable')) {
          occupied++;
        }
      }
      const total = available + occupied;
      return {
        available, occupied, total,
        occupancyPct: total > 0 ? Math.round((occupied / total) * 100) : null,
        unallocated: false,
        error: null,
      };
    }, seatsFound);

    await page.close();
    return counts;
  } catch (err) {
    try { await page.close(); } catch (_) {}
    return { available: 0, occupied: 0, total: 0, occupancyPct: null, error: err.message };
  }
}

/**
 * Derive Sherman availability label + estimate from a seat scrape result.
 * If no seat data (sold-out page, no booking link), pass { soldOut: true }.
 */
function shermanDeriveAvailability(seating, soldOut) {
  if (soldOut || (seating?.occupancyPct != null && seating.occupancyPct >= 100)) {
    return { availability: 'SOLD OUT', availabilityRange: '100%', availabilityEstimate: 100 };
  }
  // General-admission / unallocated seating — no seat map to read
  if (seating?.unallocated) {
    return { availability: 'GOOD', availabilityRange: '20-50%', availabilityEstimate: 40 };
  }
  if (seating?.occupancyPct == null) {
    return { availability: null, availabilityRange: null, availabilityEstimate: null };
  }
  const pct = seating.occupancyPct;
  const lo = Math.floor(pct / 10) * 10;
  const hi = Math.min(100, lo + 10);
  const range = `${lo}-${hi}%`;
  let label;
  if (pct >= 100)      label = 'SOLD OUT';
  else if (pct >= 85)  label = 'LIMITED';
  else if (pct >= 50)  label = 'GOOD - SELLING FAST';
  else                 label = 'GOOD';
  return { availability: label, availabilityRange: range, availabilityEstimate: pct };
}

/**
 * Compute popularity for a Sherman event (same algorithm as NT/WMC).
 */
function shermanComputePopularity(ev) {
  const estimate = ev.availabilityEstimate;
  if (estimate == null || Number.isNaN(Number(estimate))) {
    return { popularityScore: null, popularityLabel: null };
  }
  const scrapedAt = ev.scrapedAt || new Date().toISOString();
  const refDate   = new Date(scrapedAt);
  let eventDate = null;
  const isoStart = ev.eventStartDate;
  if (isoStart) {
    const d = new Date(isoStart);
    if (!Number.isNaN(d.getTime())) eventDate = d;
  }
  if (!eventDate) {
    const rawDate = String(ev.date || '').trim();
    if (rawDate) {
      const range =
        tryParseUkRangeTwoDaysOneMonthYear(rawDate) ||
        tryParseSameMonthDayRange(rawDate)           ||
        tryParseDayMonthRangeYear(rawDate);
      eventDate = range ? range.start : (
        tryParseShortUkDayMonYear(rawDate)                   ||
        tryParseDdMmYyyy(rawDate)                             ||
        tryParseWeekdayOrdinalMonthYear(rawDate)              ||
        tryParseOrdinalMonthOptionalYear(rawDate, scrapedAt)  ||
        tryParseMonthDayAtTime(rawDate, scrapedAt)            ||
        tryParseDayOrdinalMonthNoYear(rawDate, scrapedAt)
      );
    }
  }
  if (!eventDate || Number.isNaN(eventDate.getTime())) {
    return { popularityScore: null, popularityLabel: null };
  }
  const msPerDay       = 86_400_000;
  const daysUntil      = Math.max(0, (eventDate.getTime() - refDate.getTime()) / msPerDay);
  const leadNorm       = Math.min(daysUntil, 365) / 365;
  const leadMultiplier = 0.7 + 0.3 * leadNorm;
  const dayOfWeek     = eventDate.getDay();
  const weekdayWeight = SHERMAN_WEEKDAY_WEIGHTS[dayOfWeek] ?? 0.85;
  const hasLimitedOrWorse  = /limited|sold.?out/i.test(ev.availability || '');
  const isAtLeastMonthAway = daysUntil >= 30;
  const flooredEstimate    = (hasLimitedOrWorse && isAtLeastMonthAway)
    ? Math.max(Number(estimate), 60)
    : Number(estimate);
  const raw = (flooredEstimate / 100) * leadMultiplier * weekdayWeight * 100;
  let popularityScore = Math.min(100, Math.max(0, Math.round(raw)));
  if (/sold.?out/i.test(ev.availability || '')) popularityScore = Math.max(popularityScore, 80);
  let popularityLabel;
  if      (popularityScore >= 75) popularityLabel = 'Very high demand';
  else if (popularityScore >= 50) popularityLabel = 'High demand';
  else if (popularityScore >= 30) popularityLabel = 'Moderate demand';
  else if (popularityScore >= 15) popularityLabel = 'Low demand';
  else                            popularityLabel = 'Very low demand';
  return { popularityScore, popularityLabel };
}

async function scrapeSherman(context) {
  console.log('Scraping Sherman Theatre...');
  const page = await context.newPage();
  await gotoAndSettle(page, 'https://www.shermantheatre.co.uk/whats-on/', 'div.card-event');
  await new Promise(r => setTimeout(r, 2_000));

  // Click "Show More" until it disappears
  let clicks = 0;
  while (true) {
    try {
      const btn = await page.$('a.load-more');
      if (!btn || !(await btn.isVisible())) break;
      await btn.scrollIntoViewIfNeeded();
      await new Promise(r => setTimeout(r, 500));
      await btn.click({ timeout: 10_000 });
      await new Promise(r => setTimeout(r, 1_500));
      clicks++;
      if (clicks > 20) break;
    } catch (_) { break; }
  }
  if (clicks > 0) console.log(`  Sherman: clicked Show More ${clicks} times`);

  const events = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('div.card-event')).map(item => {
      const titleEl = item.querySelector('h3.card-title');
      const dateEl  = item.querySelector('span.date');
      const descEl  = item.querySelector('.card-description');
      const catEl   = item.querySelector('.item-categories span');
      const linkEl  = item.querySelector('a.card-link');
      const imgEl   = item.querySelector('div.card-image[data-src]');
      const raw     = imgEl?.getAttribute('data-src') || '';
      return {
        title:    titleEl?.innerText.trim() || '',
        date:     dateEl?.innerText.trim() || '',
        description: descEl?.innerText.trim() || '',
        category: catEl?.innerText.trim() || '',
        url:      linkEl?.href || '',
        imageUrl: raw && !raw.startsWith('data:') ? raw : '',
        venue:    'Sherman Theatre',
        scrapedAt: new Date().toISOString(),
      };
    }).filter(e => e.title);
  });

  await page.close();
  console.log(`  Sherman: ${events.length} events found, fetching availability...`);

  // ── Per-event detail: check sold-out status + optional seat scrape ────────
  for (const ev of events) {
    if (!ev.url) continue;

    const detailPage = await context.newPage();
    let soldOut = false;
    let bookingUrl = null;

    try {
      await detailPage.goto(ev.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await new Promise(r => setTimeout(r, 1_000));

      const detail = await detailPage.evaluate(() => {
        // Each performance appears as .instance; check if any have a booking link
        const instances = [...document.querySelectorAll('.instance')];

        let anyBookingLink = null;
        let allSoldOut = instances.length > 0;

        for (const inst of instances) {
          const ctaEl  = inst.querySelector('.instance-cta');
          const ctaTxt = (ctaEl?.innerText || '').trim().toLowerCase();
          const link   = inst.querySelector('a.btn-book-instance');

          if (link?.href) {
            anyBookingLink = link.href;
            allSoldOut = false; // at least one bookable performance exists
          } else if (!ctaTxt.includes('sold out')) {
            // Something else — not clearly sold out, not bookable
            allSoldOut = false;
          }
          // if ctaTxt is "sold out" and no link, allSoldOut stays true for this instance
        }

        // Also check for a global sold-out marker (no instances with links at all)
        const soldOutText = [...document.querySelectorAll('.instance-cta')]
          .every(el => /sold\s*out/i.test(el.innerText || ''));

        return {
          soldOut: instances.length > 0 && allSoldOut && soldOutText,
          bookingUrl: anyBookingLink,
        };
      });

      soldOut    = detail.soldOut;
      bookingUrl = detail.bookingUrl;

      // Extract date/time from the detail page for better ISO date
      const isoDate = await detailPage.evaluate(() => {
        const dateEl = document.querySelector('.date');
        const timeEl = document.querySelector('.show-meta-length');
        return {
          dateText: dateEl?.innerText?.trim() || '',
          timeText: timeEl?.innerText?.trim() || '',
        };
      });
      if (isoDate.dateText && !ev.eventStartDate) ev.details = isoDate.dateText;

    } catch (_) {
    } finally {
      await detailPage.close();
    }

    if (soldOut) {
      const avail = shermanDeriveAvailability(null, true);
      Object.assign(ev, avail);
      Object.assign(ev, shermanComputePopularity(ev));
      continue;
    }

    if (!bookingUrl) continue; // no booking link and not sold out — skip availability

    // Scrape seat map
    const seating = await shermanScrapeSeatingPage(context, bookingUrl);
    if (seating.error && !seating.total) continue;

    const avail = shermanDeriveAvailability(seating, false);
    Object.assign(ev, avail);
    if (seating.total > 0) {
      ev.seatingAggregate = {
        avgOccupancyPct:  seating.occupancyPct,
        available:        seating.available,
        occupied:         seating.occupied,
        total:            seating.total,
      };
    }
    Object.assign(ev, shermanComputePopularity(ev));
  }

  const withAvailability = events.filter(e => e.availability).length;
  console.log(`  Sherman: done. ${withAvailability}/${events.length} with availability.`);
  return events;
}

async function scrapeCanopi(context) {
  console.log('Scraping Canopi...');
  const page = await context.newPage();
  await gotoAndSettle(page, 'https://www.thecanopi.org/events', 'article.eventlist-event');
  await new Promise(r => setTimeout(r, 2_000));

  const events = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('article.eventlist-event')).filter(item => {
      // Exclude past events
      return !item.classList.contains('eventlist-event--past');
    }).map(item => {
      const titleEl = item.querySelector('h1.eventlist-title a, h2.eventlist-title a');
      const dateEl = item.querySelector('time.event-date');
      const excerptEl = item.querySelector('.eventlist-excerpt');
      const img = item.querySelector('img[data-src], img[src]');
      const raw = img?.getAttribute('data-src') || img?.getAttribute('src') || '';
      return {
        title: titleEl?.innerText.trim() || '',
        date: dateEl?.getAttribute('datetime') || dateEl?.innerText.trim() || '',
        description: excerptEl?.innerText.trim() || '',
        url: titleEl?.href || '',
        imageUrl: raw && !raw.startsWith('data:') ? raw : '',
        venue: 'Canopi Cardiff',
        scrapedAt: new Date().toISOString(),
      };
    }).filter(e => e.title);
  });

  await page.close();
  console.log(`  Canopi: ${events.length} events`);
  return events;
}
async function scrapeAcapela(context) {
  console.log('Scraping Acapela...');
  const page = await context.newPage();
  const allRaw = [];

  for (let p = 1; p <= 10; p++) {
    const url = p === 1
      ? 'https://acapela.co.uk/whats-on'
      : `https://acapela.co.uk/whats-on/page/${p}/`;
    await gotoAndSettle(page, url, 'article');

    const pageEvents = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('article')).map(item => {
        const titleEl  = item.querySelector('h1,h2,h3,.entry-title,.post-title');
        const dateEl   = item.querySelector('time,.entry-date,.event-date,[class*="date"]');
        const linkEl   = item.querySelector('a[href*="/event"],a[href*="/whats-on"],.entry-title a,h2 a,h3 a');
        const img      = item.querySelector('img[src],img[data-src]');
        const statusEl = item.querySelector('[class*="status"],[class*="sold"],[class*="label"]');
        const raw = img?.getAttribute('src') || img?.getAttribute('data-src') || '';
        return {
          title:    titleEl?.innerText?.trim() || '',
          date:     dateEl?.innerText?.trim() || dateEl?.getAttribute('datetime') || '',
          url:      linkEl?.href || '',
          imageUrl: raw && !raw.startsWith('data:') ? raw : '',
          status:   statusEl?.innerText?.trim() || '',
        };
      }).filter(e => e.title);
    });

    if (pageEvents.length === 0) break;
    allRaw.push(...pageEvents);
  }

  await page.close();

  // Normalise
  const events = allRaw.map(e => {
    const { cleanTitle, status } = extractAcapelaStatus(e.title);
    return {
      title:        cleanTitle,
      date:         normaliseAcapelaDate(e.date),
      url:          e.url,
      venue:        'Acapela',
      scrapedAt:    new Date().toISOString(),
      imageUrl:     e.imageUrl,
      availability: e.status || status,
    };
  });

  console.log(`  Acapela: ${events.length} events`);
  return events;
}

async function scrapeChapterArts(context) {
  console.log('Scraping Chapter Arts Centre...');
  const page = await context.newPage();
  const allRaw = [];

  for (let p = 1; p <= 5; p++) {
    const url = p === 1
      ? 'https://www.chapter.org/whats-on'
      : `https://www.chapter.org/whats-on?page=${p}`;
    await gotoAndSettle(page, url, 'article');

    const pageEvents = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('article')).map(item => {
        const titleEl = item.querySelector('h2,h3,h4,.title');
        const dateEl  = item.querySelector('time,[class*="date"],[datetime]');
        const linkEl  = item.querySelector('a[href]');
        const img     = item.querySelector('img[src],img[data-src],img[data-lazy]');
        const catEl   = item.querySelector('[class*="category"],[class*="tag"],[class*="genre"]');
        const raw     = img?.getAttribute('src') || img?.getAttribute('data-src') || '';
        const title   = titleEl?.innerText?.trim() || '';
        if (!title) return null;
        return {
          title,
          date:     dateEl?.innerText?.trim() || dateEl?.getAttribute('datetime') || '',
          url:      linkEl?.href || '',
          imageUrl: raw && !raw.startsWith('data:') ? raw : '',
          category: catEl?.innerText?.trim() || '',
        };
      }).filter(Boolean);
    });

    if (pageEvents.length === 0) break;
    allRaw.push(...pageEvents);
  }

  await page.close();

  // Deduplicate by URL, filter junk, clean titles
  const seen = new Set();
  const events = allRaw
    .filter(e => {
      const key = e.url || e.title;
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .filter(e => !isChapterJunk(e))
    .map(e => ({
      title:     (e.title).replace(/[\u00a0\u200b\u202f\ufeff]/g, ' ').replace(/\s+/g, ' ').trim(),
      date:      e.date,
      url:       e.url,
      venue:     'Chapter Arts Centre',
      scrapedAt: new Date().toISOString(),
      imageUrl:  e.imageUrl,
      category:  e.category,
    }));

  console.log(`  Chapter Arts: ${events.length} events`);
  return events;
}

async function scrapeCultVR(context) {
  console.log('Scraping CultVR...');
  const page = await context.newPage();
  const allRaw = [];

  for (let p = 1; p <= 5; p++) {
    const url = p === 1
      ? 'https://www.cultvr.cymru/whats-on/'
      : `https://www.cultvr.cymru/whats-on/page/${p}/`;
    await gotoAndSettle(page, url, 'article');

    const pageEvents = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('article.event,article.post,.event')).map(item => {
        const titleEl   = item.querySelector('h1,h2,h3,.entry-title');
        const dateEl    = item.querySelector('time[datetime],.event-date,[class*="date"]');
        const linkEl    = item.querySelector('a[href]');
        const img       = item.querySelector('img[src],img[data-src]');
        const excerptEl = item.querySelector('.entry-excerpt,.entry-summary,p');
        const raw       = img?.getAttribute('src') || img?.getAttribute('data-src') || '';
        return {
          title:       titleEl?.innerText?.trim() || '',
          date:        dateEl?.innerText?.trim() || '',
          datetime:    dateEl?.getAttribute('datetime') || '',
          url:         linkEl?.href || '',
          imageUrl:    raw && !raw.startsWith('data:') ? raw : '',
          description: excerptEl?.innerText?.trim().slice(0, 200) || '',
        };
      }).filter(e => e.title);
    });

    if (pageEvents.length === 0) break;
    allRaw.push(...pageEvents);
  }

  await page.close();

  // Parse DD/MM/YYYY dates and filter past events
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const DAY_NAMES   = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  const MONTH_NAMES = ['January','February','March','April','May','June','July',
                       'August','September','October','November','December'];

  const events = allRaw
    .map(e => {
      const raw = e.date || e.datetime || '';
      const m = raw.match(/(\d{2})\/(\d{2})\/(\d{4})/);
      let formatted = raw;
      let startDate = null;
      if (m) {
        const [, dd, mm, yyyy] = m;
        const d = new Date(Number(yyyy), Number(mm) - 1, Number(dd));
        if (!isNaN(d)) {
          formatted = `${DAY_NAMES[d.getDay()]}, ${Number(dd)} ${MONTH_NAMES[Number(mm)-1]} ${yyyy}`;
          startDate = d;
        }
      }
      return { ...e, _formatted: formatted, _startDate: startDate };
    })
    .filter(e => !e._startDate || e._startDate >= today)
    .map(({ _formatted, _startDate, datetime, ...e }) => ({
      title:       e.title,
      date:        _formatted,
      url:         e.url,
      venue:       'CultVR',
      scrapedAt:   new Date().toISOString(),
      imageUrl:    e.imageUrl,
      description: e.description,
    }));

  console.log(`  CultVR: ${events.length} events`);
  return events;
}
// ---------------------------------------------------------------------------
// Acapela / Chapter / CultVR helpers
// ---------------------------------------------------------------------------

function extractAcapelaStatus(title) {
  const m = title.match(/\s*[(-]?\s*(SOLD\s*OUT|SELLING\s*FAST|FEW\s*LEFT|LIMITED)\s*[)-]?\s*$/i);
  if (!m) return { cleanTitle: title.trim(), status: '' };
  return {
    cleanTitle: title.slice(0, m.index).trim(),
    status:     m[1].toUpperCase().replace(/\s+/g, ' '),
  };
}

function normaliseAcapelaDate(raw) {
  if (!raw) return '';
  const clean = raw.trim().replace(/(\d+)(?:st|nd|rd|th)\b/gi, '$1');
  const m = clean.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (!m) return raw;
  const dayNum   = parseInt(m[1], 10);
  const monthIdx = ['January','February','March','April','May','June','July',
                    'August','September','October','November','December']
                    .findIndex(mn => mn.toLowerCase() === m[2].toLowerCase());
  if (monthIdx === -1) return raw;
  const d = new Date(Number(m[3]), monthIdx, dayNum);
  if (isNaN(d)) return raw;
  return d.toLocaleDateString('en-GB', { weekday:'long', day:'numeric', month:'long', year:'numeric' });
}

const CHAPTER_NAV_URL_PATTERNS = [
  /\/about(\/|$)/, /\/hire(\/|$)/, /\/visit(\/|$)/,
  /\/support-us(\/|$)/, /\/guide\//, /\/food-drink(\/|$)/,
];
const CHAPTER_NAV_TITLES = new Set([
  'CINEMA','THEATRE','GALLERY','FOOD & DRINK','VISIT','HIRE','SUPPORT US','ABOUT',
]);

function isChapterJunk(e) {
  const title = (e.title || '').trim();
  const url   = (e.url   || '').trim();
  const date  = (e.date  || '').trim();
  if (CHAPTER_NAV_TITLES.has(title.toUpperCase())) return true;
  if (url && CHAPTER_NAV_URL_PATTERNS.some(p => p.test(url))) return true;
  if (/first name|last name|email address/i.test(date)) return true;
  if (!date && !e.imageUrl && /[.!?]$/.test(title)) return true;
  if (!date && /^[A-Z\s'':–-]+$/.test(title) && title.includes(':')) return true;
  return false;
}

// Clwb's host runs a bot filter that answers "Security Verification" (401, and
// 403 on repeat requests) to any client claiming to be a desktop browser: the
// shared context's spoofed "Chrome/131.0.0.0 ... Windows NT 10.0" string and
// Playwright's own HeadlessChrome default are both turned away, because neither
// matches the Sec-CH-UA version and platform Chromium really sends. A request
// that plainly says what it is gets the listing at 200. robots.txt is
// "Disallow:" with nothing listed, so the listing is ours to read — we only
// have to stop misdescribing ourselves to get it. This is why the venue went
// quiet after 2026-08-25 while every other scraper kept working.
const CLWB_UA = 'cardiff-gigs-scraper/1.0 (+https://github.com/J-Hughes-In/cardiff-gigs)';
const CLWB_SITEMAP = 'https://clwb.net/tm-events-sitemap.xml';
// The host answers 429 under load, so the fallback walks event pages one at a
// time with a pause between them rather than fanning out.
const CLWB_SITEMAP_DELAY_MS = 1_200;

/** A context that identifies itself consistently, as clwb.net requires. */
function newClwbContext(context) {
  return context.browser().newContext({
    userAgent: CLWB_UA,
    viewport: { width: 1365, height: 900 },
    locale: 'en-GB',
    timezoneId: 'Europe/London',
  });
}

/**
 * Last-resort source: the venue's own tm-events sitemap, then each event page.
 *
 * The listing is the only place that carries a date, so it stays primary. Event
 * pages give a title and a ticket link but no date of their own, and the two
 * ticket platforms differ: Fatsoma serves its event JSON-LD (startDate and all)
 * to a runner, while See Tickets answers 403 to this IP range whatever the
 * User-Agent, and See Tickets covers most of the venue's listings. So most rows
 * recovered this way cannot be dated at all.
 *
 * Every one of the events we hold has a date, and the merge in scrapeAll
 * replaces a venue wholesale once its scraper returns anything, so emitting
 * undated rows would overwrite good events with worse ones. A row is therefore
 * only emitted when it has both a title and a date; if that leaves nothing, the
 * caller raises instead and the previous events are kept. Should the venue ever
 * publish dates on its event pages, this starts contributing on its own.
 */
async function scrapeClwbFromSitemap(context) {
  console.log('  Clwb: listing unavailable, trying the tm-events sitemap...');
  let xml;
  try {
    const res = await axios.get(CLWB_SITEMAP, {
      headers: { 'User-Agent': CLWB_UA, Accept: 'application/xml,text/xml,*/*' },
      timeout: 20_000,
    });
    xml = String(res.data);
  } catch (e) {
    console.log(`  Clwb sitemap unreachable: ${e.message}`);
    return [];
  }

  const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map((m) => m[1].trim())
    .filter((u) => /\/events\/[^/]+\/?$/.test(u));
  console.log(`  Clwb sitemap: ${urls.length} event page(s)`);
  if (!urls.length) return [];

  const ctx = await newClwbContext(context);
  const page = await ctx.newPage();
  const out = [];
  let undated = 0;

  try {
    for (const url of urls) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        const ev = await page.evaluate(() => {
          const meta = (p) =>
            document.querySelector(`meta[property="${p}"], meta[name="${p}"]`)?.content?.trim() || '';

          let ld = null;
          for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
            try {
              (function walk(n, d) {
                if (!n || typeof n !== 'object' || d > 10 || ld) return;
                if (Array.isArray(n)) { n.forEach((x) => walk(x, d + 1)); return; }
                if ([].concat(n['@type'] || []).some((t) => /Event$/.test(String(t)))) { ld = n; return; }
                for (const v of Object.values(n)) if (v && typeof v === 'object') walk(v, d + 1);
              })(JSON.parse(s.textContent), 0);
            } catch { /* ignore a malformed block */ }
          }

          // The page titles itself "<Event> - Clwb Ifor Bach", and its first h1
          // is the venue's own name, so the event's h1 is the second one.
          const ogTitle = meta('og:title').replace(/\s*[-–]\s*Clwb Ifor Bach\s*$/i, '').trim();
          const h1s = [...document.querySelectorAll('h1')]
            .map((h) => h.innerText.trim())
            .filter((t) => t && !/^clwb ifor bach$/i.test(t));

          const ticket = [...document.querySelectorAll('a[href*="seetickets"], a[href*="fatsoma"]')]
            .map((a) => a.href)
            // Every page carries the venue's generic box-office and Fatsoma
            // profile links; only a per-event link is worth keeping.
            .filter((h) => !/\/search\/all|\/p\/clwb-ifor-bach/i.test(h))[0] || '';

          return {
            title: (ld && typeof ld.name === 'string' && ld.name.trim()) || ogTitle || h1s[0] || '',
            date: document.querySelector('p.date-translate, .date-translate, .event-date')?.innerText?.trim()
               || (ld && typeof ld.startDate === 'string' ? ld.startDate : ''),
            ticketUrl: ticket,
            imageUrl: meta('og:image'),
          };
        });

        if (ev.title && ev.date) {
          out.push({
            title: ev.title,
            date: ev.date,
            details: '',
            url: ev.ticketUrl || url,
            venue: 'Clwb Ifor Bach',
            scrapedAt: new Date().toISOString(),
            ...(ev.imageUrl ? { imageUrl: ev.imageUrl } : {}),
          });
        } else if (ev.title) {
          undated++;
        }
      } catch { /* one unreachable event page shouldn't sink the fallback */ }

      await new Promise((r) => setTimeout(r, CLWB_SITEMAP_DELAY_MS));
    }
  } finally {
    await page.close().catch(() => {});
    await ctx.close().catch(() => {});
  }

  console.log(`  Clwb sitemap fallback: ${out.length} usable, ${undated} without a date (skipped)`);
  return out;
}

async function scrapeClwb(context) {
  console.log('Scraping Clwb Ifor Bach...');
  // Own context: the shared one's spoofed UA is refused here, and changing the
  // UA on a shared context would alter every other venue's requests too.
  const ctx = await newClwbContext(context);
  const page = await ctx.newPage();

  try {
    let loaded = false;
    for (let attempt = 1; attempt <= 3 && !loaded; attempt++) {
      await page.goto('https://clwb.net/whats-on/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      loaded = await page
        .waitForSelector('#eventsListings li.grid-item', { state: 'attached', timeout: 20_000 })
        .then(() => true)
        .catch(() => false);
      if (!loaded) {
        const status = await page.evaluate(() => document.title).catch(() => '');
        console.log(`  Clwb attempt ${attempt} returned no event list (page title: "${status}"), retrying...`);
        await page.waitForTimeout(5_000 * attempt);
      }
    }

    if (!loaded) {
      await page.close();
      await ctx.close();
      console.log(
        '::warning title=Clwb listing unreadable::clwb.net returned no event list. ' +
        'If the page title read "Security Verification", its bot filter is refusing ' +
        'this client — check CLWB_UA still describes us accurately.'
      );
      const viaSitemap = await scrapeClwbFromSitemap(context);
      if (viaSitemap.length) return viaSitemap;
      throw new Error('Clwb: no event list after 3 attempts, and the sitemap fallback produced no dated events');
    }

    const events = await page.evaluate(() => {
      function extractItem(item) {
        let imageUrl = '';
        const img = item.querySelector('figure img, .grid-item-image img, img[src], img[data-src], img[data-lazy-src]');
        if (img) {
          const raw = img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || '';
          if (raw && !raw.startsWith('data:')) {
            try { imageUrl = new URL(raw, location.href).href; } catch { imageUrl = raw.trim(); }
          }
        }
        const title = item.querySelector('h3.grid-item-title, h2, h3, .tribe-event-url, .event-title')?.innerText?.trim() || '';
        const dateEl = item.querySelector(
          'p.grid-item-support.date-translate, p.date-translate, .tribe-event-date-start, time, .event-date, span[class*="date"]'
        );
        const details = Array.from(item.querySelectorAll('p.grid-item-support:not(.date-translate)'))
          .map(p => p.innerText.trim()).filter(Boolean).join(' • ');
        const url =
          item.querySelector('a.tickets-button, a[href*="seetickets"], a[href*="fatsoma"], figure a, .grid-item-image a')?.href ||
          item.querySelector('a.url, a[href*="/event"]')?.href ||
          item.querySelector('a[href^="http"]')?.href || '';
        return {
          title,
          date: dateEl?.innerText?.trim() || dateEl?.getAttribute('datetime') || '',
          details,
          url,
          venue: 'Clwb Ifor Bach',
          scrapedAt: new Date().toISOString(),
          ...(imageUrl ? { imageUrl } : {}),
        };
      }

      const strategies = [
        '#eventsListings li.grid-item',
        'li.grid-item',
        'article.type-tribe_events',
        '.tribe-events-pro-grid__event',
        '.tribe-common-l-container article',
        'article[class*="event"]',
        '.event-item',
      ];

      for (const sel of strategies) {
        const items = Array.from(document.querySelectorAll(sel));
        if (items.length > 0) return items.map(extractItem).filter(e => e.title);
      }
      return [];
    });

    await page.close();
    await ctx.close();

    // The listing can load while yielding nothing usable if its markup changes;
    // fall back rather than reporting an empty success and wiping the venue.
    if (!events.length) {
      console.log(
        '::warning title=Clwb listing empty::clwb.net served the listing but no events ' +
        'could be read from it — its markup has probably changed.'
      );
      const viaSitemap = await scrapeClwbFromSitemap(context);
      if (viaSitemap.length) return viaSitemap;
      throw new Error('Clwb listing loaded but produced no events, and the sitemap fallback produced no dated events');
    }

    console.log(`  Clwb: ${events.length} events`);
    return events;
  } catch (e) {
    await page.close().catch(() => {});
    await ctx.close().catch(() => {});
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

function normalizeUrlForDedupe(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    u.hash = '';
    u.search = '';
    const path = (u.pathname || '/').replace(/\/+$/, '') || '/';
    return `${u.protocol}//${u.hostname.toLowerCase()}${path}`.toLowerCase();
  } catch { return s.split('?')[0].split('#')[0].replace(/\/+$/, '').trim().toLowerCase(); }
}

function normalizeTitleForDedupe(t) {
  return String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

const GENERIC_LISTING_URLS = new Set([
  normalizeUrlForDedupe('https://www.thegate.org.uk/whats-on'),
]);

function isGenericListingUrl(normalizedUrl) {
  if (GENERIC_LISTING_URLS.has(normalizedUrl)) return true;
  if (/paradise-garden\.co\.uk\/events\/[a-z]+\d{4}$/.test(normalizedUrl)) return true;
  // Stage & Stem: monthly events all share the generic book-a-table link, and
  // "tickets soon" rows fall back to the listing page.
  if (/stageandstem\.com\/(book-a-table|whats-on)/.test(normalizedUrl)) return true;
  return false;
}

function eventDedupeKey(ev) {
  const url = typeof ev.url === 'string' ? ev.url.trim() : '';
  const nu = normalizeUrlForDedupe(url);
  if (nu && /^https?:\/\//i.test(url) && !isGenericListingUrl(nu)) return `url:${nu}`;
  const title = normalizeTitleForDedupe(ev.title);
  const date = String(ev.date || ev.eventStartDate || '').trim().toLowerCase();
  const venue = String(ev.venue || '').trim().toLowerCase();
  return `meta:${title}|${date}|${venue}`;
}

function dedupeEventsPreservingOrder(events) {
  const seen = new Set();
  const out = [];
  let dropped = 0;
  for (const ev of events) {
    const k = eventDedupeKey(ev);
    if (seen.has(k)) { dropped++; continue; }
    seen.add(k);
    out.push(ev);
  }
  return { events: out, dropped };
}

function findDuplicateEventGroups(events) {
  if (!Array.isArray(events)) return [];
  const map = new Map();
  for (let i = 0; i < events.length; i++) {
    const k = eventDedupeKey(events[i]);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(i);
  }
  return [...map.entries()].filter(([, idxs]) => idxs.length > 1).map(([key, indices]) => ({ key, indices }));
}

function summarizeEventLine(ev, index) {
  const bits = [
    typeof index === 'number' ? `[${index}]` : '',
    (ev.title || '(no title)').slice(0, 80),
    ev.date ? `— ${String(ev.date).slice(0, 60)}` : '',
    ev.venue ? `@ ${ev.venue}` : '',
    ev.url ? `<${String(ev.url).slice(0, 90)}${String(ev.url).length > 90 ? '…' : ''}>` : '',
  ];
  return bits.filter(Boolean).join(' ');
}

function printDuplicateReview(events) {
  const groups = findDuplicateEventGroups(events);
  if (!groups.length) {
    console.log(`No duplicates among ${events.length} events.`);
    return { groups: [], redundant: 0 };
  }
  let redundant = 0;
  console.log(`\nDuplicate review: ${groups.length} group(s) among ${events.length} events\n`);
  for (let g = 0; g < groups.length; g++) {
    const { key, indices } = groups[g];
    redundant += indices.length - 1;
    console.log(`--- Group ${g + 1} (${indices.length} rows) ${key.slice(0, 120)}`);
    for (const i of indices) console.log(`  ${summarizeEventLine(events[i], i)}`);
    console.log('');
  }
  console.log(`Summary: ${redundant} redundant row(s) could be dropped.`);
  return { groups, redundant };
}

// ---------------------------------------------------------------------------
// Main scrape orchestration
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Llandaff Cathedral — sourced from ents24.com venue page
// ---------------------------------------------------------------------------
async function scrapeLlandaffCathedral(context) {
  console.log('Scraping Llandaff Cathedral...');
  const page = await context.newPage();
  const BASE = 'https://www.ents24.com';

  await gotoAndSettle(page, `${BASE}/cardiff-events/llandaff-cathedral`, 'li.strip');
  await new Promise(r => setTimeout(r, 2_000));

  const listings = await page.evaluate((base) => {
    return Array.from(document.querySelectorAll('li.strip')).map(li => {
      const timeEl   = li.querySelector('time[datetime]');
      const whatEl   = li.querySelector('.what.text-bold');
      const perfEl   = li.querySelector('.what.text-bold .text-dull');
      const linkEl   = li.querySelector('a.what-and-where');
      const ctaEl    = li.querySelector('.going-cta a');

      const cancelled = ctaEl?.textContent?.trim().toLowerCase() === 'cancelled';
      const relHref   = linkEl?.getAttribute('href') || '';

      // Strip the performer span text from the title
      const performerName = perfEl?.textContent?.trim() || '';
      let title = whatEl?.textContent?.trim() || '';
      if (performerName) title = title.replace(performerName, '').trim();

      return {
        date:          timeEl?.getAttribute('datetime') || '',
        title,
        performerName,
        url:           relHref ? base + relHref : '',
        cancelled,
      };
    }).filter(e => e.title && !e.cancelled && e.date);
  }, BASE);

  // Visit each event page for start time, image and description
  const events = [];
  for (const item of listings) {
    try {
      await gotoAndSettle(page, item.url, 'main.event-page', { timeout: 15_000 });
      await new Promise(r => setTimeout(r, 1_000));

      const detail = await page.evaluate(() => {
        // Time: look for "at HH:MMpm" pattern in the date/time block
        const dateBlock = document.querySelector('.bg-card');
        const timeMatch = dateBlock?.textContent?.match(/at\s+(\d{1,2}:\d{2}(?:am|pm))/i);
        const startTime = timeMatch ? timeMatch[1] : '';

        // Description
        const descEl = document.querySelector('.bg-dank-card .space-y-4');
        const description = descEl?.innerText?.trim() || '';

        // Image
        const imgEl = document.querySelector('picture source[srcset], .entity img[src]');
        const imageUrl = imgEl?.getAttribute('srcset')?.split('?')[0] ||
                         imgEl?.getAttribute('src')?.split('?')[0] || '';

        return { startTime, description, imageUrl };
      });

      events.push({
        title:          item.title,
        date:           item.date,
        startTime:      detail.startTime,
        venue:          'Llandaff Cathedral',
        url:            item.url,
        description:    detail.description,
        imageUrl:       detail.imageUrl,
        performerNames: item.performerName ? [item.performerName] : [],
        scrapedAt:      new Date().toISOString(),
      });
    } catch (e) {
      console.log(`  Llandaff Cathedral: skipping ${item.title} — ${e.message.split('\n')[0]}`);
    }
  }

  await page.close();
  console.log(`  Llandaff Cathedral: ${events.length} events`);
  return events;
}

// ---------------------------------------------------------------------------
// Paradise Garden
// ---------------------------------------------------------------------------
//
// Paradise Garden publishes one Squarespace page per month
// (/events/november2026) as a hand-typed text block, and the markup changes
// from month to month. Layouts seen so far:
//
//   nov 2025      <h3>sat 1</h3> <p>title</p> <p>dj - genres</p>
//   dec 2025      <h3>wed 3: title</h3> <p>live - genres</p>
//   jan–jul 2026  <h4|p>fri 9</h4|p> <h3>title</h3> <h3>2nd title</h3>
//                 <p|h4>dj - genres</p|h4>, plus named days ("good friday")
//   aug 2026 on   all <p>: date, title wrapped over several lines, genre
//                 line, then an empty <p> between events
//
// So the parser ignores tags as far as possible: it flattens the block into
// lines and classifies each line by its text (date / genre / continuation /
// blank separator). Tags are only used as a hint when the page has them: a
// heading inside a day starts a new event. test/paradise-garden.test.js runs
// it against a snapshot of every archived month.

const PG_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'];

const PG_WEEKDAYS = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2,
  wed: 3, weds: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5, sat: 6, saturday: 6,
};
const PG_WEEKDAY_RE = '(?:mon|tue|tues|wed|weds|thu|thur|thurs|fri|sat|sun)(?:day|nesday|sday|rsday|urday)?';

// "wed 3", "thur 14th", "sat 4:", "fri 5 (new distraktions)", "wed 3: ffondŵ",
// "friday 5th - title", "5 fri" (day first).
const PG_DATE_LINE_RE = new RegExp(
  `^(?:(${PG_WEEKDAY_RE})\\.?,?\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(${PG_WEEKDAY_RE})\\.?)` +
  `(?![:.]\\d)(?=$|[\\s:.,\\-–—(])\\s*[:.,\\-–—]?\\s*(.*)$`,
  'i'
);

// Named days with no number. Fixed dates as [month, day]; for the rest the
// weekday inside the name ("good friday") resolves to the next such day.
const PG_FIXED_DAYS = [
  [/^hallowe'?en\b/i, [10, 31]],
  [/^christmas eve\b/i, [12, 24]],
  [/^christmas( day)?\b/i, [12, 25]],
  [/^boxing day\b/i, [12, 26]],
  [/^new year'?s eve\b|^nye\b/i, [12, 31]],
  [/^new year'?s day\b/i, [1, 1]],
  [/^st\.? david'?s day\b/i, [3, 1]],
  [/^valentine'?s( day)?\b/i, [2, 14]],
];

// Lines that describe the event rather than name it: "dj - house", "live – folk".
const PG_GENRE_LINE_RE = /^(?:dj|djs|dj set|live|live music|market|film|talk|workshop|quiz|comedy|club|party|social)\s*[-–—:\/]/i;

// Not events: opening hours, closures, private bookings, drinks offers.
const PG_SKIP_TITLE_RE = /^(?:private\s+(?:hire|party|event|booking)|closed\b|open from\b|open\s+\d|two-for|2\s*for|2-4-|happy hour)|[:\-–—]\s*closed\s*$|\bcocktails (?:from|until)\b/i;

function pgPad(n) { return String(n).padStart(2, '0'); }

/**
 * Parse one month's page into [{ dateStr, title, description }].
 * `html` may be the whole page or just the content block.
 */
function parseParadiseGardenMonth(html, { year: pageYear, month: pageMonth }) {
  const $ = cheerio.load(html);
  // A page can run into the next month under a heading like "february".
  let year = pageYear;
  let month = pageMonth;

  // Turn <br> into line breaks so wrapped text inside one <p> splits too.
  $('br').replaceWith('\n');

  const LINE_TAGS = 'h1,h2,h3,h4,h5,h6,p,li';
  const blockLines = (block) => {
    const lines = [];
    $(block).find(LINE_TAGS).each((_, el) => {
      if ($(el).find(LINE_TAGS).length) return; // only leaf text elements
      const tag = el.tagName.toLowerCase();
      const parts = $(el).text().split('\n').map((s) => s.replace(/\s+/g, ' ').trim());
      if (parts.every((p) => !p)) { lines.push({ tag, text: '' }); return; }
      for (const p of parts) if (p) lines.push({ tag, text: p });
    });
    return lines;
  };

  // The listing is whichever text block has the most date lines.
  let lines = [];
  let bestDates = 0;
  $('.sqs-html-content').each((_, block) => {
    const ls = blockLines(block);
    const n = ls.filter((l) => PG_DATE_LINE_RE.test(l.text)).length;
    if (n > bestDates) { bestDates = n; lines = ls; }
  });
  if (!bestDates) {
    // Not a Squarespace block (or a new wrapper): fall back to the whole body.
    lines = blockLines($('body').length ? $('body') : $.root());
  }

  const events = [];
  let day = null;        // { y, m, d } of the current date heading
  let segments = [];     // events being assembled for the current day
  let seg = null;        // { titleLines: [], descLines: [], titleClosed }

  const newSeg = () => { seg = { titleLines: [], descLines: [], titleClosed: false, afterGenre: false }; segments.push(seg); };
  const flushDay = () => {
    if (day) {
      for (const s of segments) {
        let title = s.titleLines.join(' ').replace(/\s+/g, ' ').trim();
        const descLines = [...s.descLines];
        // Genre run on after the title on the same line: "... & willow dj - house, acid"
        const tail = title.match(/\s((?:live\s*(?:&|and)\s*dj|dj set|djs|dj|live)\s*[-–—]\s.*)$/i);
        if (tail && tail.index > 0) {
          descLines.unshift(tail[1]);
          title = title.slice(0, tail.index);
        }
        title = title.replace(/[\s,:;&+–—-]+$/, '').trim();
        if (!title || PG_SKIP_TITLE_RE.test(title)) continue;
        events.push({
          dateStr: `${day.y}-${pgPad(day.m)}-${pgPad(day.d)}`,
          title,
          description: descLines.join('\n').trim(),
        });
      }
    }
    segments = [];
    seg = null;
  };
  const startDay = (y, m, d) => { flushDay(); day = { y, m, d }; };

  const nextWeekday = (wd) => {
    // Next date in this month with weekday `wd`, after the current day (or from the 1st).
    const startD = day && day.m === month && day.y === year ? day.d + 1 : 1;
    for (let d = startD; d <= 31; d++) {
      const dt = new Date(Date.UTC(year, month - 1, d));
      if (dt.getUTCMonth() !== month - 1) break;
      if (dt.getUTCDay() === wd) return d;
    }
    return null;
  };

  const isContinuation = (prev, text) =>
    /[,&+:\/]$|\s(?:w\/|with|and|x|vs\.?|feat\.?|ft\.?)$/i.test(prev) ||
    /^(?:w\/|with\s|&|\+|and\s|x\s|feat\.?\s|ft\.?\s)/i.test(text);

  for (const { tag, text } of lines) {
    if (!text) { seg = null; continue; }                      // blank line ends an event
    if (/events at paradise garden/i.test(text)) continue;     // page heading

    // ── Month heading ("february", "march 2026") ──
    const mh = text.toLowerCase().match(/^([a-z]+)(?:\s+(\d{4}))?:?$/);
    const mhIdx = mh ? PG_MONTHS.indexOf(mh[1]) : -1;
    if (mhIdx >= 0) {
      flushDay();
      day = null;
      const m = mhIdx + 1;
      year = mh[2] ? Number(mh[2]) : (m < month ? year + 1 : year);
      month = m;
      continue;
    }

    // ── Date line ──
    const dm = text.match(PG_DATE_LINE_RE);
    if (dm) {
      const d = Number(dm[2] || dm[3]);
      if (d >= 1 && d <= 31) {
        // Numbers wrapping round ("thur 30" then "fri 1") with no month
        // heading means the page has run into next month.
        if (day && day.y === year && day.m === month && d < day.d - 7) {
          month = month === 12 ? 1 : month + 1;
          if (month === 1) year += 1;
        }
        // Weekday and number disagree ("sun 25" when the 25th is a Wednesday):
        // trust the weekday if it lands within 3 days and after the previous date.
        const wdName = (dm[1] || dm[4] || '').toLowerCase();
        const wantWd = PG_WEEKDAYS[wdName] ?? PG_WEEKDAYS[wdName.replace(/(day|nesday|sday|rsday|urday)$/, '')];
        let dd = d;
        if (wantWd != null && new Date(Date.UTC(year, month - 1, d)).getUTCDay() !== wantWd) {
          const after = day && day.y === year && day.m === month ? day.d : 0;
          for (const off of [-1, 1, -2, 2, -3, 3]) {
            const c = d + off;
            const cd = new Date(Date.UTC(year, month - 1, c));
            if (c > after && cd.getUTCMonth() === month - 1 && cd.getUTCDay() === wantWd) { dd = c; break; }
          }
        }
        startDay(year, month, dd);
        const rest = (dm[5] || '').replace(/^\(.*?\)\s*/, '').trim();
        if (rest) { newSeg(); seg.titleLines.push(rest); }
        continue;
      }
    }

    // ── Weekday list with no numbers ("fri, sat & sun") → the next such first day ──
    const wdList = text.toLowerCase().match(new RegExp(`^(${PG_WEEKDAY_RE})\\.?(?:\\s*(?:,|&|\\+|and|-|–|to)\\s*${PG_WEEKDAY_RE}\\.?)+:?$`));
    if (wdList) {
      const first = wdList[1].replace(/(day|nesday|sday|rsday|urday)$/, '');
      const wd = PG_WEEKDAYS[first] ?? PG_WEEKDAYS[wdList[1]];
      const d = wd != null ? nextWeekday(wd) : null;
      if (d) { startDay(year, month, d); continue; }
    }

    // ── Named day ("good friday", "halloween", "easter sunday") ──
    const short = text.split(/\s+/).length <= 4 && !/\d/.test(text);
    if (short) {
      const fixed = PG_FIXED_DAYS.find(([re]) => re.test(text));
      if (fixed) {
        const [fm, fd] = fixed[1];
        // A fixed day from an adjacent month (halloween on the november page).
        const fy = fm === 12 && month === 1 ? year - 1 : fm === 1 && month === 12 ? year + 1 : year;
        startDay(fy, fm, fd);
        continue;
      }
      const wdMatch = text.toLowerCase().match(new RegExp(`\\b(${Object.keys(PG_WEEKDAYS).join('|')})\\b`));
      if (wdMatch && /^(?:good|easter|holy|bank|black|super|shrove|ash|palm|maundy|pancake)\b/i.test(text)) {
        const d = nextWeekday(PG_WEEKDAYS[wdMatch[1]]);
        if (d) { startDay(year, month, d); continue; }
      }
    }

    if (!day) continue; // intro text before the first date

    // ── Event body ──
    const isHeading = /^h[1-6]$/.test(tag);
    const isGenre = PG_GENRE_LINE_RE.test(text);

    if (isGenre) {
      if (!seg) newSeg();
      seg.descLines.push(text);
      seg.titleClosed = true;
      seg.afterGenre = true;
      continue;
    }

    // A title-level heading (h3, or any heading when the page uses headings
    // for titles) starts a new event within the day, unless it continues one.
    if (isHeading && tag !== 'h4' && tag !== 'h5' && tag !== 'h6') {
      const prev = seg && seg.titleLines[seg.titleLines.length - 1];
      if (seg && !seg.titleClosed && prev && isContinuation(prev, text)) seg.titleLines.push(text);
      else { newSeg(); seg.titleLines.push(text); }
      continue;
    }

    if (!seg) { newSeg(); seg.titleLines.push(text); continue; }

    // After a genre line, a fresh line is the day's next event
    // ("early: band / live - rock / from 9.30pm: dj / dj - house"), unless it
    // carries on the line-up ("w/ ...") or is an aside ("(invite only)").
    if (seg.afterGenre && !/^(?:w\/|with\s|&|\+|and\s|\()/i.test(text)) {
      newSeg(); seg.titleLines.push(text); continue;
    }

    const prev = seg.titleLines[seg.titleLines.length - 1];
    if (!seg.titleClosed && prev && isContinuation(prev, text)) {
      seg.titleLines.push(text);
    } else if (!seg.titleLines.length) {
      seg.titleLines.push(text);
    } else {
      seg.descLines.push(text);
      seg.titleClosed = true;
    }
  }
  flushDay();

  return events;
}

/** Month pages to scrape: from the /events index, falling back to this + next month. */
function paradiseGardenMonthSlugs(indexHtml, now = new Date()) {
  const curKey = now.getFullYear() * 12 + now.getMonth();
  const found = new Map();
  if (indexHtml) {
    const $ = cheerio.load(indexHtml);
    $('a[href]').each((_, a) => {
      const href = $(a).attr('href') || '';
      const m = href.match(/\/events\/([a-z]+)[-_]?(\d{4})\/?(?:[?#].*)?$/i);
      if (!m) return;
      const mi = PG_MONTHS.findIndex((name) => name.startsWith(m[1].toLowerCase().slice(0, 3)));
      if (mi < 0) return;
      const key = Number(m[2]) * 12 + mi;
      if (key < curKey || key > curKey + 3) return;
      found.set(key, { path: href.replace(/^https?:\/\/[^/]+/i, '').replace(/[?#].*$/, ''), year: Number(m[2]), month: mi + 1 });
    });
  }
  for (const key of [curKey, curKey + 1]) {
    if (!found.has(key)) {
      const y = Math.floor(key / 12), mi = key % 12;
      found.set(key, { path: `/events/${PG_MONTHS[mi]}${y}`, year: y, month: mi + 1 });
    }
  }
  return [...found.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}

async function scrapeParadiseGarden(context) {
  console.log('Scraping Paradise Garden...');
  const ORIGIN = 'https://www.paradise-garden.co.uk';
  const get = async (url) => {
    const res = await context.request.get(url, { timeout: 45_000 });
    if (!res.ok()) throw Object.assign(new Error(`HTTP ${res.status()}`), { status: res.status() });
    return res.text();
  };

  let indexHtml = '';
  try { indexHtml = await get(`${ORIGIN}/events`); }
  catch (err) { console.warn(`  Paradise Garden: could not load /events index: ${err.message}`); }

  const events = [];
  for (const { path: monthPath, year, month } of paradiseGardenMonthSlugs(indexHtml)) {
    const url = `${ORIGIN}${monthPath}`;
    try {
      const html = await get(url);
      const parsed = parseParadiseGardenMonth(html, { year, month });

      // First gallery image on the page — used for all events this month.
      const $ = cheerio.load(html);
      const img = $('.gallery-grid-item img, figure[class*="gallery"] img, [class*="gallery-grid"] img, .sqs-gallery img').first();
      const imageUrl = (img.attr('data-image') || img.attr('data-src') || img.attr('src') || '').split('?format=')[0];

      const todayStr = new Date().toISOString().slice(0, 10);
      for (const ev of parsed) {
        if (ev.dateStr < todayStr) continue;
        events.push({
          title: ev.title,
          date: ev.dateStr,
          eventStartDate: ev.dateStr,
          description: ev.description || '',
          venue: 'Paradise Garden',
          url,
          ...(imageUrl ? { imageUrl } : {}),
          scrapedAt: new Date().toISOString(),
        });
      }
      console.log(`  Paradise Garden: ${parsed.length} events parsed from ${monthPath}`);
      if (!parsed.length && /\b(?:mon|tue|wed|thu|fri|sat|sun)\w*\s+\d{1,2}\b/i.test(cheerio.load(html)('body').text())) {
        console.warn(`  Paradise Garden: ${monthPath} has date-like text but nothing parsed — the layout may have changed again`);
      }
    } catch (err) {
      if (err.status === 404) console.log(`  Paradise Garden: ${monthPath} not published yet`);
      else console.warn(`  Paradise Garden: failed to scrape ${url}: ${err.message}`);
    }
  }

  console.log(`  Paradise Garden: ${events.length} upcoming events`);
  return events;
}

// ---------------------------------------------------------------------------
// Stage & Stem
// ---------------------------------------------------------------------------

async function scrapeStageAndStem(context) {
  console.log('Scraping Stage & Stem...');
  const LISTING_URL = 'https://www.stageandstem.com/whats-on.html';
  const page = await context.newPage();
  await gotoAndSettle(page, LISTING_URL, 'div.event-row');
  await new Promise((r) => setTimeout(r, 1_500));

  const rows = await page.evaluate((listingUrl) => {
    const clean = (t) => (t || '').replace(/ /g, ' ').trim();
    return Array.from(document.querySelectorAll('.events-list .event-row, div.event-row')).map((item) => {
      const href = item.querySelector('.event-row-action a.btn[href]')?.href || '';
      const priceEl = item.querySelector('.event-row-price');
      return {
        day:       clean(item.querySelector('.event-row-day')?.textContent),
        monthYear: clean(item.querySelector('.event-row-month')?.textContent), // e.g. "Oct 2026"
        tag:       clean(item.querySelector('.event-row-tag')?.textContent),
        title:     clean(item.querySelector('.event-row-name')?.textContent),
        // textContent (not innerText) keeps the blank-line paragraph breaks intact
        description: clean(item.querySelector('.event-row-detail')?.textContent)
          .replace(/\n{3,}/g, '\n\n'),
        priceText: clean(priceEl?.textContent),
        categories: clean(item.getAttribute('data-category')),
        ticketsSoon: item.classList.contains('tickets-soon') ||
          !!item.querySelector('.btn--disabled'),
        url: href || listingUrl,
      };
    }).filter((r) => r.title && r.day && r.monthYear);
  }, LISTING_URL);

  await page.close();

  const seen = new Set();
  const events = [];
  for (const r of rows) {
    const mo = parseMonthToken(r.monthYear.split(/\s+/)[0]);
    const yearM = r.monthYear.match(/\d{4}/);
    const day = Number(r.day);
    if (mo < 0 || !yearM || !day) continue;
    const iso = `${yearM[0]}-${String(mo + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

    // Same title on the same date twice = duplicate row on the page.
    const key = `${r.title.toLowerCase()}|${iso}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const ev = {
      title: r.title,
      date: iso,
      eventStartDate: iso,
      description: r.description,
      venue: 'Stage & Stem',
      url: r.url,
      scrapedAt: new Date().toISOString(),
    };
    if (r.tag) ev.subcategory = r.tag;
    if (r.categories) ev.eventKeywords = r.categories;

    // inferPrimaryCategory only needs a nudge for the two it can't see in the text
    const cats = r.categories.toLowerCase();
    if (/\blive music\b/.test(cats)) ev.category = 'Music';
    else if (/\bkids\b/.test(cats)) ev.category = 'Family';

    // "From £5.50", "£5 includes Popcorn!", "From £52 Per Head"
    const pm = r.priceText.match(/£\s*(\d+(?:\.\d+)?)/);
    if (pm) {
      ev.ticketPriceFrom = Number(pm[1]);
      ev.ticketCurrency = 'GBP';
      ev.ticketPriceLabel = /per\s+head/i.test(r.priceText) ? `from £${pm[1]} per head`
        : /^from/i.test(r.priceText) ? `from £${pm[1]}` : `£${pm[1]}`;
    }

    if (r.ticketsSoon) ev.availability = 'TICKETS AVAILABLE SOON';

    events.push(ev);
  }

  console.log(`  Stage & Stem: ${events.length} events`);
  return events;
}

// ---------------------------------------------------------------------------
// Per-venue result sanity check
// ---------------------------------------------------------------------------

/** Venues with fewer previous events than this are too small to judge. */
const VENUE_DROP_MIN_BASELINE = 15;
/** Warn when a venue returns less than this share of its previous count. */
const VENUE_DROP_RATIO = 0.5;

function countEventsByVenue(events) {
  const counts = new Map();
  for (const ev of events) {
    const venue = String(ev.venue || '').trim();
    if (!venue) continue;
    counts.set(venue, (counts.get(venue) || 0) + 1);
  }
  return counts;
}

/**
 * Log a GitHub Actions warning annotation for any venue whose fresh event
 * count collapsed relative to the previous scrape. A broken listing page
 * usually still yields its first page of results, so the scrape looks
 * successful — this is the signal that it wasn't.
 */
function reportVenueCountDrops(previousEvents, freshEvents) {
  const prevCounts = countEventsByVenue(previousEvents);
  const freshCounts = countEventsByVenue(freshEvents);
  for (const [venue, freshCount] of freshCounts) {
    const prevCount = prevCounts.get(venue) || 0;
    if (prevCount < VENUE_DROP_MIN_BASELINE) continue;
    if (freshCount >= prevCount * VENUE_DROP_RATIO) continue;
    console.log(
      `::warning title=Venue event count dropped::${venue}: scraped ${freshCount} ` +
      `events, down from ${prevCount} in the previous run. The listing page or its ` +
      `pagination has probably changed — check the scraper before trusting this run.`
    );
  }
}

// ---------------------------------------------------------------------------
// Run status report
// ---------------------------------------------------------------------------

const STATUS_FILE = 'status.json';

/**
 * Write a per-scraper account of the run to status.json.
 *
 * A failing scraper is not visible in events.json: scrapeAll deliberately keeps
 * a venue's previous events when its scraper returns nothing, so the venue
 * still looks populated and its count does not move. Clwb was refused by the
 * site from 2026-08-25 and nothing showed it for two and a half months. This
 * file is the place that shows it.
 *
 * `lastSuccess` carries forward from the previous status.json whenever a
 * scraper does not succeed, so the file says how long a venue has been quiet
 * rather than only that it is quiet right now.
 */
function writeStatusReport({
  selectedScrapers, runStats, failedScrapers, previousEvents, finalEvents,
  newCount, partial, runStartedAt,
}) {
  let prevStatus = {};
  if (fs.existsSync(STATUS_FILE)) {
    try { prevStatus = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')) || {}; } catch { /* rebuild from scratch */ }
  }
  const prevByScraper = new Map(
    (Array.isArray(prevStatus.venues) ? prevStatus.venues : []).map((v) => [v.scraper, v])
  );

  const prevCounts = countEventsByVenue(previousEvents);
  const nowCounts = countEventsByVenue(finalEvents);
  const attempted = new Set(selectedScrapers.map((s) => s.name));
  const generatedAt = new Date().toISOString();

  const venues = SCRAPERS.map((s) => {
    const stats = runStats.get(s.name);
    const prior = prevByScraper.get(s.name) || {};
    const previousCount = prevCounts.get(s.venue) || 0;
    const currentCount = nowCounts.get(s.venue) || 0;

    let status;
    if (!attempted.has(s.name)) status = 'not-run';
    else if (failedScrapers.has(s.name)) status = 'failed';
    // No record despite being attempted means the bookkeeping missed it, not
    // that the venue had nothing on; say so rather than calling it empty.
    else if (!stats) status = 'unknown';
    else if (stats.eventsReturned === 0) status = 'empty';
    else status = 'ok';

    const succeeded = status === 'ok';
    const priorFailures = Number(prior.consecutiveFailures) || 0;

    return {
      scraper: s.name,
      venue: s.venue,
      status,
      // Whether this venue's rows in events.json came from this run or are
      // being held over from an earlier one.
      dataFrom: succeeded ? 'this-run' : (currentCount > 0 ? 'preserved-from-earlier-run' : 'none'),
      eventsReturned: stats?.eventsReturned ?? 0,
      previousCount,
      currentCount,
      change: currentCount - previousCount,
      lastSuccess: succeeded ? generatedAt : (prior.lastSuccess ?? null),
      consecutiveFailures: status === 'not-run' ? priorFailures
                         : succeeded ? 0 : priorFailures + 1,
      attempts: stats?.attempts ?? 0,
      durationMs: stats?.durationMs ?? 0,
      error: stats?.error ?? null,
    };
  });

  // A venue that dropped a lot can still report "ok", so flag it alongside the
  // outright failures rather than leaving it to be spotted by eye.
  for (const v of venues) {
    if (v.status !== 'ok') continue;
    if (v.previousCount >= VENUE_DROP_MIN_BASELINE && v.currentCount < v.previousCount * VENUE_DROP_RATIO) {
      v.status = 'degraded';
      v.error = `event count fell from ${v.previousCount} to ${v.currentCount}`;
    }
  }

  const alerts = venues
    .filter((v) => v.status === 'failed' || v.status === 'empty' ||
                   v.status === 'degraded' || v.status === 'unknown')
    .map((v) => `${v.venue} (${v.scraper}): ${v.status}${v.error ? ` — ${v.error}` : ''}` +
                (v.lastSuccess ? `; last succeeded ${v.lastSuccess}` : '; no recorded success'));

  const rank = { failed: 0, empty: 1, degraded: 2, unknown: 3, 'not-run': 4, ok: 5 };
  venues.sort((a, b) => (rank[a.status] - rank[b.status]) || a.venue.localeCompare(b.venue));

  const report = {
    generatedAt,
    run: {
      mode: partial ? 'partial' : 'full',
      durationMs: Date.now() - runStartedAt,
      scrapersAttempted: selectedScrapers.length,
      scrapersTotal: SCRAPERS.length,
    },
    totals: {
      previousEvents: previousEvents.length,
      currentEvents: finalEvents.length,
      change: finalEvents.length - previousEvents.length,
      newEvents: newCount,
    },
    summary: {
      ok: venues.filter((v) => v.status === 'ok').length,
      degraded: venues.filter((v) => v.status === 'degraded').length,
      empty: venues.filter((v) => v.status === 'empty').length,
      unknown: venues.filter((v) => v.status === 'unknown').length,
      failed: venues.filter((v) => v.status === 'failed').length,
      notRun: venues.filter((v) => v.status === 'not-run').length,
    },
    alerts,
    venues,
  };

  fs.writeFileSync(STATUS_FILE, JSON.stringify(report, null, 2));
  console.log(`\nStatus written to ${STATUS_FILE}: ` +
    `${report.summary.ok} ok, ${report.summary.degraded} degraded, ` +
    `${report.summary.empty} empty, ${report.summary.failed} failed, ${report.summary.notRun} not run`);
  for (const a of alerts) console.log(`::warning title=Scraper needs attention::${a}`);
}

// ---------------------------------------------------------------------------
// Venue registry — single source of truth for name → scraper mapping
// ---------------------------------------------------------------------------

// `venue` is the label the scraper stamps on its events. It lets status.json
// name the venue behind a scraper that failed and so returned nothing to read
// a label from — without it, a silent venue has no entry to show.
// ---------------------------------------------------------------------------
// Jacobs Basement (Skiddle listing widget on jacobsroofgarden.co.uk/book)
// ---------------------------------------------------------------------------

// The Jacobs /book page (a Google Site) embeds Skiddle's listing widget for
// promoter 169976. It mixes Jacobs Roof Garden, Jacobs Antiques Market and
// Jacobs Basement events; only the Basement ones are wanted here.
const JACOBS_SKIDDLE_WIDGET_URL =
  'https://www.skiddle.com/infofeed/listing-widget/listing-widget.php?pid=169976&fetchLimit=8&appendLimit=8&orderBy=date';
const JACOBS_BASEMENT_RE = /jacobs\s+basement/i;

const MONTHS_SHORT = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad2 = (n) => String(n).padStart(2, '0');

/** "5:30 pm" / "8:00 PM" / "7pm" → "17:30" (or null). */
function to24h(t) {
  const m = String(t || '').match(/(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m/i);
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (/p/i.test(m[3])) h += 12;
  return `${pad2(h)}:${m[2] || '00'}`;
}

/**
 * Parse Skiddle widget cards (outerHTML captured while hovered, so the hover
 * overlay with age, times and blurb is present) into Jacobs Basement events.
 * Roof Garden / Antiques Market and cancelled events are dropped.
 */
function parseJacobsBasementCards(cardHtmls, { now = new Date() } = {}) {
  const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const events = [];
  const seen = new Set();
  for (const html of cardHtmls) {
    const $ = cheerio.load(html);
    const paras = $('p').toArray().map((p) => clean($(p).text())).filter(Boolean);
    const location = paras.find((t) => /,\s*cardiff$/i.test(t) || /^jacobs\b/i.test(t)) || '';
    if (!JACOBS_BASEMENT_RE.test(location)) continue;
    // Cancelled events carry a "cancelled" badge and button label.
    if ($('div, span, p').toArray().some((el) => /^cancell?ed$/i.test(clean($(el).text())))) continue;

    const url = ($('h3 a[href]').attr('href') || $('a[href*="skiddle.com/whats-on"]').attr('href') || '').trim();
    const title = clean($('h3').text()) || clean($('a[title]').last().attr('title'));
    if (!title || !url || seen.has(url)) continue;
    seen.add(url);

    // "Fri 26th Feb" — no year, so take the next occurrence.
    const dm = paras.map((t) => t.match(/^(?:[a-z]{3}\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3})/i)).find(Boolean);
    let ymd = '';
    if (dm) {
      const mo = MONTHS_SHORT.indexOf(dm[2].toLowerCase());
      if (mo >= 0) ymd = `${inferYearForMonthDay(now.toISOString(), mo, Number(dm[1]))}-${pad2(mo + 1)}-${pad2(dm[1])}`;
    }

    // Hover overlay extras.
    const minAge = paras.map((t) => t.match(/minimum age:?\s*(\d+)/i)).find(Boolean);
    const times = paras.map((t) => t.match(/^(\d{1,2}(?::\d{2})?\s*[ap]m)\s*(?:til|till|until|to|-|–)\s*(\d{1,2}(?::\d{2})?\s*[ap]m)$/i)).find(Boolean);
    const blurb = $('div[style*="max-height: 100px"] p').toArray().map((p) => clean($(p).text())).join(' ')
      || paras.filter((t) => t.length > 40 && t !== title).pop() || '';

    const start = times && to24h(times[1]);
    const end = times && to24h(times[2]);
    const img = $('img[src]').attr('src') || '';
    const ev = {
      title,
      date: ymd ? formatUkLongDate(localNoon(...ymd.split('-').map((n, i) => Number(n) - (i === 1 ? 1 : 0)))) : (dm ? dm[0] : ''),
      url,
      imageUrl: img.replace(/\?.*$/, ''),
      venue: 'Jacobs Basement',
    };
    if (ymd) ev.eventStartDate = start ? `${ymd} ${start}:00` : ymd;
    if (ymd && end) {
      // "til 2:00 am" runs into the next day.
      let endYmd = ymd;
      if (start && end < start) {
        const d = localNoon(...ymd.split('-').map((n, i) => Number(n) - (i === 1 ? 1 : 0)));
        d.setDate(d.getDate() + 1);
        endYmd = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      }
      ev.eventEndDate = `${endYmd} ${end}:00`;
    }
    if (blurb) ev.shortDescription = blurb;
    const details = [minAge && `Minimum age: ${minAge[1]}`, times && `${times[1]} – ${times[2]}`].filter(Boolean).join(' · ');
    if (details) ev.details = details;
    events.push(ev);
  }
  return events;
}

async function scrapeJacobsBasement(context) {
  console.log('Scraping Jacobs Basement...');
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: 1280, height: 1000 });
    // Skeleton cards render first; wait for real ones with event links.
    await gotoAndSettle(page, JACOBS_SKIDDLE_WIDGET_URL, '.sklw-MuiCard-root h3 a[href*="/whats-on/"]');
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});

    // "Show more" appends the next batch; click until it's gone.
    for (let i = 0; i < 25; i++) {
      const more = page.locator('button:has-text("Show more")');
      if (!(await more.count())) break;
      const n = await page.locator('.sklw-MuiCard-root').count();
      await more.first().click();
      await page.waitForFunction((prev) => document.querySelectorAll('.sklw-MuiCard-root').length > prev, n, { timeout: 10_000 }).catch(() => {});
    }

    // The age / times / blurb overlay only exists while a card is hovered,
    // so hover each Basement card before capturing it.
    const cards = page.locator('.sklw-MuiCard-root');
    const total = await cards.count();
    const htmls = [];
    for (let i = 0; i < total; i++) {
      const card = cards.nth(i);
      if (!JACOBS_BASEMENT_RE.test(await card.innerText())) continue;
      await card.scrollIntoViewIfNeeded().catch(() => {});
      await card.hover().catch(() => {});
      await page.waitForTimeout(600);
      htmls.push(await card.evaluate((el) => el.outerHTML));
    }

    const scrapedAt = new Date().toISOString();
    const events = parseJacobsBasementCards(htmls).map((e) => ({ ...e, scrapedAt }));
    console.log(`  Jacobs Basement: ${events.length} events (${htmls.length} Basement cards of ${total})`);
    return events;
  } finally {
    await page.close();
  }
}

// ---------------------------------------------------------------------------
// Porters (SociableKit Facebook-events widget on porterscardiff.org)
// ---------------------------------------------------------------------------

const PORTERS_EVENTS_URL = 'https://www.porterscardiff.org/events-1';

/**
 * Parse SociableKit event cards (<article class="sk-event-item">) from the
 * Porters events page. Each card carries the full Facebook description; the
 * "Read More" modal adds only a map and the Facebook link, which is built
 * from the card's data-id instead.
 */
function parsePortersCards(cardHtmls, { now = new Date() } = {}) {
  const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const todayYmd = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  const events = [];
  const seen = new Set();
  for (const html of cardHtmls) {
    const $ = cheerio.load(html);
    const $card = $('.sk-event-item').first();
    const title = clean($card.find('.sk-event-item-title').first().text());
    if (!title) continue;

    // "Dec 10, 2026 · 8:00 PM" — use the displayed (local) time; the
    // datetime attribute is the same wall-clock time mislabelled as UTC.
    const $time = $card.find('.sk-event-item-info time').first();
    const shown = clean($time.text());
    const dm = shown.match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/);
    let ymd = '';
    if (dm && MONTHS_SHORT.includes(dm[1].toLowerCase())) {
      ymd = `${dm[3]}-${pad2(MONTHS_SHORT.indexOf(dm[1].toLowerCase()) + 1)}-${pad2(dm[2])}`;
    } else {
      ymd = String($time.attr('datetime') || '').slice(0, 10);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd) || ymd < todayYmd) continue;
    const start = to24h(shown);

    const id = String($card.attr('data-id') || '').split('-')[0];
    const url = /^\d+$/.test(id) ? `https://www.facebook.com/events/${id}/` : PORTERS_EVENTS_URL;
    const key = `${url}|${ymd}|${title}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const $desc = $card.find('.sk-event-item-desc').first();
    $desc.find('br').replaceWith('\n');
    const blocks = $desc.find('div').toArray()
      .filter((d) => !$(d).find('div').length)
      .map((d) => $(d).text().split('\n').map(clean).filter(Boolean).join('\n'))
      .filter((t) => t && !/^(see less|read more)$/i.test(t));
    const description = blocks.join('\n\n') || clean($desc.text());

    const img = $card.find('img.sk-event-card__image, .sk-event-item-thumbnail img').attr('src') || '';
    const ev = {
      title,
      date: formatUkLongDate(localNoon(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)))),
      eventStartDate: start ? `${ymd} ${start}:00` : ymd,
      url,
      imageUrl: img,
      venue: 'Porters Cardiff',
    };
    if (description) ev.description = description;
    events.push(ev);
  }
  return events;
}

async function scrapePorters(context) {
  console.log('Scraping Porters...');
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: 1280, height: 1000 });
    await gotoAndSettle(page, PORTERS_EVENTS_URL, 'iframe[src*="sociablekit"]');
    const iframe = await page.waitForSelector('iframe[src*="sociablekit"]', { timeout: 30_000 });
    await iframe.scrollIntoViewIfNeeded().catch(() => {});
    const frame = await iframe.contentFrame();
    if (!frame) throw new Error('SociableKit iframe not accessible');

    // The widget renders inside an open shadow root; Playwright locators
    // pierce it, plain querySelector does not.
    await frame.locator('.sk-event-item').first().waitFor({ timeout: 30_000 });
    for (let i = 0; i < 25; i++) {
      const more = frame.locator('.sk-events-loadmore');
      if (!(await more.count()) || !(await more.first().isVisible().catch(() => false))) break;
      const n = await frame.locator('.sk-event-item').count();
      await more.first().click();
      for (let t = 0; t < 20 && (await frame.locator('.sk-event-item').count()) <= n; t++) {
        await page.waitForTimeout(500);
      }
      if ((await frame.locator('.sk-event-item').count()) <= n) break;
    }

    const htmls = await frame.locator('.sk-event-item').evaluateAll((els) => els.map((el) => el.outerHTML));
    const scrapedAt = new Date().toISOString();
    const events = parsePortersCards(htmls).map((e) => ({ ...e, scrapedAt }));
    console.log(`  Porters: ${events.length} upcoming events (${htmls.length} cards)`);
    return events;
  } finally {
    await page.close();
  }
}

const SCRAPERS = [
  { name: 'Globe',              fn: scrapeGlobe,             venue: 'The Globe Cardiff'        },
  { name: 'WMC',                fn: scrapeWMC,               venue: 'Wales Millennium Centre'  },
  { name: 'New Theatre',        fn: scrapeNewTheatre,        venue: 'New Theatre Cardiff'      },
  { name: 'Tramshed',           fn: scrapeTramshed,          venue: 'Tramshed Cardiff'         },
  { name: 'Utilita Arena',      fn: scrapeUtilitaArena,      venue: 'Utilita Arena Cardiff'    },
  { name: 'Depot',              fn: scrapeDepot,             venue: 'Depot Cardiff'            },
  { name: 'Cardiff SU',         fn: scrapeCardiffSU,         venue: 'Cardiff SU'               },
  { name: 'The Gate',           fn: scrapeTheGate,           venue: 'The Gate Cardiff'         },
  { name: 'Clwb',               fn: scrapeClwb,              venue: 'Clwb Ifor Bach'           },
  { name: 'Fuel',               fn: scrapeFuel,              venue: 'Fuel Rock Club'           },
  { name: 'Principality',       fn: scrapePrincipality,      venue: 'Principality Stadium'     },
  { name: 'Sherman',            fn: scrapeSherman,           venue: 'Sherman Theatre'          },
  { name: 'Canopi',             fn: scrapeCanopi,            venue: 'Canopi Cardiff'           },
  { name: 'CultVR',             fn: scrapeCultVR,            venue: 'CultVR'                   },
  { name: 'Llandaff Cathedral', fn: scrapeLlandaffCathedral, venue: 'Llandaff Cathedral'       },
  { name: 'Paradise Garden',    fn: scrapeParadiseGarden,    venue: 'Paradise Garden'          },
  { name: 'Stage & Stem',       fn: scrapeStageAndStem,      venue: 'Stage & Stem'             },
  { name: 'Jacobs Basement',    fn: scrapeJacobsBasement,    venue: 'Jacobs Basement'          },
  { name: 'Porters',            fn: scrapePorters,           venue: 'Porters Cardiff'          },
  // { name: 'Acapela',         fn: scrapeAcapela,           venue: 'Acapela Studio'           },
  // { name: 'Chapter Arts',    fn: scrapeChapterArts,       venue: 'Chapter Arts Centre'      },
];

/**
 * Resolve which scrapers to run from CLI args and env var.
 *
 * Priority:
 *   1. --venue <Name> flags (repeatable, case-insensitive)
 *   2. SCRAPE_VENUES=Name1,Name2 env var
 *   3. No filter → run all enabled scrapers
 *
 * Logs the resolved set and exits with an error if an unknown name is given.
 */
function resolveScrapers(argv) {
  const flagVenues = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--venue' && argv[i + 1]) flagVenues.push(argv[++i]);
  }
  const envVenues = (process.env.SCRAPE_VENUES || '')
    .split(',').map((s) => s.trim()).filter(Boolean);

  const requested = flagVenues.length ? flagVenues : envVenues;
  if (!requested.length) return SCRAPERS;

  const byNameLower = new Map(SCRAPERS.map((s) => [s.name.toLowerCase(), s]));
  const resolved = [];
  for (const r of requested) {
    const s = byNameLower.get(r.toLowerCase());
    if (!s) {
      console.error(`Unknown venue "${r}". Known venues: ${SCRAPERS.map((x) => x.name).join(', ')}`);
      process.exit(1);
    }
    resolved.push(s);
  }
  return resolved;
}

async function scrapeAll(selectedScrapers) {
  const runStartedAt = Date.now();
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage'] });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1365, height: 900 },
  });

  const failedScrapers = new Set();
  // Per-scraper record of how the run went, for status.json.
  const runStats = new Map();

  async function safeScrap(fn, name, retries = 2) {
    let lastErr;
    const startedAt = Date.now();
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const events = await fn();
        runStats.set(name, {
          attempts: attempt + 1, durationMs: Date.now() - startedAt,
          eventsReturned: events.length, error: null,
        });
        return events;
      } catch (e) {
        lastErr = e;
        if (attempt < retries) {
          console.log(`  ${name}: attempt ${attempt + 1} failed (${e.message.split('\n')[0]}), retrying...`);
          await new Promise(r => setTimeout(r, 3_000));
        }
      }
    }
    console.log(`  ${name} failed: ${lastErr.message.split('\n')[0]}`);
    failedScrapers.add(name);
    runStats.set(name, {
      attempts: retries + 1, durationMs: Date.now() - startedAt,
      eventsReturned: 0, error: lastErr.message.split('\n')[0],
    });
    return [];
  }

  const partial = selectedScrapers.length < SCRAPERS.length;
  if (partial) {
    console.log(`Running partial scrape: ${selectedScrapers.map((s) => s.name).join(', ')}`);
  }

  let freshEvents = [];
  for (const { name, fn } of selectedScrapers) {
    const results = await safeScrap(() => fn(context), name);
    freshEvents.push(...results);
  }

  freshEvents = await enrichAllEvents(context, freshEvents);

  await browser.close();

  const { events: dedupedFresh, dropped } = dedupeEventsPreservingOrder(freshEvents);
  if (dropped > 0) console.log(`\nRemoved ${dropped} duplicate event row(s).`);

  // Load existing events.json
  let previousEvents = [];
  if (fs.existsSync('events.json')) {
    try {
      previousEvents = JSON.parse(fs.readFileSync('events.json', 'utf8'));
    } catch (_) {}
  }

  // A scraper can "succeed" while returning only a fraction of a venue's
  // listing — a site redesign that breaks pagination leaves the first page
  // intact, so nothing throws and the rest of the venue is silently deleted
  // from events.json. Make a large drop loud instead of invisible.
  reportVenueCountDrops(previousEvents, dedupedFresh);

  // Only replace a venue's events if we actually got results back for it.
  // Failed scrapers (returned [] due to error) leave previous events untouched
  // so a transient failure doesn't wipe the venue from events.json.
  const successVenueNames = new Set(dedupedFresh.map((e) => e.venue));
  let baseEvents;
  if (partial) {
    // Keep events from venues we didn't attempt, plus any failed venues.
    baseEvents = previousEvents.filter((e) => !successVenueNames.has(e.venue));
  } else {
    // Full scrape: clear only venues we successfully retrieved data for.
    if (failedScrapers.size > 0) {
      console.log(`Preserving previous events for failed venues: ${[...failedScrapers].join(', ')}`);
    }
    baseEvents = previousEvents.filter((e) => !successVenueNames.has(e.venue));
  }

  // Build a lookup of previous event data by dedupe key (across all previous events)
  const previousScrapedAt = new Map();
  const previousDescriptions = new Map();
  for (const ev of previousEvents) {
    const k = eventDedupeKey(ev);
    if (ev.scrapedAt && !previousScrapedAt.has(k)) {
      previousScrapedAt.set(k, ev.scrapedAt);
    }
    if (ev.description && !previousDescriptions.has(k)) {
      previousDescriptions.set(k, ev.description);
    }
  }

  // Stamp new events, preserve scrapedAt for events we've seen before.
  // Also preserve description from the previous scrape if the fresh scrape
  // returned an empty string — transient page-load failures shouldn't wipe
  // a description that was successfully captured in an earlier run.
  const now = new Date().toISOString();
  let newCount = 0;
  const stamped = dedupedFresh.map((ev) => {
    const k = eventDedupeKey(ev);
    const existingScrapedAt = previousScrapedAt.get(k);
    const existingDescription = previousDescriptions.get(k);
    const description = ev.description || existingDescription || ev.description;
    const base = existingScrapedAt ? { ...ev, scrapedAt: existingScrapedAt } : { ...ev, scrapedAt: now };
    if (!existingScrapedAt) newCount++;
    return description !== ev.description ? { ...base, description } : base;
  });

  if (newCount > 0) console.log(`\n${newCount} new event(s) detected since last scrape`);

  // Merge: untouched venues first (preserving their order), then fresh results
  const { events: final } = dedupeEventsPreservingOrder([...baseEvents, ...stamped]);

  fs.writeFileSync('events.json', JSON.stringify(final, null, 2));
  console.log(`Total: ${final.length} events saved to events.json`);

  writeStatusReport({
    selectedScrapers, runStats, failedScrapers,
    previousEvents, finalEvents: final, newCount, partial, runStartedAt,
  });
}

// ---------------------------------------------------------------------------
// CLI entry points
// ---------------------------------------------------------------------------

if (require.main === module && process.argv.includes('--dates-only')) {
  const list = JSON.parse(fs.readFileSync('events.json', 'utf8'));
  const out = list.map((ev) => finalizeEvent(ev));
  fs.writeFileSync('events.json', JSON.stringify(out, null, 2));
  const missing = out.filter((e) => !e.date || !String(e.date).trim()).length;
  console.log(`--dates-only: wrote ${out.length} events (${missing} still missing date)`);
} else if (require.main === module && process.argv.includes('--review-duplicates')) {
  const list = JSON.parse(fs.readFileSync('events.json', 'utf8'));
  if (!Array.isArray(list)) { console.error('events.json must be a JSON array.'); process.exit(1); }
  printDuplicateReview(list);
  if (process.argv.includes('--strict') && findDuplicateEventGroups(list).length) process.exit(1);
} else if (require.main === module && process.argv.includes('--dedupe-events')) {
  const list = JSON.parse(fs.readFileSync('events.json', 'utf8'));
  if (!Array.isArray(list)) { console.error('events.json must be a JSON array.'); process.exit(1); }
  const finalized = list.map((ev) => finalizeEvent(ev));
  printDuplicateReview(finalized);
  const { events: deduped, dropped } = dedupeEventsPreservingOrder(finalized);
  if (dropped > 0) {
    fs.writeFileSync('events.json', JSON.stringify(deduped, null, 2));
    console.log(`\n--dedupe-events: wrote ${deduped.length} events (removed ${dropped}).`);
  } else {
    console.log('\n--dedupe-events: nothing to remove.');
  }
} else if (require.main === module && process.argv.includes('--music-genre-stats')) {
  const list = JSON.parse(fs.readFileSync('events.json', 'utf8'));
  if (!Array.isArray(list)) { console.error('events.json must be a JSON array.'); process.exit(1); }
  const total = list.length;
  const musicGenresFilled = list.filter((e) => Array.isArray(e.musicGenres) && e.musicGenres.length > 0).length;
  const genreFilled = list.filter((e) => typeof e.genre === 'string' && e.genre.trim()).length;
  console.log(`--music-genre-stats`);
  console.log(`  total events: ${total}`);
  console.log(`  musicGenres filled: ${musicGenresFilled} (${total ? Math.round((musicGenresFilled / total) * 100) : 0}%)`);
  console.log(`  genre filled: ${genreFilled}`);
} else if (require.main === module) {
  scrapeAll(resolveScrapers(process.argv.slice(2))).catch(console.error);
}

module.exports = { parseParadiseGardenMonth, paradiseGardenMonthSlugs, parseFuelEvents, parseFuelEventPage, parseJacobsBasementCards, parsePortersCards };
