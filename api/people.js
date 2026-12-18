// Reacho API — /api/people
// Backend engine: resolves a company, finds its senior decision-makers,
// serves from Supabase cache when fresh, else from the hidden provider.
// NOTE: Apify / HarvestAPI are never exposed — clients only ever see Reacho.
//
// SECURITY:
//   * When SUPABASE_SERVICE_KEY is set, the endpoint is LOCKED:
//       - caller must send a valid Supabase JWT (Authorization: Bearer <token>)
//       - 1 credit is spent server-side (atomic) per search
//       - 0 credits -> 402, no data served
//   * The service key lives only in Vercel env — never in the browser.
//   * If no real data is found (provider down / demo), the credit is refunded.

const PROVIDER_BASE = "https://api.harvest-api.com/linkedin";
const CACHE_DAYS = Number(process.env.CACHE_DAYS || 30);

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
// Public (anon/publishable) key — used only as the apikey when validating a
// user's JWT at /auth/v1/user. Safe to keep in server code (it's public).
const ANON_KEY = process.env.SUPABASE_ANON_KEY || "sb_publishable_RonTRjQiEKcIBsPUn2xpfQ_gR2cMPj2";
const AUTH_ENABLED = !!(SUPABASE_URL && SERVICE_KEY);

// ---------- name normalisation (AWS == Amazon Web Services handled by provider id) ----------
const SUFFIXES = ["ltd", "limited", "pvt", "private", "inc", "llc", "corp", "co", "gmbh", "plc", "llp"];
function norm(s) {
  let x = String(s || "").toLowerCase();
  SUFFIXES.forEach((w) => { x = x.replace(new RegExp("\\b" + w + "\\b", "g"), ""); });
  return x.replace(/[^a-z0-9]/g, ""); // drop spaces, dots, &, +, -, commas
}

// ---------- seniority tiers ----------
const CXO = /\b(ceo|chief executive|founder|co-?founder|chairman|chairperson|president|owner|managing director|proprietor)\b/i;
const VP = /\b(vp|vice president|svp|evp|head of|global head|country head|director of|chief)\b/i;
const DIR = /\b(director|general manager|gm|partner)\b/i;
function tierOf(role) {
  if (CXO.test(role)) return "cxo";
  if (VP.test(role)) return "vp";
  if (DIR.test(role)) return "dir";
  return "other";
}
const TIER_RANK = { cxo: 0, vp: 1, dir: 2, other: 3 };

// ---------- provider calls (hidden) ----------
async function provider(path, params) {
  const key = process.env.HARVEST_API_KEY;
  if (!key) throw new Error("NO_KEY");
  const qs = new URLSearchParams(params).toString();
  const r = await fetch(`${PROVIDER_BASE}${path}?${qs}`, { headers: { "X-API-KEY": key } });
  if (r.status === 402) throw new Error("PROVIDER_CREDITS");
  if (!r.ok) throw new Error("PROVIDER_" + r.status);
  return r.json();
}

async function resolveCompany(name) {
  const d = await provider("/company", { search: name });
  const e = d && d.element;
  if (!e) return null;
  return { id: String(e.id), universalName: e.universalName, name: e.name, url: e.linkedinUrl };
}

async function fetchPeople(company) {
  // company-only search is strict (no namesake leak); we then rank by seniority.
  const out = [];
  for (const title of ["Chief", "President", "Founder", "VP", "Vice President", "Head", "Director"]) {
    let d;
    try { d = await provider("/profile-search", { currentCompanyUniversalName: company.universalName, title, page: 1 }); }
    catch { continue; }
    (d.elements || []).forEach((p) => {
      out.push({
        name: p.name,
        role: p.position || "",
        tier: tierOf(p.position || ""),
        location: (p.location && p.location.linkedinText) || "",
        linkedin: p.linkedinUrl || (p.publicIdentifier ? "https://linkedin.com/in/" + p.publicIdentifier : ""),
        id: p.publicIdentifier || p.id,
      });
    });
  }
  // de-dup by profile id, keep senior tiers first, cap list
  const seen = new Set();
  return out
    .filter((p) => (p.id && !seen.has(p.id) && seen.add(p.id)))
    .sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier])
    .slice(0, 12);
}

// ---------- auth + credits (server-side only) ----------
async function verifyUser(req) {
  const h = req.headers["authorization"] || req.headers["Authorization"] || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token) return null;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: ANON_KEY, Authorization: "Bearer " + token },
    });
    if (!r.ok) return null;
    const u = await r.json();
    return u && u.id ? u : null;
  } catch { return null; }
}

