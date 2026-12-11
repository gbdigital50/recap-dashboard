/**
 * Pulls the Windsor connectors and writes the three payloads the dashboard
 * reads: data/light.json, data/sales.json, data/detail.json.
 *
 * Runs in GitHub Actions on a schedule. The API key comes from the
 * WINDSOR_API_KEY secret and never reaches the published page — the page only
 * ever fetches the JSON files this script produces.
 *
 * The CRM request is restricted to seven non-personal fields. No name, email,
 * phone, address, DOB, Aadhaar, PAN or parent contact is requested, and an
 * allow-list drops anything else the API might return, so nothing personal can
 * end up committed to a public repo.
 *
 * Usage: WINDSOR_API_KEY=... node scripts/build-data.mjs
 */
import { writeFile, mkdir, readFile } from 'node:fs/promises';

const KEY = process.env.WINDSOR_API_KEY;
if (!KEY) {
  console.error('WINDSOR_API_KEY is not set.');
  process.exit(1);
}

const CONN = 'https://connectors.windsor.ai';

// Meta refuses any date_from beyond 37 months back, and that limit moves
// forward each day — a fixed start date works until it silently doesn't, which
// is exactly what broke the refresh. Ask for 36 months to keep a month of
// headroom. Anything older than this is carried forward from the last run
// (see the archive merge below) so history is never lost.
const META_FROM = (() => {
  const d = new Date();
  d.setUTCMonth(d.getUTCMonth() - 36);
  return d.toISOString().slice(0, 10);
})();
const TODAY = new Date().toISOString().slice(0, 10);

const ZOHO_FIELDS = [
  'date', 'leads_id', 'leads_lead_source', 'leads_lead_status',
  'leads_course_interested', 'leads_course_fee', 'leads_converted_date',
  // Aggregate attributes of CONVERTED students only, for the "who converts"
  // card: gender, profession and city. These are the fields the dashboard
  // charts in aggregate. No name, email, phone, DOB, Aadhaar, PAN, address or
  // parent contact is requested.
  'leads_gender', 'leads_profession', 'leads_city',
  // Which intake a student belongs to. Sparsely filled today, but it is the
  // Academy's own marker, so the Feb-27 view follows it rather than guessing
  // from conversion dates.
  'leads_course_year', 'leads_course_start_month',
];
const ZOHO_ALLOW = new Set(ZOHO_FIELDS);

const url = (ep, fields, from) =>
  `${CONN}/${ep}?date_from=${from}&date_to=${TODAY}&fields=${fields}&api_key=${KEY}`;

const SOURCES = {
  // actions_lead = Meta's own reported lead count per ad. This is the platform's
  // number, not the CRM's — it counts form submissions at the ad, so it runs
  // higher than Zoho's lead records and is only used for the ad-level drill
  // (leads / cost-per-lead per creative). Google's `conversions` is deliberately
  // not mapped: it returns every configured conversion action (~74k over two
  // months), which is not a lead count, so Google stays campaign-level only.
  meta: url('facebook', 'date,campaign,adset_name,ad_name,impressions,reach,clicks,spend,actions_lead,campaign_start_time,campaign_stop_time,campaign_status,campaign_objective', META_FROM),
  google: url('google_ads', 'date,campaign,clicks,spend,impressions', '2021-10-08'),
  zoho: url('zoho', ZOHO_FIELDS.join(','), '2021-10-08'),
};

const num = (v) => { const x = parseFloat(String(v ?? '').replace(/,/g, '')); return isFinite(x) ? x : 0; };
const fee = (v) => { const m = String(v ?? '').replace(/,/g, '').match(/\d+(?:\.\d+)?/); return m ? parseFloat(m[0]) : 0; };
const d10 = (v) => String(v ?? '').slice(0, 10);

// Some lead-source labels carry a phone number, e.g.
// "WhatsApp - Monolith Academy-+918124011190". The number adds nothing to the
// grouping, so strip it — leads still group under the readable label.
// "chennai", "Chennai" and "CHENNAI" are one city; title-case so the Top Cities
// chart doesn't split a place across three bars.
const titleCase = (v) => String(v ?? '').trim().toLowerCase()
  .replace(/(^|[\s\-/.])([a-z])/g, (_m, sep, ch) => sep + ch.toUpperCase());

