/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-base-to-string --
   the fake fetch below is async to match fetch's signature, and only ever gets strings */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Api } from "../src/api";
import { App } from "../src/App";
import { money, timeLeft } from "../src/format";
import type { Review, ReviewDetail, Role } from "../src/types";

afterEach(cleanup);
beforeEach(() => {
  window.location.hash = "";
});

const minutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

function review(id: string, overrides: Partial<Review> = {}): Review {
  return {
    id,
    status: "open",
    priority: 0.5,
    payment_intent: `pi_${id}`,
    decision: `rd_${id}`,
    amount: 250_000,
    currency: "INR",
    email: "kiran@mailinator.com",
    flagged_by: ["Throwaway email address"],
    claim: null,
    resolution: null,
    history: [{ type: "opened", by: null, note: null, at: minutes(-30) }],
    created_at: minutes(-30),
    ...overrides,
  };
}

function detail(r: Review, paymentStatus = "succeeded"): ReviewDetail {
  return {
    ...r,
    risk_decision: {
      id: r.decision,
      decision: "review",
      reasons: [
        {
          rule: "builtin-disposable-email",
          name: "Throwaway email address",
          action: "review",
          source: "builtin",
          values: { disposable_email: true },
        },
        { rule: "model", name: "Risk model", action: "review", source: "model", values: {} },
      ],
      features: {
        amount: r.amount,
        disposable_email: true,
        "customer.successful_payments": 0,
        hour_ist: 3,
      },
      context: { ip: "49.36.12.7", device_id: "dev_abc", user_agent: null },
      degraded: false,
      model: {
        version: "gbdt-20261130-ab12cd",
        score: 0.87,
        action: "review",
        top: [
          { feature: "new_device_for_email", logOdds: 2.1 },
          { feature: "log_amount", logOdds: 1.4 },
        ],
      },
      created_at: r.created_at,
    },
    payment: {
      id: r.payment_intent,
      status: paymentStatus,
      amount: r.amount,
      currency: "INR",
      description: null,
      customer: { email: r.email, phone: null },
      created_at: r.created_at,
    },
    customer: {
      payments: [
        {
          id: "pi_old",
          amount: 40_000,
          currency: "INR",
          status: "succeeded",
          risk: "allow",
          created_at: minutes(-5000),
        },
      ],
      past_reviews: [],
    },
  };
}

/**
 * A stand-in for the API: sign-in, refresh, and the review endpoints, with one other
 * analyst ("Ravi") who may hold cases. Records every request.
 */
