# PayGuard

A payment gateway with built-in fraud detection: merchants create payments through an API, customers pay on a hosted checkout (Razorpay underneath), every rupee is recorded in a double-entry ledger, and every payment is risk-scored in real time.

![A customer pays ₹60,000 on the hosted checkout; the payment is flagged as a large first payment, and the merchant reviews and approves it in the dashboard](docs/media/demo.gif)

_The end-to-end test [`review.spec.ts`](e2e/tests/review.spec.ts), recorded: a customer pays on the checkout, the risk engine flags it, and the merchant approves it in the review queue._

- **[Architecture and design decisions](docs/ARCHITECTURE.md):** diagrams of the system and a payment's path, and why it's built this way.
- **[Security](docs/SECURITY.md):** the OWASP API Top 10, each mapped to its control and its test.
- **[Load and query results](loadtest/RESULTS.md):** what k6 and `explain()` found, and what changed.
- **[Roadmap](ROADMAP.md):** the 18 branches it was built in.

## Results

Measured, not estimated. Each links to how.

|                                                                                      |                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Sustained load](loadtest/RESULTS.md#capacity)                                       | **30 payments/s + 60 reads/s** (178 requests/s) with every k6 target met: p95 148 ms to pay, 62 ms to create; each payment fraud-checked, posted to the ledger and webhooked (3,602 of 3,602 delivered). On 2 shared CPU cores |
| [Retry storm fixed](loadtest/RESULTS.md#a-storm-of-retried-transactions-and-the-fix) | At 20 payments/s on one merchant: p95 to pay **27–31 s → 53–116 ms**; aborted transactions **~6,000 per run → 0**                                                                                                              |
| [Fraud check](loadtest/RESULTS.md#capacity)                                          | p95 **15 ms** under that load, inside its 50 ms budget                                                                                                                                                                         |
| [Query tuning](loadtest/RESULTS.md#queries-explain)                                  | The returning-customer check read **200,000 payments per attempt → 3**, from a partial index the query couldn't use. Largest-first search: in-memory sort of 144k → index order                                                |
| Tests                                                                                | 275 API tests (Vitest, against real MongoDB and Redis), checkout and dashboard tests, 4 Playwright end-to-end tests, Terraform tests against mock AWS and Atlas                                                                |

## Stack

TypeScript on Node.js 22+, Express 5, MongoDB 8 (replica set, for transactions) with Mongoose, Redis with BullMQ, React with Vite, Vitest, Playwright, k6. Deployed with Docker, Caddy, Terraform, AWS and MongoDB Atlas.

```
apps/
  api/          Express API, background workers
  checkout/     hosted payment page (React)
  dashboard/    review queue, search, analytics (React)
e2e/            Playwright tests, with a Razorpay stub
loadtest/       k6 scripts and results
deploy/         the web image (Caddy), AWS (Terraform) and the machine's deploy script
observability/  Prometheus, alerts, Grafana
docker-compose.yml   MongoDB (single-node replica set) and Redis for development and tests
```

## Running locally

Requirements: Node.js 22+, Docker Desktop.

```bash
docker compose up -d --wait     # MongoDB on localhost:27018, Redis on localhost:6381
npm install

cp apps/api/.env.example apps/api/.env     # Windows: copy apps\api\.env.example apps\api\.env
npm run dev
npm run dev:dashboard     # the dashboard (review queue) on http://localhost:5173
```

- `GET /health/live`: the process is running.
- `GET /health/ready`: MongoDB (as a writable replica set primary) and Redis both answer. Returns `503` with per-dependency status otherwise.

Every response carries an `X-Request-ID` header, and every log line written while handling a request includes the same ID. Errors always look like `{"error": {"code": "...", "message": "..."}}`.

## Accounts and authentication

A merchant is a business. People log in to the dashboard and belong to one or more merchants with a role; servers call the API with secret keys.

| Endpoint                                                                                                    | Who                               |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `POST /v1/auth/signup`, `/login`, `/refresh`, `/logout`, `/accept-invitation`                               | anyone                            |
| `POST /v1/auth/logout-all`, `GET /v1/me`                                                                    | logged in                         |
| `GET /v1/team`                                                                                              | any member                        |
| `POST /v1/team/invitations`, `DELETE /v1/team/invitations/{id}`, `PATCH`/`DELETE /v1/team/members/{userId}` | owner                             |
| `POST`/`GET`/`DELETE /v1/api-keys`                                                                          | owner, developer (analysts can't) |

**Dashboard sessions**

- Login returns a 15-minute **access token** (a JWT, checked by signature alone) in the body, and a **refresh token** in an `httpOnly`, `SameSite=Strict` cookie scoped to `/v1/auth`. Page scripts can't read the cookie, and other sites can't make the browser send it.
- **Refresh tokens rotate**: every refresh marks the old token used and issues a new one. Presenting a used token again means someone has a copy, so the whole session is revoked and the user must log in again. The check-and-mark is one conditional update, so two simultaneous refreshes can't both win.
- A session ends a fixed time after login (`REFRESH_TOKEN_TTL_DAYS`); refreshing doesn't extend it. Each refresh re-reads the membership, so role changes apply at the next refresh and removed members are logged out.
- Trade-off: access tokens aren't checked against the database, so a logout or role change takes up to one access-token lifetime to reach a token already issued.

**Passwords**: scrypt (built into Node, memory-hard), with the cost stored in each hash so it can be raised later. Unknown emails are checked against a dummy hash, so login takes the same time either way and responses don't reveal which emails exist.

**Teams**: owners invite by email with a role (the token is returned in the response until email sending exists). A merchant always keeps at least one owner, even when two owners demote each other at the same moment: both transactions also write the merchant document, so MongoDB aborts one of them instead of letting both pass.

**API keys**: `sk_test_...` and `sk_live_...`, shown once, stored as SHA-256 hashes. Keys can use the payments API but never manage the account.

**Rate limits**: sliding windows in Redis (one Lua script, so concurrent requests can't slip past): per API key or user, per IP and per email for login, per IP for signup. Responses carry `RateLimit-*` headers, and a `429` has `Retry-After`. If Redis is down, requests are allowed.

## Payment intents

A payment intent is one attempt to collect an amount from a customer. Servers create them with an API key; customers pay them on the hosted checkout (see [Taking payments with Razorpay](#taking-payments-with-razorpay)).

```bash
curl -X POST localhost:4000/v1/payment_intents \
  -H "Authorization: Bearer sk_test_..." -H "Idempotency-Key: order-1001" \
  -H "Content-Type: application/json" \
  -d '{"amount": 50000, "description": "Order #1001", "receipt": "order_1001"}'
```

Amounts are in paise (`50000` is ₹500.00), with a ₹1 minimum. Ids carry their type (`pi_...`, `evt_...`).

**Lifecycle**

```
requires_payment --> processing --> succeeded
       |                 +--> failed --> processing (the customer retries)
       +--> canceled
```

- **Transitions are conditional updates:** a change only applies if the intent is still in a state that allows it. A late webhook, a double click or a cancel racing a payment can't move a payment backwards or apply twice; the loser gets `409 invalid_state`.
- **Success is one transaction:** the status change, the ledger capture (debit receivable, credit the merchant the amount minus our fee, credit fee revenue) and the event all commit together. A payment is never "succeeded" without its ledger entry. Of three simultaneous success attempts, exactly one posts.
- **Events (a transactional outbox):** every change appends an event (`payment_intent.created`, `payment_intent.succeeded`, ...) in the same transaction. Webhook delivery to merchants will read from it, so an event exists if and only if its change committed.
- **Test mode:** `POST /v1/payment_intents/{id}/test_actions` with `{"outcome": "succeed" | "fail"}` simulates the customer paying, through the same code real payments will use. It's refused in live mode.

**Idempotency keys**, as Stripe does them: send `Idempotency-Key` on any POST and retrying after a timeout returns the first response (`Idempotent-Replayed: true`) instead of creating a second payment.

- The same key with a different request body is refused (`422`), since that's a bug in the caller.
- A retry while the first request is still running gets `409` with `Retry-After`.
- 4xx responses are saved and replayed too; 5xx aren't, so retrying a server error runs it again.
- A key whose request crashed half-way unlocks after 60 seconds.
- Keys are scoped to the merchant and mode, and kept for 24 hours.

| Endpoint                                                                                                      | Needs            |
| ------------------------------------------------------------------------------------------------------------- | ---------------- |
| `POST /v1/payment_intents`, `POST /v1/payment_intents/{id}/cancel`, `.../test_actions`                        | `payments:write` |
| `GET /v1/payment_intents` (`status`, `limit`, `starting_after`), `GET /v1/payment_intents/{id}`, `.../events` | `payments:read`  |
| `POST /v1/payment_intents/{id}/sync` (ask Razorpay now)                                                       | `payments:write` |

## Taking payments with Razorpay

Customers pay on PayGuard's hosted checkout (`apps/checkout`, React). Razorpay's own checkout window collects the card, UPI or netbanking details, so they never pass through PayGuard's code or servers. That keeps PayGuard out of most card-security (PCI) scope.

```
merchant server            PayGuard API                        Razorpay
     | POST /v1/payment_intents |                                  |
     |------------------------->| (returns checkout_url)           |
customer opens checkout_url (apps/checkout)                          |
     |--- GET /v1/checkout/{id} --> first open: create order ------->|
     |<------------------------- amount, merchant, order_id ---------|
     |        Razorpay's window (card / UPI / netbanking) ---------->|
     |--- POST .../confirm (signed result) --> verify signature,     |
     |                            ask Razorpay's API --------------->|
     |                            <------------- payment: captured --|
     |                            succeed: status + ledger + event   |
```

1. **Create** an intent with your API key. The response has a `client_secret` and a `checkout_url` (`{CHECKOUT_URL}/pay/{id}?client_secret=...`). Send the customer there, or build your own page on `GET /v1/checkout/{id}?client_secret=...`.
2. **Open:** the first time the checkout opens, PayGuard creates a Razorpay order for the exact amount. Opening it again, or in five tabs at once, reuses one order (a conditional update keeps exactly one).
3. **Pay:** the checkout gets back Razorpay's signed result. The API checks the HMAC signature (`order_id|payment_id` with our key secret, compared in constant time), then asks Razorpay's API what actually happened instead of trusting the browser.
4. **Capture:** a captured payment succeeds the intent in one transaction, with the status, the ledger capture and the event together. A payment that was only authorized (an account without auto-capture) is captured first. If every attempt failed, the intent fails with the bank's reason and the customer can try again on the same order.

**Safety:**

- **Idempotent settling:** settling is idempotent. The browser confirming twice and the merchant calling `POST /v1/payment_intents/{id}/sync` at the same moment still give one capture and one ledger entry (tested).
- **Razorpay unreachable:** if Razorpay can't be reached while the customer confirms, the intent is parked as `processing` instead of failing. The webhook, the reconciler or a `sync` finishes it later.
- **Amount mismatch:** a captured amount that doesn't match the intent is never marked paid; it is logged for a person to look at.
- **Canceled intents:** a payment captured after its intent was canceled doesn't bring the intent back to life. It is logged as needing a refund (refunds come in branch 7).
- **Scoped access:** the customer-facing endpoints are scoped to one intent by its client secret, compared in constant time. A wrong id and a wrong secret both give the same `404`, and they are rate limited per IP.
- **Secret in the URL:** the checkout page sends no `Referer`, so the secret in its URL can't leak to other sites.

### Webhooks and reconciliation

Three paths can tell PayGuard about a payment: the browser's confirmation, Razorpay's webhooks, and a background reconciler. All three end in the same `syncIntent()`, which asks Razorpay's API for the truth and applies it through the state machine. So:

- **A customer closing the tab** right after paying still gets marked paid, by the webhook.
- **A missed webhook** (Razorpay down, our server down, a closed tunnel) is caught by the reconciler. Every `RECONCILE_INTERVAL_SECONDS` it asks Razorpay about unfinished payments that haven't changed for `RECONCILE_AFTER_SECONDS`, oldest check first, backing off on each one it checks.
- **Out-of-order events** can't move a payment backwards. A `payment.failed` for an old attempt that arrives after the capture changes nothing, because the webhook only says _which_ order to look at, not what happened.
- **All at once:** the browser, two webhooks and a manual sync racing still give one capture and one ledger entry, and the books stay balanced (tested).

**`POST /v1/webhooks/razorpay`:**

1. **Signature first.** The `X-Razorpay-Signature` HMAC-SHA256 is checked against the **raw** request body, before any JSON parsing. The route is mounted ahead of the JSON body parser for exactly this reason. A bad or missing signature gets `400` and nothing is touched.
2. **Once per event.** Every event is stored under Razorpay's `X-Razorpay-Event-Id` (kept 30 days, for "did the webhook ever arrive?" debugging). A redelivered event that was already handled is acknowledged and skipped.
3. **Retried on failure.** If handling fails (Razorpay's API down, say), the event is marked `failed` and the response is `500`, so Razorpay delivers it again. The retry is processed normally.
4. **Ignored when irrelevant.** Events that don't affect payments, and orders this server didn't create (another app on the same Razorpay account), are acknowledged and marked `ignored`.

The payment's status change, its ledger capture and its `payment_events` row are written in one Mongo transaction. That events collection is the transactional outbox that merchant webhooks (branch 8) will deliver from.

Live keys need `RAZORPAY_WEBHOOK_SECRET`; the server refuses to start without it, because with real money a missed confirmation can't wait for the reconciler.

**Trying it (test mode, free):**

1. Create a Razorpay account and copy the **test** key id and secret (Account & Settings, API Keys) into `RAZORPAY_TEST_KEY_ID` and `RAZORPAY_TEST_KEY_SECRET` in `apps/api/.env`.
2. Run the API (`npm run dev`) and the checkout (`npm run dev:checkout`, on port 5174; it forwards `/v1` to the API).
3. Create a test-mode intent, open its `checkout_url`, and pay with one of [Razorpay's test cards or UPI ids](https://razorpay.com/docs/payments/payments/test-card-details/).
4. For webhooks, expose the API with a tunnel (`ngrok http 4000`). In the Razorpay dashboard, add a webhook to `https://<tunnel>/v1/webhooks/razorpay` for `payment.authorized`, `payment.captured`, `payment.failed` and `order.paid`, and put its secret in `RAZORPAY_WEBHOOK_SECRET`. Pay, close the tab before the confirmation, and watch the webhook settle it.

| Endpoint                                  | Who                                                           |
| ----------------------------------------- | ------------------------------------------------------------- |
| `GET /v1/checkout/{id}?client_secret=...` | the customer's browser: amount, merchant name, Razorpay order |
| `POST /v1/checkout/{id}/confirm`          | the customer's browser: Razorpay's signed result              |
| `POST /v1/payment_intents/{id}/sync`      | the merchant (`payments:write`): ask Razorpay now             |
| `POST /v1/webhooks/razorpay`              | Razorpay, signed with the webhook secret                      |

The API tests run against an in-memory fake of Razorpay's API, so they need no keys and never call Razorpay. The checkout's tests (React Testing Library) stand in for Razorpay's window.

## Refunds

A succeeded payment can be refunded in full or in parts, until the refunds add up to the payment:

```bash
curl -X POST localhost:4000/v1/payment_intents/pi_.../refunds \
  -H "Authorization: Bearer sk_test_..." -H "Idempotency-Key: refund-order-1001" \
  -H "Content-Type: application/json" -d '{"amount": 20000, "reason": "requested_by_customer"}'
```

Leave out `amount` to refund whatever is left. Reasons: `requested_by_customer`, `duplicate`, `fraudulent`, `other`.

How it stays correct:

- **Never more than was paid, even under races.** Creating a refund reserves its amount on the payment with one conditional update (`amount_refunded <= amount - refund`) inside a MongoDB transaction. Ten parallel refunds of ₹100 on a ₹500 payment: exactly five succeed (there's a test for that).
- **Ledger first, gateway second.** The same transaction takes the money out of `merchant_payable` (which refuses to go negative) and records a `refund.created` event. Only after it commits is Razorpay asked to send the money.
- **Our fee goes back proportionally**, rounded down, and the refund that completes the payment returns whatever is left, so a fully refunded payment returns exactly its whole fee.
- **Failures are reversed, not edited.** If Razorpay refuses the refund or the bank fails it, a compensating transaction marks it `failed`, frees the reserved amount and posts a reversing ledger entry. Ledger entries are never changed.
- **No double refunds.** Each refund carries our id (`re_...`) in Razorpay's notes. If Razorpay was unreachable, or did the refund but its response got lost, the refund stays `pending`; the reconciler (and Razorpay's `refund.*` webhooks) first look for it at Razorpay by that id and create it only if it really isn't there.

Statuses: `pending` → `succeeded` or `failed`. Test-mode payments completed with `test_actions` never touched Razorpay, so their refunds succeed at once. Events: `refund.created`, `refund.succeeded`, `refund.failed`, and `payment_intent.refunded` once a payment is fully refunded.

| Endpoint                                                              | Needs            |
| --------------------------------------------------------------------- | ---------------- |
| `POST /v1/payment_intents/{id}/refunds`                               | `payments:write` |
| `GET /v1/payment_intents/{id}/refunds`                                | `payments:read`  |
| `GET /v1/refunds` (`payment_intent`, `limit`), `GET /v1/refunds/{id}` | `payments:read`  |

## Webhooks to merchants

Merchants add HTTPS endpoints and choose events; PayGuard POSTs each event there, signed, retried until it gets a 2xx.

```bash
curl -X POST localhost:4000/v1/webhook_endpoints -H "Authorization: Bearer <dashboard access token>" \
  -H "Content-Type: application/json" \
  -d '{"url": "https://shop.example.com/payguard", "enabled_events": ["payment_intent.succeeded", "refund.succeeded"]}'
```

Events: `payment_intent.created`, `.processing`, `.succeeded`, `.payment_failed`, `.canceled`, `.refunded`, `refund.created`, `.succeeded`, `.failed`, or `"*"` for all. The response holds the signing secret (`whsec_...`), the only time it's shown; it's stored encrypted (AES-256-GCM, `WEBHOOK_SECRETS_KEY`).

```json
{ "id": "evt_...", "object": "event", "type": "payment_intent.succeeded", "created": 1764230400,
  "livemode": false, "data": { "object": { "id": "pi_...", "object": "payment_intent", "status": "succeeded", ... } } }
```

`data.object` is the object **as it was when the event happened**, not when it's delivered (a retried `payment_intent.created` still says `requires_payment`). It never contains the client secret.

**Verifying a delivery** (Stripe's scheme): `PayGuard-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. Compute it over the _raw_ body with your secret, compare in constant time, and refuse timestamps more than 5 minutes old (replays). [`verifySignature`](apps/api/src/webhooks/signing.ts) is the reference implementation. Deduplicate by event id (`PayGuard-Event-Id`): a delivery whose 2xx got lost is sent again.

**How delivery stays reliable:**

```
payment change + payment_events row      one MongoDB transaction: the outbox
      └─ dispatcher (polls)              one delivery per subscribed endpoint, queued in BullMQ
            └─ worker                    signed POST, 10 s timeout, redirects not followed
                  ├─ 2xx                 succeeded
                  ├─ anything else       retry: random(0, min(6 h, 30 s × 2^n)), full jitter
                  └─ last attempt (8th)  dead: the dead-letter queue, replayable
```

- **Nothing is lost or doubled by a crash.** An event is only marked dispatched after its deliveries are queued. A dispatcher that dies mid-event is taken over after a minute; the unique `(event, endpoint)` index keeps it to one delivery each, and the job id is the delivery id, so BullMQ keeps it to one job. Workers skip deliveries that already succeeded. Tested with two dispatchers at once and a simulated crash.
- **Jitter** spreads retries out, so a merchant's server coming back up isn't hit by every retry at the same moment.
- **Delivery logs:** every attempt's time, status code, duration, error and the start of the response body, for 30 days (`GET /v1/webhook_deliveries?endpoint=&status=dead`, `GET /v1/webhook_deliveries/{id}`).
- **Replays:** `POST /v1/webhook_deliveries/{id}/retry`, or every dead delivery of an endpoint with `POST /v1/webhook_endpoints/{id}/retry_dead`.
- **Secret rotation without downtime:** `POST /v1/webhook_endpoints/{id}/rotate_secret` returns a new secret; for `expire_previous_in_hours` (default 24) deliveries carry a `v1=` signature for both, so the merchant can switch over at their own pace.
- **Test pings:** `POST /v1/webhook_endpoints/{id}/test` sends a `ping` event, once.

**SSRF protection.** A webhook URL is a way to make our servers send requests wherever a merchant likes, including the cloud metadata service and our own Redis. So:

1. When an endpoint is saved, the URL must be `https://` (in production), without credentials, and its host must resolve **only** to public addresses: loopback, private, link-local (169.254.169.254), carrier-grade NAT, IPv6 unique-local, and IPv4-mapped IPv6 forms of all of those are refused.
2. At delivery, the HTTP agent's own DNS lookup checks again and connects to exactly the address it checked. A host that resolved to a public address when saved and to `127.0.0.1` later (**DNS rebinding**) is refused at connect time, with no gap between checking and connecting; that delivery goes straight to the dead-letter queue.
3. Redirects aren't followed, so a public URL can't bounce the request inward.

`WEBHOOK_ALLOW_PRIVATE_URLS=true` lets a developer point an endpoint at a handler on localhost; the server refuses to start with it in production.

| Endpoint                                                                                                                                                   | Needs                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `POST /v1/webhook_endpoints`, `PATCH`/`DELETE /v1/webhook_endpoints/{id}`, `rotate_secret`, `test`, `retry_dead`, `POST /v1/webhook_deliveries/{id}/retry` | `webhooks:manage` (owner, developer) |
| `GET /v1/webhook_endpoints[/{id}]`, `GET /v1/webhook_deliveries[/{id}]`                                                                                    | `webhooks:read` (also analysts)      |

These are dashboard endpoints (a logged-in user): API keys can take payments but can't redirect where the money's notifications go.

## Fraud: the risk engine

Every payment attempt is decided **allow**, **review** or **block** when the customer opens checkout, before a Razorpay order exists, so a blocked attempt never reaches the gateway ([`risk/`](apps/api/src/risk/engine.ts)). A block answers `402 payment_blocked` with no reasons: telling a fraudster which rule caught them helps them. Review lets the payment through and puts it in the review queue for a person to check (below). Simulated payments (`test_actions`) are decided the same way, with `customer_context` to play the customer.

**What it looks at**, fetched in parallel:

- **Velocity** from Redis, as **sliding windows** (sorted sets of attempts scored by time, trimmed, added to and counted by one Lua script, atomically): attempts per IP, per device and per email over 10 minutes / 1 hour / 24 hours; amount per email per day; distinct emails per device, devices per email, IPs per email; blocked attempts per IP. Fixed buckets reset on the minute and let 2× the limit through across a boundary; sliding windows can't be gamed that way. All of one attempt's counters go in **one pipelined round trip**, under keys hashed so Redis never holds customers' emails, and expiring with their windows.
- **Device:** the checkout keeps a random id in the browser and sends it (`X-PayGuard-Device`). It's not a fingerprint: it's random, and clearing site data resets it.
- **Amount anomalies:** a running mean and variance (Welford's method, in Redis) of log-amounts per merchant, updated only by allowed payments so fraud can't shift what's "normal". An amount 3 standard deviations out is unusual (after 20 payments; before that, too little is known).
- **History:** whether this email has paid the merchant before. Plus the email's domain (throwaway-mailbox domains), private/reserved IPs, hour of day in India.
- **Block and allow lists** per merchant: email, email domain, phone, IP, IP range (CIDR), device; optionally expiring. Allow-listed customers skip the rules; block-listed ones are blocked whatever else.

**Rules** are small JSON conditions over those features, so merchants can write their own without running code:

```json
{
  "id": "big-new-customer",
  "name": "Big first payment",
  "action": "review",
  "when": {
    "all": [
      { "field": "customer.successful_payments", "op": "==", "value": 0 },
      { "field": "amount", "op": ">=", "value": 5000000 }
    ]
  }
}
```

A rule is validated when saved, against the feature list with its types: an unknown field, or comparing an email to a number, is a `422` then, not silently ignored at payment time. Combining: any block → **block**; else any review → **review**, unless an allow rule also matched (a merchant can vouch for a customer past a review, never past a block). Nine built-in rules (card testing from one IP, retrying after blocks, one device paying as many customers, unusual amounts, large first payments, throwaway emails, ...) can each be turned off. Saving is versioned with optimistic concurrency: two people editing at once get a `409`, not a silent overwrite. `POST /v1/risk/rules/test` is a dry run: what would these rules decide for these features?

**Every decision is saved** with each matched rule, the values that matched it, **every feature**, the context (IP, device, user agent), the latency and the rules version: the answer to "why was I blocked?", and the training data for the risk model (below). The payment intent carries `risk: { decision, decision_id }`.

**Under 50 ms.** A test makes 100 decisions against real Redis and MongoDB and requires p95 under 50 ms, including saving the decision; locally it's a few milliseconds. If Redis is down or slower than `RISK_REDIS_TIMEOUT_MS` (40), velocity is unknown: the engine decides without it, says so (`degraded`), and the decision is at least `RISK_FAIL_MODE` (`review`). Payments keep flowing; a person checks what couldn't be.

| Endpoint                                                                                    | Needs                            |
| ------------------------------------------------------------------------------------------- | -------------------------------- |
| `GET /v1/risk/rules` (built-in and own rules, the feature list), `POST /v1/risk/rules/test` | `risk:review` (owner, analyst)   |
| `PUT /v1/risk/rules`                                                                        | `risk:manage` (owner, developer) |
| `GET /v1/risk/lists`; `POST`, `DELETE /v1/risk/lists/{id}`                                  | `risk:review`; `risk:manage`     |
| `GET /v1/risk/decisions?decision=review`, `GET /v1/risk/decisions/{id}`                     | `risk:review`                    |

## Fraud: the risk model

On top of the rules, a **gradient-boosted tree model** scores every attempt ([`risk/model/`](apps/api/src/risk/model/gbdt.ts)), written in plain TypeScript: no Python, no native code. Its score is part of the decision like a rule's: above the review threshold it sends the payment to review, above the block threshold it blocks.

**Why trees.** Fraud is about combinations. A new device is nothing, a large amount is nothing, a new device paying a large amount at 3 a.m. on an existing customer's account is something. Rules can only say what someone thought to write down. The implementation is the XGBoost/LightGBM algorithm at this scale: second-order gradient boosting on log loss, histogram splits over 64 quantile bins, missing values in their own bin with a learned direction, L2-regularised leaves, row subsampling, and early stopping on a validation set.

**Features shared by training and serving.** Training and serving use the same code from attempt to features ([`features.ts`](apps/api/src/risk/features.ts)) and from features to model columns ([`vector.ts`](apps/api/src/risk/model/vector.ts)). Training replays simulated payments through an in-memory copy of the Redis velocity counters. A test replays 400 attempts through both the in-memory copy and real Redis and requires **identical** features at every step, down to Redis's Lua storing numbers with 14 significant digits. The column list has a fingerprint: a model trained on other columns is refused at promotion and at load, instead of silently scoring the wrong ones.

**Training data.** Public fraud datasets don't have features a checkout can compute; the best known is 28 anonymised PCA components. So [`synthetic.ts`](apps/api/src/risk/model/synthetic.ts) simulates the raw traffic (who, from where, when, how much), deliberately hard in the ways real traffic is:

- **Good customers who look risky.** Mobile carriers put thousands of people behind one IP (CGNAT). People retry after a failed OTP, buy a big gift as their first purchase, change phones.
- **Fraud that looks good.** Card testing, account takeovers using a real customer's email, device farms, stolen cards buying one plausible item, and friendly fraud. Friendly fraud is indistinguishable at payment time on purpose: it's the ceiling on what any model can catch.

Real decisions that merchants label join the data, because their saved features are exactly what was served.

**Honest evaluation.** Data is split **by time** (first 70% train, next 15% tune, last 15% test), never at random, which would leak one card-testing burst into both train and test. The test numbers, from `npm run model -- train --dry-run`:

| On later, unseen traffic                     | Catch rate | False positives | Precision |
| -------------------------------------------- | ---------- | --------------- | --------- |
| Built-in rules                               | 58.5%      | 0.5%            | 87.9%     |
| **Model, at the rules' false-positive rate** | **84.2%**  | **0.5%**        | **91.3%** |
| Model, review threshold                      | 87.5%      | 1.7%            | 76.2%     |
| Model, block threshold                       | 75.2%      | 0.1%            | 98.3%     |

ROC AUC 0.991 and average precision 0.937, from 159 trees trained in about 3 seconds. Thresholds are set by cost, not at 0.5:

- **Review:** as much as fits in 2% of good customers.
- **Block:** only where at least 97% of what it flags is fraud. If no threshold gets there, the model never blocks.

These are numbers on simulated data: they show the model learns what rules can't express. Real catch rates are measured on labelled payments (below).

**Explained, and fast.** When the model objects, the decision records **which features pushed the score up** and by how much (per-tree path attribution, which sums exactly to the score), so a reviewer sees "new device for this email +2.1, amount 5× usual +1.4", not just "0.83". Scoring is a few hundred comparisons: the p95 decision time is still under 50 ms with one model active and another in shadow (tested).

**Versions, shadow mode, rollback.** Models live in MongoDB, versioned, as candidate → **shadow** → **active** → retired:

- **Shadow** scores every payment and records it, but never acts. That's how a new model proves itself on real traffic before it can block anyone.
- **One at a time:** a unique index allows only one active and one shadow, so two promotions at once can't leave two active models.
- **Rollback:** promoting a retired version.
- **Degraded mode:** when Redis is down the model sits out, because its inputs wouldn't be what it was trained on.

```bash
npm run model -w apps/api -- train            # simulate, train, report; registered as shadow
npm run model -w apps/api -- train --with-decisions   # plus labelled real decisions
npm run model -w apps/api -- report           # catch rates on labelled payments: rules vs active vs shadow
npm run model -w apps/api -- promote <version>
npm run model -w apps/api -- list
```

**Catch-rate tracking.** `POST /v1/risk/decisions/{id}/label` records what really happened (`fraud` or `legit`). `GET /v1/risk/performance?days=30` reports catch rate, false-positive rate and precision on labelled payments for the final decision, the rules alone, the active model and the shadow model, side by side on the same payments. It's one aggregation pipeline over an index that only holds labelled decisions. `GET /v1/risk/models` shows which versions score the merchant's payments and how they were evaluated.

## Fraud: the review queue

Every **review** decision opens a case. Analysts work the cases in the dashboard ([`apps/dashboard`](apps/dashboard/src/CaseView.tsx), React + Vite, `npm run dev:dashboard`): highest priority (the model's score) first.

Each case shows what an analyst needs to decide:

- why it was flagged, with each rule's values
- the model's score and the features that pushed it up ("new device for this email +2.10")
- the key signals in plain words
- the customer's other payments and earlier verdicts
- the case history

**No two analysts on one case** ([`risk/reviews.ts`](apps/api/src/risk/reviews.ts)):

- **Atomic claims.** Claiming is one conditional update ("open, and unclaimed or the lease ran out"), so of two analysts clicking at the same moment exactly one gets it, with no locks. A test fires simultaneous claims from two analysts and checks they never share a case.
- **10-minute leases.** A claim is a lease. The page renews it while the case is open, and an analyst who closes the tab loses the case when it runs out. The next claim takes it over, and the history says so.
- **Stale screens can't decide.** A verdict is accepted only from whoever holds a live claim, so a screen left open after the lease went to someone else gets a `409`, not a second verdict.
- **One case each.** Several "next case" clicks at once can't leave one person holding several cases: the extras go back to the queue.

**Verdicts are training labels.** Approve (legitimate) or reject (fraud) is saved together with the decision's label (source `review`) in one transaction. Every reviewed case becomes training data for the model (`npm run model -- train --with-decisions`) and counts in the catch-rate report.

**Then the money.** Rejecting a payment that hasn't completed **cancels** it, so it can't. Rejecting one that has can also **refund** it (reason `fraudulent`), but only for someone allowed to move money (`payments:write`). An analyst can reject but not refund. The verdict is saved first. If the cancel or refund then fails, the case records why, and the money is never left looking settled when it isn't.

**Sign-in.** The dashboard keeps the access token in memory only. The refresh token stays in its httpOnly cookie, and the dev server proxies `/v1` so the cookie is first-party. On a `401` the client refreshes once and retries, so a 15-minute token expiring mid-case goes unnoticed. Requests failing together share **one** refresh: the API rotates refresh tokens, and presenting a rotated-away one revokes the whole session as a suspected theft.

| Endpoint (dashboard login, `risk:review`)      |                                                                                  |
| ---------------------------------------------- | -------------------------------------------------------------------------------- |
| `GET /v1/risk/reviews?status=open`             | The queue, highest priority first, with who holds each case                      |
| `GET /v1/risk/reviews/{id}`                    | The case, its decision, the payment, the customer's history                      |
| `POST /v1/risk/reviews/next`                   | Claim the next case (or the one you already hold); `204` when the queue is empty |
| `POST /v1/risk/reviews/{id}/claim`, `/release` | Claim or renew; hand back                                                        |
| `POST /v1/risk/reviews/{id}/resolve`           | `{"outcome": "approved" \| "rejected", "note", "refund"}`                        |

**Tests.**

- 9 API tests against real MongoDB: priorities, simultaneous claims, lease takeover, stale verdicts, labels feeding the catch rates, cancel and refund, who may refund, merchant scoping.
- 10 dashboard tests (Testing Library) against a fake API: sign-in and resuming after a reload, the shared token refresh, working a case end to end, refund only for owners, a case held by someone else, handing back.

## Fraud: the AI analyst

A language model helps the analyst, under three rules: it only sees facts, it can't act, and it can't write queries ([`ai/`](apps/api/src/ai/analysis.ts)). Off by default (`AI_PROVIDER=none`), and the rest of PayGuard doesn't need it. With `AI_PROVIDER=gemini` and `GEMINI_API_KEY` set, it uses Gemini.

**Case summaries** (`POST /v1/risk/reviews/{id}/analysis`, a button on the case in the dashboard):

- **Facts only.** The model gets a numbered list of facts about the case and nothing else: the rule hits and their values, the risk model's score and the features behind it, the customer's history and earlier verdicts, similar past cases ([`facts.ts`](apps/api/src/ai/facts.ts)). It writes a few points and a suggestion (approve, reject, unsure).
- **Every point is checked against its facts** ([`grounding.ts`](apps/api/src/ai/grounding.ts)). A point must cite facts that exist, and every number it states must appear in the facts it cites (₹2,50,000 and 250000 count as the same). A point that fails is **removed**, and the count is shown: a reviewer acting on an invented "7 earlier chargebacks" is worse than a shorter summary. If nothing it said holds up, the suggestion becomes "unsure".
- **Advisory.** The analyst decides. The suggestion never resolves a case.
- **Cached by its facts.** Opening a case twice costs one call. New information (the customer pays again, a similar case gets a verdict) changes the facts' hash and gets a fresh summary. Tokens and cost are recorded with each one.

**Customer details are masked** before anything leaves ([`pii.ts`](apps/api/src/ai/pii.ts)):

- **Emails:** first letter and domain (`k***@mailinator.com`). The domain matters, the name doesn't.
- **IPs:** the /24 network.
- **Phones:** the last two digits.
- **Device and payment ids:** stable aliases.
- **Backstop:** a final scrub catches anything shaped like an email, a full IP or a phone number that a future field forgets to mask.

A test checks the prompt for a real case contains none of them.

**Similar past cases** (`GET /v1/risk/reviews/{id}/similar`, no model call): the nearest earlier payments with a known outcome, in the risk model's own feature space ([`similar.ts`](apps/api/src/ai/similar.ts)). The same columns the model scores, standardised over the pool, with missing values counted as average. It's an exact nearest-neighbour scan over the merchant's latest 5,000 labelled decisions. MongoDB's vector search needs Atlas, and at this size an exact scan takes milliseconds.

**Search in plain English** (`POST /v1/payment_intents/search`, "Search payments" in the dashboard): "failed payments over ₹5,000 from gmail yesterday" ([`search.ts`](apps/api/src/ai/search.ts)).

- **Filters, not queries.** The model doesn't write a query. It fills in a **fixed set of filters**, each validated: known statuses and risk decisions, bounded amounts, real ISO dates, an email domain of letters, digits and dots. The code then builds the MongoDB query from them, always within the caller's merchant and mode.
- **The worst a manipulated model can do** is pick the wrong filters. The response shows the filters, so a misreading is visible, and anything it couldn't express comes back as `unsupported` instead of being guessed. An answer with anything else in it, like a `$where`, is refused.
- **Relative dates** ("yesterday", "since 1 November") are resolved in India time against the current time, which is given to the model.

**Evaluation.** A fixed set ([`ai/evals/`](apps/api/src/ai/evals/search.json)):

- 12 search questions with their exact expected filters, including a prompt injection and an unanswerable one.
- 3 cases with a clear (or deliberately unclear) verdict.

The scorer compares dates as instants and lists as sets, and counts a filter nobody asked for as a miss. `npm run eval:ai -w apps/api` runs it against the configured model (about 15 small calls, under a cent) and fails below the thresholds (80% of searches exact, 90% of points grounded). The tests run the same scorer against fake models, a perfect one and a careless one, so the harness itself is tested. **No test ever calls a paid API.**

## Analytics

Volume, success rate and fraud rate per day, on the dashboard's **Analytics** page and over the API ([`analytics/`](apps/api/src/analytics/pipelines.ts)).

**What each number means.** Days are calendar days in India time (`ANALYTICS_TIMEZONE`), so a payment at 23:30 IST counts on that evening, not on the next UTC day.

- **Payments** count on the day they were created: of the payments started on Tuesday, how many went through. Volume is what succeeded payments took.
- **Success rate** is succeeded out of finished attempts (succeeded + failed). A customer who never paid isn't a failure. Conversion (succeeded out of everything started) is reported too.
- **Refunds** count on the day they were made. Refund rate is refunded amount over volume.
- **Risk:** the share of each day's risk decisions that blocked or sent to review, and the share later **confirmed as fraud** (labelled by a reviewer, the merchant or a chargeback).

**One definition, two ways to read it.** The numbers are MongoDB aggregation pipelines, and they're the only definition ([`pipelines.ts`](apps/api/src/analytics/pipelines.ts)). Each starts with a `$match` on merchant, mode and creation time that the collections' existing indexes serve.

- **Daily totals.** One small document per merchant, mode and day stores what the pipelines return for that day. Charts read these.
- **`?source=live`** runs the pipelines directly. The tests check the stored totals equal the live numbers exactly.

**Kept current by a change stream** ([`stream.ts`](apps/api/src/analytics/stream.ts)). The API watches payments, refunds and risk decisions:

- **Recompute, don't count.** A change marks its day dirty. Every second the dirty days are recomputed from the source collections, then the stream's resume token is saved. A change stream delivers each change at least once (after a crash it resumes from the last saved token, and changes since are seen again). An increment applied twice is wrong forever; a recompute applied twice is the same recompute. It also doesn't need to know a payment's previous status, which change streams don't give.
- **Only changes that move a number.** The reconciler updates payments constantly (`gateway.checkedAt`); those are ignored.
- **Restarts resume** from the saved token. If the stream can't resume (it was down longer than the oplog's history, or the token is unusable), the last `ANALYTICS_REBUILD_DAYS` days are rebuilt from scratch and the stream starts again. It opens before the rebuild starts, so a change during the rebuild is seen by both, never by neither.
- **Several instances** can each run it: recomputing is idempotent. `ANALYTICS_STREAM=false` keeps an instance out.

**Measured** in the sandbox this was built in, 200,000 payments over 90 days:

|                                                    | median |
| -------------------------------------------------- | ------ |
| A 90-day chart from the pipelines (`?source=live`) | 635 ms |
| The same chart from the daily totals               | 1.6 ms |
| Recomputing one day after a change                 | 10 ms  |
| Rebuilding all 90 days from scratch                | 0.8 s  |

| Endpoint                                                           |                                                                                                                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /v1/analytics/daily?days=30` (or `from`, `to`; `source=live`) | Every day of the range, zeros included, with rates and totals. Up to a year from the totals, 92 days live. `computed_at` says how fresh the totals are |
| `GET /v1/analytics/breakdown?days=30`                              | Success by payment method, the top decline reasons, and which risk rules stopped payments (with how many were then confirmed as fraud)                 |

Both need `analytics:read` (owner, developer, analyst). API keys can't read analytics: they're for taking payments.

On the dashboard: totals, volume per day, success rate per day, and the blocked/review/fraud shares, over 7, 30 or 90 days. The charts are plain SVG with no library. Each has a tooltip per day and a table view, and the three fraud lines are labelled directly, not told apart by colour alone.

## Reconciliation and settlements

Webhooks and the reconciler keep each payment right as it happens. Once a night, a BullMQ job checks the previous day as a whole, from Razorpay's side, the way a finance team would ([`reconciliation/service.ts`](apps/api/src/reconciliation/service.ts)):

1. **Payments.** Every payment Razorpay captured that day (`GET /payments`, paginated) is matched to a payment intent by payment id, or by order id: same status, amount and refunded total. A capture we never heard about (the customer closed the tab, the webhook was lost) is synced through the normal path and recorded as fixed. In the other direction, every payment we recorded as succeeded must be captured at Razorpay; one near midnight that's in the neighbouring day's list is checked individually before it's flagged.
2. **Settlements.** Razorpay's settlement report for the day (`GET /settlements/recon/combined`) lists each payment, refund and adjustment it paid out, and the bank transfer it was in. Every line is matched to ours. Each settlement is split by merchant and posted to the ledger as one entry per merchant, idempotent on the settlement id, so re-runs never post twice:

   | account                  |        |                                                         |
   | ------------------------ | ------ | ------------------------------------------------------- |
   | `bank`                   | debit  | what arrived: payments − refunds − Razorpay's fee − GST |
   | `gateway_fees` (expense) | debit  | Razorpay's fee + GST                                    |
   | `gateway_receivable`     | credit | payments − refunds: no longer owed by Razorpay          |

   A day with more refunds than payments flips the lines (Razorpay takes money back). If that would take the bank negative, the entry is refused and flagged rather than forced.

3. **Ageing.** Live payments captured more than `SETTLEMENT_OVERDUE_DAYS` ago and in no settlement are flagged, and cleared once they settle. Test mode skips this; Razorpay never settles test payments.

Each problem becomes one **mismatch** row (`late_capture`, `status_mismatch`, `amount_mismatch`, `refund_mismatch`, `missing_at_gateway`, `unknown_at_gateway`, `settlement_amount_mismatch`, `settlement_overdue`, `adjustment`, `ledger_rejected`) with what was expected, what was found, and a message in rupees. The same problem found again is the same row. Re-running a day is safe, and it's how fixes are confirmed: a mismatch the re-run no longer finds is resolved automatically. A person can resolve the rest with a note (`reconciliation:manage`); a manually resolved one isn't reopened by later runs.

Runs are per mode and day (India time, Razorpay's). Two at once on the same day are refused (`409 already_running`), a run that died is taken over after 30 minutes, and a failed run says why. The BullMQ job scheduler keeps one nightly schedule however many instances start, and retries a failed night three times, an hour apart.

| Endpoint                                                            | Needs                                             |
| ------------------------------------------------------------------- | ------------------------------------------------- |
| `GET /v1/reconciliation/runs`, `GET /v1/reconciliation/runs/{id}`   | `reconciliation:read` (owner, developer, analyst) |
| `GET /v1/reconciliation/runs/{id}/report.csv`                       | `reconciliation:read`                             |
| `GET /v1/reconciliation/mismatches?status=open&type=&run=`          | `reconciliation:read`                             |
| `POST /v1/reconciliation/mismatches/{id}/resolve` (`note` required) | `reconciliation:manage` (owner, developer)        |
| `GET /v1/settlements`, `GET /v1/settlements/{id}`                   | `reconciliation:read`                             |

Settlements cover every merchant, but each merchant sees only its own share: its runs' numbers (captured per Razorpay vs per our ledger, the difference, net settled), its mismatches and its part of each transfer. Lines no merchant can be traced to stay in the operator's logs and database. The CSV export quotes every cell and defuses cells starting with `=`, `+`, `-` or `@`, so a spreadsheet won't run a value as a formula (CSV injection).

```bash
npm run reconcile -w apps/api -- --date 2026-11-27 --mode test   # by hand; default: yesterday, every mode with keys
```

## Ledger

Every movement of money is recorded in a double-entry ledger, kept separately per merchant and per mode (test and live).

**Chart of accounts** (balances in paise, positive on the account's normal side):

| Account              | Type      | Means                                                       |
| -------------------- | --------- | ----------------------------------------------------------- |
| `gateway_receivable` | asset     | Captured by the payment gateway, not yet paid out to us     |
| `bank`               | asset     | Settled money                                               |
| `merchant_payable`   | liability | The merchant's balance: what we owe them. Can't go negative |
| `fee_revenue`        | revenue   | Our processing fees                                         |

A ₹100 payment with a 2% fee posts: debit `gateway_receivable` 10000, credit `merchant_payable` 9800, credit `fee_revenue` 200.

**Guarantees**

- **Integer money:** amounts are whole paise, never floats. Decimal strings are parsed digit by digit, fees round half up in integer arithmetic, and splits use largest-remainder allocation, so no paisa is lost or invented.
- **Every entry balances:** debits must equal credits, or nothing is written.
- **Atomic:** the entry, its postings and every affected balance are written in one MongoDB transaction.
- **No overdrafts, even under concurrency:** a balance that can't go negative is decreased with a conditional update that only matches while the balance covers it. Ten concurrent ₹30 refunds against ₹100 give exactly three successes.
- **Idempotent:** every entry has an idempotency key. A retry returns the original entry; the same key with different content is refused (`409`); simultaneous retries still post once.
- **Immutable:** entries and postings can't be updated or deleted. Mistakes are fixed with a reversing entry, and each entry can be reversed once.
- **Auditable:** each posting stores the account's balance right after it, giving running-balance statements. `verifyLedger` checks that total debits equal total credits and that every cached balance equals the sum of its postings.

Property-based tests (fast-check) post random sequences of captures, settlements and refunds and check these invariants after every sequence.

**Trade-off:** every payment updates the same `merchant_payable` document, so a very busy merchant's postings contend on that document, and MongoDB retries the conflicting transactions. At much higher volume, the balance would be split across several sub-accounts and summed on read.

| Endpoint                                  | Who                                                       |
| ----------------------------------------- | --------------------------------------------------------- |
| `GET /v1/ledger/accounts?mode=test`       | anyone with `payments:read` (API keys see their own mode) |
| `GET /v1/ledger/accounts/{code}/postings` | statement with running balances, cursor pagination        |
| `GET /v1/ledger/entries/{id}`             | one entry and its lines                                   |
| `GET /v1/ledger/verify`                   | the audit result                                          |

Entries are posted by the payment flows (next branches), not through the public API.

## Observability

Traces, metrics, dashboards and alerts, all in the repository ([`observability/`](observability/), [`apps/api/src/observability/`](apps/api/src/observability/tracing.ts)).

**One trace per payment, across the queue.** OpenTelemetry follows a payment from the API request to the merchant's webhook, though the delivery happens later, in another loop and through BullMQ:

1. The request's trace context is saved on the payment event, in the same transaction as the change (the outbox).
2. The dispatcher continues that context when it fans the event out.
3. BullMQ carries it inside each job ([`bullmq-otel`](https://github.com/taskforcesh/bullmq-otel)).
4. The worker's span joins the same trace.

Recorded from the API in Jaeger, in the sandbox this was built in:

```
POST /v1/payment_intents/:id/test_actions      8.6 ms
  webhook.dispatch                              9.1 ms
    addBulk webhook-deliveries                  1.6 ms
      process webhook-deliveries               21.7 ms   (the worker)
        webhook.deliver                        19.2 ms   POST to the merchant: 200
        complete webhook-deliveries             2.3 ms
```

The risk check (`risk.assess`), Razorpay calls (`razorpay POST /orders/:id/...`) and the AI analyst's model calls (`ai.generate`, with token counts) are spans too. Every log line written inside a span carries its `trace_id`. A caller's W3C `traceparent` is continued. Merchants aren't sent ours.

**Metrics** at `/metrics` (Prometheus, OpenMetrics):

|           |                                                                                                                                                                                                                                                      |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API       | `payguard_http_request_duration_seconds` by method, **route template** (`/v1/payment_intents/:id`, never an id) and status class. Latency samples carry the **trace id as an exemplar**: a dot on a Grafana latency graph opens that request's trace |
| Payments  | `payguard_payments_total` by mode and status, counted after the transaction commits (a retried transaction would count twice inside it)                                                                                                              |
| Razorpay  | `payguard_gateway_request_duration_seconds` by operation and outcome (`ok`, `error`: Razorpay refused, `unavailable`: no answer)                                                                                                                     |
| Fraud     | `payguard_risk_decision_duration_seconds` (with exemplars), `payguard_risk_decisions_total` by decision and whether velocity data was missing, `payguard_risk_reviews_open`                                                                          |
| Webhooks  | `payguard_webhook_delivery_lag_seconds`: **event to the merchant having it**, retries included. Also attempts by outcome, merchants' response times, the BullMQ queue by state, and the outbox: events not yet dispatched and the age of the oldest  |
| Money, AI | Reconciliation runs and open mismatches; the AI analyst's calls and estimated spend; when the analytics change stream last recomputed                                                                                                                |
| Process   | Node's event-loop lag, memory, GC (`payguard_nodejs_*`, `payguard_process_*`)                                                                                                                                                                        |

Labels come from small fixed sets, so the number of series stays bounded. The backlog gauges are read from MongoDB and BullMQ when Prometheus scrapes. `METRICS_TOKEN` protects the endpoint. Without one it's open in development and off in production: it names routes, queue sizes and spend.

**Alerts** ([`alerts.yml`](observability/prometheus/alerts.yml), 15 rules). Each says where to look first:

- **Critical, page someone:**
  - the API is down;
  - over 2% server errors;
  - live payment success under 80% over an hour (with at least 20 payments, so a quiet night pages nobody);
  - over 10% of Razorpay calls failing;
  - over 5% of risk decisions made without velocity data;
  - an event waiting over 2 minutes to be dispatched.
- **Warning:**
  - API p95 latency over 500 ms;
  - risk p95 over its 50 ms budget;
  - webhook lag p95 over a minute;
  - over 1,000 deliveries waiting;
  - over 10 deliveries given up in an hour;
  - over 50 payments waiting for review;
  - a failed reconciliation;
  - mismatches open for two days;
  - over $5 a day of AI spend.

**The Grafana dashboard** ([`payguard.json`](observability/grafana/dashboards/payguard.json)) has an overview row, then one row each for the API, payments and Razorpay, fraud, webhooks, money and AI, and the process.

**Checked:**

- **Tests** ([`observability.test.ts`](apps/api/tests/observability.test.ts)):
  - the trace runs unbroken from the request through the dispatcher and the queue to the delivery. Removing the worker's trace propagation makes it fail;
  - routes are labelled by template;
  - exemplars carry trace ids;
  - the token rules work;
  - every metric the 15 alerts and 29 panels use exists, so a typo'd alert can't sit there never firing.
- **CI** runs `promtool check config`.
- **Run here against the real stack:** Prometheus scraped the API with all 15 rules loaded and healthy. Jaeger received the trace above. Grafana ran all of the dashboard's queries without an error.

**Locally:**

```bash
docker compose --profile observability up -d     # Prometheus :9091, Grafana :3003, Jaeger :16687
# in apps/api/.env: OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4319
npm run dev -w apps/api
```

Then open Grafana at http://localhost:3003. The ports differ from OpsPilot's, so both can run at once.

## End-to-end tests

[Playwright](e2e/) drives the built checkout and dashboard against a real API process, MongoDB and Redis:

- a customer pays, and the merchant sees the payment succeed and the money in a balanced ledger;
- the bank declines, and the customer pays on the second try;
- a checkout link with the wrong secret shows nothing about the payment;
- a large first payment is flagged, and the merchant claims and approves it in the dashboard (the recording above).

Razorpay is a local stub ([`e2e/stub/razorpay.ts`](e2e/stub/razorpay.ts)): the API tests' fake Razorpay served over HTTP, plus a stand-in for Razorpay's payment window that signs results with the test key secret, as Razorpay does. CI never calls Razorpay.

[`razorpay-live-test-mode.spec.ts`](e2e/tests/razorpay-live-test-mode.spec.ts) pays through **Razorpay's real checkout in test mode** instead. It runs only when you give it test keys, on your machine:

```bash
docker compose up -d --wait && npm run build
# Windows: set RAZORPAY_E2E_KEY_ID=rzp_test_...  /  set RAZORPAY_E2E_KEY_SECRET=...
npm run e2e
```

`RECORD=1 npm run e2e` keeps a video of every test (`e2e/test-results/`).

## Deploying

Everything to run PayGuard on AWS, from nothing, is in [`deploy/`](deploy/): free-tier sized, HTTPS by default, and deployed by CI on every merge.

| Piece                                           | What                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Images](apps/api/Dockerfile)                   | Multi-stage builds. The API image has Node, production dependencies and compiled code only, and runs as a non-root user (74 MB compressed). The [web image](deploy/web/Dockerfile) is Caddy with the built dashboard and checkout, and no Node at all (23 MB)                                  |
| [Caddy](deploy/web/Caddyfile)                   | HTTPS with Let's Encrypt certificates, renewed by itself. The dashboard on `https://<domain>`, the checkout on `https://pay.<domain>`, each with its own content security policy. `/metrics` isn't exposed                                                                                     |
| [The machine](deploy/aws/instance/compose.yaml) | One EC2 instance (t3.micro) running the API, Redis and Caddy with docker compose. No SSH: Session Manager only. Containers can't reach the instance's credentials (IMDSv2, one hop)                                                                                                            |
| [Terraform](deploy/aws/terraform/)              | VPC, instance, Elastic IP, ECR, a release bucket, Parameter Store, the GitHub deploy role, and **MongoDB Atlas M0** (free), reachable only from the machine's address. Secrets are generated as ephemeral values and written through write-only arguments, so **none is in Terraform's state** |
| [Deploys](.github/workflows/deploy.yml)         | After CI passes on `main`: build, push to ECR, and run [`deploy.sh`](deploy/aws/instance/deploy.sh) on the machine through SSM. GitHub assumes a role through OIDC, so **no AWS keys are stored in GitHub**                                                                                    |
| [`deploy.sh`](deploy/aws/instance/deploy.sh)    | Writes the environment from Parameter Store, starts the release, waits for health, then checks the API, dashboard and checkout over HTTPS. If that fails, **it puts the previous release back**                                                                                                |

No domain needed: by default the site is `https://<elastic-ip>.sslip.io`, a free name that resolves to the address. With your own, set `domain` and point `<domain>` and `pay.<domain>` at the address.

**Checked:** Terraform tests against mock AWS and Atlas check its security properties (ports, IMDS, encryption, Atlas access list, no secrets in state, who can deploy). [`deploy.test.sh`](deploy/aws/instance/deploy.test.sh) runs `deploy.sh` against stand-ins for AWS and Docker, including a failed release being rolled back. The production compose stack, with these images, was run here behind Caddy with HTTPS, and signed up a merchant through it. It hasn't been applied to a real AWS account from here.

**Setting it up** (about 15 minutes; needs an AWS account, a free MongoDB Atlas account, Terraform 1.11+ and the AWS CLI):

```bash
cd deploy/aws/terraform
cp terraform.tfvars.example terraform.tfvars        # your Atlas organization id
# An Atlas service account (Organization → Access Manager → Service Accounts, role
# Organization Project Creator), in your shell, never in a file:
export MONGODB_ATLAS_CLIENT_ID=...  MONGODB_ATLAS_CLIENT_SECRET=...
terraform init && terraform apply
terraform output github_variables     # add each as a repository variable on GitHub
```

Then on GitHub, create an environment named `aws` (Settings → Environments), and run **Actions → Deploy → Run workflow**, or merge to `main`. `terraform output dashboard_url` is the site.

- **Razorpay keys:** `deploy/aws/set-secret.sh RAZORPAY_TEST_KEY_ID`, then `RAZORPAY_TEST_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET`. Each value is typed in, not passed as an argument. The next deploy uses them.
- **Cost:** within the AWS free tier and Atlas's free M0, close to nothing. Without the free tier, about $0.45 a day (the instance, its disk and its public address). Set `budget_email` for a warning.
- **Tear down:** `deploy/aws/teardown.sh` destroys everything, including the Atlas project, and checks nothing tagged with it is left.

**Live mode** (real money) needs Razorpay to activate the account: KYC, and a public site with terms, privacy, refund and contact pages. Then set `RAZORPAY_LIVE_KEY_ID` and `RAZORPAY_LIVE_KEY_SECRET` the same way. PayGuard keeps test and live data and keys apart throughout. This repository doesn't take live payments.

## Checks

The same checks CI runs on every pull request:

```bash
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
npm run e2e              # after build; Playwright installs its browser once: npx playwright install chromium
```

Tests use their own database (`payguard_test`) and Redis database 15; the end-to-end tests use `payguard_e2e` and Redis database 7. They never touch development data.

CI also:

- runs `npm audit` (runtime dependencies) and gitleaks (the whole git history);
- builds both production images;
- runs shellcheck, the deploy script's tests, and `terraform validate` and `test`;
- runs `promtool check config`.
