// Reacho API — /api/people
// Finds a company's senior decision-makers via the hidden Decision-Makers engine.
// The engine verifies every person's CURRENT role against the exact company
// (by LinkedIn id / universalName, never free-text) → no namesake / parent-child
// mixing, no stale people. Backend is never exposed — clients only see "Reacho".
//
// Preferred input = the exact entity the user picked (companyUrl + name), which
// makes matching exact and skips name-resolution entirely (zero wrong-company).
//
// SECURITY:
//   * When SUPABASE_SERVICE_KEY is set the endpoint is LOCKED: valid JWT required,
//     1 credit spent atomically per search, 0 credits -> 402. Refund on no-data.
//   * Service key + engine token live only in Vercel env, never in the browser.

const AGENT = "event-data-api~company-decision-makers"; // hidden engine (Apify actor)
const CACHE_DAYS = Number(process.env.CACHE_DAYS || 30);
const COUNTRY = process.env.PEOPLE_COUNTRY || "India";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
const ANON_KEY = process.env.SUPABASE_ANON_KEY || "sb_publishable_RonTRjQiEKcIBsPUn2xpfQ_gR2cMPj2";
const AUTH_ENABLED = !!(SUPABASE_URL && SERVICE_KEY);
const APIFY_TOKEN = process.env.APIFY_TOKEN;

// ---------- seniority tiers (for UI sort/labels only) ----------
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
function norm(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }

// ---------- hidden engine call (Apify run-sync) ----------
async function fetchFromEngine({ companyName, companyUrl, jobTitles }) {
  if (!APIFY_TOKEN) throw new Error("NO_KEY");
  const body = { country: COUNTRY, minLeaders: 12, maxCostUsd: 3 };
  // Use the Apify-actor LinkedIn backend → billed to APIFY_TOKEN, no HarvestAPI
  // key needed. (Set PEOPLE_PROVIDER=harvestapi-direct + HARVEST_API_KEY on the
  // actor later if you want the no-Apify-run path.)
  body.linkedinProvider = process.env.PEOPLE_PROVIDER || "harvestapi";
  if (companyName) body.companyName = companyName;
  if (companyUrl) body.companyLinkedinUrl = companyUrl;
  if (Array.isArray(jobTitles) && jobTitles.length) body.jobTitles = jobTitles;
  // Ask the engine to return clickable PUBLIC profile URLs (/in/<name>) instead of the
  // member-id URLs (/in/ACwAA...) that show "Profile Not Found" to logged-out clients.
  body.resolvePublicUrls = true;

  // run-sync waits for the whole engine run. The engine can take longer now (small-company
  // fallback + transient-failure retries), so give it room: 290s here, 300s Vercel function.
  const RUN_TIMEOUT = Number(process.env.ENGINE_TIMEOUT || 290);
  const url = `https://api.apify.com/v2/acts/${AGENT}/run-sync-get-dataset-items?token=${APIFY_TOKEN}&timeout=${RUN_TIMEOUT}`;
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (r.status === 402) throw new Error("PROVIDER_CREDITS");
  if (!r.ok) throw new Error("PROVIDER_" + r.status);
  const rows = await r.json();
  if (!Array.isArray(rows)) return [];

  const seen = new Set();
  return rows
    .filter((p) => p && (p.name || p.linkedinUrl) && (p.pick !== "NOT FOUND"))
    .map((p) => {
      const role = p.designation || p.role || "";
      // isDecisionMaker comes from the engine (true = real senior; false = junior staff
      // surfaced only for tiny companies). Fall back to the local tier if absent.
      const isDM = (typeof p.isDecisionMaker === "boolean")
        ? p.isDecisionMaker : (tierOf(role) !== "other");
      return {
        name: p.name || "",
        role,
        tier: tierOf(role),
        isDecisionMaker: isDM,
        company: p.company || "",
        location: p.location || "",
        linkedin: p.linkedinUrl || "",
        memberId: p.linkedinMemberId || "",
        photo: p.photoUrl || "",
        verified: p.verifyStatus === "current-role-at-company" || !!p.currentTitleVerified,
        id: p.linkedinUrl || p.name,
      };
    })
    .filter((p) => p.id && !seen.has(p.id) && seen.add(p.id))
    // real decision-makers first, then by seniority tier
    .sort((a, b) => (a.isDecisionMaker === b.isDecisionMaker
      ? TIER_RANK[a.tier] - TIER_RANK[b.tier]
      : (a.isDecisionMaker ? -1 : 1)))
    .slice(0, 14);
}

