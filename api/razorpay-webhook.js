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

// Branded confirmation email (Resend). Optional: if RESEND_API_KEY is unset the
// webhook simply skips the email — payments + credits are never affected.
// RESEND_FROM must use a domain verified in Resend to reach any recipient;
// until a domain is verified, Resend's shared sender only delivers to the
// Resend account owner's own email.
const RESEND_API_KEY  = process.env.RESEND_API_KEY;
const RESEND_FROM     = process.env.RESEND_FROM || "Reacho <onboarding@resend.dev>";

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

// Branded payment receipt. Best-effort: any failure is swallowed so the webhook
// still ACKs 200 and credits are never rolled back. Never throws.
async function sendReceipt(to, info) {
  try {
    if (!RESEND_API_KEY || !to) return;
    const rupees = "₹" + (Number(info.amountPaise || 0) / 100).toLocaleString("en-IN");
    const credits = Number(info.credits || 0).toLocaleString("en-IN");
    const balance = Number(info.balance || 0).toLocaleString("en-IN");
    const html = `<!doctype html><html><body style="margin:0;background:#0b0b0f;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:480px;margin:0 auto;padding:40px 24px;">
    <div style="font-size:22px;font-weight:800;color:#fff;letter-spacing:-0.5px;">Reacho</div>
    <div style="margin-top:28px;background:#14141c;border:1px solid #23232e;border-radius:16px;padding:32px;">
      <div style="font-size:15px;color:#a1a1b5;">Payment successful 🎉</div>
      <div style="margin-top:10px;font-size:30px;font-weight:800;color:#fff;">${credits} credits added</div>
      <div style="margin-top:4px;font-size:14px;color:#8a8a9e;">Plan: ${info.plan} · Paid ${rupees}</div>
      <div style="margin:24px 0;height:1px;background:#23232e;"></div>
      <table style="width:100%;font-size:14px;color:#c9c9d6;border-collapse:collapse;">
        <tr><td style="padding:4px 0;color:#8a8a9e;">New balance</td><td style="padding:4px 0;text-align:right;font-weight:700;color:#fff;">${balance} credits</td></tr>
        <tr><td style="padding:4px 0;color:#8a8a9e;">Payment ID</td><td style="padding:4px 0;text-align:right;">${info.paymentId}</td></tr>
      </table>
      <a href="https://reachoai.vercel.app/app.html" style="display:block;margin-top:28px;background:#6d5efc;color:#fff;text-decoration:none;text-align:center;padding:14px;border-radius:10px;font-weight:700;font-size:15px;">Open Reacho →</a>
    </div>
    <div style="margin-top:20px;font-size:12px;color:#55556a;text-align:center;">Thanks for using Reacho. This is an automated receipt.</div>
  </div></body></html>`;
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + RESEND_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [to],
        subject: `Reacho — ${credits} credits added 🎉`,
        html,
      }),
    });
  } catch { /* best-effort: never block the webhook ACK */ }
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
        let bal = await addCredits(userId, P.credits, paymentId, order.id, plan, order.amount);
        if (Array.isArray(bal)) bal = bal[0];
        if (bal && typeof bal === "object") bal = bal.add_credits ?? bal.new_balance ?? Object.values(bal)[0];
        const balance = Number(bal);
        // Only a FRESH credit (balance >= 0) sends a receipt; a replay returns -1.
        if (Number.isFinite(balance) && balance >= 0) {
          await sendReceipt(payment && payment.email, {
            plan, credits: P.credits, balance, paymentId, amountPaise: order.amount,
          });
        }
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