// spend_credit(p_user, p_amount): decrements atomically; returns remaining, or -1.
// A negative amount refunds (used when we fall back to demo/no-data).
async function spendCredit(userId, amount) {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/spend_credit`, {
      method: "POST",
      headers: {
        apikey: SERVICE_KEY,
        Authorization: "Bearer " + SERVICE_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ p_user: userId, p_amount: amount }),
    });
    if (!r.ok) return null;
    return await r.json(); // integer
  } catch { return null; }
}

// ---------- Supabase cache (REST, service key, no SDK) ----------
function cacheReady() { return !!(SUPABASE_URL && SERVICE_KEY); }
async function cacheGet(companyId) {
  if (!cacheReady()) return null;
  const url = `${SUPABASE_URL}/rest/v1/companies_cache?company_id=eq.${encodeURIComponent(companyId)}&select=*`;
  const r = await fetch(url, { headers: { apikey: SERVICE_KEY, Authorization: "Bearer " + SERVICE_KEY } });
  if (!r.ok) return null;
  const rows = await r.json();
  const row = rows && rows[0];
  if (!row) return null;
  const ageDays = (Date.now() - new Date(row.fetched_at).getTime()) / 86400000;
  if (ageDays > CACHE_DAYS) return null; // stale
  return row.data;
}
async function cachePut(companyId, data) {
  if (!cacheReady()) return;
  const body = JSON.stringify([{ company_id: companyId, data, fetched_at: new Date().toISOString() }]);
  await fetch(`${SUPABASE_URL}/rest/v1/companies_cache`, {
    method: "POST",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates",
    },
    body,
  }).catch(() => {});
}

// ---------- output formats (like Apify: json / csv / xml) ----------
function toCSV(company, people) {
  const head = ["Name", "Role", "Tier", "Location", "LinkedIn"];
  const esc = (v) => `"${String(v || "").replace(/"/g, '""')}"`;
  const lines = [head.join(",")];
  people.forEach((p) => lines.push([p.name, p.role, p.tier, p.location, p.linkedin].map(esc).join(",")));
  return lines.join("\n");
}
function toXML(company, people) {
  const esc = (v) => String(v || "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
  const items = people.map((p) =>
    `  <person>\n    <name>${esc(p.name)}</name>\n    <role>${esc(p.role)}</role>\n    <tier>${p.tier}</tier>\n    <location>${esc(p.location)}</location>\n    <linkedin>${esc(p.linkedin)}</linkedin>\n  </person>`
  ).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<company name="${esc(company.name)}">\n${items}\n</company>`;
}

// ---------- mock fallback (so the site works before keys / top-up) ----------
const MOCK = {
  people: [
    { name: "Demo CEO", role: "Chief Executive Officer", tier: "cxo", location: "India", linkedin: "#", id: "demo1" },
    { name: "Demo VP", role: "VP, Sales", tier: "vp", location: "India", linkedin: "#", id: "demo2" },
    { name: "Demo Director", role: "Director, Operations", tier: "dir", location: "Global", linkedin: "#", id: "demo3" },
  ],
};

// ---------- handler ----------
module.exports = async (req, res) => {
  const q = req.query || {};
  const company = (q.company || "").trim();
  const format = (q.format || "json").toLowerCase();
  if (!company) { res.status(400).json({ error: "company is required" }); return; }

  // ---- auth gate + charge (only when the backend is fully configured) ----
  let userId = null;
  let creditsLeft = null;
  if (AUTH_ENABLED) {
    const user = await verifyUser(req);
    if (!user) {
      res.status(401).json({ error: "unauthorized", message: "Please sign in to use Reacho." });
      return;
    }
    userId = user.id;
    const remaining = await spendCredit(userId, 1);
    if (remaining === null) {
      res.status(500).json({ error: "credit_error", message: "Could not verify your credits. Try again." });
      return;
    }
    if (remaining < 0) {
      res.status(402).json({ error: "out_of_credits", message: "You're out of credits. Upgrade your plan to continue." });
      return;
    }
    creditsLeft = remaining;
  }

  let result;
  try {
    const resolved = await resolveCompany(company);
    if (!resolved) throw new Error("NOT_FOUND");

    // name-match confidence (strict vs review) — pure-namesake protection
    const match = norm(resolved.name) === norm(company) || norm(resolved.name).includes(norm(company)) || norm(company).includes(norm(resolved.name));
    const confidence = match ? "high" : "review";

    const cached = await cacheGet(resolved.id);
    let people, source;
    if (cached) { people = cached; source = "cache"; }
    else { people = await fetchPeople(resolved); source = "live"; await cachePut(resolved.id, people); }

    result = { company: resolved, confidence, source, count: people.length, people, creditsLeft };
  } catch (e) {
    // graceful fallback: never 500 to the client — show demo data + a note.
    // We served no real data, so refund the credit we just charged.
    if (AUTH_ENABLED && userId) {
      const refunded = await spendCredit(userId, -1);
      if (refunded !== null && refunded >= 0) creditsLeft = refunded;
    }
    result = {
      company: { name: company, note: e.message === "PROVIDER_CREDITS" ? "live data paused (credits)" : "demo mode" },
      confidence: "demo",
      source: "mock",
      count: MOCK.people.length,
      people: MOCK.people,
      creditsLeft,
    };
  }

  if (format === "csv") {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${company}-reacho.csv"`);
    res.status(200).send(toCSV(result.company, result.people));
  } else if (format === "xml") {
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.status(200).send(toXML(result.company, result.people));
  } else {
    res.setHeader("Content-Type", "application/json");
    res.status(200).json(result);
  }
};
