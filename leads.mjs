/* The Enquiry Hub's leads API (Leads and Insights tabs). Every call needs the hub password (HUB_PASSWORD). */
import { getStore } from "@netlify/blobs";

const leadsStore = () => getStore({ name: "leads", consistency: "strong" });
const enquiries = () => getStore({ name: "enquiries", consistency: "strong" });

const STATUSES = ["New", "Contacted", "Quoted", "Won", "Lost", "Not a lead"];
const PRIORITIES = ["High", "Medium", "Low"];
const KINDS = ["Prospect", "Existing customer", "Vendor / supplier", "Recruiter", "Competitor"];
const RANGE_PAGES = /fresh|bakery|heat to eat|caf|contact|deli\+|deli plus|halal|xxl|overnight oats|christmas/i;
const FREE_MAIL = /^(gmail|googlemail|hotmail|outlook|live|msn|yahoo|ymail|icloud|me|mac|aol|proton|protonmail|gmx|mail|btinternet|btopenworld|sky|talktalk|virginmedia|eircom|eir)\./i;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" }
  });
}
function clean(v, max = 4000) {
  return String(v == null ? "" : v).replace(/\u0000/g, "").trim().slice(0, max);
}
function num(v) { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; }

/* Sales channel. Until someone sets one, it follows the sector: "Travel: airlines" is Travel. */
const CHANNELS = ["Travel", "Stadiums and events", "Retail and convenience", "Foodservice", "Private label"];
function channelFor(sector) {
  const s = clean(sector, 120).toLowerCase().replace(/&/g, "and");
  if (/^travel\b/.test(s)) return "Travel";
  if (/^stadiums?\b/.test(s)) return "Stadiums and events";
  if (/^retail\b/.test(s)) return "Retail and convenience";
  if (/^(foodservice|caf[eé]s? and foodservice)/.test(s)) return "Foodservice";
  if (/^private label\b/.test(s)) return "Private label";
  return "";
}

function authorised(req) {
  const pw = process.env.HUB_PASSWORD;
  const given = req.headers.get("x-hub-key") || "";
  if (!pw || given.length !== pw.length) return false;
  let diff = 0;
  for (let i = 0; i < pw.length; i++) diff |= pw.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

/* A follow-up date: YYYY-MM-DD and a real day, "" to clear it, or null if it isn't a date. */
function followDay(v) {
  const s = clean(v, 20);
  if (!s) return "";
  const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(s + "T12:00:00Z") : NaN;
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s ? s : null;
}
const ukDay = (s) => s.split("-").reverse().join("/");

/* ---- matching leads to hub enquiries by company ---- */
const STOP = new Set(["the", "ltd", "limited", "plc", "llc", "inc", "co", "company", "group", "uk", "ni", "ireland", "irl", "and", "of", "name", "not", "given", "via", "for", "a"]);
function normName(s) {
  return clean(s, 300).toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ").replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/).filter((w) => w && !STOP.has(w)).join(" ");
}
function domainOf(email) {
  const d = clean(email, 200).toLowerCase().split("@")[1] || "";
  return d && !FREE_MAIL.test(d) ? d : "";
}
function domainRoot(d) { return d ? d.replace(/^www\./, "").split(".")[0].replace(/[^a-z0-9]/g, "") : ""; }

function matches(lead, enq) {
  /* A renamed lead still matches on its earlier names, so its enquiries stay linked. */
  const names = [lead.org, ...(Array.isArray(lead.org_was) ? lead.org_was : [])].map(normName).filter(Boolean);
  const en = normName(enq.company);
  if (en) {
    for (const ln of names) {
      if (ln === en) return true;
      if (Math.min(ln.length, en.length) >= 5 && (ln.includes(en) || en.includes(ln))) return true;
    }
  }
  const d = domainOf(enq.email);
  if (d) {
    if (lead.domain && lead.domain === d) return true;
    const root = domainRoot(d);
    if (root.length >= 4 && names.some((ln) => ln.replace(/ /g, "").includes(root))) return true;
  }
  return false;
}

async function listPrefix(store, prefix) {
  const { blobs } = await store.list({ prefix });
  const items = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })));
  return items.filter(Boolean);
}

function hotScore(lead, now) {
  const week = now - 7 * 864e5;
  return (lead.recent || []).filter((h) => h.ts >= week && RANGE_PAGES.test(h.page || "")).length;
}

