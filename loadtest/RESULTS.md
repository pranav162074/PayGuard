# Load and query results

Measured in the sandbox this was built in: 2 vCPUs and 7 GB of RAM, shared by the API, MongoDB 8.0
(a one-node replica set), Redis, the webhook receiver and k6 itself. A real deployment with the
database on its own machine has more headroom; what matters here is before against after, on the
same machine.

## Load (k6)

[`payments.js`](payments.js) simulates customers paying and merchants reading:

- **Paying:** each simulated customer creates a payment intent and pays it (`test_actions`).
  Every payment gets a fraud check, a ledger posting and two events.
- **Webhooks:** every event is delivered to the merchant's endpoint (a local receiver).
- **Reads:** at twice the payment rate, a list of payments, then one payment.
- **Customers:** each payment has its own IP, device and email. Hundreds of payments a second
  from one IP would be card testing, and the fraud rules would rightly block it.

[`run.sh`](run.sh) runs it and also reads the API's own `/metrics` before and after:
fraud-check latency, webhook lag (event to merchant), and anything left queued.
[`report.mjs`](report.mjs) writes [`results/`](results/).

The targets are k6 thresholds, and k6 fails the run when one is missed:

- every arrival served (`dropped_iterations` = 0);
- under 1% of requests failing;
- p95 under 150 ms to create a payment, 250 ms to pay, 150 ms to list, and 100 ms to get one.

### A storm of retried transactions, and the fix

The first run, at only 20 payments a second, collapsed: payments took 5.6 s at the median and
27 s at p95. MongoDB was nearly idle and Node wasn't busy. It was the shape of a retry storm,
and the transaction counters confirmed it: **ten aborted transactions for every commit**,
nearly all write conflicts.

**Why:**

- Every payment of a merchant posts to the same ledger accounts: its balance, PayGuard's fee
  revenue, and money held at the gateway. Each account's balance is a document updated in the
  payment's transaction.
- When two payments' transactions update the same document, MongoDB commits one and aborts
  the other.
- Mongoose's `connection.transaction` retries an aborted transaction at once, so the retry
  meets the next payment and aborts again. Meanwhile new payments keep arriving.
- Once enough are in flight, almost every attempt aborts and the queue never drains.

It didn't always happen: some runs at the same rate were clean. It's a metastable failure. It
tips over once something (a cold start, a slow moment) lets enough payments overlap.

**What changed** ([`db.ts`](../apps/api/src/db.ts) `runTransaction`):

1. **Transactions that post to one merchant's ledger take turns** within the API process
   (`serializeOn`). They can only conflict side by side; in turn, none is wasted.
   - It has to be the whole transaction. A MongoDB transaction reads from a snapshot taken
     at its first operation, so taking turns midway still conflicts with what the one before
     it committed. That was tried, measured, and made things worse.
   - Different merchants still run in parallel.
2. **Conflicts that remain** (between API instances) are retried after a random, growing pause
   (full jitter, 2 ms doubling to 200 ms) instead of at once.
3. **Balances are updated last** in the payment's transaction, after the payment's own
   documents, and the ledger accounts are looked up once per process instead of twice per
   payment.

**Before and after**, one merchant, 20 payments/s and 40 reads/s for 30 s, each run on a fresh
database ([`results/one-merchant-*.json`](results/)):

|                  | p50 to pay | p95 to pay | Dropped |       Paid | Aborted transactions | Fraud check p95 | Webhook lag p95 |
| ---------------- | ---------: | ---------: | ------: | ---------: | -------------------: | --------------: | --------------: |
| Before, run 1    |      6.1 s |     26.9 s |     379 | 221 of 600 |                5,998 |           50 ms |          27.2 s |
| Before, run 2    |      8.5 s |     30.7 s |     390 |        211 |                6,299 |           65 ms |          27.8 s |
| Before, run 3    |      8.7 s |     29.5 s |     414 |        187 |                5,378 |           92 ms |          27.7 s |
| **After, run 1** |  **20 ms** |  **62 ms** |   **0** |    **601** |                **0** |        **5 ms** |       **1.8 s** |
| After, run 2     |      24 ms |      53 ms |       0 |        601 |                    0 |            7 ms |           1.3 s |
| After, run 3     |      29 ms |     116 ms |       0 |        601 |                    0 |            9 ms |           2.1 s |

