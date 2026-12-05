import mongoose, { type Connection } from "mongoose";

/** Opens a dedicated connection (not mongoose's global one), so tests can open their own. */
export async function connectMongo(url: string): Promise<Connection> {
  const connection = mongoose.createConnection(url, {
    serverSelectionTimeoutMS: 5000,
    // Fail fast instead of queueing operations while disconnected
    bufferCommands: false,
  });
  return connection.asPromise();
}

export type TransactionOptions = {
  /**
   * Run one at a time with other transactions on the same key (in this process). For
   * transactions that all update the same documents, like every payment of one merchant
   * posting to its ledger balances. Side by side they can only conflict: MongoDB commits one
   * and aborts the rest, and under load that tipped over at random into a storm of retries
   * (a payment p95 of 15 s at 20 payments/s; loadtest/RESULTS.md). In turn, none is wasted.
   *
   * The whole transaction waits, not just its last writes: a transaction reads from a
   * snapshot taken at its first operation, so one that waited midway would still conflict
   * with what the one before it committed. Different keys run in parallel; across several API
   * instances conflicts remain possible, and the backoff below takes care of those.
   */
  serializeOn?: string;
  /** Give up retrying after this long (the request has long been waiting) */
  timeoutMs?: number;
  /** Backoff after the nth conflict: a random wait up to min(capMs, baseMs * 2^n) */
  baseMs?: number;
  capMs?: number;
};

const hasLabel = (err: unknown, label: string) =>
  typeof (err as { hasErrorLabel?: unknown } | null)?.hasErrorLabel === "function" &&
  (err as { hasErrorLabel: (l: string) => boolean }).hasErrorLabel(label);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn` in a transaction, retrying when MongoDB aborts it for a write conflict, with a
 * random, growing pause between attempts ("full jitter").
 *
 * Mongoose's connection.transaction (the driver's withTransaction) retries a conflicted
 * transaction at once. Payments of one merchant all update the same ledger balances, so under
 * load the immediate retries collided again, more requests arrived meanwhile, and the
 * conflicts fed themselves: a load test at 20 payments/s sometimes ran clean and sometimes
 * settled into ten aborts per commit and 15-second payments (loadtest/RESULTS.md). Random
 * pauses spread the retries out, so they stop meeting.
 */
export async function runTransaction<T>(
  mongo: Connection,
  fn: (session: mongoose.mongo.ClientSession) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const { timeoutMs = 30_000, baseMs = 2, capMs = 200, serializeOn } = options;
  const release = serializeOn ? await acquire(serializeOn) : () => undefined;
  // From when it's this transaction's turn: time queued behind the same key doesn't count
  const deadline = Date.now() + timeoutMs;
  let session: mongoose.mongo.ClientSession | undefined;
  try {
    session = await mongo.startSession();
    for (let attempt = 0; ; attempt++) {
      session.startTransaction();
      try {
        const result = await fn(session);
        // A commit whose outcome is unknown (a network blip) can be retried as is
        for (;;) {
          try {
            await session.commitTransaction();
            break;
          } catch (err) {
            if (hasLabel(err, "UnknownTransactionCommitResult") && Date.now() < deadline) continue;
            throw err;
          }
        }
        return result;
      } catch (err) {
        if (session.inTransaction()) await session.abortTransaction().catch(() => undefined);
        if (!hasLabel(err, "TransientTransactionError") || Date.now() >= deadline) throw err;
        await sleep(Math.random() * Math.min(capMs, baseMs * 2 ** attempt));
      }
    }
  } finally {
    await session?.endSession();
    release();
  }
}

const tails = new Map<string, Promise<void>>();

/** Waits for the key, then returns the function that hands it to the next waiter */
function acquire(key: string): Promise<() => void> {
  const previous = tails.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  tails.set(key, tail);
  // The last holder out removes the key, so idle merchants don't accumulate
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return previous.then(() => release);
}

/** The key for transactions that update a merchant's ledger balances */
export const ledgerKey = (merchantId: { toString(): string }, mode: string) =>
  `ledger:${merchantId.toString()}:${mode}`;
