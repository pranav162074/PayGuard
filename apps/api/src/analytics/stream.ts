/**
 * Keeps the daily totals current with a MongoDB change stream. Every insert or relevant
 * update to a payment, refund or risk decision marks its (merchant, mode, day) dirty; every
 * ANALYTICS_FLUSH_MS the dirty days are recomputed from the source collections (rollup.ts),
 * then the stream's resume token is saved.
 *
 * Why recompute instead of incrementing counters: a change stream delivers each change at
 * least once (after a crash it resumes from the last saved token, so changes since are seen
 * again), and an increment applied twice is wrong forever. A recompute applied twice is the
 * same recompute. It also needs no "old value" (was this payment failed before it
 * succeeded?), which change streams don't give.
 *
 * If the stream can't resume (it was stopped longer than the oplog keeps history), the
 * recent days are rebuilt from scratch and the stream starts again from now.
 */
import type { ChangeStream, ChangeStreamDocument, Document, ResumeToken } from "mongodb";
import type { Connection } from "mongoose";
import { analyticsFlush } from "../observability/metrics.js";

import type { Logger } from "../logger.js";
import type { KeyMode, Models } from "../models/index.js";
import { dayOf } from "./days.js";
import { keyOf, rebuild, recompute } from "./rollup.js";

const STATE_ID = "daily_totals";

/** The collections whose changes move the numbers, and the fields that matter in each */
const WATCHED: Record<string, readonly string[]> = {
  payment_intents: ["status", "amount", "fee"],
  refunds: ["status", "amount"],
  risk_decisions: ["decision", "label"],
};

// The server's answer when the token is older than the oplog, or isn't a token at all
const CANT_RESUME = new Set([
  280, // ChangeStreamFatalError
  286, // ChangeStreamHistoryLost
  260, // InvalidResumeToken
  9, // FailedToParse
]);

export type DailyTotalsOptions = {
  mongo: Connection;
  models: Models;
  logger: Logger;
  timezone: string;
  flushMs: number;
  rebuildDays: number;
};

export type DailyTotalsStream = {
  /** Resolves once the stream is open (and the first rebuild, if one was needed, is done) */
  ready: Promise<void>;
  /** Resolves when nothing is waiting to be recomputed */
  settled: () => Promise<void>;
  stop: () => Promise<void>;
};

/** Does this change touch the numbers? (The reconciler updates payments all the time, mostly
 * gateway.checkedAt, which doesn't) */
export function relevant(change: ChangeStreamDocument): boolean {
  if (change.operationType === "insert" || change.operationType === "replace") return true;
  if (change.operationType !== "update") return false;
  const fields = WATCHED[change.ns.coll] ?? [];
  const touched = [
    ...Object.keys(change.updateDescription.updatedFields ?? {}),
    ...(change.updateDescription.removedFields ?? []),
  ];
  return touched.some((path) => fields.some((f) => path === f || path.startsWith(`${f}.`)));
}

function dayKeyOf(doc: Document | undefined, timezone: string): string | null {
  const merchantId = doc?.merchantId as { toString(): string } | undefined;
  const mode = doc?.mode as KeyMode | undefined;
  const createdAt = doc?.createdAt as Date | undefined;
  if (!merchantId || !mode || !(createdAt instanceof Date)) return null;
  return keyOf({ merchantId: merchantId.toString(), mode, day: dayOf(createdAt, timezone) });
}

function cantResume(err: unknown): boolean {
  const code = (err as { code?: unknown } | undefined)?.code;
  return typeof code === "number" && CANT_RESUME.has(code);
}