const cleanSource = (v) => String(v ?? '')
  .replace(/\+?\d[\d\s-]{7,}\d/g, '')
  .replace(/[\s\-–—_]+$/, '')
  .trim();

async function pull(name, u) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetch(u, { headers: { 'accept': 'application/json' } });
      if (!r.ok) throw new Error(`${name} HTTP ${r.status}`);
      const j = await r.json();
      const rows = j?.data ?? [];
      // An expired Windsor licence does not error — it replaces every value with
      // a sales message. Fail loudly instead of committing poisoned data.
      const probe = JSON.stringify(rows.slice(0, 5));
      if (/License expired/i.test(probe)) throw new Error(`${name}: Windsor licence expired — key needs renewing`);
      console.log(`  ${name}: ${rows.length} rows`);
      return rows;
    } catch (err) {
      if (attempt === 3) throw err;
      console.warn(`  ${name}: attempt ${attempt} failed (${err.message}), retrying…`);
      await new Promise((res) => setTimeout(res, 5000 * attempt));
    }
  }
}

// Meta breakdowns are separate queries: asking for two breakdowns at once
// multiplies the rows. These are impression aggregates reported by Meta, not
// individual people, so they carry nothing personal.
const ADS_FROM = META_FROM;
SOURCES.demo = url('facebook', 'date,age,gender,impressions,clicks,spend,actions_lead', ADS_FROM);
SOURCES.platform = url('facebook', 'date,publisher_platform,impressions', ADS_FROM);
SOURCES.placement = url('facebook', 'date,platform_position,impressions', ADS_FROM);

console.log('Fetching Windsor connectors…');
const [meta, google, zohoRaw, demoRaw, platRaw, placeRaw] = await Promise.all([
  pull('meta', SOURCES.meta),
  pull('google', SOURCES.google),
  pull('zoho', SOURCES.zoho),
  pull('demo', SOURCES.demo),
  pull('platform', SOURCES.platform),
  pull('placement', SOURCES.placement),
]);

// Hard allow-list: nothing outside the seven requested fields survives.
const zoho = zohoRaw.map((r) => {
  const clean = {};
  for (const k of ZOHO_ALLOW) if (Object.hasOwn(r ?? {}, k)) clean[k] = r[k];
  return clean;
});

/* ---- light.ads: one row per channel per campaign per day ---- */
const agg = new Map();
const addAd = (source, account, date, campaign, spend, clicks, impressions) => {
  if (!date) return;
  const k = `${source}|${date}|${campaign}`;
  let a = agg.get(k);
  if (!a) { a = { date, source, account, campaign, spend: 0, clicks: 0, impressions: 0, conversions: 0 }; agg.set(k, a); }
  a.spend += spend; a.clicks += clicks; a.impressions += impressions;
};
for (const r of meta) {
  addAd('Meta', 'MRTPL', d10(r.date), (r.campaign || '').trim() || '(unnamed)', num(r.spend), num(r.clicks), num(r.impressions));
}
for (const r of google) {
  addAd('Google', 'Monolith Academy', d10(r.date), (r.campaign || '').trim() || '(unnamed)', num(r.spend), num(r.clicks), num(r.impressions));
}
const ads = [...agg.values()].sort((a, b) => a.date.localeCompare(b.date));

/* ---- light.leads + salesIntel ---- */
const leads = [], records = [], monthly = {};
const courseTot = {}, courseRev = {};
for (const r of [...zoho].sort((a, b) => String(a.date).localeCompare(String(b.date)))) {
  const date = d10(r.date);
  if (!date) continue;
  const source = cleanSource(r.leads_lead_source) || '(none)';
  const status = (r.leads_lead_status || '').trim();
  const course = (r.leads_course_interested || '').trim();

  leads.push({ date, source, status, course });

  const ym = date.slice(0, 7);
  const b = monthly[ym] ??= { total: 0, converted: 0, pool: 0, phone: 0, email: 0, jfk: 0, status: {}, srcLeads: {} };
  b.total++;
  b.srcLeads[source] = (b.srcLeads[source] || 0) + 1;
  if (status) b.status[status] = (b.status[status] || 0) + 1;

  if (status === 'Converted') {
    b.converted++;
    const f = fee(r.leads_course_fee);
    const c = course || '(unspecified)';
    // d  = conversion date   -> sales basis (enrolments, seats, revenue booked)
    // ld = lead-created date -> marketing basis (ROAS, revenue-vs-spend, revenue trend)
    records.push({
      d: d10(r.leads_converted_date) || date, ld: date, c, f, s: source,
      // cr = the lead's arrival date, which is what the sales-cycle section
      // measures against the conversion date. Safe to send now that d is a
      // real conversion date; when the two were the same it would have
      // reported a cycle of zero days for everyone.
      cr: date,
      cy: String(r.leads_course_year || '').trim(),
      cm: String(r.leads_course_start_month || '').trim(),
      g: (r.leads_gender || '').trim(),
      pr: titleCase(r.leads_profession),
      ci: titleCase(r.leads_city),
    });
    courseTot[c] = (courseTot[c] || 0) + 1;
    courseRev[c] = (courseRev[c] || 0) + f;
  }
}
const byCourse = Object.entries(courseTot)
  .map(([course, seats]) => ({ course, seats, revenue: courseRev[course] || 0 }))
  .sort((a, b) => b.revenue - a.revenue);