function fakeServer(
  options: { role?: Role; signedIn?: boolean; heldByRavi?: string[]; aiOff?: boolean } = {},
) {
  const reviews = new Map<string, Review>([
    ["rv_1", review("rv_1", { priority: 0.87 })],
    ["rv_2", review("rv_2", { priority: 0.5, amount: 90_000, email: "asha@example.com" })],
  ]);
  for (const id of options.heldByRavi ?? []) {
    const r = reviews.get(id);
    if (r) r.claim = { user: "u_ravi", name: "Ravi", expires_at: minutes(8), mine: false };
  }
  const calls: {
    method: string;
    path: string;
    search: string;
    body: unknown;
    auth: string | null;
  }[] = [];
  let token = options.signedIn ? "token-1" : null;
  let refreshCookie = Boolean(options.signedIn);
  let tokenValid = true;
  const json = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  const error = (status: number, code: string, message: string) =>
    json(status, { error: { code, message } });
  const me = {
    user: { id: "u_me", email: "ana@shop.in", name: "Ana" },
    merchant: { id: "m1", name: "Chai Point" },
    role: options.role ?? "analyst",
  };

  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://dashboard");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const auth = new Headers(init?.headers).get("Authorization");
    calls.push({ method, path: url.pathname, search: url.search, body, auth });
    if (url.pathname === "/v1/auth/login") {
      if (body.password !== "right password")
        return error(401, "invalid_credentials", "Invalid email or password");
      token = "token-1";
      refreshCookie = true;
      return json(200, { accessToken: token, ...me });
    }
    if (url.pathname === "/v1/auth/refresh") {
      if (!refreshCookie) return error(401, "invalid_session", "No session");
      token = `token-${Math.random()}`;
      tokenValid = true;
      return json(200, { accessToken: token });
    }
    if (url.pathname === "/v1/auth/logout") {
      refreshCookie = false;
      return json(204);
    }
    if (!token || auth !== `Bearer ${token}` || !tokenValid)
      return error(401, "unauthorized", "Expired");
    if (url.pathname === "/v1/me") return json(200, me);

    if (url.pathname === "/v1/payment_intents/search") {
      if (options.aiOff)
        return error(503, "ai_unavailable", "The AI analyst is turned off (AI_PROVIDER=none)");
      return json(200, {
        object: "list",
        filters: { statuses: ["failed"], min_amount_rupees: 5000, unsupported: "city" },
        data: [
          {
            id: "pi_f1",
            status: "failed",
            amount: 900_000,
            currency: "INR",
            customer: { email: "a@gmail.com" },
            risk: { decision: "review" },
            created_at: minutes(-60),
          },
        ],
      });
    }
    if (url.pathname.endsWith("/analysis")) {
      if (options.aiOff)
        return error(503, "ai_unavailable", "The AI analyst is turned off (AI_PROVIDER=none)");
      return json(200, {
        object: "risk_analysis",
        headline: "A throwaway email on a first payment",
        points: [{ text: "The email is on a throwaway domain", facts: ["F3"] }],
        points_removed: 1,
        recommendation: "reject",
        confidence: "medium",
        facts: [
          { id: "F1", text: "The payment is ₹2,500 (INR), status succeeded" },
          { id: "F2", text: "Customer email: k***@mailinator.com" },
          { id: "F3", text: "The email is on a throwaway domain" },
        ],
        model: "fake-model",
        usage: { input_tokens: 900, output_tokens: 120, cost_usd: 0.0022 },
        generated_at: new Date().toISOString(),
      });
    }
    if (url.pathname.endsWith("/similar")) {
      return json(200, {
        object: "list",
        data: [
          {
            decision: "rd_a",
            payment_intent: "pi_a",
            label: "fraud",
            label_source: "review",
            amount: 240_000,
            engine_decision: "review",
            distance: 0.4,
            created_at: minutes(-900),
          },
          {
            decision: "rd_b",
            payment_intent: "pi_b",
            label: "legit",
            label_source: "merchant",
            amount: 30_000,
            engine_decision: "allow",
            distance: 1.2,
            created_at: minutes(-2000),
          },
        ],
      });
    }
    if (url.pathname === "/v1/analytics/daily") return json(200, daily());
    if (url.pathname === "/v1/analytics/breakdown") {
      return json(200, {
        methods: [{ method: "upi", succeeded: 9, failed: 1, volume: 900_000, success_rate: 0.9 }],
        failure_reasons: [{ reason: "insufficient_funds", count: 1 }],
        risk_rules: [
          {
            rule: "builtin-disposable-email",
            name: "Throwaway email address",
            review: 2,
            block: 0,
            confirmed_fraud: 1,
          },
        ],
      });
    }
    const list = [...reviews.values()];
    if (url.pathname === "/v1/risk/reviews") {
      const status = url.searchParams.get("status");
      return json(200, {
        object: "list",
        open: list.filter((r) => r.status === "open").length,
        data: list.filter((r) => r.status === status).sort((a, b) => b.priority - a.priority),
      });
    }
    if (url.pathname === "/v1/risk/reviews/next") {
      const mine = list.find((r) => r.status === "open" && r.claim?.mine);
      const free =
        mine ??
        list
          .filter((r) => r.status === "open" && !r.claim)
          .sort((a, b) => b.priority - a.priority)[0];
      if (!free) return json(204);
      free.claim = { user: "u_me", name: "Ana", expires_at: minutes(10), mine: true };
      return json(200, free);
    }
    const m = /^\/v1\/risk\/reviews\/([a-z0-9_]+)(?:\/(claim|release|resolve))?$/.exec(
      url.pathname,
    );
    const r = m?.[1] ? reviews.get(m[1]) : undefined;
    if (!m || !r) return error(404, "not_found", "Review not found");
    if (!m[2]) return json(200, detail(r, r.id === "rv_2" ? "requires_payment" : "succeeded"));
    if (r.claim && !r.claim.mine) {
      return error(409, "claimed_by_someone_else", `${r.claim.name} is working on this case`);
    }
    if (m[2] === "claim") {
      r.claim = { user: "u_me", name: "Ana", expires_at: minutes(10), mine: true };
      return json(200, r);
    }
    if (m[2] === "release") {
      r.claim = null;
      return json(200, r);
    }
    if (body.refund && me.role === "analyst")
      return error(403, "forbidden", "Refunding needs payments:write");
    r.status = "resolved";
    r.claim = null;
    r.resolution = {
      outcome: body.outcome,
      note: body.note ?? null,
      by: "Ana",
      at: new Date().toISOString(),
      action: body.outcome === "rejected" ? (body.refund ? "refunded" : "none") : "none",
      refund: body.refund ? "re_1" : null,
      error: null,
    };
    return json(200, r);
  }) as typeof fetch;

  return {
    fetcher,
    calls,
    reviews,
    expireToken: () => {
      tokenValid = false;
    },
  };
}