/* A hub enquiry with no lead yet appears as a lead (id "hub-<enquiry id>") until someone edits it. */
function leadFromEnquiry(e) {
  const d = domainOf(e.email);
  const day = new Date(e.ts).toISOString().slice(0, 10);
  return {
    id: "hub-" + e.id, virtual: true,
    org: e.company || (d ? d : "Website enquiry (name not given)"),
    domain: d, kind: "Prospect", sector: e.type || "", city: "", lat: null, lon: null,
    source: "Form enquiry", enquired: "Yes", enquiry: clean(e.message, 140), interest: "",
    priority: "Medium", status: "New", owner: e.owner || "", notes: [], history: [],
    first_seen: day, last_seen: day, pages: "", visits: 0, network: "", recent: []
  };
}

function shape(lead, links, now) {
  const enquired = lead.enquired === "Yes" || links.length > 0;
  const last = links.reduce((m, e) => Math.max(m, e.ts), 0);
  const lastSeen = last ? new Date(last).toISOString().slice(0, 10) : "";
  return {
    ...lead,
    channel: typeof lead.channel === "string" ? lead.channel : channelFor(lead.sector),
    enquired: enquired ? "Yes" : "No",
    last_seen: lastSeen > (lead.last_seen || "") ? lastSeen : lead.last_seen,
    hot: hotScore(lead, now),
    enquiries: links.map((e) => ({ id: e.id, ts: e.ts, type: e.type, status: e.status, owner: e.owner || "", name: e.name, company: e.company, message: clean(e.message, 200) }))
  };
}

export async function buildAll() {
  const now = Date.now();
  const [leads, enq] = await Promise.all([listPrefix(leadsStore(), "l/"), listPrefix(enquiries(), "e/")]);
  const used = new Set();
  const out = leads.map((l) => {
    const links = enq.filter((e) => e.type !== "Careers" && matches(l, e));
    links.forEach((e) => used.add(e.id));
    return shape(l, links, now);
  });
  for (const e of enq) {
    if (used.has(e.id) || e.type === "Careers") continue;
    if (!e.company && !domainOf(e.email)) continue;               /* skip anonymous one-offs */
    if (leads.some((l) => l.id === "hub-" + e.id)) continue;
    out.push(shape(leadFromEnquiry(e), [e], now));
  }
  return out.sort((a, b) => String(b.last_seen).localeCompare(String(a.last_seen)) || String(a.org).localeCompare(String(b.org)));
}

function seedLead(r, now) {
  const notes = Array.isArray(r.notes) ? r.notes
    : clean(r.notes, 2000) ? [{ ts: now, by: "Imported", text: clean(r.notes, 2000) }] : [];
  return {
    id: clean(r.id, 80),
    org: clean(r.org, 200), domain: clean(r.domain, 120).toLowerCase(),
    kind: KINDS.includes(r.kind) ? r.kind : "Prospect",
    sector: clean(r.sector, 80), city: clean(r.city, 120),
    lat: num(r.lat), lon: num(r.lon),
    source: clean(r.source, 120), enquired: r.enquired === "Yes" ? "Yes" : "No",
    enquiry: clean(r.enquiry, 300), interest: clean(r.interest, 60),
    priority: PRIORITIES.includes(r.priority) ? r.priority : "Medium",
    status: STATUSES.includes(r.status) ? r.status : "New",
    owner: clean(r.owner, 80), notes,
    first_seen: clean(r.first_seen, 10), last_seen: clean(r.last_seen, 10),
    pages: clean(r.pages, 600), visits: Math.max(0, Math.round(num(r.visits) || 0)),
    network: clean(r.network, 200), recent: [],
    ...(CHANNELS.includes(r.channel) ? { channel: r.channel } : {}),
    ...(r.target === true ? { target: true } : {}),
    history: [{ ts: now, text: "Moved into the Enquiry Hub" }]
  };
}