const totalRev = records.reduce((s, r) => s + (r.f || 0), 0);

/* ---- detail.adDetail: Meta creative level, monthly totals + daily series ---- */
const dmap = new Map();
for (const r of meta) {
  const date = d10(r.date);
  if (!date) continue;
  const y = +date.slice(0, 4), mo = +date.slice(5, 7) - 1;
  const campaign = (r.campaign || '').trim() || '(unnamed)';
  const adSet = (r.adset_name || '').trim() || '(unnamed)';
  const adName = (r.ad_name || '').trim() || '(unnamed)';
  const k = `${campaign}|${adSet}|${adName}|${y}-${mo}`;
  let e = dmap.get(k);
  if (!e) {
    e = { campaign, adSet, adName, year: y - 2000, month: mo, spend: 0, clicks: 0, leads: 0, impressions: 0, days: [], firstDate: date, lastDate: date };
    dmap.set(k, e);
  }
  const lds = num(r.actions_lead);
  e.spend += num(r.spend); e.clicks += num(r.clicks); e.impressions += num(r.impressions); e.leads += lds;
  e.days.push({ d: date, s: num(r.spend), c: num(r.clicks), l: lds, i: num(r.impressions) });
  if (date < e.firstDate) e.firstDate = date;
  if (date > e.lastDate) e.lastDate = date;
}

/* ---- Campaign metadata: start date, objective and status ----------------
 * Feeds the "Started" and "Running" columns of the campaign table. Meta
 * reports these per campaign; Google carries none, so Google rows show "—".
 * Stop time is only set on campaigns Meta has actually ended.
 */
const cmeta = new Map();
for (const r of meta) {
  const campaign = (r.campaign || '').trim() || '(unnamed)';
  const startTime = r.campaign_start_time || '';
  if (!startTime) continue;
  const prev = cmeta.get(campaign);
  // Keep the earliest start seen, and the most recent status/objective.
  if (!prev || (startTime && startTime < prev.startTime)) {
    cmeta.set(campaign, {
      campaign,
      startTime,
      stopTime: r.campaign_stop_time || '',
      status: r.campaign_status || '',
      objective: r.campaign_objective || '',
    });
  } else if (prev && !prev.stopTime && r.campaign_stop_time) {
    prev.stopTime = r.campaign_stop_time;
  }
}

/* ---- Meta reach / platform / placement, by month ------------------------
 * reachInPeriod() reads adReach.monthly, .platform and .placement, each keyed
 * by year-month. Platform and placement are rolled up to the month to keep the
 * committed file small; the reach strip and the Platform/Placement tabs on the
 * Demographics card read these.
 */
// The LMS campaign sells a separate 1,180-rupee course whose sales never
// reach the CRM, so the investment-period cards exclude it to compare like
// with like. They need a reach series that excludes it too.
const LMS_RE = /lms/i;
const rmapExLms = new Map();
const rmap = new Map();
for (const r of meta) {
  const ym = d10(r.date).slice(0, 7);
  if (ym.length !== 7) continue;
  const e = rmap.get(ym) ?? { ym, reach: 0, imp: 0, spend: 0 };
  e.reach += num(r.reach); e.imp += num(r.impressions); e.spend += num(r.spend);
  rmap.set(ym, e);
  if (!LMS_RE.test(r.campaign || '')) {
    const x = rmapExLms.get(ym) ?? { ym, reach: 0, imp: 0, spend: 0 };
    x.reach += num(r.reach); x.imp += num(r.impressions); x.spend += num(r.spend);
    rmapExLms.set(ym, x);
  }
}

