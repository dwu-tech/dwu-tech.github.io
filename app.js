/* Track results app — live-fetches meet results from a public Google Sheet.
   No build step, no dependencies. */

'use strict';

const SHEET_KEY = '18TUqtcZmlkFuM9V0BdlAedNIUwMxJnPET3qEHOUpoBk';

// The Athletic.net archive (data/results.csv) is authoritative only through this
// year; the live Google Sheet is authoritative from the next year onward.
const ARCHIVE_THROUGH_YEAR = 2022;

// Each tab = one season. startYear is used to infer the year for dates
// written without one (e.g. "05/9"). Oct–Dec -> startYear, Jan–Sep -> startYear+1.
const SEASONS = [
  { gid: '565160942',  label: '2026\u201327', startYear: 2026 },
  { gid: '12857418',   label: '2025\u201326', startYear: 2025 },
  { gid: '710451721',  label: '2024\u201325', startYear: 2024 },
  { gid: '1292685659', label: '2023\u201324', startYear: 2023 },
  { gid: '0',          label: '2022\u201323', startYear: 2022 },
];

// Use the /export CSV endpoint (not gviz/tq), because gviz infers a single type
// per column and silently blanks out text cells (like "100,SP") in numeric columns.
const csvUrl = (gid) =>
  `https://docs.google.com/spreadsheets/d/${SHEET_KEY}/export?format=csv&gid=${gid}`;

// Rows whose parsed mark count didn't match their event count (data to clean up).
const PARSE_WARNINGS = [];
// Season labels whose Google Sheet tab failed to load.
const FAILED_TABS = [];

