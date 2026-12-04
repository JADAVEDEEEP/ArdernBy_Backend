# Checkout: how it works, how to run it, and what to check before launch

## Money rules (server is the source of truth)
- All maths is integer paise (`utils/pricing.js`). One rounding rule: per line, half up; the coupon discount is split across lines by largest remainder, so parts always add up.
- `GST_MODE` (API) and `NEXT_PUBLIC_GST_MODE` (storefront) must match. `inclusive` (default): prices already contain GST, total = goods + shipping + COD fee. `exclusive`: GST is added on top and the UI says "excl. GST".
- GST rate is per line from the price of one piece (`config/tax.js`: up to 2,500 is 5%, above is 18%) and HSN from the product name. Confirm both with your CA.
- The client sends `expectedTotal`; the server compares it and answers `409 PRICE_CHANGED` (with `currentTotal`) or `409 OUT_OF_STOCK` (with `items`) before anything is written.
- Orders are placed with an `Idempotency-Key` header; a repeat returns the same order. (In-memory store: single instance only. Move to the DB or Redis before running more than one server.)

## Order and payment states
Order: Processing, Confirmed, Packed, Shipped, Delivered, Returned, Cancelled (forward only, `utils/order-state.js`).
Payment: Pending, Paid, Failed, Refund Pending, Refunded, Partially Refunded.

## Environment variables (backend)
| Variable | Purpose |
|---|---|
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | API keys. Use `rzp_test_` keys until launch. |
| `RAZORPAY_WEBHOOK_SECRET` | Verifies webhook signatures. Required in production. |
| `JWT_SECRET` | At least 32 random characters. |
| `CORS_ORIGINS` | Comma-separated storefront origins. |
| `GST_MODE` | `inclusive` or `exclusive`. |
| `SELLER_*` | Legal name, GSTIN, address, state, state code, `INVOICE_PREFIX`. Invoices refuse to number without them. |
| `SENTRY_DSN` | Optional. Also run `npm i @sentry/node`. |
Storefront: `NEXT_PUBLIC_GST_MODE`, `NEXT_PUBLIC_GSTIN`, `NEXT_PUBLIC_LEGAL_NAME`, `NEXT_PUBLIC_BUSINESS_ADDRESS`, `NEXT_PUBLIC_GRIEVANCE_OFFICER`, `NEXT_PUBLIC_SUPPORT_EMAIL`.

## Razorpay test mode
1. Put `rzp_test_` keys in the backend `.env`.
2. Pay with Razorpay test card `4111 1111 1111 1111`, any future expiry, any CVV; test UPI `success@razorpay` or `failure@razorpay`.
3. Webhook: Dashboard (Test mode) > Settings > Webhooks > add `https://<api-host>/api/payments/webhook`, set a secret (same as `RAZORPAY_WEBHOOK_SECRET`), tick `payment.captured`, `payment.failed`, `order.paid`, `refund.processed`, `refund.failed`. Locally, expose the API with a tunnel.
4. Webhooks are verified on the raw body, safe to replay, and tolerate arriving out of order.

## Tests
- Backend: `cd ArdenBy_Backend && npm test` (pricing, GST, state machine, address rules, idempotency, webhook replay, invoice).
- Storefront: `cd ArdenBy && npx tsc --noEmit && npm test`.
- E2E (API mocked, storefront on :3000): `python e2e/checkout_e2e.py` (needs `pip install playwright`).

## Database changes waiting for approval (not applied)
`scripts/sql/invoice_series.sql` (invoice counter and `orders.invoice_number`). Until applied, invoices show a provisional number, never a fake legal series.

## Pre-launch checklist
- [ ] Rotate `JWT_SECRET` to 32+ characters; set `CORS_ORIGINS`; set `RAZORPAY_WEBHOOK_SECRET`.
- [ ] Switch to live Razorpay keys and register the live webhook.
- [ ] CA confirms GST mode, slabs, HSN codes, and GST on shipping/COD fee.
- [ ] Fill `SELLER_*` and the storefront legal/GSTIN/grievance variables; apply `invoice_series.sql`.
- [ ] Decide stock-reservation policy (none today: stock is checked and decremented at placement; paid-but-oversold orders are auto-refunded).
- [ ] Set `SENTRY_DSN`; confirm logs hold no phone numbers or addresses.
- [ ] Make the idempotency store shared if running more than one API instance.
- [ ] Run one real test-mode payment, one failure, one refund end to end.