export default async (req) => {
  if (!authorised(req)) return json({ error: "Wrong password" }, 401);
  const store = leadsStore();

  if (req.method === "GET") return json({ leads: await buildAll(), statuses: STATUSES, priorities: PRIORITIES });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let b;
  try { b = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const who = clean(b.by, 80) || "Someone";
  const now = Date.now();

  if (b.action === "update") {
    let id = clean(b.id, 90);
    let lead;
    if (id.startsWith("hub-")) {
      lead = await store.get(`l/${id}`, { type: "json" });
      if (!lead) {
        const e = await enquiries().get(`e/${id.slice(4)}`, { type: "json" });
        if (!e) return json({ error: "Not found" }, 404);
        lead = leadFromEnquiry(e); delete lead.virtual;
        lead.history = [{ ts: now, text: `${who} added it to Leads` }];
      }
    } else {
      lead = await store.get(`l/${id}`, { type: "json" });
      if (!lead) return json({ error: "Not found" }, 404);
    }
    lead.notes = Array.isArray(lead.notes) ? lead.notes : [];
    lead.history = Array.isArray(lead.history) ? lead.history : [];
    if (typeof b.org === "string") {
      const org = clean(b.org, 200);
      if (!org) return json({ error: "The company name can't be blank" }, 400);
      if (org !== lead.org) {
        const was = lead.org;
        lead.org_was = [...new Set([...(Array.isArray(lead.org_was) ? lead.org_was : []), was])].filter((n) => n && n !== org).slice(-10);
        lead.org = org;
        lead.history.push({ ts: now, text: `Renamed from ${was} by ${who}` });
      }
    }
    if (typeof b.org_confirmed === "boolean" && b.org_confirmed !== (lead.org_confirmed !== false)) {
      lead.org_confirmed = b.org_confirmed;
      lead.history.push({ ts: now, text: b.org_confirmed ? `${who} confirmed the company name` : `${who} marked the company name as likely, not confirmed` });
    }
    if (b.status && STATUSES.includes(b.status) && b.status !== lead.status) {
      lead.status = b.status; lead.history.push({ ts: now, text: `${who} set status to ${b.status}` });
    }
    if (b.priority && PRIORITIES.includes(b.priority) && b.priority !== lead.priority) {
      lead.priority = b.priority; lead.history.push({ ts: now, text: `${who} set priority to ${b.priority}` });
    }
    /* Follow-up: one next step with a date. Ticking it off clears both and keeps a line in the history. */
    if (b.next_done === true) {
      if (lead.next_date || lead.next_step) {
        lead.history.push({ ts: now, text: `${who} did the follow-up${lead.next_step ? ": " + lead.next_step : ""}` });
        lead.next_date = ""; lead.next_step = "";
      }
    } else if (typeof b.next_date === "string" || typeof b.next_step === "string") {
      const d = typeof b.next_date === "string" ? followDay(b.next_date) : lead.next_date || "";
      const s = typeof b.next_step === "string" ? clean(b.next_step, 200) : lead.next_step || "";
      if (d === null) return json({ error: "That isn't a date" }, 400);
      if (s && !d) return json({ error: "A follow-up needs a date" }, 400);
      if (d !== (lead.next_date || "") || s !== (lead.next_step || "")) {
        lead.next_date = d; lead.next_step = s;
        lead.history.push({ ts: now, text: d ? `${who} set a follow-up for ${ukDay(d)}${s ? ": " + s : ""}` : `${who} cleared the follow-up` });
      }
    }
    if (typeof b.owner === "string" && clean(b.owner, 80) !== lead.owner) {
      lead.owner = clean(b.owner, 80);
      lead.history.push({ ts: now, text: lead.owner ? `${who} gave it to ${lead.owner}` : `${who} unassigned it` });
    }
    if (b.kind && KINDS.includes(b.kind) && b.kind !== lead.kind) {
      lead.kind = b.kind; lead.history.push({ ts: now, text: `${who} marked it as ${b.kind}` });
    }
    if (typeof b.channel === "string" && (b.channel === "" || CHANNELS.includes(b.channel))) {
      const was = typeof lead.channel === "string" ? lead.channel : channelFor(lead.sector);
      if (b.channel !== was) lead.history.push({ ts: now, text: b.channel ? `${who} set the channel to ${b.channel}` : `${who} cleared the channel` });
      lead.channel = b.channel;
    }
    if (b.note) lead.notes.push({ ts: now, by: who, text: clean(b.note, 2000) });
    lead.team_updated = now;
    await store.setJSON(`l/${id}`, lead);
    const all = await buildAll();
    return json({ ok: true, lead: all.find((l) => l.id === id) || lead });
  }

  /* One-off: bring the leads over from the old tracker. Never overwrites a lead that's already here. */
  if (b.action === "seed") {
    const rows = Array.isArray(b.leads) ? b.leads.slice(0, 500) : [];
    let added = 0, skipped = 0;
    for (const r of rows) {
      const lead = seedLead(r, now);
      if (!lead.id || !lead.org || !/^[a-z0-9-]+$/.test(lead.id)) { skipped++; continue; }
      if (await store.get(`l/${lead.id}`)) { skipped++; continue; }
      await store.setJSON(`l/${lead.id}`, lead);
      added++;
    }
    return json({ ok: true, added, skipped });
  }

  return json({ error: "Unknown action" }, 400);
};

export const config = { path: "/api/leads" };