**The cost:** one merchant's payments now go through one at a time per API instance. Each
transaction takes a few milliseconds, so one merchant tops out around 40 payments a second per
instance on this machine (about 3.5 million a day). Different merchants don't wait for each
other. The way past that is ledger balances that payments only append to, with the
non-negative check kept for refunds alone. That's a larger change to the ledger, noted here
rather than made.

### Capacity

10 merchants, 60 s, fresh database ([`results/capacity-*.json`](results/)):

| Payments/s (+ twice that in reads) | Requests/s | p95 create | p95 pay | p95 list | p95 get | Fraud check p95 | Webhook lag p50 / p95 | Targets |
| ---------------------------------: | ---------: | ---------: | ------: | -------: | ------: | --------------: | --------------------: | ------- |
|                             **30** |        178 |      62 ms |  148 ms |    43 ms |   40 ms |           15 ms |         6.1 s / 9.6 s | **met** |
|                                 40 |        236 |     176 ms |  862 ms |   121 ms |  101 ms |           35 ms |       32.8 s / 57.3 s | missed  |

**30 payments a second sustained:** 1,800 payments a minute, each with a fraud check, a ledger
posting and two webhooks delivered (3,602 of 3,602), with 60 reads a second alongside, on 2
cores shared with everything else. At 40 the machine runs out of CPU: latency climbs and
webhooks fall behind.

To reproduce (the API has to allow the load; nothing here weakens a default):

```bash
npm run build -w apps/api
cd apps/api && AI_PROVIDER=none API_RATE_LIMIT_PER_MINUTE=1000000 SIGNUP_LIMIT_PER_IP=100000 \
  WEBHOOK_ALLOW_PRIVATE_URLS=true LOG_LEVEL=warn node dist/server.js &
cd ../.. && RATE=30 DURATION=60s loadtest/run.sh my-run    # k6 from PATH, or its Docker image
```

## Queries (`explain()`)

[`src/scripts/explain.ts`](../apps/api/src/scripts/explain.ts) seeds 200,000 payments (with their
risk decisions, reviews and events, in realistic proportions across three merchants) into its own
database. Then it shows how MongoDB runs each of the hot queries: the index, the keys and
documents read, the rows returned, and the time. `npm run explain -w apps/api -- --seed`.

Before and after this branch's changes:

| Query                                                               | Before                                                      | After                                 |
| ------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------- |
| **Risk: is this a returning customer?** (on every payment attempt)  | Scanned the `_id` index: **200,000 documents read**, 310 ms | Its partial index: **3 read**, 0 ms   |
| AI search: largest payments first                                   | 144,099 read, sorted in memory, 295 ms                      | 23 read, sorted by an index, 0 ms     |
| Reconciler: unfinished payments to re-check                         | 23,432 keys, 114 ms                                         | 1,984 keys, 12 ms                     |
| List payments by status (`?status=processing`)                      | 1,176 read for 21 returned, 3 ms                            | 21 for 21, 0 ms                       |
| List payments by status (`?status=failed`)                          | 230 read for 21                                             | 21 for 21                             |
| Metrics: open reviews, all merchants                                | Collection scan                                             | A partial index of just the open ones |
| List payments, newest first; outbox; review queue; analytics by day | Already on their indexes                                    | Unchanged                             |

**The first row was a real bug.** The risk engine's query matched `customer.email` to a string.
The index it was meant for is partial (only payments that have an email), and MongoDB can't
tell that an equality match implies the field is a string. So it ignored that index, picked
the `_id` index, and read every payment on every attempt. Writing the index's own condition
into the query (`$type: "string"`) fixes it. A test ([`indexes.test.ts`](../apps/api/tests/indexes.test.ts))
now checks the plan for this query and two others, and fails if the old query comes back.

The new indexes are on payment intents (by status; by amount for the AI search's sort; by
creation day for the reconciler) and two small partial indexes of open reviews and open
mismatches. Each one is commented in the model with what `explain()` showed.