// ---------- auth + credits (server-side only, service key) ----------
async function verifyUser(req) {
  const h = req.headers["authorization"] || req.headers["Authorization"] || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token) return null;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: ANON_KEY, Authorization: "Bearer " + token } });
    if (!r.ok) return null;
    const u = await r.json();
    return u && u.id ? u : null;
  } catch { return null; }
}
async function spendCredit(userId, amount) {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/spend_credit`, {
      method: "POST",
      headers: { apikey: SERVICE_KEY, Authorization: "Bearer " + SERVICE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ p_user: userId, p_amount: amount }),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

// ---------- Supabase cache (REST, service key) ----------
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
  if (ageDays > CACHE_DAYS) return null;
  return row.data;
}
async function cachePut(companyId, data) {
  if (!cacheReady()) return;
  const body = JSON.stringify([{ company_id: companyId, data, fetched_at: new Date().toISOString() }]);
  await fetch(`${SUPABASE_URL}/rest/v1/companies_cache`, {
    method: "POST",
    headers: { apikey: SERVICE_KEY, Authorization: "Bearer " + SERVICE_KEY, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates" },
    body,
  }).catch(() => {});
}

// ---------- output formats ----------
function toCSV(company, people) {
  const head = ["Name", "Role", "Tier", "Company", "Location", "LinkedIn"];
  const esc = (v) => `"${String(v || "").replace(/"/g, '""')}"`;
  const lines = [head.join(",")];
  people.forEach((p) => lines.push([p.name, p.role, p.tier, p.company, p.location, p.linkedin].map(esc).join(",")));
  return lines.join("\n");
}
function toXML(company, people) {
  const esc = (v) => String(v || "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
  const items = people.map((p) =>
    `  <person>\n    <name>${esc(p.name)}</name>\n    <role>${esc(p.role)}</role>\n    <tier>${p.tier}</tier>\n    <company>${esc(p.company)}</company>\n    <location>${esc(p.location)}</location>\n    <linkedin>${esc(p.linkedin)}</linkedin>\n  </person>`
  ).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<company name="${esc(company.name)}">\n${items}\n</company>`;
}

// ---------- mock fallback (site works before keys / top-up) ----------
const MOCK = {
  people: [
    { name: "Demo CEO", role: "Chief Executive Officer", tier: "cxo", company: "Demo", location: "India", linkedin: "#", id: "demo1" },
    { name: "Demo VP", role: "VP, Sales", tier: "vp", company: "Demo", location: "India", linkedin: "#", id: "demo2" },
    { name: "Demo Director", role: "Director, Operations", tier: "dir", company: "Demo", location: "Global", linkedin: "#", id: "demo3" },
  ],
};

// ---------- handler ----------
module.exports = async (req, res) => {
  const q = req.query || {};
  const company = (q.company || "").trim();
  const format = (q.format || "json").toLowerCase();
  // Picker-selected exact entity (preferred — zero wrong-company risk).
  const pickedUniversal = (q.universalName || "").trim();
  const pickedName = (q.name || "").trim();
  const pickedUrl = (q.companyUrl || q.linkedin || "").trim();
  const jobTitles = String(q.titles || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!company && !pickedName && !pickedUrl) { res.status(400).json({ error: "company is required" }); return; }

  const displayName = pickedName || company;

  // ---- auth gate + charge ----
  let userId = null, creditsLeft = null;
  if (AUTH_ENABLED) {
    const user = await verifyUser(req);
    if (!user) { res.status(401).json({ error: "unauthorized", message: "Please sign in to use Reacho." }); return; }
    userId = user.id;
    const remaining = await spendCredit(userId, 1);
    if (remaining === null) { res.status(500).json({ error: "credit_error", message: "Could not verify your credits. Try again." }); return; }
    if (remaining < 0) { res.status(402).json({ error: "out_of_credits", message: "You're out of credits. Upgrade your plan to continue." }); return; }
    creditsLeft = remaining;
  }

  let result;
  try {
    const cacheKey = pickedUrl || pickedUniversal || norm(displayName);
    const confidence = pickedUrl ? "high" : "review"; // URL picked = exact; raw name = verify

    let people, source;
    const cached = await cacheGet(cacheKey);
    if (cached) { people = cached; source = "cache"; }
    else {
      people = await fetchFromEngine({ companyName: displayName, companyUrl: pickedUrl, jobTitles });
      source = "live";
      if (people.length) await cachePut(cacheKey, people);
    }
    if (!people.length) throw new Error("NOT_FOUND");

    result = {
      company: { name: displayName, universalName: pickedUniversal, url: pickedUrl },
      confidence, source, count: people.length, people, creditsLeft,
    };
  } catch (e) {
    // no real data served → refund the credit
    if (AUTH_ENABLED && userId) {
      const refunded = await spendCredit(userId, -1);
      if (refunded !== null && refunded >= 0) creditsLeft = refunded;
    }
    result = {
      company: { name: displayName, note: e.message === "PROVIDER_CREDITS" ? "live data paused (credits)" : "demo mode" },
      confidence: "demo", source: "mock", count: MOCK.people.length, people: MOCK.people, creditsLeft,
    };
  }

  if (format === "csv") {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${displayName || "reacho"}-reacho.csv"`);
    res.status(200).send(toCSV(result.company, result.people));
  } else if (format === "xml") {
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.status(200).send(toXML(result.company, result.people));
  } else {
    res.setHeader("Content-Type", "application/json");
    res.status(200).json(result);
  }
};

module.exports.config = { maxDuration: 300 };
