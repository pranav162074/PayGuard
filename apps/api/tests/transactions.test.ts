import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runTransaction } from "../src/db.js";
import { startTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(async () => {
  await t.close();
});

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const docs = () => t.mongo.db?.collection<{ _id: string; n: number }>("tx_test");

async function serverAborts(): Promise<number> {
  const status = (await t.mongo.db?.admin().command({ serverStatus: 1 })) as {
    transactions: { totalAborted: number };
  };
  return status.transactions.totalAborted;
}

describe("runTransaction", () => {
  it("runs transactions on one key in turn: all commit, none conflicts", async () => {
    await docs()?.insertOne({ _id: "balance", n: 0 });
    const before = await serverAborts();
    let inside = 0;
    let most = 0;
    const pay = () =>
      runTransaction(
        t.mongo,
        async (session) => {
          inside += 1;
          most = Math.max(most, inside);
          await docs()?.updateOne({ _id: "balance" }, { $inc: { n: 1 } }, { session });
          await tick(2);
          inside -= 1;
        },
        { serializeOn: "ledger:m1:test" },
      );
    await Promise.all(Array.from({ length: 20 }, pay));
    expect(most).toBe(1);
    expect((await docs()?.findOne({ _id: "balance" }))?.n).toBe(20);
    expect(await serverAborts()).toBe(before);
  });

  it("without a key, retries the conflicts with backoff until all commit", async () => {
    await docs()?.insertOne({ _id: "contended", n: 0 });
    const before = await serverAborts();
    const pay = () =>
      runTransaction(t.mongo, async (session) => {
        await docs()?.updateOne({ _id: "contended" }, { $inc: { n: 1 } }, { session });
        await tick(2);
      });
    await Promise.all(Array.from({ length: 20 }, pay));
    expect((await docs()?.findOne({ _id: "contended" }))?.n).toBe(20);
    // They did conflict, and were retried
    expect(await serverAborts()).toBeGreaterThan(before);
  });

  it("lets the next one in when a transaction fails", async () => {
    const failing = runTransaction(
      t.mongo,
      () => Promise.reject(new Error("insufficient balance")),
      { serializeOn: "ledger:m2:test" },
    );
    await expect(failing).rejects.toThrow("insufficient balance");
    const next = await runTransaction(t.mongo, () => Promise.resolve("ran"), {
      serializeOn: "ledger:m2:test",
    });
    expect(next).toBe("ran");
  });

  it("doesn't make different keys wait for each other", async () => {
    let inside = 0;
    let most = 0;
    const work = (key: string) =>
      runTransaction(
        t.mongo,
        async () => {
          inside += 1;
          most = Math.max(most, inside);
          await tick(20);
          inside -= 1;
        },
        { serializeOn: key },
      );
    await Promise.all([work("a"), work("b"), work("c")]);
    expect(most).toBe(3);
  });
});