describe("signing in", () => {
  it("refuses a wrong password, then shows the queue, highest priority first", async () => {
    const server = fakeServer();
    const user = userEvent.setup();
    render(<App fetcher={server.fetcher} />);
    await user.type(await screen.findByLabelText("Email"), "ana@shop.in");
    await user.type(screen.getByLabelText("Password"), "wrong");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Wrong email or password");
    await user.clear(screen.getByLabelText("Password"));
    await user.type(screen.getByLabelText("Password"), "right password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("heading", { name: "Review queue" });
    const rows = await screen.findAllByTestId("case-row");
    expect(rows.map((r) => within(r).getByRole("link").textContent)).toEqual([
      money(250_000),
      money(90_000),
    ]);
    expect(screen.getByText("2 open")).toBeTruthy();
  });

  it("resumes the session after a reload, from the refresh cookie", async () => {
    const server = fakeServer({ signedIn: true });
    render(<App fetcher={server.fetcher} />);
    expect(await screen.findByRole("heading", { name: "Review queue" })).toBeTruthy();
    expect(screen.getByText("Ana · Chai Point")).toBeTruthy();
  });

  it("refreshes an expired access token once, invisibly, and retries", async () => {
    const server = fakeServer({ signedIn: true });
    const api = new Api(() => undefined, server.fetcher);
    await api.resume();
    server.expireToken();
    const list = await api.reviews("test");
    expect(list.open).toBe(2);
    const refreshes = server.calls.filter((c) => c.path === "/v1/auth/refresh");
    expect(refreshes).toHaveLength(2); // the resume, and the one after expiry
  });

  it("shares one refresh between requests that fail at the same time", async () => {
    const server = fakeServer({ signedIn: true });
    const api = new Api(() => undefined, server.fetcher);
    await api.resume();
    server.expireToken();
    await Promise.all([
      api.reviews("test"),
      api.reviews("test", "resolved"),
      api.review("test", "rv_1"),
    ]);
    // A second refresh with the rotated-away token would revoke the whole session
    expect(server.calls.filter((c) => c.path === "/v1/auth/refresh")).toHaveLength(2);
  });
});

describe("working a case", () => {
  it("starts the next case and shows why it was flagged, the model's reasons and the customer", async () => {
    const server = fakeServer({ signedIn: true });
    const user = userEvent.setup();
    render(<App fetcher={server.fetcher} />);
    await user.click(await screen.findByRole("button", { name: "Start next case" }));

    expect(await screen.findByRole("heading", { name: "Your case" })).toBeTruthy();
    expect(screen.getByTestId("lease").textContent).toMatch(/^(9:5\d|10:00) left$/);
    const why = screen.getByRole("region", { name: "Why it was flagged" });
    expect(within(why).getByText("Throwaway email address")).toBeTruthy();
    expect(within(why).getByText("87%")).toBeTruthy();
    expect(within(why).getByText("New device for this email")).toBeTruthy();
    expect(within(why).getByText("+2.10")).toBeTruthy();
    const customer = screen.getByRole("region", { name: "Customer" });
    expect(within(customer).getByText(money(40_000), { exact: false })).toBeTruthy();
    expect(within(customer).getByText(/IP 49\.36\.12\.7/)).toBeTruthy();
  });

  it("approves with a note, then moves on to the next case", async () => {
    const server = fakeServer({ signedIn: true });
    const user = userEvent.setup();
    render(<App fetcher={server.fetcher} />);
    await user.click(await screen.findByRole("button", { name: "Start next case" }));
    await user.type(await screen.findByLabelText(/Note/), "Called the customer");
    await user.click(screen.getByRole("button", { name: "Approve: legitimate" }));

    expect(await screen.findByRole("heading", { name: "Approved by Ana" })).toBeTruthy();
    const resolve = server.calls.find((c) => c.path.endsWith("/resolve"));
    expect(resolve?.body).toEqual({ outcome: "approved", note: "Called the customer" });

    await user.click(screen.getByRole("button", { name: "Next case" }));
    await waitFor(() => {
      expect(window.location.hash).toBe("#/reviews/rv_2");
    });
    // An unpaid payment: rejecting cancels it
    expect(await screen.findByText(/Not paid yet/)).toBeTruthy();
  });

  it("offers the refund only to people allowed to move money", async () => {
    const analyst = fakeServer({ signedIn: true, role: "analyst" });
    const user = userEvent.setup();
    const { unmount } = render(<App fetcher={analyst.fetcher} />);
    await user.click(await screen.findByRole("button", { name: "Start next case" }));
    await screen.findByRole("heading", { name: "Your case" });
    expect(screen.queryByLabelText(/refund the payment too/)).toBeNull();
    expect(screen.getByText(/refunding needs an owner/)).toBeTruthy();
    unmount();
    window.location.hash = "";

    const owner = fakeServer({ signedIn: true, role: "owner" });
    render(<App fetcher={owner.fetcher} />);
    await user.click(await screen.findByRole("button", { name: "Start next case" }));
    await user.click(await screen.findByLabelText(/refund the payment too/));
    await user.click(screen.getByRole("button", { name: "Reject: fraud" }));
    expect(await screen.findByRole("heading", { name: "Rejected by Ana" })).toBeTruthy();
    expect(screen.getByText("The payment was refunded.")).toBeTruthy();
    expect(owner.calls.find((c) => c.path.endsWith("/resolve"))?.body).toEqual({
      outcome: "rejected",
      refund: true,
    });
  });

  it("shows who holds a case, and says so when claiming it fails", async () => {
    const server = fakeServer({ signedIn: true, heldByRavi: ["rv_1"] });
    const user = userEvent.setup();
    window.location.hash = "#/reviews/rv_1";
    render(<App fetcher={server.fetcher} />);
    expect(await screen.findByText(/Ravi is working on this case/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve: legitimate" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Claim this case" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Ravi is working on this case",
    );

    // In the queue, Ravi's name is on it; "next" skips it
    await user.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", {
        name: "Review queue",
      }),
    );
    const rows = await screen.findAllByTestId("case-row");
    expect(within(rows[0] as HTMLElement).getByText("Ravi")).toBeTruthy();
  });

  it("hands a case back to the queue", async () => {
    const server = fakeServer({ signedIn: true });
    const user = userEvent.setup();
    render(<App fetcher={server.fetcher} />);
    await user.click(await screen.findByRole("button", { name: "Start next case" }));
    await user.click(await screen.findByRole("button", { name: "Hand back" }));
    await waitFor(() => {
      expect(window.location.hash).toBe("#/");
    });
    expect(server.reviews.get("rv_1")?.claim).toBeNull();
  });
});

