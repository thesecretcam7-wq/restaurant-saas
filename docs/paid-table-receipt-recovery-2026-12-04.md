# Paid table receipt overwritten by a stale cart

## Confirmed incident

El Cruce receipt `ORD-1796391096163` was paid by card for EUR 23 on
2026-12-04 at 13:33:58 UTC. Audit entries confirm both the amount and payment.
The owner independently confirmed EUR 23. Table 1 cart edits subsequently
reduced it to EUR 22, then cancelled it with total zero at 13:34:11 UTC.
Payment status remained paid. Cancelled receipts are correctly excluded from
sales totals; the problem was the later table mutation, not card aggregation.

## Protection

- TPV table mutations identify themselves explicitly and do not start while a
  payment is in flight.
- The order PATCH route rejects table cart edits on paid or cancelled receipts
  with HTTP 409, before stock movements or other writes. Legacy TPVs are also
  recognized by their existing exact table edit/cancellation reasons.
- The UPDATE itself is scoped to the authorized tenant and an unpaid,
  non-cancelled order. This also covers a payment completing after the initial
  read. An empty conditional result returns 409 without downstream effects.
- Explicit receipt corrections and ordinary payment requests retain their
  existing behavior. No RLS, schema, totals calculation or plan changes.

## Targeted recovery

One transaction locked and restored only this receipt after checking its exact
previous timestamp/state, the recorded card amount, no existing closing link,
and five retained order items summing to EUR 23. No stock movements existed for
the receipt. The original payment method/status and creation date were kept;
the header returned to its pre-cancellation pending service state, not delivered.
Its five non-kitchen item rows returned to their normal ready state. No kitchen
items were changed. Original cancellation notes and audit entries were retained;
an additional `sale.restored` audit records the recovery and evidence.

## Validation

- Six route regression cases: new/legacy stale clients, payment/read race,
  tenant-filtered update, valid unpaid edit and explicit payment correction.
- Full unit suite: 468 tests / 68 files passed.
- Production build and TypeScript completed successfully.
- Read-only production verification uses the actual `get_unclosed_cash_orders`
  function to check that the recovered receipt is included exactly as EUR 23
  paid by card. No test sales or closings created in production.

No migration is required. Existing open TPVs should refresh after deployment
to pick up the client guard; the server also protects the legacy request format.
