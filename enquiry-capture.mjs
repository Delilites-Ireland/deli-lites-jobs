/* Receives a copy of every successful delilites.com form submission. */
import { getStore } from "@netlify/blobs";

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

export async function getConfig() {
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
export async function postToTeams({ title, lines = [], colour = "Accent", link, linkLabel = "Open in the Enquiry Hub" }) {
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

/* ---- handler ---- */

const PAGE_TYPES = [
  [/^\/careers/, "Careers"],
  [/^\/heat-to-eat/, "Cafés & Foodservice"],
  [/^\/bakery/, "Cafés & Foodservice"],
  [/^\/fresh/, "Retail & Convenience"],
  [/^\/deli-plus/, "Retail & Convenience"],
  [/^\/halal/, "Cafés & Foodservice"]
];

function cors(origin) {
  const ok = ALLOWED_ORIGINS.includes(origin);
  return {
    "access-control-allow-origin": ok ? origin : ALLOWED_ORIGINS[0],
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    vary: "origin"
  };
}

function pick(fields, re) {
  const f = fields.find((x) => re.test(x.label));
  return f ? f.value : "";
}

export default async (req) => {
  const origin = req.headers.get("origin") || "";
  const h = cors(origin);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405, h);
  if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "Forbidden" }, 403, h);

  let body;
  try {
    const text = await req.text();
    if (text.length > 30000) return json({ error: "Too large" }, 413, h);
    body = JSON.parse(text);
  } catch {
    return json({ error: "Bad request" }, 400, h);
  }

  const fields = (Array.isArray(body.fields) ? body.fields : [])
    .slice(0, 40)
    .map((f) => ({ label: clean(f.label, 120), value: clean(f.value, 4000) }))
    .filter((f) => f.label && f.value);
  if (!fields.length) return json({ error: "Empty" }, 400, h);

  const page = clean(body.page, 200);
  const config = await getConfig();
  const typeNames = config.types.map((t) => t.name);

  let type = pick(fields, /who we serve|enquiry type|type of enquiry|enquiry about|reason/i).split(",")[0].trim();
  if (/^other$/i.test(type)) type = "General";
  const pl = pick(fields, /private label/i);
  if (!type && /^(yes|i'?d like)/i.test(pl)) type = "Private Label";
  if (!typeNames.includes(type)) {
    const match = typeNames.find((n) => type && n.toLowerCase().startsWith(type.toLowerCase().slice(0, 6)));
    type = match || (PAGE_TYPES.find(([re]) => re.test(page)) || [null, "General"])[1];
  }

  const name = pick(fields, /^name|full name|your name/i) || [pick(fields, /first/i), pick(fields, /last|surname/i)].filter(Boolean).join(" ");
  const email = pick(fields, /e-?mail/i);
  const phone = pick(fields, /phone|mobile|tel/i);
  const company = pick(fields, /^(company|business name|organi[sz]ation|store name|company name)/i);
  const message = pick(fields, /message|assist|enquiry details|details|comments|how can we help|question|tell us/i);

  const ts = Date.now();
  const id = `${ts}-${Math.random().toString(36).slice(2, 8)}`;
  const owner = ownerFor(config, type);

  const item = {
    id, ts, type, page, status: "new",
    form: clean(body.form, 120),
    name: clean(name, 160), email: clean(email, 200), phone: clean(phone, 60),
    company: clean(company, 200), message: clean(message, 4000),
    fields,
    owner: owner ? owner.name : "",
    notes: [],
    history: [{ ts, text: owner ? `Received and assigned to ${owner.name}` : "Received" }]
  };

  await enquiries().setJSON(`e/${id}`, item);

  const hub = config.hubUrl || (process.env.URL ? process.env.URL + "/hub.html" : "");
  const colourMap = { "Careers": "Attention", "Private Label": "Attention" };
  await postToTeams({
    title: `New enquiry: ${item.type}`,
    colour: colourMap[item.type] || "Accent",
    lines: [
      `**${item.name || "Someone"}**${item.company ? " · " + item.company : ""}`,
      item.message ? `“${item.message.slice(0, 280)}${item.message.length > 280 ? "…" : ""}”` : "",
      `Owner: **${item.owner || "Not assigned yet"}**  ·  From: ${page || "website"}`
    ],
    link: hub ? `${hub}#${id}` : undefined
  });

  return json({ ok: true }, 200, h);
};

export const config = { path: "/api/capture" };
