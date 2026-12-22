/* Receives identified website visitors from the hourly "Deli Lites lead capture" task.
   Secured with a shared secret (CAPTURE_SECRET env var, sent as the x-capture-key header).
   Never overwrites the team's fields: org, org_confirmed, status, owner, priority, notes, kind. */
import { getStore } from "@netlify/blobs";

const leadsStore = () => getStore({ name: "leads", consistency: "strong" });
const intel = () => getStore({ name: "intel", consistency: "strong" });
const KINDS = ["Prospect", "Existing customer", "Vendor / supplier", "Recruiter", "Competitor"];
const PRIORITIES = ["High", "Medium", "Low"];
const CHANNELS = ["Travel", "Stadiums and events", "Retail and convenience", "Foodservice", "Private label"];
/* Target leads: businesses we want to reach, whether or not they've been on the website. */
function isTarget(r) { return r.target === true || /^frozen range plan$/i.test(clean(r.source, 120)); }
const RANGE_PAGES = /fresh|bakery|heat to eat|caf|contact|deli\+|deli plus|halal|xxl|overnight oats|christmas/i;

/* The hourly task posts from the Squarespace admin page in the desktop app's browser. */
const ALLOWED_ORIGINS = ["https://poodle-turbot-mc2n.squarespace.com", "https://effervescent-seahorse-24f44a.netlify.app"];
let CORS = {};
function cors(origin) {
  const ok = ALLOWED_ORIGINS.includes(origin);
  return ok ? {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type, x-capture-key",
    "access-control-max-age": "600",
    vary: "origin"
  } : { vary: "origin" };
}
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS }
  });
}
function clean(v, max = 4000) {
  return String(v == null ? "" : v).replace(/\u0000/g, "").trim().slice(0, max);
}
function num(v) { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
function day(v) { const s = clean(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : ""; }

function authorised(req) {
  const secret = process.env.CAPTURE_SECRET;
  const given = req.headers.get("x-capture-key") || "";
  if (!secret || secret.length < 24 || given.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i++) diff |= secret.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

function pagesList(v) {
  const arr = Array.isArray(v) ? v : clean(v, 1000).split(/;\s*/);
  return arr.map((p) => clean(p, 80)).filter(Boolean);
}

/* ---- alerts ---- */
const STOP = new Set(["the", "ltd", "limited", "plc", "llc", "inc", "co", "company", "group", "uk", "ni", "roi", "ireland", "irl", "and", "of", "all", "stores", "store", "shops", "retail", "retailers", "forecourts", "forecourt", "convenience", "foodservice", "sites", "outlets", "nationwide", "northern", "island", "republic", "independent", "independents", "wholesale", "via", "for", "in", "on", "a", "about", "own", "range"]);
function words(s) {
  return clean(s, 400).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ").replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
}
function tokensFor(stockist) {
  return clean(stockist, 400).replace(/\([^)]*\)/g, ",").split(/[,;/:+]|\band\b|\bvia\b/i)
    .map((part) => words(part).filter((w) => !STOP.has(w) && !/^\d+$/.test(w)).join(" "))
    .filter((t) => t.replace(/ /g, "").length >= 4);
}
/* Every stockist row whose names appear in the organisation's name, one per competitor. */
function stockistMatches(org, stockists) {
  const ow = " " + words(org).filter((w) => !STOP.has(w)).join(" ") + " ";
  if (ow.trim().length < 3) return [];
  const byComp = new Map();
  for (const s of stockists) {
    if (byComp.has(s.competitor_id)) continue;
    if (tokensFor(s.stockist).some((t) => ow.includes(" " + t + " "))) byComp.set(s.competitor_id, s);
  }
  return [...byComp.values()];
}
function joinNames(a) { return a.length < 2 ? (a[0] || "") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]; }
function fmtWhen(ts) {
  return new Date(ts).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}
function slugOf(s) { return clean(s, 120).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }

async function raiseAlerts(freshById, hot, now) {
  const store = intel();
  const stockists = (await store.get("cfg/stockists", { type: "json" })) || [];
  const day = new Date(now).toISOString().slice(0, 10);
  const out = [];
  const put = async (a) => {
    const id = slugOf(`${day}-${a.type}-${a.lead_id}`);
    if (await store.get(`a/${id}`)) return;
    await store.setJSON(`a/${id}`, {
      id, ts: now, priority: "High", owner: "", status: "open", notes: [], competitor_id: null,
      history: [{ ts: now, text: "Raised by the website capture" }], ...a
    });
    out.push(id);
  };
  for (const [id, { lead, fresh, isNew }] of Object.entries(freshById)) {
    const pages = [...new Set(fresh.map((h) => h.page).filter(Boolean))].join(", ") || lead.pages || "the website";
    const when = fresh.length ? fmtWhen(fresh[fresh.length - 1].ts) : "";
    if (lead.kind === "Competitor") {
      await put({ type: "Competitor", lead_id: id, competitor_id: id.replace(/^comp-/, ""), title: `${lead.org} looked at our website`, detail: `Read ${pages}${when ? ", latest " + when : ""}.` });
      continue;
    }
    if (/Vendor|Recruiter/.test(lead.kind)) continue;
    const ms = stockistMatches(lead.org, stockists);
    if (ms.length) {
      const growth = lead.kind === "Existing customer";
      const names = joinNames(ms.map((m) => m.competitor));
      await put({
        type: growth ? "Account growth" : "Switch alert", lead_id: id, competitor_id: ms[0].competitor_id,
        competitor_ids: ms.map((m) => m.competitor_id),
        title: growth ? `${lead.org} (a customer) also stocks ${names}` : `${lead.org} stocks ${names} and is looking at us`,
        detail: ms.map((m) => `${m.competitor}: ${m.stockist}${m.region ? " (" + m.region + ")" : ""}`).join(". ") + `. They read ${pages}${when ? ", latest " + when : ""}.`
      });
      continue;
    }
    if (isNew && lead.priority === "High" && lead.kind === "Prospect") {
      await put({ type: "Hot lead", lead_id: id, title: `${lead.org} read ${pages}`, detail: `New High-priority visitor${lead.city ? " in " + lead.city : ""}${when ? ", latest " + when : ""}.` });
    }
  }
  for (const h of hot) {
    await put({ type: "Hot lead", lead_id: h.id, title: `${h.org} is browsing hard`, detail: `${h.rangeViews7d} range-page views in the last 7 days without enquiring.` });
  }
  return out;
}

export default async (req) => {
  CORS = cors(req.headers.get("origin") || "");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!authorised(req)) return json({ error: "Forbidden" }, 403);

  let b;
  try {
    const text = await req.text();
    if (text.length > 200000) return json({ error: "Too large" }, 413);
    b = JSON.parse(text);
  } catch { return json({ error: "Bad request" }, 400); }

  const rows = Array.isArray(b.leads) ? b.leads.slice(0, 100) : [];
  const store = leadsStore();
  const now = Date.now();
  const result = { ok: true, added: [], updated: [], skipped: 0, hot: [], alerts: [] };
  const freshById = {};

  for (const r of rows) {
    if (!r || typeof r !== "object") { result.skipped++; continue; }
    const target = isTarget(r);
    /* A target can come without an id: it gets one from its name, so sending it again updates it. */
    const id = clean(r.id, 80).toLowerCase() || (target && slugOf(r.org) ? `tgt-${slugOf(r.org).slice(0, 76)}` : "");
    const okId = (target ? /^(net|ip|comp|enq|li|tgt|target)-[a-z0-9-]+$/ : /^(net|ip|comp|enq|li)-[a-z0-9-]+$/).test(id);
    if (!okId || !clean(r.org)) { result.skipped++; continue; }

    const hits = (Array.isArray(r.hits) ? r.hits : []).slice(0, 200)
      .map((h) => ({ ts: num(h.ts), page: clean(h.page, 80) }))
      .filter((h) => h.ts && h.ts < now + 864e5);
    const key = `l/${id}`;
    const existing = await store.get(key, { type: "json" });

    if (!existing) {
      const pages = [...new Set([...pagesList(r.pages), ...hits.map((h) => h.page)])].slice(0, 12);
      const kind = KINDS.includes(r.kind) ? r.kind : "Prospect";
      const visits = hits.length || Math.max(0, Math.round(num(r.visits) || 0));
      const unseen = target && !visits;      /* a target that hasn't been on the website yet */
      const lead = {
        id, org: clean(r.org, 200), domain: clean(r.domain, 120).toLowerCase(),
        kind, sector: clean(r.sector, 80), city: clean(r.city, 120),
        lat: num(r.lat), lon: num(r.lon), source: clean(r.source, 120),
        enquired: r.enquired === "Yes" ? "Yes" : "No", enquiry: clean(r.enquiry, 300),
        interest: clean(r.interest, 60),
        priority: PRIORITIES.includes(r.priority) ? r.priority : (kind === "Prospect" ? "Medium" : "Low"),
        status: /Vendor|Recruiter|Competitor/.test(kind) ? "Not a lead" : "New",
        owner: "", notes: [],
        first_seen: day(r.first_seen) || new Date(now).toISOString().slice(0, 10),
        last_seen: day(r.last_seen) || (unseen ? "" : new Date(now).toISOString().slice(0, 10)),
        pages: pages.join("; "), visits,
        network: clean(r.network, 200),
        recent: hits.slice(-100),
        ...(CHANNELS.includes(r.channel) ? { channel: r.channel } : {}),
        ...(target ? { target: true } : {}),
        history: [{ ts: now, text: target ? "Added as a target" : "Found by the website capture" }]
      };
      await store.setJSON(key, lead);
      result.added.push(id);
      /* No visit, no alert: alerts say what a business read on the website. */
      if (!unseen) freshById[id] = { lead, fresh: hits.length ? hits : pages.map((p) => ({ ts: now, page: p })), isNew: true };
      continue;
    }

    /* Existing lead: only add what the capture knows. Team fields are left alone. */
    const lead = existing;
    lead.recent = Array.isArray(lead.recent) ? lead.recent : [];
    const seen = new Set(lead.recent.map((h) => h.ts + "|" + h.page));
    const fresh = hits.filter((h) => !seen.has(h.ts + "|" + h.page));
    lead.recent = [...lead.recent, ...fresh].sort((a, b2) => a.ts - b2.ts).slice(-100);
    lead.visits = (num(lead.visits) || 0) + fresh.length;
    const pages = [...new Set([...pagesList(lead.pages), ...pagesList(r.pages), ...fresh.map((h) => h.page)])].slice(0, 12);
    lead.pages = pages.join("; ");
    const ls = day(r.last_seen);
    if (ls && ls > (lead.last_seen || "")) lead.last_seen = ls;
    if (clean(r.network)) lead.network = clean(r.network, 200);
    for (const f of ["source", "city", "sector", "interest", "domain"]) {
      if (!clean(lead[f]) && clean(r[f])) lead[f] = clean(r[f], f === "source" ? 120 : 120);
    }
    if ((lead.lat == null || lead.lon == null) && num(r.lat) != null && num(r.lon) != null) { lead.lat = num(r.lat); lead.lon = num(r.lon); }
    if (r.enquired === "Yes") lead.enquired = "Yes";
    if (!clean(lead.enquiry) && clean(r.enquiry)) lead.enquiry = clean(r.enquiry, 300);
    /* Channel is a team field once it's set. */
    if (typeof lead.channel !== "string" && CHANNELS.includes(r.channel)) lead.channel = r.channel;
    if (target && !lead.target) {
      lead.target = true;
      lead.history = [...(Array.isArray(lead.history) ? lead.history : []), { ts: now, text: "Marked as a target" }].slice(-60);
    }
    if (fresh.length) {
      lead.history = Array.isArray(lead.history) ? lead.history : [];
      lead.history.push({ ts: now, text: `Visited again: ${fresh.length} page view${fresh.length === 1 ? "" : "s"}` });
      lead.history = lead.history.slice(-60);
    }
    await store.setJSON(key, lead);
    result.updated.push(id);
    if (fresh.length) freshById[id] = { lead, fresh, isNew: false };
  }

  /* Organisations that haven't enquired but read range pages 3+ times in the last 7 days. */
  const week = now - 7 * 864e5;
  for (const id of [...result.added, ...result.updated]) {
    const l = await store.get(`l/${id}`, { type: "json" });
    if (!l || l.enquired === "Yes" || l.kind !== "Prospect") continue;
    const n = (l.recent || []).filter((h) => h.ts >= week && RANGE_PAGES.test(h.page || "")).length;
    if (n >= 3) result.hot.push({ id, org: l.org, rangeViews7d: n });
  }

  /* Alerts for the Hub: switch alerts, competitors and hot leads. */
  try {
    result.alerts = await raiseAlerts(freshById, result.hot, now);
  } catch (e) { result.alertError = String(e).slice(0, 200); }
  return json(result);
};

export const config = { path: "/api/lead-capture" };
