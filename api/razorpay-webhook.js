// Reacho — POST /api/razorpay-webhook
//
// The ONLY place credits are ever added. Razorpay calls this server-to-server
// after a real payment. We trust it only when the HMAC signature matches, then
// re-derive the credits from OUR catalog (not from anything the buyer sent) and
// top up the account idempotently.
//
// SECURITY:
//   * x-razorpay-signature = HMAC-SHA256(rawBody, WEBHOOK_SECRET). Verified with
//     a timing-safe compare. No match → 400, nothing happens.
//   * Raw body is read byte-for-byte (bodyParser disabled) so the HMAC is exact.
//   * Credits come from the server catalog keyed by the order's `plan` note.
//   * add_credits() is idempotent (payment_id UNIQUE) → replays can't double-pay.
//   * WEBHOOK_SECRET + service key live only in Vercel env.

const crypto = require("crypto");

const SUPABASE_URL    = process.env.SUPABASE_URL;
const SERVICE_KEY     = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
const WEBHOOK_SECRET  = process.env.RAZORPAY_WEBHOOK_SECRET;

// Must match /api/create-order.js — credits are re-derived here, server-side.
const PLANS = {
  starter:  { credits: 400   },
  scale:    { credits: 5000  },
  business: { credits: 30000 },
};

function readRaw(req) {
  return new Promise((resolve, reject) => {
    let d = "";
    req.on("data", (c) => (d += c));
    req.on("end", () => resolve(d));
    req.on("error", reject);
  });
}

async function addCredits(userId, amount, paymentId, orderId, plan, amountPaise) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/add_credits`, {
    method: "POST",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      p_user: userId,
      p_amount: amount,
      p_payment_id: paymentId,
      p_order_id: orderId,
      p_plan: plan,
      p_amount_paise: amountPaise,
    }),
  });
  if (!r.ok) throw new Error("rpc_failed_" + r.status);
  return r.json(); // new balance, or -1 if already processed
}

module.exports = async (req, res) => {
  if (req.method !== "POST") { res.status(405).end(); return; }
  if (!WEBHOOK_SECRET || !SUPABASE_URL || !SERVICE_KEY) { res.status(503).end(); return; }

  const raw = await readRaw(req);

  // ---- verify signature (timing-safe) ----
  const sig = req.headers["x-razorpay-signature"] || "";
  const expected = crypto.createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");
  let ok = false;
  try {
    const a = Buffer.from(sig, "utf8");
    const b = Buffer.from(expected, "utf8");
    ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { ok = false; }
  if (!ok) { res.status(400).json({ error: "bad_signature" }); return; }

  let evt;
  try { evt = JSON.parse(raw); } catch { res.status(400).end(); return; }

  // ---- act only on a fully-paid order ----
  try {
    if (evt.event === "order.paid") {
      const order   = evt.payload && evt.payload.order && evt.payload.order.entity;
      const payment = evt.payload && evt.payload.payment && evt.payload.payment.entity;
      const notes   = (order && order.notes) || {};
      const plan    = String(notes.plan || "").toLowerCase();
      const P       = PLANS[plan];
      const userId  = notes.user_id;
      const paymentId = payment && payment.id;

      if (P && userId && paymentId) {
        // credits from OUR catalog — buyer-supplied values are ignored
        await addCredits(userId, P.credits, paymentId, order.id, plan, order.amount);
      }
    }
  } catch (e) {
    // Don't leak internals; a 500 makes Razorpay retry, which is fine (idempotent).
    res.status(500).json({ error: "processing_error" });
    return;
  }

  // Always ack events we accept so Razorpay stops retrying.
  res.status(200).json({ ok: true });
};

// Razorpay signature needs the exact bytes → turn OFF Vercel's body parser.
module.exports.config = { api: { bodyParser: false } };
