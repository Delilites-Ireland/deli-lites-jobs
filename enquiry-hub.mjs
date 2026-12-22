/* The Enquiry Hub's private API. Every call needs the hub password (HUB_PASSWORD). */
import { getStore } from "@netlify/blobs";
import { morningList, sendMorning } from "./morning.mjs";

/* ---- shared helpers ---- */

const ALLOWED_ORIGINS = ["https://delilites.com", "https://www.delilites.com"];

const DEFAULT_CONFIG = {
  types: [
    { name: "Retail & Convenience", colour: "#b7d05c" },
    { name: "Cafés & Foodservice", colour: "#69b0df" },
    { name: "Travel & Airline", colour: "#2f6f9e" },
    { name: "Private Label", colour: "#ef3340" },
    { name: "Careers", colour: "#c43a82" },
    { name: "Media & Press", colour: "#8a6a2f" },
    { name: "General", colour: "#9b968e" }
  ],
  team: [],
  routing: {},
  hubUrl: ""
};

const enquiries = () => getStore({ name: "enquiries", consistency: "strong" });
const settings = () => getStore({ name: "hub-settings", consistency: "strong" });

async function getConfig() {
  const c = await settings().get("config", { type: "json" });
  return { ...DEFAULT_CONFIG, ...(c || {}) };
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

/* Post a card to a Teams channel through a Teams "Workflows" webhook (TEAMS_WEBHOOK env var). */
async function postToTeams({ title, lines = [], colour = "Accent", link, linkLabel = "Open in the Enquiry Hub" }) {
  const url = process.env.TEAMS_WEBHOOK;
  if (!url) return { skipped: true };
  const card = {
    type: "AdaptiveCard",
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    version: "1.4",
    msteams: { width: "Full" },
    body: [
      { type: "TextBlock", text: title, weight: "Bolder", size: "Large", wrap: true, color: colour },
      ...lines.filter(Boolean).map((l) =>
        typeof l === "string" ? { type: "TextBlock", text: l, wrap: true, spacing: "Small" } : l
      )
    ],
    actions: link ? [{ type: "Action.OpenUrl", title: linkLabel, url: link }] : []
  };
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "message",
        attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: card }]
      })
    });
    return { ok: r.ok, status: r.status };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

function ownerFor(config, type) {
  const name = config.routing?.[type] || "";
  return config.team.find((m) => m.name === name) || null;
}


/* ---- import helpers (same rules as the website capture) ---- */
function pickF(fields, re) { const f = fields.find((x) => re.test(x.label)); return f ? f.value : ""; }
function hashStr(t) { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) >>> 0; return h.toString(36); }
function buildImported(fields, ts, status, config) {
  const names = config.types.map((t) => t.name);
  let type = pickF(fields, /who we serve|enquiry type|type of enquiry|enquiry about|reason/i).split(",")[0].trim();
  if (/^other$/i.test(type)) type = "General";
  if (!names.includes(type)) {
    const pl = pickF(fields, /private label/i);
    type = /^(yes|i'?d like)/i.test(pl) ? "Private Label" : (names.find((n) => type && n.toLowerCase().startsWith(type.toLowerCase().slice(0, 6))) || "General");
  }
  const name = pickF(fields, /^name|full name|your name/i) || [pickF(fields, /first/i), pickF(fields, /last|surname/i)].filter(Boolean).join(" ");
  const email = pickF(fields, /e-?mail/i);
  const message = pickF(fields, /message|assist|enquiry details|details|comments|how can we help|question|tell us/i);
  const ownerName = config.routing?.[type] || "";
  const owner = config.team.find((m) => m.name === ownerName);
  const id = `${ts}-imp${hashStr(email + "|" + message + "|" + ts)}`;
  return {
    id, ts, type, page: "Imported", status, form: "Imported from Squarespace",
    name: clean(name, 160), email: clean(email, 200), phone: clean(pickF(fields, /phone|mobile|tel/i), 60),
    company: clean(pickF(fields, /^(company|business name|organi[sz]ation|store name|company name)/i), 200),
    message: clean(message, 4000), fields,
    owner: owner ? owner.name : "", notes: [],
    history: [{ ts, text: "Received (imported)" }],
    ...(status === "done" ? { doneTs: ts } : {})
  };
}

/* ---- handler ---- */

function authorised(req) {
  const pw = process.env.HUB_PASSWORD;
  const given = req.headers.get("x-hub-key") || "";
  if (!pw || given.length !== pw.length) return false;
  let diff = 0;
  for (let i = 0; i < pw.length; i++) diff |= pw.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

async function listAll() {
  const store = enquiries();
  const { blobs } = await store.list({ prefix: "e/" });
  const items = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })));
  return items.filter(Boolean).sort((a, b) => b.ts - a.ts);
}

