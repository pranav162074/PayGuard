// k6 load test: customers paying (create a payment intent, then pay it: a fraud check and a
// ledger posting each time), merchants reading their payments, and every event delivered to
// the merchant's webhook endpoint. Run with loadtest/run.sh, which also reads the server's
// own metrics (fraud-check latency, webhook lag) around the run.
//
// Thresholds are the targets: k6 exits non-zero when one is missed.
import { check, fail } from "k6";
import http from "k6/http";
import { Counter } from "k6/metrics";

const BASE = __ENV.BASE_URL || "http://localhost:4000";
const RATE = Number(__ENV.RATE || 30); // payments per second: what a 2-core machine sustains (RESULTS.md)
const READ_RATE = Number(__ENV.READ_RATE || RATE * 2);
const DURATION = __ENV.DURATION || "2m";
const WEBHOOK_URL = __ENV.WEBHOOK_URL || "";
// Payments spread over this many merchants, as on a real platform. One merchant's payments
// post to the same ledger balances and take turns (loadtest/RESULTS.md), so a single
// merchant measures that, not the platform
const MERCHANTS = Number(__ENV.MERCHANTS || 10);

const paid = new Counter("payments_succeeded");
const blocked = new Counter("payments_blocked");

export const options = {
  discardResponseBodies: false,
  scenarios: {
    checkout: {
      executor: "constant-arrival-rate",
      exec: "checkout",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: Math.max(20, RATE),
      maxVUs: RATE * 4,
    },
    reads: {
      executor: "constant-arrival-rate",
      exec: "reads",
      rate: READ_RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: Math.max(20, READ_RATE / 2),
      maxVUs: READ_RATE * 2,
    },
  },
  thresholds: {
    // Every arrival served: k6 couldn't keep the rate if the server fell behind
    dropped_iterations: ["count==0"],
    http_req_failed: ["rate<0.01"],
    "http_req_duration{name:create}": ["p(95)<150"],
    "http_req_duration{name:pay}": ["p(95)<250"],
    "http_req_duration{name:list}": ["p(95)<150"],
    "http_req_duration{name:get}": ["p(95)<100"],
  },
};

function json(res) {
  try {
    return res.json();
  } catch {
    return {};
  }
}

function merchant(i) {
  const id = `${Date.now()}${i}${Math.floor(Math.random() * 1e6)}`;
  const signup = http.post(
    `${BASE}/v1/auth/signup`,
    JSON.stringify({
      email: `load${id}@example.com`,
      password: "correct horse battery staple",
      name: "Load Test",
      businessName: `Load ${id}`,
    }),
    { headers: { "Content-Type": "application/json" } },
  );
  if (signup.status !== 201) fail(`signup: ${signup.status} ${signup.body}`);
  const token = json(signup).accessToken;
  const auth = {
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  };
  const key = http.post(
    `${BASE}/v1/api-keys`,
    JSON.stringify({ name: "load", mode: "test" }),
    auth,
  );
  if (key.status !== 201) fail(`api key: ${key.status} ${key.body}`);
  if (WEBHOOK_URL) {
    const hook = http.post(
      `${BASE}/v1/webhook_endpoints`,
      JSON.stringify({ url: WEBHOOK_URL, enabled_events: ["*"] }),
      auth,
    );
    if (hook.status !== 201) fail(`webhook endpoint: ${hook.status} ${hook.body}`);
  }
  return json(key).key;
}

export function setup() {
  return { keys: Array.from({ length: MERCHANTS }, (_, i) => merchant(i)) };
}

const anyKey = (data) => data.keys[Math.floor(Math.random() * data.keys.length)];

const headers = (key) => ({
  "Content-Type": "application/json",
  Authorization: `Bearer ${key}`,
});

// A different customer, IP and device each time: one IP paying hundreds of times a second
// is card testing, and the fraud rules would rightly block it
function customer() {
  const n = Math.floor(Math.random() * 1e9);
  const octet = () => Math.floor(Math.random() * 254) + 1;
  return {
    email: `customer${n % 200000}@example.com`,
    ip: `49.${octet()}.${octet()}.${octet()}`,
    device: `dev_load_${n.toString(36).padStart(10, "0")}`,
  };
}

export function checkout(data) {
  const key = anyKey(data);
  const c = customer();
  const created = http.post(
    `${BASE}/v1/payment_intents`,
    JSON.stringify({
      amount: 1000 + Math.floor(Math.random() * 500000),
      customer: { email: c.email },
    }),
    { headers: headers(key), tags: { name: "create" } },
  );
  if (!check(created, { "created 201": (r) => r.status === 201 })) return;
  const intent = json(created);
  const pay = http.post(
    `${BASE}/v1/payment_intents/${intent.id}/test_actions`,
    JSON.stringify({ outcome: "succeed", customer_context: { ip: c.ip, device_id: c.device } }),
    // A blocked payment is the fraud check working (402): not a failed request
    {
      headers: headers(key),
      tags: { name: "pay" },
      responseCallback: http.expectedStatuses(200, 402),
    },
  );
  check(pay, { "paid or blocked": (r) => r.status === 200 || r.status === 402 });
  if (pay.status === 200) paid.add(1);
  else if (pay.status === 402) blocked.add(1);
}

export function reads(data) {
  const key = anyKey(data);
  const list = http.get(`${BASE}/v1/payment_intents?limit=20`, {
    headers: headers(key),
    tags: { name: "list" },
  });
  check(list, { "list 200": (r) => r.status === 200 });
  const rows = json(list).data || [];
  if (rows.length) {
    const one = rows[Math.floor(Math.random() * rows.length)];
    const got = http.get(`${BASE}/v1/payment_intents/${one.id}`, {
      headers: headers(key),
      tags: { name: "get" },
    });
    check(got, { "get 200": (r) => r.status === 200 });
  }
}
