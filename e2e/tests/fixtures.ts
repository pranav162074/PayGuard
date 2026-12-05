import { randomUUID } from "node:crypto";

import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";

export const API = "http://localhost:4100";
export const CHECKOUT = "http://localhost:5184";
export const DASHBOARD = "http://localhost:5183";
const RAZORPAY_SCRIPT = "https://checkout.razorpay.com/v1/checkout.js";
const STUB_SCRIPT = "http://localhost:9300/checkout.js";

export type Merchant = {
  email: string;
  password: string;
  businessName: string;
  accessToken: string;
  /** A test-mode secret API key, for server-to-server calls. */
  key: string;
};

export type Intent = {
  id: string;
  status: string;
  amount: number;
  checkout_url: string;
  risk?: { decision: string } | null;
};

/** A new merchant, signed up through the API as a merchant's developer would. */
export async function signUp(request: APIRequestContext): Promise<Merchant> {
  const tag = randomUUID().slice(0, 8);
  const merchant = {
    email: `owner-${tag}@example.com`,
    password: "correct horse battery",
    name: "Asha Rao",
    businessName: `Chai Co ${tag}`,
  };
  const signup = await request.post(`${API}/v1/auth/signup`, { data: merchant });
  expect(signup.status()).toBe(201);
  const { accessToken } = (await signup.json()) as { accessToken: string };
  const created = await request.post(`${API}/v1/api-keys`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    data: { name: "server", mode: "test" },
  });
  expect(created.status()).toBe(201);
  const { key } = (await created.json()) as { key: string };
  return { ...merchant, accessToken, key };
}

export async function createIntent(
  request: APIRequestContext,
  merchant: Merchant,
  body: { amount: number; description?: string; customer?: { email?: string; phone?: string } },
): Promise<Intent> {
  const res = await request.post(`${API}/v1/payment_intents`, {
    headers: { Authorization: `Bearer ${merchant.key}`, "Idempotency-Key": randomUUID() },
    data: body,
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as Intent;
}

export async function getIntent(
  request: APIRequestContext,
  merchant: Merchant,
  id: string,
): Promise<Intent> {
  const res = await request.get(`${API}/v1/payment_intents/${id}`, {
    headers: { Authorization: `Bearer ${merchant.key}` },
  });
  expect(res.status()).toBe(200);
  return (await res.json()) as Intent;
}

/** Serves Razorpay's checkout script from the stub, so no test reaches Razorpay. */
async function useStubbedRazorpay(page: Page): Promise<void> {
  await page.route(RAZORPAY_SCRIPT, async (route) => {
    const res = await fetch(STUB_SCRIPT);
    await route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: await res.text(),
    });
  });
}

export const test = base.extend<{ merchant: Merchant }>({
  page: async ({ page }, use) => {
    await useStubbedRazorpay(page);
    await use(page);
  },
  merchant: async ({ request }, use) => {
    await use(await signUp(request));
  },
});

export { expect };
