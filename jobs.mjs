// DELI LITES — live vacancies feed for delilites.com/careers
// Reads the public HBHR jobs board and returns the open roles as JSON.
// URL once deployed: https://<your-site>.netlify.app/.netlify/functions/jobs

const BOARD = 'https://app.hbhr.io/jobs-feed/web/company/63ed0af1b2a82';
const ALLOWED = ['https://delilites.com', 'https://www.delilites.com'];
const TOWNS = ['Warrenpoint', 'Newry', 'Belfast', 'Dublin', 'Cork', 'Galway', 'Derry'];

const decode = (s) => s
  .replace(/<br\s*\/?>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#039;|&#39;|&rsquo;/g, '’')
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/\s+/g, ' ').trim();

export function parse(html) {
  const jobs = [];
  const blocks = html.split(/class="card-body vacancy-item"/).slice(1);
  for (const b of blocks) {
    const a = b.match(/<h3[^>]*vacancy-title[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const full = decode(a[2]);
    const m = full.match(/^(.*?)\s*\(([^()]*\/[^()]*)\)\s*$/);           // "Machine Operator (BF025/MO1808)"
    const title = m ? m[1] : full;
    const h5 = [...b.matchAll(/<h5[^>]*>([\s\S]*?)<\/h5>/gi)].map((x) => x[1]);
    const address = h5[0] ? decode(h5[0]) : '';
    const badges = h5[1] ? [...h5[1].matchAll(/<span[^>]*badge[^>]*>([\s\S]*?)<\/span>/gi)].map((x) => decode(x[1])) : [];
    const salary = (badges[0] || '').replace(/^-$/, '');
    const type = badges[1] || '';
    const descM = b.match(/<div class="mt-3">([\s\S]*?)<\/div>/i);
    let summary = descM ? decode(descM[1]).replace(/^The Role:\s*/i, '') : '';
    if (summary.length > 160) summary = summary.slice(0, 157).replace(/\s+\S*$/, '') + '…';
    const where = TOWNS.find((t) => new RegExp(t, 'i').test(full + ' ' + address)) || address.split(',').slice(-1)[0] || '';
    jobs.push({ title, ref: m ? m[2] : '', location: where, type, salary, summary, url: a[1] });
  }
  return jobs;
}

export default async (req) => {
  const origin = req.headers.get('origin') || '';
  const cors = {
    'Access-Control-Allow-Origin': ALLOWED.includes(origin) ? origin : ALLOWED[0],
    'Vary': 'Origin',
    'Content-Type': 'application/json; charset=utf-8',
    // cache on Netlify's edge for 15 minutes so the jobs board isn't hit on every visit
    'Cache-Control': 'public, max-age=300',
    'Netlify-CDN-Cache-Control': 'public, s-maxage=900, stale-while-revalidate=3600',
  };
  try {
    const r = await fetch(BOARD, { headers: { 'User-Agent': 'DELI LITES careers feed' } });
    if (!r.ok) throw new Error('board ' + r.status);
    const jobs = parse(await r.text());
    return new Response(JSON.stringify({ updated: new Date().toISOString(), board: BOARD, jobs }), { headers: cors });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e.message || e), board: BOARD, jobs: [] }), { status: 502, headers: cors });
  }
};