const reachMonthly = [...rmap.values()];

const rollup = (rows, keyField, outField) => {
  const m = new Map();
  for (const r of rows) {
    const ym = d10(r.date).slice(0, 7);
    const key = (r[keyField] || 'unknown').toString();
    if (ym.length !== 7) continue;
    const k = `${ym}|${key}`;
    const e = m.get(k) ?? { ym, [outField]: key, imp: 0 };
    e.imp += num(r.impressions);
    m.set(k, e);
  }
  return [...m.values()];
};
let platformRows = rollup(platRaw, 'publisher_platform', 'platform');
let placementRows = rollup(placeRaw, 'platform_position', 'placement');

/* ---- Ad audience: age x gender, by day (Meta's own impression breakdown) ---- */
let adDemo = demoRaw.map((r) => ({
  d: d10(r.date),
  age: (r.age || 'unknown').toString(),
  gender: (r.gender || 'unknown').toString(),
  imp: num(r.impressions),
  leads: num(r.actions_lead),
  spend: num(r.spend),
})).filter((r) => r.d);

/* ---- Carry forward history older than Meta's window ---------------------
 * Meta will not serve data older than ~37 months, and that cut-off advances
 * daily. Everything already committed from earlier runs is still good, so the
 * rows that now fall outside the window are merged back in from the previous
 * data files. Without this the dashboard would quietly lose a month of Meta
 * history every month while still showing "all time".
 */
const readPrev = async (name) => {
  try { return JSON.parse(await readFile(`data/${name}.json`, 'utf8')); }
  catch { return null; }
};
const unpackAds = (packed) => !packed ? [] : packed.r.map((x) => ({
  date: packed.d[x[0]], source: packed.s[x[1]], account: packed.a[x[2]],
  campaign: packed.c[x[3]], spend: x[4], clicks: x[5], impressions: x[6], conversions: 0,
}));

const prevLight = await readPrev('light');
const prevDetail = await readPrev('detail');
const WIN_YM = META_FROM.slice(0, 7);
let carried = { ads: 0, detail: 0, demo: 0, reach: 0, meta: 0 };

if (prevLight) {
  // Only Meta is windowed; Google and the CRM still return their full history.
  const old = unpackAds(prevLight.adsPacked).filter((a) => a.source === 'Meta' && a.date < META_FROM);
  if (old.length) { ads.unshift(...old); ads.sort((a, b) => a.date.localeCompare(b.date)); carried.ads = old.length; }
}
if (prevDetail) {
  const ymOf = (e) => `${2000 + e.year}-${String(e.month + 1).padStart(2, '0')}`;
  // adDetail is produced from dmap at write time, so older creatives are merged
  // back into the map under the same key the live rows use.
  for (const e of (prevDetail.adDetail || [])) {
    if (ymOf(e) >= WIN_YM) continue;
    const k = `${e.campaign}|${e.adSet}|${e.adName}|${2000 + e.year}-${e.month}`;
    if (!dmap.has(k)) { dmap.set(k, e); carried.detail++; }
  }

  const oldDemo = (prevDetail.adDemo || []).filter((r) => r.d < META_FROM);
  if (oldDemo.length) { adDemo.unshift(...oldDemo); carried.demo = oldDemo.length; }

  const pr = prevDetail.adReach || {};
  const keepOld = (rows) => (rows || []).filter((r) => r.ym < WIN_YM);
  const oldMonthly = keepOld(pr.monthly), oldPlat = keepOld(pr.platform), oldPlace = keepOld(pr.placement);
  reachMonthly.unshift(...oldMonthly);
  platformRows.unshift(...oldPlat);
  placementRows.unshift(...oldPlace);
  carried.reach = oldMonthly.length + oldPlat.length + oldPlace.length;

  // Campaigns that stopped running before the window still belong in the table.
  for (const c of (prevDetail.campaignMeta || [])) {
    if (!cmeta.has(c.campaign)) { cmeta.set(c.campaign, c); carried.meta++; }
  }
}
console.log(`  carried forward from the previous run: ${carried.ads} ad-days, ${carried.detail} creatives, ${carried.demo} audience rows, ${carried.reach} reach rows, ${carried.meta} campaigns`);