describe("the AI analyst", () => {
  it("shows similar past cases at once, and a grounded summary on request", async () => {
    const server = fakeServer({ signedIn: true });
    const user = userEvent.setup();
    render(<App fetcher={server.fetcher} />);
    await user.click(await screen.findByRole("button", { name: "Start next case" }));

    const similar = await screen.findByRole("region", { name: "Similar past cases" });
    expect(
      within(similar).getByText("1 of the 2 most similar turned out to be fraud."),
    ).toBeTruthy();
    // Generating costs a model call: only when asked
    expect(server.calls.some((c) => c.path.endsWith("/analysis"))).toBe(false);

    const panel = screen.getByRole("region", { name: "AI summary" });
    await user.click(within(panel).getByRole("button", { name: "Summarise this case" }));
    expect(await within(panel).findByText("A throwaway email on a first payment")).toBeTruthy();
    const chip = within(panel).getByText("F3", { selector: "abbr" });
    expect(chip.getAttribute("title")).toBe("The email is on a throwaway domain");
    expect(within(panel).getByText("Leans fraud")).toBeTruthy();
    expect(within(panel).getByText(/1 point removed: not backed by the facts/)).toBeTruthy();
    expect(within(panel).getByText(/the decision is yours/)).toBeTruthy();
  });

  it("says plainly when the AI is off, and the rest of the case still works", async () => {
    const server = fakeServer({ signedIn: true, aiOff: true });
    const user = userEvent.setup();
    render(<App fetcher={server.fetcher} />);
    await user.click(await screen.findByRole("button", { name: "Start next case" }));
    const panel = await screen.findByRole("region", { name: "AI summary" });
    await user.click(within(panel).getByRole("button", { name: "Summarise this case" }));
    expect((await within(panel).findByRole("alert")).textContent).toContain("AI_PROVIDER=none");
    expect(screen.getByRole("button", { name: "Approve: legitimate" })).toBeTruthy();
  });

  it("searches in plain English and shows how the question was understood", async () => {
    const server = fakeServer({ signedIn: true });
    const user = userEvent.setup();
    render(<App fetcher={server.fetcher} />);
    await user.click(await screen.findByRole("link", { name: "Search payments" }));
    await user.type(
      await screen.findByLabelText("Question"),
      "failed payments over 5000 rupees in Pune",
    );
    await user.click(screen.getByRole("button", { name: "Search" }));
    const understood = await screen.findByLabelText("Understood as");
    expect(within(understood).getByText("Status: failed")).toBeTruthy();
    expect(within(understood).getByText("At least ₹: 5000")).toBeTruthy();
    expect(within(understood).getByText("Couldn't filter on: city")).toBeTruthy();
    expect(screen.getAllByTestId("payment-row")).toHaveLength(1);
    expect(server.calls.find((c) => c.path === "/v1/payment_intents/search")?.body).toEqual({
      query: "failed payments over 5000 rupees in Pune",
    });
  });
});

