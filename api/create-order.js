// Reacho — POST /api/create-order   body: { plan: "starter" | "scale" | "business" }
//
// Creates a Razorpay order SERVER-SIDE. The amount and credits come only from
// the catalog below — never from the client — so a tampered request can't buy
// credits cheap. The buyer's user id + plan are stamped into the order "notes",
// which the webhook later reads to credit the right account.
//
// SECURITY:
//   * Caller must send a valid Supabase JWT (Authorization: Bearer <token>).
//   * Razorpay key_secret lives only in Vercel env, never in the browser.
//   * We return only the PUBLIC key_id + the order id to the browser.

const SUPABASE_URL  = process.env.SUPABASE_URL;
const SERVICE_KEY   = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
// Public (anon/publishable) key — used only as the apikey when validating a
// user's JWT at /auth/v1/user. Safe to keep in server code (it's public).
const ANON_KEY      = process.env.SUPABASE_ANON_KEY || "sb_publishable_RonTRjQiEKcIBsPUn2xpfQ_gR2cMPj2";
const RZP_KEY_ID    = process.env.RAZORPAY_KEY_ID;
const RZP_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;

// ---- THE source of truth for price + credits (server-only) ----
const PLANS = {
  starter:  { paise: 149900,  credits: 400,   label: "Starter"  },  // ₹1,499
  scale:    { paise: 1499900, credits: 5000,  label: "Scale"    },  // ₹14,999
  business: { paise: 7499900, credits: 30000, label: "Business" },  // ₹74,999
};

async function verifyUser(token) {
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

module.exports = async (req, res) => {
  if (req.method !== "POST") { res.status(405).json({ error: "method_not_allowed" }); return; }
  if (!RZP_KEY_ID || !RZP_KEY_SECRET || !SUPABASE_URL || !SERVICE_KEY) {
    res.status(503).json({ error: "not_configured", message: "Payments aren't enabled yet." });
    return;
  }

  // ---- auth ----
  const h = req.headers["authorization"] || req.headers["Authorization"] || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  const user = await verifyUser(token);
  if (!user) { res.status(401).json({ error: "unauthorized", message: "Please sign in first." }); return; }

  // ---- plan lookup (reject anything not in the catalog) ----
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body || "{}"); } catch { body = {}; } }
  const plan = String((body && body.plan) || "").toLowerCase();
  const P = PLANS[plan];
  if (!P) { res.status(400).json({ error: "bad_plan" }); return; }

  // ---- create the Razorpay order (amount + notes fixed here, server-side) ----
  try {
    const auth = Buffer.from(`${RZP_KEY_ID}:${RZP_KEY_SECRET}`).toString("base64");
    const r = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: { Authorization: "Basic " + auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: P.paise,
        currency: "INR",
        receipt: "rcpt_" + Date.now(),
        notes: { user_id: user.id, plan, credits: String(P.credits) },
      }),
    });
    if (!r.ok) {
      const errText = await r.text().catch(() => "");
      res.status(502).json({ error: "order_failed", message: "Razorpay " + r.status + ": " + errText.slice(0, 220) });
      return;
    }
    const order = await r.json();
    // Only public values go to the browser.
    res.status(200).json({
      orderId: order.id,
      amount: P.paise,
      currency: "INR",
      keyId: RZP_KEY_ID,
      plan,
      label: P.label,
      credits: P.credits,
    });
  } catch (e) {
    res.status(502).json({ error: "order_failed", message: "Checkout exception: " + (e && e.message ? e.message : String(e)) });
  }
};
