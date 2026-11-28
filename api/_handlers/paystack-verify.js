// POST { reference, order_type, order_id }
// Verifies payment with Paystack (never trust the client on the AMOUNT —
// that's always re-checked against Paystack's own record), then flips the
// matching escrow_order/food_order to "paid" — money now sits with the
// platform until release (confirm-received / Swift PIN / vendor delivered).
//
// order_type/order_id come straight from the client instead of being read
// back out of Paystack's `metadata` field. Paystack's inline popup (opened
// via PaystackPop.setup + openIframe) doesn't reliably round-trip metadata
// set during the earlier server-side /transaction/initialize call, so
// reading it back here was causing "Order not found" even on successful
// payments. The client already knows exactly which order it's paying for —
// we just re-verify the amount actually charged before trusting it.
const { paystack, supabaseAdmin, finalizeOrderPaid, setCors, requireUser, isAdminUser } = require('../_lib');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const sb = supabaseAdmin();
    const user = await requireUser(req, res, sb);
    if (!user) return;

    const { reference, order_type, order_id } = req.body || {};
    if (!reference || !order_type || !order_id) return res.status(400).json({ error: 'Missing reference/order_type/order_id' });
    if (!['escrow', 'food'].includes(order_type)) return res.status(400).json({ error: 'Invalid order_type' });

    const data = await paystack(`/transaction/verify/${encodeURIComponent(reference)}`);
    if (data.data.status !== 'success') {
      return res.status(200).json({ ok: false, status: data.data.status });
    }

    const amountPaid = data.data.amount; // kobo, confirmed by Paystack — this is the number we actually trust
    const table = order_type === 'escrow' ? 'escrow_orders' : 'food_orders';
    const paidStatus = order_type === 'escrow' ? 'paid_escrow' : 'paid';

    const { data: order, error } = await sb.from(table).select('*').eq('id', order_id).single();
    if (error) return res.status(500).json({ error: `Database error looking up order: ${error.message}` });
    if (!order) return res.status(404).json({ error: `Order not found (id ${order_id}) — this usually means the API function's SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY point to a different Supabase project than the one the app writes to.` });
    if (order.buyer_id !== user.id && !(await isAdminUser(sb, user.id))) {
      return res.status(403).json({ error: 'This order does not belong to you' });
    }
    if (order.status !== 'awaiting_payment') return res.status(200).json({ ok: true, already: true });
    if (amountPaid < order.amount_kobo) return res.status(400).json({ error: 'Amount mismatch' });

    // One payment can only ever pay for ONE order.
    const usedElsewhere = async () => {
      for (const t of ['escrow_orders', 'food_orders']) {
        const { data: rows } = await sb.from(t).select('id').eq('paystack_reference', reference).neq('id', order_id).limit(1);
        if (rows && rows.length) return true;
      }
      return false;
    };
    if (await usedElsewhere()) return res.status(400).json({ error: 'This payment has already been used for another order' });

    // Claim the order so only one request can mark it paid (and notify/decrement stock once).
    const { data: claimed } = await sb.from(table).update({
      status: paidStatus, paystack_reference: reference, updated_at: new Date().toISOString(),
    }).eq('id', order_id).eq('status', 'awaiting_payment').select('id');
    if (!claimed || !claimed.length) return res.status(200).json({ ok: true, already: true });

    // Re-check after claiming, in case two orders raced with the same reference.
    if (await usedElsewhere()) {
      await sb.from(table).update({ status: 'awaiting_payment', paystack_reference: null, updated_at: new Date().toISOString() }).eq('id', order_id);
      return res.status(400).json({ error: 'This payment has already been used for another order' });
    }

    await finalizeOrderPaid(sb, order_type, order);

    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
