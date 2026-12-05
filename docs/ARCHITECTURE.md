# Architecture

How PayGuard is put together, and why it's built this way. The README covers what each
part does; this covers how they connect and the decisions behind them.

## The system

```mermaid
flowchart LR
    customer([Customer's browser])
    merchant([Merchant's server])
    analyst([Merchant's team])

    subgraph machine [One machine: docker compose]
        caddy[Caddy<br/>HTTPS, static files]
        subgraph api [API process: Node.js, Express 5]
            routes[Routes<br/>auth, payments, refunds,<br/>risk, reviews, AI, analytics]
            risk[Risk engine<br/>rules + model]
            ledger[Ledger<br/>double entry]
            dispatcher[Outbox dispatcher]
            worker[Webhook worker]
            recon[Reconciler]
            stream[Analytics<br/>change stream]
        end
        redis[(Redis<br/>BullMQ, rate limits,<br/>velocity windows)]
    end

    mongo[(MongoDB<br/>replica set)]
    razorpay[Razorpay]
    llm[Gemini<br/>optional]
    hooks([Merchant's webhook URL])

    customer -- "pay.domain: checkout" --> caddy
    analyst -- "domain: dashboard" --> caddy
    merchant -- "API keys" --> caddy
    caddy -- "/v1, /health" --> routes
    customer -. "Razorpay's window" .-> razorpay
    routes --> risk --> redis
    routes --> ledger --> mongo
    routes -- "orders, captures,<br/>refunds" --> razorpay
    razorpay -- "webhooks" --> caddy
    dispatcher -- "events from<br/>the outbox" --> redis
    redis --> worker -- "signed POST" --> hooks
    recon -- "payments,<br/>settlements" --> razorpay
    stream -- "watches payments" --> mongo
    routes -. "summaries, search" .-> llm
```

One Node.js process serves the API and runs the background loops: the outbox dispatcher,
the webhook worker, the reconciler and the analytics change stream. Each loop is safe to
run on several instances at once, so scaling out means running more of the same process.
Moving a loop into its own container would need only a separate entry point that
starts it.

## A payment, end to end

```mermaid
sequenceDiagram
    autonumber
    participant M as Merchant server
    participant A as PayGuard API
    participant C as Checkout page
    participant R as Razorpay
    participant DB as MongoDB
    participant W as Webhook worker

    M->>A: POST /v1/payment_intents (Idempotency-Key)
    A->>DB: intent: requires_payment
    A-->>M: id, client_secret, checkout_url
    M-->>C: sends the customer to checkout_url
    C->>A: GET /v1/checkout/:id
    A->>A: risk check (rules, model, velocity in Redis)
    alt blocked
        A-->>C: refused, no Razorpay order
    else allowed or flagged for review
        A->>R: create order
        A-->>C: order id, public key id
        C->>R: customer pays in Razorpay's window
        R-->>C: payment id, order id, signature
        C->>A: POST /v1/checkout/:id/confirm
        A->>A: verify signature (constant time)
        A->>R: fetch the payment, check order and amount
        A->>DB: one transaction: intent succeeded,<br/>ledger entry, outbox event
        A-->>C: succeeded
        DB-->>W: dispatcher queues the event (BullMQ)
        W->>M: POST webhook, signed (HMAC with timestamp)
    end
    R->>A: payment.captured webhook (later, or instead)
    A->>DB: already succeeded: nothing to do
```

Every way a payment can finish leads to the same transition, done once:

- the checkout confirming;
- Razorpay's webhook arriving;
- the reconciler asking Razorpay about a payment nobody heard back on.

Each is a conditional update from the expected state, inside a transaction with the
ledger entry. Whichever arrives second finds the work done.

## Design decisions

### Money is integers, and every change is a balanced ledger entry

Amounts are whole paise (`49900`, never `499.00`): floating point can't represent most
decimal amounts exactly. Every movement of money is a journal entry whose debits equal its
credits. It's written in the same MongoDB transaction as the change that caused it (a
payment succeeding, a refund, a settlement). Entries are never edited; a refund is a new,
reversing entry. `GET /v1/ledger/verify` re-adds every posting and checks the cached
balances against them. Property-based tests (fast-check) throw random sequences of
operations at the ledger and check it always balances.

_Why not just a `balance` field on the merchant?_ Then there's no record of how it got
there, and no way to find out when it's wrong. Reconciliation (matching Razorpay's
settlements against what we recorded) needs the entries.

### MongoDB, with transactions

The data is documents with nested parts (a payment's customer, gateway details, risk
features), and the queries are by merchant and time. MongoDB fits that, but money needs
transactions, so it runs as a replica set (one node locally, Atlas in production).

**The cost, measured:** every payment of a merchant updates the same few balance
documents, and concurrent transactions on one document conflict. Under load this caused a
retry storm (ten aborted transactions per commit). The fix:

