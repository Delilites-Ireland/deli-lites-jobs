/* The morning list: what needs doing today, posted to the Teams channel at 8am UK time, Monday to Friday.
   It only reads. The rules match the Leads, Tenders and Social tabs in hub.html. */
import { getStore } from "@netlify/blobs";
import { buildAll } from "./leads.mjs";
import { getConfig, postToTeams } from "./enquiry-capture.mjs";

const intel = () => getStore({ name: "intel", consistency: "strong" });
const settings = () => getStore({ name: "hub-settings", consistency: "strong" });

const SHOW = 5;            /* names listed in each section, then "and 3 more" */
const TENDER_DAYS = 14;
const POST_DAYS = 7;

/* Today's date and the hour in the UK, whatever the server's clock is set to. */
export function ukNow(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23"
  }).formatToParts(now).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}
const at = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d || "") ? Date.parse(d + "T12:00:00Z") : NaN);
const gap = (d, today) => Math.round((at(d) - at(today)) / 864e5);   /* NaN when there is no date */
const nice = (d, o = {}) => new Date(at(d)).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC", ...o });

/* Names and notes come from website forms, so take out anything Teams would turn into a link or formatting. */
function plain(v, max = 90) {
  const s = String(v == null ? "" : v).replace(/https?:\/\/\S+/gi, "").replace(/[[\]<>*_`#|~\\]/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1).trim() + "…" : s;
}
const row = (...parts) => parts.filter(Boolean).join(" · ");
function dueWord(n) { return n < -1 ? `${-n} days late` : n === -1 ? "1 day late" : n === 0 ? "today" : n === 1 ? "tomorrow" : `in ${n} days`; }

function section(title, list, line) {
  return { title, count: list.length, lines: list.slice(0, SHOW).map(line), more: Math.max(0, list.length - SHOW) };
}

async function listPrefix(store, prefix) {
  const { blobs } = await store.list({ prefix });
  const items = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })));
  return items.filter(Boolean);
}

export async function morningList(now = Date.now()) {
  const today = ukNow(now).day;
  const [leads, tenders, posts] = await Promise.all([buildAll(), listPrefix(intel(), "t/"), listPrefix(intel(), "p/")]);

  const due = leads.filter((l) => l.next_date && !/^(Lost|Not a lead)$/.test(l.status || "") && gap(l.next_date, today) <= 0)
    .sort((a, b) => a.next_date.localeCompare(b.next_date));

  const unowned = leads.filter((l) => {
    if (l.owner || l.enquired !== "Yes" || /Vendor|Recruiter|Competitor/.test(l.kind || "") || /^(Won|Lost|Not a lead)$/.test(l.status || "")) return false;
    const e = l.enquiries || [];
    return !e.some((x) => x.owner) && !(e.length && e.every((x) => x.status === "done"));
  }).sort((a, b) => (b.priority === "High") - (a.priority === "High") || String(b.last_seen).localeCompare(String(a.last_seen)));

  const closing = tenders.filter((t) => {
    const n = gap(t.deadline, today);
    return !/^(Not for us|Closed)$/.test(t.status || "") && n >= 0 && n <= TENDER_DAYS;
  }).sort((a, b) => a.deadline.localeCompare(b.deadline));

  const sort = posts.filter((p) => {
    const n = gap(p.date, today);
    return p.status !== "Posted" && (p.status === "Scheduled" ? n < 0 : n <= POST_DAYS);
  }).sort((a, b) => a.date.localeCompare(b.date));

  const sections = [
    section("Follow-ups due", due, (l) => row(plain(l.org), plain(l.next_step), plain(l.owner, 40) || "no owner", dueWord(gap(l.next_date, today)))),
    section("Enquiries with no owner", unowned, (l) => row(plain(l.org), plain(l.sector, 40), at(l.last_seen) ? "last seen " + nice(l.last_seen) : "")),
    section(`Tenders closing in the next ${TENDER_DAYS} days`, closing, (t) => row(plain(t.title), plain(t.buyer, 60), plain(t.owner, 40) || "no owner", `closes ${nice(t.deadline)}`)),
    section("LinkedIn posts to sort", sort, (p) => row(plain(p.topic || "Untitled post"),
      p.status === "Scheduled" ? "check it went out" : gap(p.date, today) < 0 ? "missed its day" : String(p.status).toLowerCase(), nice(p.date)))
  ].filter((s) => s.count);
  const total = sections.reduce((n, s) => n + s.count, 0);
  return { today, total, sections, title: `${nice(today, { weekday: "long", month: "long" })}: ${total} ${total === 1 ? "thing" : "things"} to sort` };
}

/* Posts the list. Says nothing on a clear day. */
export async function sendMorning(now = Date.now()) {
  const list = await morningList(now);
  if (!list.total) return { empty: true };
  const config = await getConfig();
  const lines = list.sections.flatMap((s) => [
    { type: "TextBlock", text: `${s.title} (${s.count})`, weight: "Bolder", wrap: true, spacing: "Medium" },
    { type: "TextBlock", text: [...s.lines, ...(s.more ? [`and ${s.more} more`] : [])].map((l) => "- " + l).join("\n"), wrap: true, spacing: "Small" }
  ]);
  return postToTeams({ title: list.title, lines, link: config.hubUrl || (process.env.URL ? process.env.URL + "/hub.html" : undefined) });
}

/* The schedule runs in UTC, so it starts at 7 and 8 and only the one that is 8am in the UK carries on.
   The date is kept once a list is sent, so a second start on the same day does nothing. */
export async function runMorning(now = Date.now()) {
  const { day, hour } = ukNow(now);
  if (hour !== 8) return { skipped: "not 8am" };
  if (!process.env.TEAMS_WEBHOOK) return { skipped: "Teams isn't connected" };
  const store = settings();
  if ((await store.get("morning-sent")) === day) return { skipped: "already sent" };
  const r = await sendMorning(now);
  if (r.ok || r.empty) await store.set("morning-sent", day);
  return r;
}

export default async () => {
  const r = await runMorning();
  if (r.ok === false) console.error("Morning list not sent", r.status || r.error);
  else console.log("Morning list", JSON.stringify(r));
};

export const config = { schedule: "0 7,8 * * 1-5" };