/* ------------------------------ CSV parsing ------------------------------ */
// Handles quoted fields, escaped quotes, commas and newlines inside quotes.
function parseCSV(text) {
  const rows = [];
  let row = [], field = '', i = text.charCodeAt(0) === 0xFEFF ? 1 : 0, inQuotes = false;
  while (i < text.length) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"') { inQuotes = true; i++; continue; }
    if (c === ',') { row.push(field); field = ''; i++; continue; }
    if (c === '\r') { i++; continue; }
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
    field += c; i++;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/* --------------------------- Event normalization -------------------------- */
const MULTI_WORD_EVENT_RE = /\b(?:high\s+jump|long\s+jump|triple\s+jump|shot\s+put|pole\s+vault|weight\s+throw|hammer\s+throw|discus\s+throw|javelin\s+throw|4x\d+\s*(?:m\s*)?(?:shuttle\s+hurdles?|relay)|\d+\s*(?:m|meters?)?\s*hurdles?|\d+\s+meters?)\b/gi;

// Split an Events cell into individual event tokens without breaking multi-word
// event names like "High Jump", "60m Hurdles", or "4x400 Relay".
function splitEvents(eventsRaw) {
  const kept = [];
  const protectedStr = (eventsRaw || '').replace(MULTI_WORD_EVENT_RE, (m) => {
    kept.push(m.replace(/\s+/g, ' ').trim());
    return `\u0000${kept.length - 1}\u0000`;
  });
  return protectedStr
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((t) => /^\u0000(\d+)\u0000$/.test(t) ? kept[+t.replace(/\u0000/g, '')] : t);
}

function normalizeEvent(raw) {
  let e = (raw || '').trim();
  if (!e) return '';
  const key = e.toLowerCase()
    .replace(/\s|meters?|m\b/g, '')
    .replace(/\.$/, '')
    .replace(/hurdle$/, 'hurdles');
  const map = {
    '55': '55m', '55h': '55m Hurdles', '55hurdles': '55m Hurdles',
    '60': '60m', '60h': '60m Hurdles', '60hurdles': '60m Hurdles',
    '65h': '65m Hurdles', '65hurdles': '65m Hurdles',
    '100': '100m', '100h': '100m Hurdles', '100hurdles': '100m Hurdles',
    '110h': '110m Hurdles', '110hurdles': '110m Hurdles',
    '150': '150m', '200': '200m', '300': '300m',
    '300h': '300m Hurdles', '300hurdles': '300m Hurdles',
    '400': '400m', '400h': '400m Hurdles', '400hurdles': '400m Hurdles',
    '500': '500m', '600': '600m', '800': '800m',
    '1000': '1000m', '1500': '1500m', '1600': '1600m',
    '3000': '3000m', '3200': '3200m', 'mile': 'Mile',
    '4x100relay': '4x100 Relay', '4x200relay': '4x200 Relay',
    '4x400relay': '4x400 Relay', '4x800relay': '4x800 Relay',
    '4x110shuttlehurdles': '4x110 Shuttle Hurdles',
    'lj': 'Long Jump', 'longjump': 'Long Jump',
    'tj': 'Triple Jump', 'triplejump': 'Triple Jump',
    'hj': 'High Jump', 'highjump': 'High Jump',
    'pv': 'Pole Vault', 'polevault': 'Pole Vault',
    'sp': 'Shot Put', 'shot': 'Shot Put', 'shotput': 'Shot Put',
    'wt': 'Weight Throw', 'weightthrow': 'Weight Throw',
    'hammerthrow': 'Hammer Throw',
    'discus': 'Discus', 'discusthrow': 'Discus',
    'javelin': 'Javelin', 'javelinthrow': 'Javelin',
  };
  if (map[key]) return map[key];
  // fall back: title-case the raw token
  return e.toLowerCase().replace(/\b\w/g, (m) => m.toUpperCase());
}

const FIELD_EVENTS = new Set([
  'Long Jump', 'Triple Jump', 'High Jump', 'Pole Vault',
  'Shot Put', 'Weight Throw', 'Hammer Throw', 'Discus', 'Javelin',
]);
const isFieldEvent = (ev) => FIELD_EVENTS.has(ev);

// Events where wind is measured and >+2.0 m/s makes a mark wind-aided (illegal for records).
const WIND_EVENTS = new Set([
  '100m', '200m', '65m Hurdles', '100m Hurdles', '110m Hurdles', 'Long Jump', 'Triple Jump',
]);
const WIND_LEGAL_LIMIT = 2.0;

function formatWind(rawWind) {
  let w = (rawWind || '').replace(/\s+/g, '');
  if (!w) return '';
  if (w[0] !== '+' && w[0] !== '-') w = '+' + w;
  return w.replace(/^([+-])\./, '$10.');
}

/* ------------------------------ Mark parsing ------------------------------ */
// Returns { display, wind, windValue, value, valid, handTimed } where value is
// comparable (seconds for track, inches for field). Lower is better for track,
// higher is better for field.
function parseMark(raw, eventName) {
  const s = (raw || '').trim();
  if (!s) return { display: '', wind: '', windValue: null, value: null, valid: false, handTimed: false };

  // Wind: optional sign, decimal, optionally in parens. Examples: (4.2) +1.8 -.2 "+ 0.5"
  let wind = '';
  let body = s.replace(/\(\s*nwi\s*\)/ig, ' ');
  const windMatch = body.match(/\(\s*([+-]?\s*\.?\d+(?:\.\d+)?)\s*\)|(?:^|\s)([+-]\s?\.?\d+(?:\.\d+)?)(?=\s|$)/);
  if (windMatch) {
    wind = formatWind(windMatch[1] || windMatch[2] || '');
    body = body.replace(windMatch[0], ' ');
  }
  body = body.replace(/\s+/g, ' ').trim();
  let windValue = wind ? parseFloat(wind) : null;

  // Fallback for a trailing bare unsigned wind after a mark (e.g. "23.68 1.9").
  const takeTrailingBareWind = (rest) => {
    if (wind) return;
    const bw = rest.match(/^\s*(\.?\d+(?:\.\d+)?)\s*$/);
    if (bw && parseFloat(bw[1]) < 10) {
      wind = formatWind(bw[1]);
      windValue = parseFloat(wind);
    }
  };

  if (isFieldEvent(eventName)) {
    // Feet/inches: 40' 3''  or 18' 4"  -> inches
    const fi = body.match(/(\d+)\s*['\u2019]\s*(\d+(?:\.\d+)?)?/);
    if (fi) {
      const feet = parseFloat(fi[1]);
      const inch = fi[2] ? parseFloat(fi[2]) : 0;
      const totalIn = feet * 12 + inch;
      return { display: body, wind, windValue, value: totalIn, valid: true, handTimed: false };
    }
    // metric height/distance like 1.50, 2m, or 12.51m -> store value in inches (comparable to feet/inches)
    const m = body.match(/(\d+(?:\.\d+)?\s*m\b|\d+\.\d+)/i);
    if (m) {
      const numStr = m[1].replace(/\s*m$/i, '');
      takeTrailingBareWind(body.slice(m.index + m[0].length));
      return { display: numStr + 'm', wind, windValue, value: parseFloat(numStr) * 39.3701, valid: true, handTimed: false };
    }
    return { display: body, wind, windValue, value: null, valid: false, handTimed: false };
  }

  // Track: leading time. Handles 7.58, 11.93, 56.25, 1:52.3, "11.4h", "23.23ht"
  const t = body.match(/(\d+:)?(\d{1,3}(?:\.\d+)?)(?:\s*(h|ht|hy)\b)?/i);
  if (t) {
    const min = t[1] ? parseInt(t[1], 10) : 0;
    const sec = parseFloat(t[2]);
    const handTimed = !!t[3];
    let display = (t[1] ? t[1] : '') + t[2];
    if (handTimed) display += 'h';
    takeTrailingBareWind(body.slice(t.index + t[0].length));
    return { display, wind, windValue, value: min * 60 + sec, valid: true, handTimed };
  }
  return { display: body, wind, windValue, value: null, valid: false, handTimed: false };
}

/* ------------------------- Indoor / outdoor guess ------------------------- */
const INDOOR_EVENTS = new Set([
  '55m', '55m Hurdles', '60m', '60m Hurdles', '300m', '500m', '600m', 'Weight Throw',
]);
const OUTDOOR_EVENTS = new Set([
  '100m', '65m Hurdles', '100m Hurdles', '110m Hurdles', '300m Hurdles', '400m Hurdles',
  '4x100 Relay', '4x110 Shuttle Hurdles', 'Discus', 'Javelin',
]);

function seasonEnv(eventName, monthIdx, meetName, meetHasOutdoor = false) {
  const mn = (meetName || '').toLowerCase();
  if (mn.includes('indoor')) return 'Indoor';
  if (mn.includes('outdoor')) return 'Outdoor';
  if (meetHasOutdoor) return 'Outdoor';
  if (INDOOR_EVENTS.has(eventName)) return 'Indoor';
  if (OUTDOOR_EVENTS.has(eventName)) return 'Outdoor';
  // month fallback (monthIdx 0-11): Nov–Mar indoor
  return (monthIdx >= 10 || monthIdx <= 2) ? 'Indoor' : 'Outdoor';
}

/* ------------------------------ Date parsing ------------------------------ */
function parseDate(raw, startYear) {
  const s = (raw || '').trim();
  const m = s.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (!m) return null;
  const month = parseInt(m[1], 10);
  const day = parseInt(m[2], 10);
  let year;
  if (m[3]) {
    year = parseInt(m[3], 10);
    if (year < 100) year += 2000;
  } else {
    year = (month >= 10) ? startYear : startYear + 1;
  }
  const d = new Date(year, month - 1, day);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
  return d;
}

const NON_RESULT = /^(n\/?a|cancelled|canceled|dns|dnf|sick|scratched|scr|tbd|registration)/i;
const WHOLE_NON_RESULT = /^(n\/?a|cancelled|canceled|dns|dnf|sick|scratched|scr|tbd|registration\b.*)$/i;

// Competition-season year for a row (a string like "2024"). Nov/Dec roll into the
// next year to match track season grouping. Indoor/Outdoor is tracked separately (env).
function seasonLabel(date, env, fallbackYear) {
  const y = date ? date.getFullYear() : fallbackYear;
  const m = date ? date.getMonth() : 0; // 0-11
  const year = (m >= 10) ? y + 1 : y;   // Nov (10) / Dec (11) -> next year
  return `${year}`;
}

/* --------------------------- Row -> result rows --------------------------- */
// Split a results string into per-event chunks. Handles both comma- and
// space-separated marks, wind readings (signed or parenthesized), and
// feet/inches jump marks like "40' 3''" or `5' 4"`. `expectedCount` is used to
// fold stray bare-number wind tokens back into the preceding mark.
const JUMP_RE = /\d+\s*['\u2019]\s*\d+(?:\.\d+)?\s*(?:''?|["\u201D])?/g;
function splitResults(resultsStr, expectedCount) {
  // 1) Protect feet/inches marks (they contain spaces) with placeholders, and
  //    collapse stray spaces inside winds like "( 1.2 )" or "+ 0.5".
  const jumps = [];
  const s = resultsStr
    .replace(JUMP_RE, (m) => {
      jumps.push(m.replace(/\s+/g, ' ').trim());
      return `\u0000${jumps.length - 1}\u0000`;
    })
    .replace(/\(\s*([+-]?)\s*(\.?\d+(?:\.\d+)?)\s*\)/g, '($1$2)')
    .replace(/(^|[\s,])([+-])\s+(\.?\d(?:\.\d+)?)(?=$|[\s,])/g, '$1$2$3');

  // 2) Tokenize on commas and whitespace.
  const toks = s.split(/[\s,]+/).filter(Boolean);
  const isJump = (t) => /^\u0000(\d+)\u0000$/.test(t);
  const isWind = (t) => /^(?:\([+-]?\.?\d|\(nwi\)$|[+-]\.?\d)/i.test(t); // (4.2) +1.8 -.2 (NWI)
  const restore = (t) => isJump(t) ? jumps[+t.replace(/\u0000/g, '')] : t;

  // 3) Group: marks start chunks; winds attach to the current chunk.
  const chunks = [];
  for (const t of toks) {
    if (isJump(t)) { chunks.push(restore(t)); continue; }
    if (chunks.length && isWind(t)) { chunks[chunks.length - 1] += ' ' + t; continue; }
    chunks.push(t);
  }

  // 4) If we over-split (bare unsigned wind mistaken for a mark), fold small
  //    bare numbers into the previous chunk (in parens so parseMark reads wind)
  //    until the count matches events.
  const isBareWind = (t) => /^-?\.?\d+(?:\.\d+)?$/.test(t) && Math.abs(parseFloat(t)) < 10;
  for (let i = chunks.length - 1; i > 0 && chunks.length > expectedCount; i--) {
    if (isBareWind(chunks[i])) {
      chunks[i - 1] += ` (${chunks[i]})`;
      chunks.splice(i, 1);
    }
  }
  return chunks;
}

function buildResults(rawRows) {
  const results = [];
  PARSE_WARNINGS.length = 0;
  for (const season of SEASONS) {
    const rows = rawRows[season.gid];
    if (!rows) continue;
    const fallbackYear = season.startYear + 1;

    for (let r = 0; r < rows.length; r++) {
      let cells = rows[r].slice();
      if (cells.length < 2) continue;

      // gid=0 has header labels merged into the first data row.
      // Strip a leading "Date " / "Meet Name " / "Events " / "Results " label only on that merged header row.
      if (r === 0 && /^date\s+/i.test((cells[0] || '').trim())) {
        cells = cells.map((c) => c.replace(/^(Date|Meet Name|Events|Entry Fee|Misc Fee|Results)\s+/i, '').trim());
      } else {
        cells = cells.map((c) => (c || '').trim());
      }

      const dateRaw = cells[0] || '';
      const meet = cells[1] || '';
      const eventsRaw = cells[3] || '';
      const resultsRaw = cells[6] || '';
      const linkRaw = cells[7] || ''; // optional Link column

      // skip header, blank, fee-total, and undated section-divider rows
      if (/^date$/i.test(dateRaw) || !meet) continue;
      const date = parseDate(dateRaw, season.startYear);
      if (!date && !eventsRaw && !resultsRaw) continue;

      const events = splitEvents(eventsRaw);
      // meets with no usable events/results (upcoming, cancelled, sick, etc.)
      if (!events.length || NON_RESULT.test(eventsRaw) || !resultsRaw || WHOLE_NON_RESULT.test(resultsRaw)) {
        const env = seasonEnv('', date ? date.getMonth() : 0, meet);
        results.push({
          date, meet, season: seasonLabel(date, env, fallbackYear),
          event: '', eventRaw: eventsRaw, mark: '', wind: '',
          value: null, field: false, handTimed: false,
          windValue: null, windAided: false,
          env, place: '', round: '', link: linkRaw,
          status: statusOf(eventsRaw, resultsRaw, date), source: 'sheet',
        });
        continue;
      }

      const chunks = splitResults(resultsRaw, events.length);
      if (chunks.length !== events.length) {
        PARSE_WARNINGS.push({ season: season.label, meet, eventsRaw, resultsRaw,
          events: events.length, marks: chunks.length });
      }
      const normEvents = events.map(normalizeEvent);
      const parsedMarks = normEvents.map((ev, k) => parseMark(chunks[k] || '', ev));
      const meetHasOutdoor = normEvents.some((ev) => OUTDOOR_EVENTS.has(ev)) ||
        parsedMarks.some((p) => p.windValue != null && p.windValue !== 0);
      const monthIdx = date ? date.getMonth() : 0;

      for (let k = 0; k < events.length; k++) {
        const ev = normEvents[k];
        const parsed = parsedMarks[k];
        const env = seasonEnv(ev, monthIdx, meet, meetHasOutdoor);
        results.push({
          date, meet, season: seasonLabel(date, env, fallbackYear),
          event: ev, eventRaw: events[k],
          mark: parsed.display, wind: parsed.wind,
          value: parsed.valid ? parsed.value : null,
          field: isFieldEvent(ev),
          handTimed: !!parsed.handTimed,
          windValue: parsed.windValue,
          windAided: WIND_EVENTS.has(ev) && parsed.windValue != null && parsed.windValue > WIND_LEGAL_LIMIT,
          env, place: '', round: '',
          link: linkRaw, status: '', source: 'sheet',
        });
      }
    }
  }
  return results;
}

function statusOf(eventsRaw, resultsRaw, date) {
  const combined = `${eventsRaw || ''} ${resultsRaw || ''}`;
  if (/cancel/i.test(combined)) return 'Cancelled';
  if (/sick|\bdns\b|scratch|\bscr\b|registration/i.test(combined)) return 'Did not start';
  if (/\bdnf\b/i.test(combined)) return 'Did not finish';
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if ((!resultsRaw || /^tbd$/i.test(resultsRaw)) && date && date >= today) return 'Upcoming';
  if (!resultsRaw || WHOLE_NON_RESULT.test(resultsRaw)) return 'No results';
  return '';
}

/* ------------------------------ PR detection ------------------------------ */
function isBetterMark(r, cur) {
  if (!cur) return true;
  if (r.value === cur.value) return !!cur.windAided && !r.windAided;
  return r.field ? r.value > cur.value : r.value < cur.value;
}

function computePRs(results) {
  const best = {};
  for (const r of results) {
    if (r.value == null || !r.event) continue;
    if (r.handTimed) continue; // hand times aren't comparable to FAT — exclude from PRs
    if (isBetterMark(r, best[r.event])) best[r.event] = r;
  }
  // mark PR rows
  for (const r of results) r.isPR = false;
  Object.values(best).forEach((r) => { r.isPR = true; });
  return best;
}

// Best mark per (event, season). Hand times excluded, like PRs.
function computeSeasonBests(results) {
  const best = {};
  for (const r of results) {
    if (r.value == null || !r.event || r.handTimed) continue;
    const key = `${r.event}|${r.season}`;
    if (isBetterMark(r, best[key])) best[key] = r;
  }
  for (const r of results) r.isSB = false;
  Object.values(best).forEach((r) => { r.isSB = true; });
  return best;
}

/* -------------------------------- State ---------------------------------- */
let ALL = [];
let PRS = {};
let sortKey = 'date';
let sortDir = -1; // newest first
let view = 'seasons';

const $ = (sel) => document.querySelector(sel);

/* ------------------------------ Clean archive ---------------------------- */
// Parse the committed data/results.csv (one row per performance) into result objects.
function buildCleanResults(csvText) {
  const rows = parseCSV(csvText);
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (name) => header.indexOf(name);
  const iDate = col('date'), iSeason = col('season'), iEnv = col('env'), iEvent = col('event'),
    iMark = col('mark'), iWind = col('wind'), iPlace = col('place'), iRound = col('round'),
    iMeet = col('meet'), iLink = col('link');
  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const c = rows[r];
    const dateStr = (c[iDate] || '').trim();
    if (!dateStr) continue;
    const date = new Date(dateStr + 'T00:00:00');
    const event = (c[iEvent] || '').trim();
    const mark = (c[iMark] || '').trim();
    const wind = (c[iWind] || '').trim();
    const parsed = parseMark(mark, event);
    const windValue = wind ? parseFloat(wind) : null;
    const env = (c[iEnv] || '').trim();
    out.push({
      date, meet: (c[iMeet] || '').trim(), season: seasonLabel(date, env, date ? date.getFullYear() : 0),
      event, eventRaw: event,
      mark: parsed.display || mark, wind,
      value: parsed.valid ? parsed.value : null,
      field: isFieldEvent(event),
      handTimed: !!parsed.handTimed,
      windValue,
      windAided: WIND_EVENTS.has(event) && windValue != null && windValue > WIND_LEGAL_LIMIT,
      env, place: (c[iPlace] || '').trim(), round: (c[iRound] || '').trim(),
      link: (c[iLink] || '').trim(), status: '', source: 'archive',
    });
  }
  return out;
}

function localIsoDate(d) {
  if (!d) return 'nd';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dedupKey(r) {
  const d = localIsoDate(r.date);
  const v = r.value != null ? Math.round(r.value * 100) : r.mark;
  return `${d}|${r.event}|${v}`;
}

/* -------------------------------- Fetch ---------------------------------- */
async function loadAll() {
  FAILED_TABS.length = 0;

  // 1) Static archive CSV — canonical historical record.
  let archive = [];
  try {
    const res = await fetch('data/results.csv', { cache: 'no-cache' });
    if (res.ok) archive = buildCleanResults(await res.text());
  } catch (e) { console.warn('Archive CSV not loaded:', e); }

  // 2) Live Google Sheet tabs — new / ongoing seasons in the quick "messy" format.
  const settled = await Promise.allSettled(
    SEASONS.map((s) =>
      fetch(csvUrl(s.gid)).then((res) => {
        if (!res.ok) throw new Error(`${s.label}: HTTP ${res.status}`);
        return res.text();
      })
    )
  );
  const rawRows = {};
  settled.forEach((res, idx) => {
    if (res.status === 'fulfilled') {
      rawRows[SEASONS[idx].gid] = parseCSV(res.value);
    } else {
      FAILED_TABS.push(SEASONS[idx].label);
      console.warn('Google Sheet tab failed to load:', SEASONS[idx].label, res.reason);
    }
  });
  const sheet = buildResults(rawRows);

  // 3) Merge by year cutoff: the Athletic.net archive is used only through 2022;
  //    the Google Sheet is authoritative from 2023 onward.
  const merged = [];
  for (const r of archive) {
    if (!r.date || r.date.getFullYear() <= ARCHIVE_THROUGH_YEAR) merged.push(r);
  }
  for (const r of sheet) {
    if (!r.date || r.date.getFullYear() >= ARCHIVE_THROUGH_YEAR + 1) merged.push(r);
  }
  if (!merged.length) throw new Error('Could not load any results.');
  return merged;
}

/* ------------------------------ Rendering -------------------------------- */
function fmtDate(d) {
  if (!d) return '';
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

function uniqueSorted(arr) { return [...new Set(arr)].filter(Boolean).sort(); }

// Seasons present in the data, newest first.
function seasonsSorted() {
  const latest = {};
  ALL.forEach((r) => {
    const t = r.date ? r.date.getTime() : 0;
    if (!(r.season in latest) || t > latest[r.season]) latest[r.season] = t;
  });
  return Object.keys(latest).sort((a, b) => ((+b || 0) - (+a || 0)) || (latest[b] - latest[a]));
}

function populateFilters() {
  const seasonSel = $('#f-season');
  const seasons = seasonsSorted();
  for (const s of seasons) seasonSel.add(new Option(s, s));
  const cSeason = $('#c-season');
  for (const s of seasons) cSeason.add(new Option(s, s));

  refreshEventFilter();  // table Event options (scoped to season)
  refreshChartEvents();  // chart Event options (scoped to season)
}

// Events present in a given season ('' = all seasons).
function eventsInSeason(season) {
  const rows = season ? ALL.filter((r) => r.season === season) : ALL;
  return uniqueSorted(rows.map((r) => r.event));
}

// Rebuild the table Event dropdown for the currently-selected season.
function refreshEventFilter() {
  const sel = $('#f-event');
  const prev = sel.value;
  const events = eventsInSeason($('#f-season').value);
  sel.innerHTML = '<option value="">All events</option>';
  for (const e of events) sel.add(new Option(e, e));
  sel.value = events.includes(prev) ? prev : ''; // reset if no longer valid
}

// Rebuild the chart Event dropdown (with counts) for its selected season and type.
function refreshChartEvents() {
  const sel = $('#c-event');
  const prev = sel.value;
  const season = $('#c-season').value;
  const env = $('#c-env').value;
  const rows = ALL.filter((r) => (!season || r.season === season) && (!env || r.env === env));
  const counts = {};
  rows.forEach((r) => { if (r.event && r.value != null) counts[r.event] = (counts[r.event] || 0) + 1; });
  const events = Object.keys(counts).sort((a, b) => {
    const pri = (e) => e === '100m' ? 0 : e === '200m' ? 1 : 9;
    if (pri(a) !== pri(b)) return pri(a) - pri(b);   // 100m, 200m first
    return counts[b] - counts[a];                    // then most data points
  });
  sel.innerHTML = '';
  for (const e of events) sel.add(new Option(`${e} (${counts[e]})`, e));
  sel.value = events.includes(prev) ? prev : (events[0] || '');
}

function currentFilters() {
  return {
    event: $('#f-event').value,
    season: $('#f-season').value,
    env: $('#f-env').value,
    q: $('#f-search').value.trim().toLowerCase(),
  };
}

function applyFilters(rows) {
  const f = currentFilters();
  return rows.filter((r) => {
    if (f.event && r.event !== f.event) return false;
    if (f.season && r.season !== f.season) return false;
    if (f.env && r.env !== f.env) return false;
    if (f.q && !(`${r.meet} ${r.event} ${r.eventRaw || ''} ${r.mark} ${r.status || ''}`.toLowerCase().includes(f.q))) return false;
    return true;
  });
}

function sortRows(rows) {
  const dir = sortDir;
  return rows.slice().sort((a, b) => {
    if (sortKey === 'mark') {
      if (a.value == null && b.value == null) return 0;
      if (a.value == null) return 1;
      if (b.value == null) return -1;
    }
    if (sortKey === 'date') {
      if (!a.date && !b.date) return 0;
      if (!a.date) return 1;
      if (!b.date) return -1;
    }
    let av, bv;
    switch (sortKey) {
      case 'date': av = a.date.getTime(); bv = b.date.getTime(); break;
      case 'meet': av = a.meet.toLowerCase(); bv = b.meet.toLowerCase(); break;
      case 'event': av = a.event.toLowerCase(); bv = b.event.toLowerCase(); break;
      case 'mark': av = a.value; bv = b.value; break;
      case 'season': av = a.season; bv = b.season; break;
      case 'env': av = a.env; bv = b.env; break;
      default: av = 0; bv = 0;
    }
    if (av < bv) return -1 * dir;
    if (av > bv) return 1 * dir;
    return 0;
  });
}

function safeUrl(raw) {
  const s = (raw || '').trim();
  return /^https?:\/\//i.test(s) ? escapeHtml(s) : '';
}

function markCell(r) {
  if (!r.mark) return `<span class="muted">${escapeHtml(r.status || '\u2014')}</span>`;
  const wind = r.wind ? `<span class="wind">${escapeHtml(r.wind)}</span>` : '';
  const pr = r.isPR ? `<span class="badge-pr">PR</span>` : (r.isSB ? `<span class="badge-sb">SB</span>` : '');
  const w = r.windAided ? `<span class="badge-w" title="Wind-aided (over +2.0 m/s)">w</span>` : '';
  const inner = `${escapeHtml(r.mark)}${wind}${w}${pr}`;
  const href = safeUrl(r.link);
  return href ? `<a href="${href}" target="_blank" rel="noopener">${inner}</a>` : inner;
}

function renderTable() {
  const rows = sortRows(applyFilters(ALL.filter((r) => r.event || r.status)));
  const arrow = (k) => sortKey === k ? `<span class="arrow">${sortDir === 1 ? '\u25B2' : '\u25BC'}</span>` : '';
  const head = `
    <tr>
      <th data-k="date">Date ${arrow('date')}</th>
      <th data-k="season">Season ${arrow('season')}</th>
      <th data-k="meet">Meet ${arrow('meet')}</th>
      <th data-k="event">Event ${arrow('event')}</th>
      <th data-k="mark">Mark ${arrow('mark')}</th>
      <th data-k="env">Type ${arrow('env')}</th>
    </tr>`;
  const body = rows.map((r) => `
    <tr>
      <td>${fmtDate(r.date)}</td>
      <td>${escapeHtml(r.season)}</td>
      <td>${escapeHtml(r.meet)}</td>
      <td>${r.event ? escapeHtml(r.event) : `<span class="muted">${escapeHtml(r.eventRaw || '')}</span>`}</td>
      <td class="mark">${markCell(r)}</td>
      <td>${r.env ? `<span class="tag-${escapeHtml(r.env.toLowerCase())}">${escapeHtml(r.env)}</span>` : ''}</td>
    </tr>`).join('');
  $('#results-area').innerHTML = `
    <div class="table-wrap"><table>
      <thead>${head}</thead>
      <tbody>${body || `<tr><td colspan="6" class="muted">No results match your filters.</td></tr>`}</tbody>
    </table></div>`;
  const markCount = rows.filter((r) => r.value != null).length;
  $('#result-count').textContent = `${markCount} ${markCount === 1 ? 'mark' : 'marks'} shown`;
  bindSortHandlers();
}

const UPCOMING_PREVIEW = 3;
const expandedUpcomingSeasons = new Set();

function renderMeetRow(m) {
  const isUpcoming = !m.rows.some((r) => r.event) && m.rows[0].status === 'Upcoming';
  const marks = m.rows
    .filter((r) => r.event)
    .map((r) => {
      const wind = r.wind ? ` <span class="wind">${escapeHtml(r.wind)}</span>` : '';
      const pr = r.isPR ? ' <span class="badge-pr">PR</span>' : (r.isSB ? ' <span class="badge-sb">SB</span>' : '');
      const w = r.windAided ? ' <span class="badge-w" title="Wind-aided (over +2.0 m/s)">w</span>' : '';
      const body = `<span class="ev-lbl">${escapeHtml(r.event)}</span> <strong>${escapeHtml(r.mark || '\u2014')}</strong>${wind}${w}${pr}`;
      const href = safeUrl(r.link);
      const content = href ? `<a href="${href}" target="_blank" rel="noopener">${body}</a>` : body;
      return `<span class="mark-chip">${content}</span>`;
    }).join('');
  let statusCell = marks;
  if (!m.rows.some((r) => r.event)) {
    const r0 = m.rows[0];
    const planned = r0.eventRaw && !NON_RESULT.test(r0.eventRaw)
      ? splitEvents(r0.eventRaw).map(normalizeEvent).join(', ')
      : '';
    const plannedHtml = planned ? `<span class="planned-events">${escapeHtml(planned)}</span>` : '';
    const badgeHtml = isUpcoming
      ? `<span class="badge-upcoming">Upcoming</span>`
      : `<span class="muted">${escapeHtml(r0.status || '')}</span>`;
    statusCell = `${plannedHtml}${badgeHtml}`;
  }
  const envTag = (!isUpcoming && m.env)
    ? `<span class="tag-${escapeHtml(m.env.toLowerCase())} meet-env">${escapeHtml(m.env)}</span>`
    : '';
  return `<tr class="meet-row${isUpcoming ? ' is-upcoming' : ''}">
    <td class="meet-date">${fmtDate(m.date)}</td>
    <td class="meet-name">${escapeHtml(m.meet)}${envTag}</td>
    <td class="meet-marks">${statusCell}</td>
  </tr>`;
}

function renderSeasons() {
  const f = currentFilters();
  const filtered = applyFilters(ALL);
  const autoExpandUpcoming = !!(f.season || f.q);
  let html = '';
  for (const seasonName of seasonsSorted()) {
    const rows = filtered.filter((r) => r.season === seasonName);
    if (!rows.length) continue;
    // group by meet
    const meets = new Map();
    for (const r of rows) {
      const key = `${r.date ? r.date.getTime() : 0}|${r.meet}`;
      if (!meets.has(key)) meets.set(key, { date: r.date, meet: r.meet, env: r.env, rows: [] });
      meets.get(key).rows.push(r);
    }
    const allMeets = [...meets.values()];
    const upcomingMeets = allMeets
      .filter((m) => !m.rows.some((r) => r.event) && m.rows[0].status === 'Upcoming')
      .sort((a, b) => (a.date ? a.date.getTime() : Infinity) - (b.date ? b.date.getTime() : Infinity));
    const pastMeets = allMeets
      .filter((m) => m.rows.some((r) => r.event) || m.rows[0].status !== 'Upcoming')
      .sort((a, b) => (b.date ? b.date.getTime() : 0) - (a.date ? a.date.getTime() : 0));

    const canCollapse = !autoExpandUpcoming && upcomingMeets.length > UPCOMING_PREVIEW;
    const isExpanded = expandedUpcomingSeasons.has(seasonName);
    const shownUpcoming = (canCollapse && !isExpanded)
      ? upcomingMeets.slice(0, UPCOMING_PREVIEW)
      : upcomingMeets;

    const meetRows = shownUpcoming.concat(pastMeets).map(renderMeetRow).join('');
    const countParts = [];
    if (pastMeets.length) countParts.push(`${pastMeets.length} ${pastMeets.length === 1 ? 'meet' : 'meets'}`);
    if (upcomingMeets.length) countParts.push(`${upcomingMeets.length} upcoming`);
    const toggleBtn = canCollapse
      ? `<button type="button" class="pill-btn upcoming-toggle" data-season="${escapeHtml(seasonName)}" aria-expanded="${isExpanded}">${isExpanded ? 'Show fewer \u25B4' : `All ${upcomingMeets.length} \u25BE`}</button>`
      : '';

    html += `<div class="season-block">
      <div class="season-title">
        <div class="season-title-left"><h3>${escapeHtml(seasonName)}</h3><span class="count">${countParts.join(' · ')}</span></div>
        ${toggleBtn}
      </div>
      <div class="table-wrap"><table class="season-table"><tbody>${meetRows}</tbody></table></div>
    </div>`;
  }
  $('#results-area').innerHTML = html || `<p class="muted">No meets match your filters.</p>`;
  $('#result-count').textContent = '';
  document.querySelectorAll('.upcoming-toggle').forEach((btn) => {
    btn.addEventListener('click', () => {
      const s = btn.dataset.season;
      if (expandedUpcomingSeasons.has(s)) expandedUpcomingSeasons.delete(s);
      else expandedUpcomingSeasons.add(s);
      renderSeasons();
    });
  });
}

/* ------------------------------ Chart ------------------------------------ */
function niceTicks(min, max, count) {
  if (min === max) return [min];
  const span = max - min;
  const step = Math.pow(10, Math.floor(Math.log10(span / count)));
  const err = (span / count) / step;
  const mult = err >= 7.5 ? 10 : err >= 3.5 ? 5 : err >= 1.5 ? 2 : 1;
  const s = step * mult;
  const ticks = [];
  for (let t = Math.ceil(min / s) * s; t <= max + 1e-9; t += s) ticks.push(+t.toFixed(6));
  return ticks;
}

function formatYTick(t, isField) {
  if (isField) {
    const ft = Math.floor(t / 12);
    const inch = +(t - ft * 12).toFixed(1);
    return inch >= 12 ? `${ft + 1}'0"` : `${ft}'${inch}"`;
  }
  if (t >= 60) {
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return `${m}:${s < 10 ? '0' : ''}${s.toFixed(2)}`;
  }
  return t.toFixed(2);
}

let lastChartNarrow = null;

function clearChart(svg, ySvg) {
  [svg, ySvg].forEach((el) => {
    if (!el) return;
    el.innerHTML = '';
    el.style.width = '0';
    el.style.height = '0';
    el.removeAttribute('viewBox');
  });
}

function hideChartTooltip() {
  const tip = $('#chart-tooltip');
  if (tip) tip.classList.add('hidden');
  document.querySelectorAll('.chart-pt.active').forEach((el) => el.classList.remove('active'));
}

function syncActivePR(event) {
  document.querySelectorAll('.pr-entry[data-event]').forEach((el) => {
    el.classList.toggle('active', el.dataset.event === event);
  });
}

function renderChart() {
  const svg = $('#chart');
  const ySvg = $('#chart-yaxis');
  const note = $('#chart-note');
  const tip = $('#chart-tooltip');
  const wrap = $('#chart-wrap');
  hideChartTooltip();

  const event = $('#c-event').value;
  const env = $('#c-env').value;
  const season = $('#c-season').value;
  syncActivePR(event);
  if (!event) {
    clearChart(svg, ySvg);
    note.textContent = season
      ? `No results${env ? ' (' + env + ')' : ''} in ${season} yet.`
      : 'No results match these filters.';
    return;
  }

  const pts = ALL.filter((r) =>
    r.event === event && r.value != null && r.date &&
    (!env || r.env === env) && (!season || r.season === season));
  pts.sort((a, b) => a.date - b.date);

  if (pts.length === 0) {
    clearChart(svg, ySvg);
    note.textContent = `No results for ${event}${env ? ' (' + env + ')' : ''}${season ? ' in ' + season : ''}.`;
    return;
  }

  const isField = pts[0].field;
  const isNarrow = typeof window !== 'undefined' && window.innerWidth <= 640;
  lastChartNarrow = isNarrow;
  const N = pts.length;
  const H = isNarrow ? 250 : 320;
  const yAxisW = isNarrow ? 48 : 58;
  const pad = { l: 26, r: 24, t: 24, b: 36 };
  const gap = isNarrow ? 50 : 56;                   // horizontal px per performance
  const minPlotW = Math.max((wrap.clientWidth || 300) - pad.l - pad.r, 220);
  const plotW = Math.max((N - 1) * gap, minPlotW);
  const W = pad.l + pad.r + plotW;
  const plotH = H - pad.t - pad.b;
  const baseY = H - pad.b;
  pts.forEach((p, i) => { p._i = i; });

  const ys = pts.map((p) => p.value);
  let yMin = Math.min(...ys), yMax = Math.max(...ys);
  const yPad = (yMax - yMin) * 0.14 || Math.max(0.1, yMax * 0.02);
  yMin -= yPad; yMax += yPad;

  // Equal spacing per performance (ordinal x) so closely-dated meets stay readable.
  const xOf = (i) => pad.l + (N === 1 ? plotW / 2 : (i / (N - 1)) * plotW);
  const yOf = (v) => pad.t + (1 - (v - yMin) / (yMax - yMin)) * plotH;

  const yTicks = niceTicks(yMin, yMax, isNarrow ? 4 : 5);
  let yLabels = '';
  let grid = '';
  for (const t of yTicks) {
    const y = yOf(t);
    grid += `<line class="chart-grid" x1="0" y1="${y.toFixed(1)}" x2="${W - pad.r}" y2="${y.toFixed(1)}"/>`;
    const lbl = escapeHtml(formatYTick(t, isField));
    yLabels += `<text class="chart-label" x="${yAxisW - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${lbl}</text>`;
  }

  // one date label per point
  let xLabels = '';
  pts.forEach((p, i) => {
    const lab = p.date.toLocaleDateString('en-US', { month: 'short' }) + " '" + String(p.date.getFullYear()).slice(2);
    xLabels += `<text class="chart-label" x="${xOf(i).toFixed(1)}" y="${baseY + 20}" text-anchor="middle">${lab}</text>`;
  });

  // Trend line + soft area fill, segmented by season with subtle season markers.
  const seasonGroups = [];
  pts.forEach((p) => {
    const last = seasonGroups[seasonGroups.length - 1];
    if (!last || last.season !== p.season) seasonGroups.push({ season: p.season, pts: [p] });
    else last.pts.push(p);
  });
  let seasonMarks = '';
  let areas = '';
  let lines = '';
  seasonGroups.forEach((g, gi) => {
    const firstX = xOf(g.pts[0]._i);
    const lastX = xOf(g.pts[g.pts.length - 1]._i);
    if (seasonGroups.length > 1) {
      if (gi > 0) {
        const prevLastX = xOf(seasonGroups[gi - 1].pts[seasonGroups[gi - 1].pts.length - 1]._i);
        const sepX = ((prevLastX + firstX) / 2).toFixed(1);
        seasonMarks += `<line class="chart-season-sep" x1="${sepX}" y1="${pad.t - 10}" x2="${sepX}" y2="${baseY}"/>`;
      }
      const tagX = (firstX).toFixed(1);
      seasonMarks += `<text class="chart-season-tag" x="${tagX}" y="${pad.t - 9}" text-anchor="middle">${escapeHtml(g.season)}</text>`;
    }
    if (g.pts.length < 2) return; // a lone point needs no line
    const lineD = g.pts
      .map((p, i) => `${i ? 'L' : 'M'}${xOf(p._i).toFixed(1)},${yOf(p.value).toFixed(1)}`)
      .join(' ');
    areas += `<path class="chart-area" d="${lineD} L${lastX.toFixed(1)},${baseY} L${firstX.toFixed(1)},${baseY} Z"/>`;
    lines += `<path class="chart-line" d="${lineD}"/>`;
  });

  const best = PRS[event];
  let circles = '';
  let hits = '';
  pts.forEach((p, i) => {
    const cls = ['chart-pt', p.env === 'Outdoor' ? 'outdoor' : 'indoor'];
    if (p.handTimed) cls.push('hand');
    const isBest = p === best;
    if (isBest) cls.push('pr');
    else if (p.isSB) cls.push('sb');
    const cx = xOf(p._i).toFixed(1);
    const cy = yOf(p.value).toFixed(1);
    const r = isBest ? '5.5' : '4.25';
    circles += `<circle class="${cls.join(' ')}" cx="${cx}" cy="${cy}" r="${r}" data-i="${i}"/>`;
    hits += `<circle class="chart-hit" cx="${cx}" cy="${cy}" r="14" data-i="${i}"/>`;
  });

  // Pinned Y-axis stays visible while scrolling horizontally through performances.
  if (ySvg) {
    ySvg.setAttribute('viewBox', `0 0 ${yAxisW} ${H}`);
    ySvg.style.width = yAxisW + 'px';
    ySvg.style.height = H + 'px';
    ySvg.innerHTML =
      `<line class="chart-axis" x1="${yAxisW - 0.5}" y1="${pad.t - 6}" x2="${yAxisW - 0.5}" y2="${baseY}"/>` +
      yLabels;
  }

  const defs = `<defs><linearGradient id="chart-area-grad" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="var(--accent)" stop-opacity="0.18"/>` +
    `<stop offset="100%" stop-color="var(--accent)" stop-opacity="0"/>` +
    `</linearGradient></defs>`;

  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.style.width = W + 'px';
  svg.style.height = H + 'px';
  svg.style.maxWidth = 'none';
  svg.innerHTML =
    defs +
    `<line class="chart-axis" x1="0" y1="${baseY}" x2="${W - pad.r}" y2="${baseY}"/>` +
    grid + seasonMarks + xLabels +
    areas + lines + circles + hits;

  // Start scrolled to the most recent performances.
  wrap.scrollLeft = wrap.scrollWidth;

  note.innerHTML =
    `<span class="chart-legend">` +
    `<span><span class="dot indoor"></span>Indoor</span>` +
    `<span><span class="dot outdoor"></span>Outdoor</span>` +
    `<span><span class="dot hand"></span>Hand-timed</span>` +
    `<span><span class="dot sb"></span>Season best</span>` +
    `<span><span class="dot pr"></span>PR</span>` +
    `<span class="legend-hint">${isField ? 'Higher = farther' : 'Lower = faster'}</span>` +
    `</span>`;

  let pinnedIdx = null;
  const ptEls = svg.querySelectorAll('.chart-pt');
  const showAt = (idx) => {
    const p = pts[idx];
    const cx = xOf(p._i);
    const cy = yOf(p.value);
    ptEls.forEach((el, j) => el.classList.toggle('active', j === idx));
    tip.innerHTML = `<strong>${escapeHtml(p.mark)}${p.wind ? ' ' + escapeHtml(p.wind) : ''}</strong>` +
      `${p.windAided ? ' <span style="color:#f0953c">wind-aided</span>' : ''}` +
      `${p.handTimed ? ' (hand)' : ''}<br>${escapeHtml(p.meet)}<br>${fmtDate(p.date)} · ${escapeHtml(p.env)}`;
    tip.classList.remove('hidden');
    const halfW = tip.offsetWidth / 2;
    const minX = wrap.scrollLeft + halfW + 4;
    const maxX = wrap.scrollLeft + wrap.clientWidth - halfW - 4;
    const clampedX = minX <= maxX ? Math.min(Math.max(cx, minX), maxX) : cx;
    const flipBelow = cy < tip.offsetHeight + 18;
    tip.style.left = clampedX + 'px';
    tip.style.top = cy + 'px';
    tip.style.transform = flipBelow ? 'translate(-50%, 14px)' : 'translate(-50%, -120%)';
  };

  svg.querySelectorAll('.chart-hit').forEach((hit) => {
    const idx = +hit.dataset.i;
    hit.addEventListener('mouseenter', () => { pinnedIdx = null; showAt(idx); });
    hit.addEventListener('mouseleave', () => { if (pinnedIdx === null) hideChartTooltip(); });
    hit.addEventListener('click', (e) => {
      e.stopPropagation();
      if (pinnedIdx === idx) { pinnedIdx = null; hideChartTooltip(); }
      else { pinnedIdx = idx; showAt(idx); }
    });
  });
}

const PR_MOBILE_PREVIEW = 4;

function updatePRToggle(total) {
  const btn = $('#pr-toggle');
  const card = $('#pr-card');
  if (!btn || !card) return;
  if (total <= PR_MOBILE_PREVIEW) { btn.classList.add('hidden'); return; }
  const expanded = card.classList.contains('expanded');
  btn.classList.remove('hidden');
  btn.setAttribute('aria-expanded', String(expanded));
  btn.textContent = expanded ? 'Show less \u25B4' : `All ${total} \u25BE`;
}

function selectChartEvent(ev) {
  const sel = $('#c-event');
  if (![...sel.options].some((o) => o.value === ev)) {
    $('#c-season').value = '';
    $('#c-env').value = '';
    refreshChartEvents();
  }
  sel.value = ev;
  renderChart();
  const card = $('#chart-card');
  if (card) {
    const rect = card.getBoundingClientRect();
    if (rect.top < 56 || rect.top > window.innerHeight * 0.55) {
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
}

function renderPRs() {
  const order = ['60m', '100m', '200m', '400m', '60m Hurdles', '100m Hurdles', '110m Hurdles',
    'Long Jump', 'Triple Jump', 'High Jump', 'Shot Put'];
  const keys = Object.keys(PRS).sort((a, b) => {
    const ia = order.indexOf(a), ib = order.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  const html = keys.map((k) => {
    const r = PRS[k];
    const w = r.windAided ? ` <span class="badge-w" title="Wind-aided (over +2.0 m/s)">w</span>` : '';
    let legalLine = '';
    if (r.windAided) {
      // best wind-legal mark for this event
      const legal = ALL.filter((x) => x.event === k && x.value != null && !x.handTimed && !x.windAided)
        .sort((a, b) => r.field ? b.value - a.value : a.value - b.value)[0];
      if (legal) {
        legalLine = `<div class="pr-legal">Best legal: <strong>${escapeHtml(legal.mark)}</strong>` +
          `${legal.wind ? ` <span class="wind">${escapeHtml(legal.wind)}</span>` : ''} · ${fmtDate(legal.date)}</div>`;
      }
    }
    return `<button type="button" class="pr-entry" data-event="${escapeHtml(k)}" title="Show ${escapeHtml(k)} progression">
        <div class="pr-row">
          <span class="pr-ev">${escapeHtml(k)}</span>
          <span class="pr-mk">${escapeHtml(r.mark)}${r.wind ? ` <span class="wind">${escapeHtml(r.wind)}</span>` : ''}${w}</span>
        </div>
        <div class="pr-meta">${escapeHtml(r.meet)} · ${fmtDate(r.date)}</div>
        ${legalLine}
      </button>`;
  }).join('');
  $('#pr-list').innerHTML = html || '<p class="muted">No PRs yet.</p>';
  document.querySelectorAll('.pr-entry[data-event]').forEach((btn) => {
    btn.addEventListener('click', () => selectChartEvent(btn.dataset.event));
  });
  syncActivePR($('#c-event').value);
  updatePRToggle(keys.length);
}

function render() {
  if (view === 'table') renderTable(); else renderSeasons();
}

function escapeHtml(s) {
  return (s || '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ------------------------------ Handlers --------------------------------- */
function bindSortHandlers() {
  document.querySelectorAll('th[data-k]').forEach((th) => {
    th.addEventListener('click', () => {
      const k = th.dataset.k;
      if (sortKey === k) sortDir *= -1;
      else { sortKey = k; sortDir = (k === 'date') ? -1 : 1; }
      renderTable();
    });
  });
}

function bindControls() {
  ['#f-event', '#f-env'].forEach((s) => $(s).addEventListener('change', render));
  $('#f-season').addEventListener('change', () => { refreshEventFilter(); render(); });
  $('#f-search').addEventListener('input', render);
  $('#c-event').addEventListener('change', renderChart);
  ['#c-season', '#c-env'].forEach((s) =>
    $(s).addEventListener('change', () => { refreshChartEvents(); renderChart(); })
  );
  document.querySelectorAll('.toggle-group button').forEach((btn) => {
    btn.addEventListener('click', () => {
      view = btn.dataset.view;
      document.querySelectorAll('.toggle-group button').forEach((b) => b.classList.toggle('active', b === btn));
      render();
    });
  });
  const prToggle = $('#pr-toggle');
  if (prToggle) {
    prToggle.addEventListener('click', () => {
      $('#pr-card').classList.toggle('expanded');
      updatePRToggle(Object.keys(PRS).length);
    });
  }
  const wrap = $('#chart-wrap');
  if (wrap) wrap.addEventListener('scroll', hideChartTooltip, { passive: true });
  document.addEventListener('click', hideChartTooltip);
  window.addEventListener('resize', () => {
    const narrow = window.innerWidth <= 640;
    if (lastChartNarrow !== null && narrow !== lastChartNarrow) renderChart();
  });
}

function renderNextMeet() {
  const el = $('#next-meet');
  if (!el) return;
  const next = ALL
    .filter((r) => r.status === 'Upcoming' && r.date)
    .sort((a, b) => a.date - b.date)[0];
  if (!next) { el.classList.add('hidden'); return; }
  const planned = next.eventRaw && !NON_RESULT.test(next.eventRaw)
    ? ` (${splitEvents(next.eventRaw).map(normalizeEvent).join(', ')})`
    : '';
  el.innerHTML = `Next up · <strong>${fmtDate(next.date)}</strong> — ${escapeHtml(next.meet)}${escapeHtml(planned)}`;
  el.classList.remove('hidden');
}

function renderStats() {
  renderNextMeet();
  const completed = ALL.filter((r) => r.event && r.mark);
  const marks = ALL.filter((r) => r.value != null).length;
  const meets = new Set(completed.map((r) => `${r.date ? r.date.getTime() : 0}|${r.meet}`)).size;
  const seasons = new Set(completed.map((r) => r.season)).size;
  const prs = Object.keys(PRS).length;
  const warn = FAILED_TABS.length
    ? `<p class="note">Couldn't load live sheet tab${FAILED_TABS.length === 1 ? '' : 's'}: ${escapeHtml(FAILED_TABS.join(', '))}.</p>`
    : '';
  $('#stats').innerHTML = `
    <div class="stat"><div class="num">${meets}</div><div class="lbl">Meets</div></div>
    <div class="stat"><div class="num">${marks}</div><div class="lbl">Marks recorded</div></div>
    <div class="stat"><div class="num">${prs}</div><div class="lbl">Personal bests</div></div>
    <div class="stat"><div class="num">${seasons}</div><div class="lbl">Seasons</div></div>${warn}`;
}

/* -------------------------------- Init ----------------------------------- */
async function init() {
  bindControls();
  try {
    ALL = await loadAll();
    PRS = computePRs(ALL);
    computeSeasonBests(ALL);
    $('#loading').classList.add('hidden');
    $('#content').classList.remove('hidden');
    populateFilters();
    renderStats();
    renderPRs();
    renderChart();
    render();
  } catch (err) {
    $('#loading').classList.add('hidden');
    const e = $('#error');
    e.classList.remove('hidden');
    e.querySelector('.error-detail').textContent = err.message || String(err);
    console.error(err);
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', init);
}

// Export pure functions for Node-based testing (ignored in the browser).
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    parseCSV, splitEvents, normalizeEvent, parseMark, parseDate, splitResults,
    buildResults, statusOf, computePRs, computeSeasonBests, seasonEnv, formatYTick,
    SEASONS, ARCHIVE_THROUGH_YEAR, csvUrl, PARSE_WARNINGS, FAILED_TABS,
    buildCleanResults, localIsoDate, dedupKey,
  };
}
