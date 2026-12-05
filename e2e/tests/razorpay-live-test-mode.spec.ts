import { randomUUID } from "node:crypto";

import { test as base, expect } from "@playwright/test";

import { createIntent, getIntent, signUp } from "./fixtures.js";

/**
 * The same payment as checkout.spec.ts, through Razorpay's real checkout in test mode (no
 * real money). Runs only when Razorpay test keys are in the environment, which CI doesn't
 * have; run it on your machine:
 *
 *   set RAZORPAY_E2E_KEY_ID=rzp_test_...   (Windows; `export` elsewhere)
 *   set RAZORPAY_E2E_KEY_SECRET=...
 *   npm run e2e
 *
 * Razorpay's window is their page, not ours, so these steps follow its test-mode
 * netbanking flow (https://razorpay.com/docs/payments/payments/test-mode/): pick a bank, and
 * its test page offers Success and Failure. If Razorpay changes its window, these selectors
 * are what to update; the stubbed tests don't depend on them.
 */
const test = base;

test("a customer pays through Razorpay's own test-mode checkout", async ({ page, request }) => {
  test.setTimeout(120_000);
  const merchant = await signUp(request);
  const intent = await createIntent(request, merchant, {
    amount: 10_000,
    description: `Razorpay test ${randomUUID().slice(0, 6)}`,
    customer: { email: "test.customer@example.com", phone: "+919876543210" },
  });

  await page.goto(intent.checkout_url);
  await page.getByRole("button", { name: "Pay ₹100.00" }).click();

  const razorpay = page.frameLocator("iframe.razorpay-checkout-frame");
  await razorpay
    .getByText(/netbanking/i)
    .first()
    .click();
  await razorpay
    .getByText(/^(SBI|State Bank of India)$/i)
    .first()
    .click();
  const bankPage = page.waitForEvent("popup");
  await razorpay.getByRole("button", { name: /^pay/i }).click();
  const bank = await bankPage;
  await bank.getByRole("button", { name: /success/i }).click();

  await expect(page.getByRole("status")).toHaveText(
    /Payment received(. Thank you!|, confirming with your bank)/,
    { timeout: 30_000 },
  );
  await expect
    .poll(async () => (await getIntent(request, merchant, intent.id)).status, { timeout: 60_000 })
    .toBe("succeeded");
});