export default async (req) => {
  if (!authorised(req)) return json({ error: "Wrong password" }, 401);
  const store = enquiries();

  if (req.method === "GET") {
    const [items, config] = await Promise.all([listAll(), getConfig()]);
    return json({ items, config, teams: !!process.env.TEAMS_WEBHOOK });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let b;
  try { b = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const who = clean(b.by, 80) || "Someone";

  if (b.action === "update") {
    const key = `e/${clean(b.id, 80)}`;
    const item = await store.get(key, { type: "json" });
    if (!item) return json({ error: "Not found" }, 404);
    const now = Date.now();
    const config = await getConfig();

    if (b.status && ["new", "progress", "done"].includes(b.status) && b.status !== item.status) {
      const label = { new: "New", progress: "In progress", done: "Done" }[b.status];
      item.status = b.status;
      item.history.push({ ts: now, text: `${who} moved it to ${label}` });
      if (b.status === "done") item.doneTs = now;
      if (b.status === "progress" && !item.firstResponseTs) item.firstResponseTs = now;
    }
    if (typeof b.owner === "string" && b.owner !== item.owner) {
      item.owner = clean(b.owner, 80);
      item.history.push({ ts: now, text: item.owner ? `${who} assigned it to ${item.owner}` : `${who} unassigned it` });
      if (item.owner) {
        await postToTeams({
          title: `Enquiry assigned to ${item.owner}`,
          lines: [`**${item.name || "Someone"}**${item.company ? " · " + item.company : ""} · ${item.type}`],
          link: (config.hubUrl || process.env.URL + "/hub.html") + `#${item.id}`
        });
      }
    }
    if (typeof b.type === "string" && b.type && b.type !== item.type) {
      item.history.push({ ts: now, text: `${who} changed the type to ${clean(b.type, 80)}` });
      item.type = clean(b.type, 80);
    }
    if (b.note) {
      item.notes.push({ ts: now, by: who, text: clean(b.note, 2000) });
    }
    await store.setJSON(key, item);
    return json({ ok: true, item });
  }

  if (b.action === "import") {
    const config = await getConfig();
    const rows = Array.isArray(b.rows) ? b.rows.slice(0, 25) : [];
    const status = ["new", "progress", "done"].includes(b.status) ? b.status : "new";
    let added = 0, skipped = 0;
    await Promise.all(rows.map(async (r) => {
      const fields = (Array.isArray(r.fields) ? r.fields : []).slice(0, 40)
        .map((f) => ({ label: clean(f.label, 120), value: clean(f.value, 4000) }))
        .filter((f) => f.label && f.value);
      if (!fields.length) { skipped++; return; }
      const ts = Number(r.ts) && Number(r.ts) < Date.now() + 864e5 ? Number(r.ts) : Date.now();
      const item = buildImported(fields, ts, status, config);
      const key = `e/${item.id}`;
      if (await store.get(key)) { skipped++; return; }   /* already on the board */
      await store.setJSON(key, item);
      added++;
    }));
    return json({ ok: true, added, skipped });
  }

  if (b.action === "delete") {
    await store.delete(`e/${clean(b.id, 80)}`);
    return json({ ok: true });
  }

  if (b.action === "config") {
    const c = b.config || {};
    const next = {
      types: (Array.isArray(c.types) ? c.types : []).slice(0, 20).map((t) => ({ name: clean(t.name, 60), colour: clean(t.colour, 9) })).filter((t) => t.name),
      team: (Array.isArray(c.team) ? c.team : []).slice(0, 40).map((m) => ({ name: clean(m.name, 80), email: clean(m.email, 160), role: clean(m.role, 80) })).filter((m) => m.name),
      routing: Object.fromEntries(Object.entries(c.routing || {}).slice(0, 20).map(([k, v]) => [clean(k, 60), clean(v, 80)])),
      hubUrl: clean(c.hubUrl, 200)
    };
    await settings().setJSON("config", next);
    return json({ ok: true, config: next });
  }

  /* What the 8am Teams message would say now, and a way to send it straight away. */
  if (b.action === "morning-list") return json(await morningList());
  if (b.action === "morning-send") return json(await sendMorning());

  if (b.action === "test-teams") {
    const config = await getConfig();
    const r = await postToTeams({
      title: "The Enquiry Hub is connected",
      lines: ["New website enquiries will be posted here, with who they're assigned to."],
      link: config.hubUrl || process.env.URL + "/hub.html"
    });
    return json(r);
  }

  return json({ error: "Unknown action" }, 400);
};

export const config = { path: "/api/hub" };