export function startDailyTotals(options: DailyTotalsOptions): DailyTotalsStream {
  const { mongo, models, logger, timezone, flushMs, rebuildDays } = options;
  const dirty = new Set<string>();
  // The driver types resume tokens as unknown; null means "none yet"
  let token: ResumeToken = null;
  let stream: ChangeStream | null = null;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let flushing: Promise<void> | null = null;
  let waiters: (() => void)[] = [];

  const saveToken = async (rebuilt = false) => {
    await models.AnalyticsState.updateOne(
      { _id: STATE_ID },
      {
        $set: {
          resumeToken: token,
          updatedAt: new Date(),
          ...(rebuilt ? { rebuiltAt: new Date() } : {}),
        },
      },
      { upsert: true },
    );
  };

  const wake = () => {
    if (dirty.size === 0 && !flushing && !timer) {
      const w = waiters;
      waiters = [];
      w.forEach((resolve) => {
        resolve();
      });
    }
  };

  const flush = async () => {
    timer = null;
    if (dirty.size === 0) return;
    const keys = [...dirty];
    const upTo = token; // every change before this token is in `keys`
    dirty.clear();
    try {
      const n = await recompute(models, keys, timezone);
      analyticsFlush.setToCurrentTime();
      token = upTo;
      await saveToken();
      logger.debug({ days: n }, "Daily totals recomputed");
    } catch (err) {
      // Try those days again with the next batch; the saved token hasn't moved past them
      keys.forEach((k) => dirty.add(k));
      logger.error({ err }, "Recomputing daily totals failed");
    }
  };

  const schedule = (delay = flushMs) => {
    if (timer || stopped) return;
    timer = setTimeout(() => {
      flushing = flush().finally(() => {
        flushing = null;
        if (dirty.size > 0) schedule(Math.max(flushMs, 1000));
        wake();
      });
    }, delay);
    timer.unref();
  };

  type Opened = { stream: ChangeStream; first: ChangeStreamDocument | null };

  /** The stream, resumed from the saved token when there is one that still works */
  const open = async (): Promise<Opened> => {
    const state = await models.AnalyticsState.findById(STATE_ID).lean();
    const db = mongo.db;
    if (!db) throw new Error("MongoDB isn't connected");
    const pipeline = [
      {
        $match: {
          "ns.coll": { $in: Object.keys(WATCHED) },
          operationType: { $in: ["insert", "update", "replace"] },
        },
      },
    ];
    const watch = (opts: Record<string, unknown>) =>
      db.watch(pipeline, { fullDocument: "updateLookup", ...opts });

    if (state?.resumeToken) {
      token = state.resumeToken as ResumeToken;
      const resumed = watch({ resumeAfter: token });
      try {
        // The first round trip is where the server refuses a token it can't resume from.
        // tryNext doesn't wait for a change; one that's already there is handled first
        const first = await resumed.tryNext();
        return { stream: resumed, first };
      } catch (err) {
        await resumed.close().catch(() => undefined);
        if (!cantResume(err)) throw err;
        logger.warn({ err }, "Daily totals can't resume their change stream; rebuilding");
      }
    }
    // Start from now, then rebuild: a change made during the rebuild is seen by both, and a
    // recompute twice is harmless. The other order could miss one
    const hello = await db.admin().command({ hello: 1 });
    const fresh = watch({ startAtOperationTime: hello.operationTime });
    const written = await rebuild(models, timezone, rebuildDays);
    token = null;
    await saveToken(true);
    logger.info({ days: written, rebuildDays }, "Daily totals rebuilt");
    return { stream: fresh, first: null };
  };

  const handle = (change: ChangeStreamDocument) => {
    token = change._id;
    if (!relevant(change)) return;
    const doc = "fullDocument" in change ? change.fullDocument : undefined;
    const key = dayKeyOf(doc ?? undefined, timezone);
    if (!key) return;
    dirty.add(key);
    schedule();
  };

  // Read through a function: `stop()` changes it while the loop is waiting
  const isStopped = () => stopped;

  const loop = async (opened: Opened) => {
    stream = opened.stream;
    if (opened.first) handle(opened.first);
    while (!isStopped()) {
      try {
        for await (const change of stream) handle(change);
        if (isStopped()) break;
        throw new Error("Change stream ended");
      } catch (err) {
        if (isStopped()) break;
        logger.error({ err }, "Daily totals change stream failed; reopening");
        await stream.close().catch(() => undefined);
        await new Promise((r) => setTimeout(r, 2000));
        if (isStopped()) break;
        // Flush what's waiting first, so the saved token is as far on as it can be
        await flush();
        if (cantResume(err)) {
          token = null;
          await saveToken().catch(() => undefined);
        }
        try {
          const reopened = await open();
          stream = reopened.stream;
          if (reopened.first) handle(reopened.first);
        } catch (openErr) {
          logger.error({ err: openErr }, "Reopening the daily totals change stream failed");
        }
      }
    }
  };

  let running: Promise<void> = Promise.resolve();
  const ready = open().then((first) => {
    running = loop(first);
  });
  ready.catch((err: unknown) => {
    logger.error({ err }, "Daily totals change stream didn't start");
  });

  return {
    ready,
    settled: async () => {
      await ready;
      if (dirty.size === 0 && !flushing && !timer) return;
      await new Promise<void>((resolve) => waiters.push(resolve));
    },
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await ready.catch(() => undefined);
      await stream?.close().catch(() => undefined);
      await running.catch(() => undefined);
      await flushing;
      // What arrived before the stop is recomputed now rather than left for the next start
      await flush();
      wake();
    },
  };
}
