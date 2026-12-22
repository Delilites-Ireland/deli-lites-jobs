/* The Enquiry Hub's sales-intelligence API: alerts, social, LinkedIn, competitors, stockists, tenders and the posts planner.
   Team calls need the hub password (HUB_PASSWORD, sent as x-hub-key).
   The hourly "Deli Lites lead capture" task posts with the capture key (CAPTURE_SECRET, sent as x-capture-key). */
import { getStore } from "@netlify/blobs";

const intel = () => getStore({ name: "intel", consistency: "strong" });

const ALERT_TYPES = ["Switch alert", "Competitor", "Possible competitor", "Hot lead", "LinkedIn competitor", "Account growth", "Sign-in needed", "Other"];
const SNAPSHOTS = ["social", "linkedin", "competitors", "ga", "mentions"];
const TENDER_CATEGORIES = ["Travel", "Stadiums and events", "Defence", "Health and care", "Education", "Public sector and workplace", "Food distribution frameworks"];
const TENDER_STATUSES = ["New", "Reviewing", "Bidding", "Partnering", "Not for us", "Closed"];

/* The hourly task posts from the Squarespace admin page in the desktop app's browser. */
const CAPTURE_ORIGINS = ["https://poodle-turbot-mc2n.squarespace.com"];

function corsFor(origin) {
  return CAPTURE_ORIGINS.includes(origin) ? {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, x-capture-key",
    "access-control-max-age": "600",
    vary: "origin"
  } : { vary: "origin" };
}
function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers }
  });
}
function clean(v, max = 4000) {
  return String(v == null ? "" : v).replace(/\u0000/g, "").trim().slice(0, max);
}
function safeEq(secret, given) {
  if (!secret || given.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i++) diff |= secret.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}
function isTeam(req) { return safeEq(process.env.HUB_PASSWORD || "", req.headers.get("x-hub-key") || ""); }
function isCapture(req) {
  const s = process.env.CAPTURE_SECRET || "";
  return s.length >= 24 && safeEq(s, req.headers.get("x-capture-key") || "");
}

/* Keep snapshots to plain JSON of a sensible size. */
function snapshot(v) {
  if (!v || typeof v !== "object") return null;
  const text = JSON.stringify(v);
  if (text.length > 900000) return null;
  return JSON.parse(text);
}

function slug(s) { return clean(s, 200).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80); }

function makeAlert(a, now, by) {
  const type = ALERT_TYPES.includes(a.type) ? a.type : "Other";
  const ts = Number(a.ts) || Date.parse(a.created_at || "") || now;
  const id = slug(a.id) || slug(`${new Date(ts).toISOString().slice(0, 10)}-${type}-${a.lead_id || a.title}`);
  return {
    id, ts, type,
    priority: ["High", "Medium", "Low"].includes(a.priority) ? a.priority : "High",
    title: clean(a.title, 200) || type,
    detail: clean(a.detail, 1200),
    lead_id: clean(a.lead_id, 90) || null,
    competitor_id: clean(a.competitor_id, 60) || null,
    owner: clean(a.owner, 80),
    status: a.status === "done" || a.status === "Done" ? "done" : "open",
    notes: [],
    history: [{ ts: now, text: by ? `Added by ${by}` : "Raised by the hourly check" }]
  };
}

/* Adds alerts that aren't already there. Never changes one the team has touched. */
async function addAlerts(list, now, by) {
  const store = intel();
  const added = [];
  for (const raw of (Array.isArray(list) ? list : []).slice(0, 100)) {
    const a = makeAlert(raw || {}, now, by);
    if (!a.id) continue;
    if (await store.get(`a/${a.id}`)) continue;
    await store.setJSON(`a/${a.id}`, a);
    added.push(a.id);
  }
  return added;
}

async function listPrefix(prefix) {
  const store = intel();
  const { blobs } = await store.list({ prefix });
  const items = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })));
  return items.filter(Boolean);
}

function cleanStockists(rows) {
  return (Array.isArray(rows) ? rows : []).slice(0, 400).map((r, i) => ({
    id: slug(r.id) || `s-${i}`,
    competitor: clean(r.competitor, 80),
    competitor_id: slug(r.competitor_id || r.competitor),
    stockist: clean(r.stockist, 200),
    type: clean(r.type, 60),
    region: clean(r.region, 60),
    status: clean(r.status, 40),
    note: clean(r.note, 300),
    source: /^https?:\/\//.test(clean(r.source, 500)) ? clean(r.source, 500) : "",
    order: Number(r.order) || i
  })).filter((r) => r.stockist && r.competitor_id);
}

