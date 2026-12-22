// Reacho API — POST /api/reveal   body: { linkedin, name?, company? }
//
// Reveals a decision-maker's work email (+ phone when available) for ONE profile.
// Backend engine: a hidden Apify cascade (b2bsearch → vulnv). Clients NEVER see
// Apify — only Reacho. Mirrors Apollo/Lusha: pattern + verify + multi-source.
//
// SECURITY / BILLING:
//   * Caller must send a valid Supabase JWT (Authorization: Bearer <token>).
//   * REVEAL_COST credits are spent server-side (atomic) per successful reveal.
//   * If no email is found, the credit is refunded (you only pay for a hit).
//   * APIFY_TOKEN + service key live only in Vercel env — never in the browser.

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY  = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
const ANON_KEY     = process.env.SUPABASE_ANON_KEY || "sb_publishable_RonTRjQiEKcIBsPUn2xpfQ_gR2cMPj2";
const AUTH_ENABLED = !!(SUPABASE_URL && SERVICE_KEY);

const APIFY_TOKEN = process.env.APIFY_TOKEN;
const REVEAL_COST = Number(process.env.REVEAL_COST || 1);
// Apify run-sync endpoint: waits for the actor and returns dataset items directly.
function apifyUrl(actor) {
  return `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?token=${APIFY_TOKEN}&timeout=90`;
}

// ---------- auth + credits (service key, server-side only) ----------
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
async function spendCredit(userId, amount) {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/spend_credit`, {
      method: "POST",
      headers: { apikey: SERVICE_KEY, Authorization: "Bearer " + SERVICE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ p_user: userId, p_amount: amount }),
    });
    if (!r.ok) return null;
    return await r.json(); // integer remaining, or -1
  } catch { return null; }
}

// ---------- hidden provider: Apify cascade ----------
function pickStr(v) {
  if (!v) return null;
  if (typeof v === "string") return v;
  if (typeof v === "object") return v.email || v.address || v.value || v.number || v.phone || null;
  return null;
}
async function runActor(actor, input) {
  const r = await fetch(apifyUrl(actor), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!r.ok) throw new Error("PROVIDER_" + r.status);
  const items = await r.json();
  return Array.isArray(items) ? items : [];
}

// Primary source: rich email + phone + type.
async function fromB2b(url) {
  const items = await runActor("b2bsearch~linkedin-email-finder", {
    profileUrls: [url], includePersonalEmails: true, includePhones: true, includeProfilesWithoutEmail: true,
  });
  const it = items[0] || {};
  const type = (it.emailType || "").toLowerCase();
  const workList = Array.isArray(it.workEmails) ? it.workEmails.map(pickStr).filter(Boolean) : [];
  const workEmail = (type.startsWith("work") ? it.email : null) || workList[0] || null;
  const personalEmail = type === "personal" ? it.email : (pickStr(it.personalEmail) || null);
  const phones = (it.contactInformation && Array.isArray(it.contactInformation.phones))
    ? it.contactInformation.phones.map(pickStr).filter(Boolean) : [];
  return {
    email: workEmail || it.email || personalEmail || null,
    workEmail, personalEmail,
    emailType: workEmail ? "work" : (personalEmail ? "personal" : null),
    phone: phones[0] || null,
  };
}
// Fallback source: email only.
async function fromVulnv(url) {
  const items = await runActor("vulnv~linkedin-email-finder", { urls: [url] });
  const it = items.find((x) => x && x.found && x.email) || {};
  return it.email ? { email: it.email, workEmail: it.email, personalEmail: null, emailType: "work", phone: null } : null;
}

module.exports = async (req, res) => {
  if (req.method !== "POST") { res.status(405).json({ error: "method_not_allowed" }); return; }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body || "{}"); } catch { body = {}; } }
  const linkedin = String((body && body.linkedin) || "").trim();
  if (!linkedin || !/linkedin\.com\/in\//i.test(linkedin)) {
    res.status(400).json({ error: "bad_profile", message: "A LinkedIn profile URL is required." });
    return;
  }
  if (!APIFY_TOKEN) { res.status(503).json({ error: "not_configured", message: "Reveal isn't enabled yet." }); return; }

  // ---- auth gate + charge ----
  let userId = null, creditsLeft = null;
  if (AUTH_ENABLED) {
    const user = await verifyUser(req);
    if (!user) { res.status(401).json({ error: "unauthorized", message: "Please sign in first." }); return; }
    userId = user.id;
    const remaining = await spendCredit(userId, REVEAL_COST);
    if (remaining === null) { res.status(500).json({ error: "credit_error", message: "Could not verify your credits." }); return; }
    if (remaining < 0) { res.status(402).json({ error: "out_of_credits", message: "You're out of credits. Upgrade your plan to continue." }); return; }
    creditsLeft = remaining;
  }

  // ---- hidden cascade: b2bsearch, then vulnv fallback ----
  let found = null;
  try { found = await fromB2b(linkedin); } catch { found = null; }
  if (!found || !found.email) {
    try { const f = await fromVulnv(linkedin); if (f && f.email) found = { ...(found || {}), ...f }; } catch {}
  }

  // ---- nothing found → refund, you only pay for a hit ----
  if (!found || !found.email) {
    if (AUTH_ENABLED && userId) {
      const refunded = await spendCredit(userId, -REVEAL_COST);
      if (refunded !== null && refunded >= 0) creditsLeft = refunded;
    }
    res.status(200).json({ found: false, message: "No verified contact found for this profile.", creditsLeft });
    return;
  }

  res.status(200).json({
    found: true,
    email: found.email,
    workEmail: found.workEmail || null,
    personalEmail: found.personalEmail || null,
    emailType: found.emailType || null,
    phone: found.phone || null,
    creditsLeft,
  });
};

// Apify run-sync can take ~30-55s; give the function room (Vercel Pro allows this).
module.exports.config = { maxDuration: 100 };
