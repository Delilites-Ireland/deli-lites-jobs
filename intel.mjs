/* The Enquiry Hub's sales-intelligence API: alerts, social, LinkedIn, competitors and stockists.
   Team calls need the hub password (HUB_PASSWORD, sent as x-hub-key).
   The hourly "Deli Lites lead capture" task posts with the capture key (CAPTURE_SECRET, sent as x-capture-key). */
import { getStore } from "@netlify/blobs";

const intel = () => getStore({ name: "intel", consistency: "strong" });

const ALERT_TYPES = ["Switch alert", "Competitor", "Possible competitor", "Hot lead", "LinkedIn competitor", "Account growth", "Sign-in needed", "Other"];
const SNAPSHOTS = ["social", "linkedin", "competitors", "ga", "mentions"];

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
    await store.setJSON("meta/last-capture", { ts: now, saved, alerts: alerts.length });
    return json({ ok: true, saved, alerts }, 200, cors);
  }

  /* ---- the team ---- */
  if (!isTeam(req)) return json({ error: "Wrong password" }, 401);

  if (req.method === "GET") {
    const [alerts, social, linkedin, competitors, ga, mentions, stockists, last] = await Promise.all([
      listPrefix("a/"),
      store.get("snap/social", { type: "json" }),
      store.get("snap/linkedin", { type: "json" }),
      store.get("snap/competitors", { type: "json" }),
      store.get("snap/ga", { type: "json" }),
      store.get("snap/mentions", { type: "json" }),
      store.get("cfg/stockists", { type: "json" }),
      store.get("meta/last-capture", { type: "json" })
    ]);
    alerts.sort((a, b) => b.ts - a.ts);
    return json({ alerts, social, linkedin, competitors, ga, mentions, stockists: stockists || [], lastCapture: last });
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
    return json({ ok: true, saved, alerts: alerts.length, stockists });
  }

  return json({ error: "Unknown action" }, 400);
};

export const config = { path: "/api/intel" };