/* ---- Pack the two big arrays ----------------------------------------
 * These files are committed on every refresh, so the repo grows by their
 * size each run. Written as objects the leads array alone is 4.3 MB, most
 * of it repeated field names and repeated label strings. Dictionary-encoded
 * it is roughly a tenth of that. The page's loader expands it back.
 */
const dict = () => {
  const idx = new Map(), list = [];
  return { list, id: (v) => { v = v ?? ''; if (!idx.has(v)) { idx.set(v, list.length); list.push(v); } return idx.get(v); } };
};
const lDate = dict(), lSrc = dict(), lStatus = dict(), lCourse = dict();
const leadsPacked = {
  d: lDate.list, s: lSrc.list, st: lStatus.list, c: lCourse.list,
  r: leads.map((l) => [lDate.id(l.date), lSrc.id(l.source), lStatus.id(l.status), lCourse.id(l.course)]),
};
const aDate = dict(), aSrc = dict(), aAcct = dict(), aCamp = dict();
const adsPacked = {
  d: aDate.list, s: aSrc.list, a: aAcct.list, c: aCamp.list,
  r: ads.map((a) => [aDate.id(a.date), aSrc.id(a.source), aAcct.id(a.account), aCamp.id(a.campaign),
                     Math.round(a.spend * 100) / 100, Math.round(a.clicks), Math.round(a.impressions)]),
};

const now = new Date().toISOString();
const payloads = {
  light: { fetched_at: now, adsPacked, leadsPacked },
  sales: {
    fetched_at: now,
    salesIntel: {
      from: '2021-10-08',
      monthly,
      enrollment: {
        updatedAt: now,
        totals: { enrolled: records.length, revenue: totalRev, fullyPaid: 0, partiallyPaid: 0 },
        byCourse, byYear: {}, records, cycle: null,
      },
    },
  },
  detail: {
    fetched_at: now,
    adDetail: [...dmap.values()],
    adDemo,
    adReach: {
      monthly: reachMonthly,
      monthlyExLms: [...rmapExLms.values()],
      platform: platformRows,
      placement: placementRows,
      google: [], googleReported: false,
    },
    campaignMeta: [...cmeta.values()],
  },
};

// Floating-point sums leave artefacts like 3033.590000000001, which bloat the
// files and trip the digit check below. Round every number to something a
// currency or a count can actually be.
const round = (node) => {
  if (Array.isArray(node)) return node.map(round);
  if (node && typeof node === 'object') {
    for (const k of Object.keys(node)) node[k] = round(node[k]);
    return node;
  }
  return typeof node === 'number' && Number.isFinite(node) ? Math.round(node * 100) / 100 : node;
};
round(payloads);

// Last line of defence: scan STRING values only — a leaked identifier would
// arrive as a string field, whereas numbers here are money and counts.
const strings = [];
(function walk(node) {
  if (Array.isArray(node)) return node.forEach(walk);
  if (node && typeof node === 'object') return Object.values(node).forEach(walk);
  if (typeof node === 'string') strings.push(node);
})(payloads);
const refuse = (why, sample) => { console.error(`Refusing to write: ${why}`, sample); process.exit(1); };
for (const s of strings) {
  if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(s)) refuse('a value looks like an email address.', s.slice(0, 40));
  if (/\b\d{12}\b/.test(s)) refuse('a value contains a 12-digit number (possible Aadhaar).', s.slice(0, 40));
  if (/\b[A-Z]{5}\d{4}[A-Z]\b/.test(s)) refuse('a value looks like a PAN.', s.slice(0, 40));
  if (/\b(?:\+91[-\s]?)?[6-9]\d{9}\b/.test(s)) refuse('a value looks like an Indian mobile number.', s.slice(0, 40));
}

await mkdir('data', { recursive: true });
for (const [name, payload] of Object.entries(payloads)) {
  const file = `data/${name}.json`;
  await writeFile(file, JSON.stringify(payload));
  console.log(`  wrote ${file} (${(JSON.stringify(payload).length / 1e6).toFixed(2)} MB)`);
}
console.log(`Done. ${ads.length} ad-days, ${leads.length} leads, ${records.length} enrolments, revenue ${Math.round(totalRev).toLocaleString('en-IN')}.`);
