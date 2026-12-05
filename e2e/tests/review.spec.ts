import { createIntent, DASHBOARD, expect, test } from "./fixtures.js";

/**
 * A large first payment goes through but is flagged; the merchant reviews it in the
 * dashboard and approves it, which teaches the model it was legitimate.
 */
test("a flagged payment is reviewed and approved in the dashboard", async ({
  page,
  request,
  merchant,
}) => {
  const intent = await createIntent(request, merchant, {
    amount: 6_000_000,
    description: "Wedding order: 400 gift boxes",
    customer: { email: "bulk.buyer@example.com" },
  });

  await page.goto(intent.checkout_url);
  await page.getByRole("button", { name: "Pay ₹60,000.00" }).click();
  await page.getByRole("button", { name: "Pay with UPI" }).click();
  await expect(page.getByRole("status")).toHaveText("Payment received. Thank you!");

  // The merchant signs in to the dashboard
  await page.goto(DASHBOARD);
  await page.getByLabel("Email").fill(merchant.email);
  await page.getByLabel("Password").fill(merchant.password);
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(page.getByRole("heading", { name: "Review queue" })).toBeVisible();
  const row = page.getByTestId("case-row").filter({ hasText: "bulk.buyer@example.com" });
  await expect(row).toBeVisible();
  await row.getByRole("link", { name: "₹60,000.00" }).click();

  await expect(page.getByRole("region", { name: "Why it was flagged" })).toBeVisible();
  await page.getByRole("button", { name: "Claim this case" }).click();
  await page.getByRole("button", { name: "Approve: legitimate" }).click();

  await expect(page.getByRole("heading", { name: /^Approved by/ })).toBeVisible();
  // Recording the demo (RECORD=1): hold the result on screen
  if (process.env.RECORD) await page.waitForTimeout(2500);
});