/** Three days of numbers; the middle one had no risk decisions (a gap, not a zero) */
function daily() {
  const day = (date: string, volume: number, succeeded: number, failed: number, risk: number[]) => {
    const [decisions = 0, block = 0, review = 0, fraud = 0] = risk;
    const rate = (n: number) => (decisions ? n / decisions : null);
    return {
      date,
      payments: {
        created: succeeded + failed,
        succeeded,
        failed,
        canceled: 0,
        open: 0,
        volume,
        fees: 0,
      },
      refunds: { count: 0, amount: 0 },
      risk: { decisions, allow: decisions - block - review, review, block, fraud, legit: 0 },
      success_rate: succeeded + failed ? succeeded / (succeeded + failed) : null,
      conversion_rate: null,
      block_rate: rate(block),
      review_rate: rate(review),
      fraud_rate: rate(fraud),
      refund_rate: null,
    };
  };
  const days = [
    day("2026-11-29", 300_000, 3, 1, [4, 1, 1, 0]),
    day("2026-11-30", 0, 0, 0, []),
    day("2026-12-01", 600_000, 6, 0, [6, 0, 1, 1]),
  ];
  return {
    from: "2026-11-29",
    to: "2026-12-01",
    timezone: "Asia/Kolkata",
    source: "rollup",
    computed_at: minutes(-1),
    days,
    totals: {
      ...day("2026-12-01", 900_000, 9, 1, [10, 1, 2, 1]),
      date: undefined,
    },
  };
}