async function saveSnapshots(b, now) {
  const store = intel();
  const saved = [];
  for (const k of SNAPSHOTS) {
    const v = snapshot(b[k]);
    if (!v) continue;
    /* Parts sent replace the same parts already held; parts not sent are kept. */
    const old = (await store.get(`snap/${k}`, { type: "json" })) || {};
    const merged = { ...old, ...v, received: now };
    await store.setJSON(`snap/${k}`, merged);
    saved.push(k);
  }
  return saved;
}

/* ---- tenders ----
   Each tender is kept under its own id (t/<id>). The feed owns the notice details;
   status, owner, notes and history belong to the team and are never overwritten. */
function tenderCategory(v) {
  const s = clean(typeof v === "object" && v ? v.name || v.id : v, 80);
  const key = (x) => x.toLowerCase().replace(/&/g, "and").replace(/\s+/g, " ");
  return TENDER_CATEGORIES.find((c) => key(c) === key(s)) || s;
}
/* 2027-01-31, 2027-01-31T12:00:00Z and 31/01/2027 all become 2027-01-31. Anything else is kept as written. */
function tenderDay(v) {
  const s = clean(v, 60);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}` : s;
}
function tenderValue(r) {
  if (typeof r.value !== "number") return clean(r.value, 120);
  const sign = { GBP: "£", EUR: "€" }[clean(r.currency, 3).toUpperCase()] || "";
  return sign + r.value.toLocaleString("en-GB");
}
/* Only the details that were sent, so a short update doesn't blank the rest. */
function tenderDetails(r) {
  const out = {};
  const put = (k, v) => { if (v) out[k] = v; };
  put("category", tenderCategory(r.category));
  put("subcategory", clean(r.subcategory, 120));
  put("buyer", clean(r.buyer, 200));
  put("title", clean(r.title, 300));
  put("food", clean(Array.isArray(r.food) ? r.food.join(", ") : r.food, 400));
  put("route", clean(r.route, 300));
  put("value", tenderValue(r));
  put("deadline", tenderDay(r.deadline));
  put("notice_type", clean(r.notice_type || r.type, 80));
  const fit = clean(r.fit, 20).toLowerCase();
  put("fit", fit.startsWith("strong") ? "Strong" : fit.startsWith("partial") ? "Partial" : "");
  const url = clean(r.url || r.link || r.notice_url, 600);
  put("url", /^https?:\/\//i.test(url) ? url : "");
  return out;
}

async function saveTenders(part, now) {
  if (!part || typeof part !== "object") return null;
  const store = intel();
  const result = { added: [], updated: [], unchanged: 0, skipped: 0 };
  const rows = new Map();
  for (const r of (Array.isArray(part.list) ? part.list : []).slice(0, 500)) {
    const id = r && typeof r === "object" ? slug(r.id) || slug(`${clean(r.buyer)} ${clean(r.title)}`) : "";
    if (!id || !clean(r.title)) { result.skipped++; continue; }
    rows.set(id, r);
  }
  const save = async ([id, r]) => {
    const key = `t/${id}`;
    const details = tenderDetails(r);
    const old = await store.get(key, { type: "json" });
    if (!old) {
      await store.setJSON(key, {
        id, ...details,
        status: TENDER_STATUSES.includes(r.status) ? r.status : "New",
        owner: clean(r.owner, 80), notes: [],
        history: [{ ts: now, text: "Found by the tender check" }],
        added: now, updated: now
      });
      result.added.push(id);
      return;
    }
    const changed = Object.keys(details).filter((k) => details[k] !== old[k]);
    if (!changed.length) { result.unchanged++; return; }
    const next = { ...old, ...details, updated: now };
    if (changed.includes("deadline") && old.deadline) {
      next.history = [...(Array.isArray(old.history) ? old.history : []), { ts: now, text: `Deadline changed from ${old.deadline} to ${details.deadline}` }].slice(-60);
    }
    await store.setJSON(key, next);
    result.updated.push(id);
  };
  /* A few at a time, so a long list finishes inside the function's time limit. */
  const all = [...rows];
  for (let i = 0; i < all.length; i += 20) await Promise.all(all.slice(i, i + 20).map(save));

  const meta = (await store.get("cfg/tenders", { type: "json" })) || {};
  const cats = (Array.isArray(part.categories) ? part.categories : []).slice(0, 30).map(tenderCategory).filter(Boolean);
  await store.setJSON("cfg/tenders", {
    as_of: clean(part.as_of, 40) || new Date(now).toISOString(),
    categories: cats.length ? [...new Set(cats)] : meta.categories || [],
    received: now
  });
  return result;
}

/* ---- posts planner ----
   Each post is kept under its own id (p/<id>). It goes Draft, Approved, Scheduled, Posted.
   Nothing here sends anything to LinkedIn: a person copies the post and schedules it there.
   rev goes up on every save, so nobody approves or overwrites a version they haven't seen. */
const POST_STATUSES = ["Draft", "Approved", "Scheduled", "Posted"];
const POST_MAX = 3000;   /* LinkedIn's own limit for one post */

/* YYYY-MM-DD and a real day, "" for no date, or null if it isn't a date. */
function postDay(v) {
  const s = clean(v, 20);
  if (!s) return "";
  const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(s + "T12:00:00Z") : NaN;
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s ? s : null;
}
/* Things to confirm. One already ticked stays ticked while its wording is the same. */
function postChecks(list, old = []) {
  const texts = [...new Set((Array.isArray(list) ? list : []).slice(0, 20).map((c) => clean(c, 300)).filter(Boolean))];
  return texts.map((text) => old.find((o) => o.text === text) || { text, done: false });
}
function makePost(r, now, who) {
  r = r && typeof r === "object" ? r : {};
  const text = clean(r.text, 6000), date = postDay(r.date) || "";
  if (!text) return null;
  const topic = clean(r.topic, 160);
  const id = slug(r.id) || slug(`${date || new Date(now).toISOString().slice(0, 10)}-${topic || text.slice(0, 40)}`);
  if (!id) return null;
  return {
    id, rev: 1, date, market: clean(r.market, 80), topic, picture: clean(r.picture, 300), text,
    checks: postChecks(r.checks), status: "Draft",
    history: [{ ts: now, text: `${who} added it` }], added: now, updated: now
  };
}
/* Changes one post in place. Returns a message for the person if it isn't allowed. */
function changePost(p, b, now, who) {
  const log = (text) => p.history.push({ ts: now, text });
  const open = () => p.checks.filter((c) => !c.done).length;

  if (b.fields && typeof b.fields === "object") {
    if (p.status === "Posted") return "This one has already been posted.";
    const f = b.fields, next = {};
    for (const [k, max] of [["market", 80], ["topic", 160], ["picture", 300], ["text", 6000]]) {
      if (typeof f[k] === "string") next[k] = clean(f[k], max);
    }
    if (next.text === "") return "A post needs some words.";
    if (typeof f.date === "string") {
      next.date = postDay(f.date);
      if (next.date === null) return "That isn't a date.";
    }
    const before = JSON.stringify(p.checks);
    const changed = Object.keys(next).filter((k) => next[k] !== p[k]);
    Object.assign(p, next);
    if (Array.isArray(f.checks)) p.checks = postChecks(f.checks, p.checks);
    if (JSON.stringify(p.checks) !== before) changed.push("checks");
    if (changed.length) {
      const names = { text: "wording", checks: "things to confirm" };
      log(`${who} changed the ${changed.map((k) => names[k] || k).join(", ")}`);
      /* New wording needs a fresh yes. A new date only needs scheduling again. */
      if (p.status !== "Draft" && (changed.includes("text") || open())) {
        p.status = "Draft";
        log("Back to draft, so it needs approving again");
      } else if (p.status === "Scheduled" && changed.includes("date")) {
        p.status = "Approved";
        log("Date changed, so it needs scheduling again");
      }
    }
  }

  if (b.check !== undefined) {
    const c = p.checks[b.check];
    if (!Number.isInteger(b.check) || !c) return "That check isn't there any more.";
    if (p.status === "Posted") return "This one has already been posted.";
    if (c.done !== !!b.done) {
      p.checks[b.check] = b.done ? { text: c.text, done: true, by: who, ts: now } : { text: c.text, done: false };
      log(`${who} ${b.done ? "confirmed" : "unticked"}: ${c.text}`);
      if (!b.done && p.status !== "Draft") { p.status = "Draft"; log("Back to draft, so it needs approving again"); }
    }
  }

  if (b.status !== undefined && b.status !== p.status) {
    const to = POST_STATUSES.indexOf(b.status), from = POST_STATUSES.indexOf(p.status);
    if (to < 0) return "That isn't a status.";
    if (to > from) {
      if (open()) return "Confirm everything on the list first.";
      if (p.text.length > POST_MAX) return `LinkedIn allows ${POST_MAX} characters. This has ${p.text.length}.`;
      if (from === 0 && to > 1) return "Approve it first.";
      if (to === 2 && !p.date) return "Give it a date first.";
    }
    p.status = b.status;
    log(b.status === "Draft" ? `${who} moved it back to draft` : `${who} marked it ${b.status.toLowerCase()}`);
  }
  return "";
}

export default async (req) => {
  const origin = req.headers.get("origin") || "";
  const cors = corsFor(origin);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  const now = Date.now();
  const store = intel();

  /* ---- the hourly task ---- */
  if (req.headers.get("x-capture-key")) {
    if (!isCapture(req)) return json({ error: "Forbidden" }, 403, cors);
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);
    let b;
    try {
      const text = await req.text();
      if (text.length > 1500000) return json({ error: "Too large" }, 413, cors);
      b = JSON.parse(text);
    } catch { return json({ error: "Bad request" }, 400, cors); }
    if (b.ping) return json({ ok: true }, 200, cors);   /* key check only */
    const saved = await saveSnapshots(b, now);
    const alerts = await addAlerts(b.alerts, now, "");
    const tenders = await saveTenders(b.tenders, now);
    await store.setJSON("meta/last-capture", { ts: now, saved, alerts: alerts.length });
    return json({ ok: true, saved, alerts, ...(tenders ? { tenders } : {}) }, 200, cors);
  }

  /* ---- the team ---- */
  if (!isTeam(req)) return json({ error: "Wrong password" }, 401);

  if (req.method === "GET") {
    const [alerts, social, linkedin, competitors, ga, mentions, stockists, last, tenders, tmeta, posts] = await Promise.all([
      listPrefix("a/"),
      store.get("snap/social", { type: "json" }),
      store.get("snap/linkedin", { type: "json" }),
      store.get("snap/competitors", { type: "json" }),
      store.get("snap/ga", { type: "json" }),
      store.get("snap/mentions", { type: "json" }),
      store.get("cfg/stockists", { type: "json" }),
      store.get("meta/last-capture", { type: "json" }),
      listPrefix("t/"),
      store.get("cfg/tenders", { type: "json" }),
      listPrefix("p/")
    ]);
    alerts.sort((a, b) => b.ts - a.ts);
    return json({ alerts, social, linkedin, competitors, ga, mentions, stockists: stockists || [], lastCapture: last, tenders: { as_of: tmeta?.as_of || "", categories: tmeta?.categories || [], list: tenders }, posts });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let b;
  try {
    const text = await req.text();
    if (text.length > 1500000) return json({ error: "Too large" }, 413);
    b = JSON.parse(text);
  } catch { return json({ error: "Bad request" }, 400); }
  const who = clean(b.by, 80) || "Someone";

  if (b.action === "alert-update") {
    const key = `a/${slug(b.id)}`;
    const a = await store.get(key, { type: "json" });
    if (!a) return json({ error: "Not found" }, 404);
    a.history = Array.isArray(a.history) ? a.history : [];
    a.notes = Array.isArray(a.notes) ? a.notes : [];
    if ((b.status === "open" || b.status === "done") && b.status !== a.status) {
      a.status = b.status;
      a.history.push({ ts: now, text: b.status === "done" ? `${who} dealt with it` : `${who} reopened it` });
      if (b.status === "done") a.doneTs = now;
    }
    if (typeof b.owner === "string" && clean(b.owner, 80) !== a.owner) {
      a.owner = clean(b.owner, 80);
      a.history.push({ ts: now, text: a.owner ? `${who} gave it to ${a.owner}` : `${who} unassigned it` });
    }
    if (b.priority && ["High", "Medium", "Low"].includes(b.priority) && b.priority !== a.priority) {
      a.priority = b.priority;
      a.history.push({ ts: now, text: `${who} set priority to ${b.priority}` });
    }
    if (b.note) a.notes.push({ ts: now, by: who, text: clean(b.note, 2000) });
    await store.setJSON(key, a);
    return json({ ok: true, alert: a });
  }

  if (b.action === "tender-update") {
    const key = `t/${slug(b.id)}`;
    const t = await store.get(key, { type: "json" });
    if (!t) return json({ error: "Not found" }, 404);
    t.history = Array.isArray(t.history) ? t.history : [];
    t.notes = Array.isArray(t.notes) ? t.notes : [];
    if (TENDER_STATUSES.includes(b.status) && b.status !== t.status) {
      t.status = b.status;
      t.history.push({ ts: now, text: `${who} set status to ${b.status}` });
    }
    if (typeof b.owner === "string" && clean(b.owner, 80) !== t.owner) {
      t.owner = clean(b.owner, 80);
      t.history.push({ ts: now, text: t.owner ? `${who} gave it to ${t.owner}` : `${who} unassigned it` });
    }
    if (clean(b.note)) t.notes.push({ ts: now, by: who, text: clean(b.note, 2000) });
    await store.setJSON(key, t);
    return json({ ok: true, tender: t });
  }

  /* Adds posts that aren't already there. Never changes one that is. */
  if (b.action === "posts-add") {
    const added = [], skipped = [];
    for (const raw of (Array.isArray(b.posts) ? b.posts : []).slice(0, 60)) {
      const p = makePost(raw, now, who);
      if (!p) continue;
      if (await store.get(`p/${p.id}`)) { skipped.push(p.id); continue; }
      await store.setJSON(`p/${p.id}`, p);
      added.push(p);
    }
    return json({ ok: true, added, skipped });
  }

  if (b.action === "post-update" || b.action === "post-delete") {
    const key = `p/${slug(b.id)}`;
    const p = await store.get(key, { type: "json" });
    if (!p) return json({ error: "That post has been deleted.", gone: true }, 404);
    if (b.rev !== p.rev) return json({ error: "Someone else just changed this post. Here’s the latest.", post: p }, 409);
    if (b.action === "post-delete") {
      await store.delete(key);
      return json({ ok: true });
    }
    const next = JSON.parse(JSON.stringify(p));
    const error = changePost(next, b, now, who);
    if (error) return json({ error, post: p }, 400);
    if (next.history.length !== p.history.length) {
      next.history = next.history.slice(-60);
      next.rev = p.rev + 1;
      next.updated = now;
      await store.setJSON(key, next);
    }
    return json({ ok: true, post: next });
  }

  if (b.action === "alert-add") {
    const added = await addAlerts([{ ...b.alert, ts: now }], now, who);
    const a = added[0] ? await store.get(`a/${added[0]}`, { type: "json" }) : null;
    return json({ ok: !!a, alert: a });
  }

  if (b.action === "alert-delete") {
    await store.delete(`a/${slug(b.id)}`);
    return json({ ok: true });
  }

  if (b.action === "stockists") {
    const rows = cleanStockists(b.stockists);
    await store.setJSON("cfg/stockists", rows);
    return json({ ok: true, stockists: rows });
  }

  /* One-off: bring over alerts, social, LinkedIn, competitors and stockists from the old tracker. */
  if (b.action === "import") {
    const saved = await saveSnapshots(b, now);
    const alerts = await addAlerts(b.alerts, now, "");
    let stockists = 0;
    if (Array.isArray(b.stockists) && b.stockists.length) {
      const existing = await store.get("cfg/stockists", { type: "json" });
      if (!existing || !existing.length || b.replaceStockists) {
        const rows = cleanStockists(b.stockists);
        await store.setJSON("cfg/stockists", rows);
        stockists = rows.length;
      }
    }
    const tenders = await saveTenders(b.tenders, now);
    return json({ ok: true, saved, alerts: alerts.length, stockists, ...(tenders ? { tenders } : {}) });
  }

  return json({ error: "Unknown action" }, 400);
};

export const config = { path: "/api/intel" };
