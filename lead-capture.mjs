/* Receives identified website visitors from the hourly "Deli Lites lead capture" task.
   Secured with a shared secret (CAPTURE_SECRET env var, sent as the x-capture-key header).
   Never overwrites the team's fields: status, owner, priority, notes, kind. */
import { getStore } from "@netlify/blobs";

const leadsStore = () => getStore({ name: "leads", consistency: "strong" });
const KINDS = ["Prospect", "Existing customer", "Vendor / supplier", "Recruiter", "Competitor"];
const PRIORITIES = ["High", "Medium", "Low"];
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
  const result = { ok: true, added: [], updated: [], skipped: 0, hot: [] };

  for (const r of rows) {
    const id = clean(r.id, 80).toLowerCase();
    if (!/^(net|ip|comp|enq)-[a-z0-9-]+$/.test(id) || !clean(r.org)) { result.skipped++; continue; }

    const hits = (Array.isArray(r.hits) ? r.hits : []).slice(0, 200)
      .map((h) => ({ ts: num(h.ts), page: clean(h.page, 80) }))
      .filter((h) => h.ts && h.ts < now + 864e5);
    const key = `l/${id}`;
    const existing = await store.get(key, { type: "json" });

    if (!existing) {
      const pages = [...new Set([...pagesList(r.pages), ...hits.map((h) => h.page)])].slice(0, 12);
      const kind = KINDS.includes(r.kind) ? r.kind : "Prospect";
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
        last_seen: day(r.last_seen) || new Date(now).toISOString().slice(0, 10),
        pages: pages.join("; "), visits: hits.length || Math.max(0, Math.round(num(r.visits) || 0)),
        network: clean(r.network, 200),
        recent: hits.slice(-100),
        history: [{ ts: now, text: "Found by the website capture" }]
      };
      await store.setJSON(key, lead);
      result.added.push(id);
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
    if (fresh.length) {
      lead.history = Array.isArray(lead.history) ? lead.history : [];
      lead.history.push({ ts: now, text: `Visited again: ${fresh.length} page view${fresh.length === 1 ? "" : "s"}` });
      lead.history = lead.history.slice(-60);
    }
    await store.setJSON(key, lead);
    result.updated.push(id);
  }

  /* Organisations that haven't enquired but read range pages 3+ times in the last 7 days. */
  const week = now - 7 * 864e5;
  for (const id of [...result.added, ...result.updated]) {
    const l = await store.get(`l/${id}`, { type: "json" });
    if (!l || l.enquired === "Yes" || l.kind !== "Prospect") continue;
    const n = (l.recent || []).filter((h) => h.ts >= week && RANGE_PAGES.test(h.page || "")).length;
    if (n >= 3) result.hot.push({ id, org: l.org, rangeViews7d: n });
  }
  return json(result);
};

export const config = { path: "/api/lead-capture" };
