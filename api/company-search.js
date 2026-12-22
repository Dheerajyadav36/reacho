// Reacho API — GET /api/company-search?q=NAME
//
// Returns RANKED company candidates for the picker, so the user selects the
// EXACT entity (parent vs subsidiary) before we fetch people. This kills the
// namesake / parent-child mixing problem at the source.
// Backend engine is hidden — clients only ever see Reacho.
//
// No credits are charged here (picking is free); auth is required so the
// endpoint can't be abused anonymously.

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY  = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
const ANON_KEY     = process.env.SUPABASE_ANON_KEY || "sb_publishable_RonTRjQiEKcIBsPUn2xpfQ_gR2cMPj2";
const AUTH_ENABLED = !!(SUPABASE_URL && SERVICE_KEY);
const APIFY_TOKEN  = process.env.APIFY_TOKEN;

// Abbreviations rarely appear in the official company name, so a bare search
// misses the real parent. Expand common Indian brands to their full name.
const ALIASES = {
  sbi: "State Bank of India",
  aws: "Amazon Web Services",
  lic: "Life Insurance Corporation of India",
  tcs: "Tata Consultancy Services",
  hdfc: "HDFC Bank",
  icici: "ICICI Bank",
  ril: "Reliance Industries",
  bob: "Bank of Baroda",
  pnb: "Punjab National Bank",
  ongc: "Oil and Natural Gas Corporation",
  ntpc: "NTPC Limited",
  bhel: "Bharat Heavy Electricals",
  drl: "Dr. Reddy's Laboratories",
};

function nrm(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }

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

async function searchCompanies(query) {
  const url = `https://api.apify.com/v2/acts/harvestapi~linkedin-company-search/run-sync-get-dataset-items?token=${APIFY_TOKEN}&timeout=70`;
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ searchQuery: query, maxItems: 15 }),
  });
  if (!r.ok) throw new Error("PROVIDER_" + r.status);
  const items = await r.json();
  return Array.isArray(items) ? items : [];
}

function logoOf(it) {
  if (it.logo && typeof it.logo === "string") return it.logo;
  if (Array.isArray(it.logos) && it.logos[0]) return it.logos[0].url || it.logos[0];
  if (it.logo && it.logo.url) return it.logo.url;
  return null;
}

module.exports = async (req, res) => {
  const q = String((req.query && req.query.q) || "").trim();
  if (q.length < 2) { res.status(400).json({ error: "query_too_short" }); return; }
  if (!APIFY_TOKEN) { res.status(503).json({ error: "not_configured" }); return; }

  if (AUTH_ENABLED) {
    const user = await verifyUser(req);
    if (!user) { res.status(401).json({ error: "unauthorized", message: "Please sign in first." }); return; }
  }

  // run the user's query + (if it's a known abbreviation) the full-name query, then merge
  const alias = ALIASES[nrm(q)] || ALIASES[q.toLowerCase()];
  const queries = alias ? [q, alias] : [q];
  const forms = [nrm(q)].concat(alias ? [nrm(alias)] : []);

  let raw = [];
  try {
    const batches = await Promise.all(queries.map((x) => searchCompanies(x).catch(() => [])));
    raw = [].concat(...batches);
  } catch { raw = []; }

  // de-dup by universalName, keep the richest copy
  const byId = new Map();
  raw.forEach((it) => {
    const id = it.universalName || it.publicIdentifier || it.id;
    if (!id) return;
    const prev = byId.get(id);
    if (!prev || (it.followerCount || 0) > (prev.followerCount || 0)) byId.set(id, it);
  });

  const scored = [...byId.values()].map((it) => {
    const name = it.name || it.title || "";
    const n = nrm(name);
    let m = 0;
    forms.forEach((f) => { if (f && (n === f)) m = Math.max(m, 3); else if (f && n.startsWith(f)) m = Math.max(m, 2); else if (f && n.includes(f)) m = Math.max(m, 1); });
    const isCompany = (it.pageType || "").toUpperCase() === "COMPANY" ? 1 : 0;
    return {
      name,
      universalName: it.universalName || it.publicIdentifier || "",
      linkedin: it.linkedinUrl || "",
      followers: it.followerCount || 0,
      employees: it.employeeCount || 0,
      industry: (() => {
        const raw = Array.isArray(it.industries) ? it.industries[0] : it.industry;
        if (!raw) return "";
        if (typeof raw === "string") return raw;
        return raw.name || raw.label || raw.title || raw.value || "";
      })(),
      logo: logoOf(it),
      verified: !!it.pageVerified,
      _m: m, _c: isCompany,
    };
  });

  // rank: name-match, then real company page, then verified, then followers
  scored.sort((a, b) =>
    (b._m - a._m) || (b._c - a._c) || (Number(b.verified) - Number(a.verified)) || (b.followers - a.followers)
  );

  const candidates = scored.slice(0, 8).map(({ _m, _c, ...rest }) => rest);
  res.setHeader("Content-Type", "application/json");
  res.status(200).json({ query: q, candidates });
};

module.exports.config = { maxDuration: 90 };