const tile = (label: string) =>
  screen.getByText(label, { selector: ".tile-label" }).parentElement?.textContent ?? "";

describe("analytics", () => {
  it("shows the totals and a chart for each measure, with a table behind each", async () => {
    const server = fakeServer({ signedIn: true });
    const user = userEvent.setup();
    render(<App fetcher={server.fetcher} />);
    await user.click(await screen.findByRole("link", { name: "Analytics" }));
    await screen.findByText("Success rate", { selector: ".tile-label" });
    expect(tile("Volume")).toContain("₹9,000.00");
    expect(tile("Success rate")).toContain("90%"); // 9 of 10 finished
    expect(tile("Blocked")).toContain("1 of 10 checks");
    expect(screen.getByText(/Updated 1m ago/)).toBeTruthy();

    expect(screen.getByRole("img", { name: "Volume of successful payments per day" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Success rate per day" })).toBeTruthy();
    const risk = screen.getByRole("img", { name: "Risk decisions per day" });
    // Three series: a legend, and each line labelled at its end
    for (const name of ["Blocked", "Sent to review", "Confirmed fraud"]) {
      expect(within(risk).getByText(name)).toBeTruthy();
    }
    expect(screen.getAllByText("Show as table")).toHaveLength(3);
    // Each day has a hover target that says its numbers
    expect(risk.querySelectorAll("title")[0]?.textContent).toMatch(/Blocked 25%/);

    expect(screen.getByText("Throwaway email address")).toBeTruthy();
    expect(screen.getByText(/insufficient funds/)).toBeTruthy();
  });

  it("switches range and asks the API for that many days", async () => {
    const server = fakeServer({ signedIn: true });
    const user = userEvent.setup();
    render(<App fetcher={server.fetcher} />);
    await user.click(await screen.findByRole("link", { name: "Analytics" }));
    await screen.findByText("Volume", { selector: ".tile-label" });
    expect(server.calls.find((c) => c.path === "/v1/analytics/daily")?.search).toBe(
      "?mode=test&days=30",
    );
    await user.click(screen.getByRole("button", { name: "7 days" }));
    await waitFor(() => {
      expect(server.calls.filter((c) => c.path === "/v1/analytics/daily").at(-1)?.search).toBe(
        "?mode=test&days=7",
      );
    });
    expect(screen.getByRole("button", { name: "7 days" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });
});

describe("timeLeft", () => {
  it("counts down a claim and says when it ran out", () => {
    const now = Date.parse("2026-12-01T10:00:00Z");
    expect(timeLeft("2026-12-01T10:09:05Z", now)).toBe("9:05 left");
    expect(timeLeft("2026-12-01T10:00:00Z", now)).toBe("expired");
  });
});