- transactions that post to one merchant's ledger take turns within the process;
- conflicts that remain are retried after a random backoff.

It's in [loadtest/RESULTS.md](../loadtest/RESULTS.md) with the numbers. It caps one
merchant at about 40 payments a second per API instance. The way past that would be
balances that payments only append to; not needed at this scale.

### The outbox, not "send the webhook after saving"

A payment's events are written in the same transaction as the payment. A dispatcher reads
the outbox and queues deliveries; a worker sends them, with retries and backoff.

_Why:_ sending after the commit means a crash in between loses the webhook. Sending before
means a merchant can hear about a payment that then rolled back. With the outbox, an event
exists if and only if the change does. A merchant may get one twice (after a crash, say),
so events carry an id to deduplicate on, as Stripe's do.

### Idempotency keys on creation

`POST /v1/payment_intents` takes an `Idempotency-Key`. The first request with a key is
recorded with its response; a retry gets the same response, and the same key with a
different body is refused. Of requests racing with one key, one proceeds and the rest
are told it's in progress (409), to retry. A network timeout on the merchant's side can't create two payments.

### Fraud checks before the money moves, and people after

The risk engine runs when the checkout opens, before Razorpay creates an order, within a
50 ms budget:

- rules: velocity (sliding windows in Redis), devices, IPs, amounts, lists;
- a model: gradient-boosted trees trained in TypeScript, served in-process;
- the merchant's own JSON rules.

The outcome:

- **Block:** the order is never created.
- **Review:** the payment goes through, and a person checks it afterwards. Holding a
  customer's payment while someone looks costs a sale; a mistaken approval can still be
  refunded.

Each decision is stored with its features and reasons. Reviewers' verdicts become
training labels.

_Why not Python for the model?_ The features must be computed the same way when training
and when serving. One TypeScript module used by both makes that true by construction; two
languages would need two implementations kept in step.

### The AI explains; it doesn't decide

The LLM summarizes a case from facts the code gathered (rule hits, model score, history),
and every point must cite one of those facts or it's removed. Customer details are masked
before anything is sent. The plain-English search turns a question into a fixed, validated
filter set; the model never writes a database query. With no model configured, everything
else works.

### Security in layers

See [SECURITY.md](SECURITY.md) for the OWASP API Top 10 mapped to controls and tests. In
short:

- every query is scoped by the credential's merchant and mode;
- request bodies are strict schemas;
- refresh tokens rotate, with reuse detection;
- webhook URLs are checked for SSRF twice, when saved and when connecting;
- Razorpay is verified by signature _and_ by asking Razorpay;
- no secret is ever in git, an image or Terraform state.

### One machine, deliberately

The production deployment is one EC2 machine running docker compose (API, Redis, Caddy)
with MongoDB Atlas. It's free-tier sized, and the same images could run on ECS or
Kubernetes; OpsPilot, the sibling project, runs on k3s.

For a demo, the extra machinery would cost money and add nothing to show. What does
matter is in place:

- HTTPS with automatic certificates;
- no SSH: Session Manager only;
- secrets in Parameter Store;
- deploys from CI through OIDC, with no stored keys;
- a smoke test, with rollback to the previous release when it fails.

```mermaid
flowchart LR
    gh[GitHub Actions<br/>CI passed on main] -- OIDC --> role[Deploy role]
    role -- push images --> ecr[(ECR)]
    role -- release bundle --> s3[(S3)]
    role -- "SSM Run Command:<br/>deploy.sh tag" --> ec2

    subgraph ec2 [EC2: Amazon Linux 2023]
        deploy[deploy.sh] -- secrets --> ssm[(Parameter Store)]
        deploy --> compose[docker compose up --wait]
        compose --> smoke{HTTPS smoke test}
        smoke -- fails --> rollback[previous release]
    end

    ec2 -- "only this IP" --> atlas[(MongoDB Atlas M0)]
```

## Where things are

```
apps/api/src/
  routes/          HTTP: validation, permissions, serialization
  payments/        intents, the state machine, checkout, refunds
  ledger/          accounts, entries, verification
  risk/            rules engine, features, model, review queue
  webhooks/        outbox dispatcher, BullMQ worker, signing, SSRF guard
  reconciliation/  matching Razorpay's reports against the ledger
  analytics/       aggregation pipelines, the daily-totals change stream
  ai/              case summaries, similar cases, search, evaluation
  observability/   tracing and metrics
apps/checkout/     the hosted payment page (React)
apps/dashboard/    the review queue, search and analytics (React)
e2e/               Playwright tests, with a Razorpay stub
loadtest/          k6 scripts and measured results
deploy/            the web image, the AWS deployment (Terraform), the machine's scripts
observability/     Prometheus, alerts, Grafana dashboards
```
