import { API, createIntent, expect, getIntent, test } from "./fixtures.js";

/**
 * A customer pays on the hosted checkout. The merchant's server created the payment; the
 * customer opens its link, pays in Razorpay's window, and the merchant sees it succeed, with
 * the money in its ledger.
 */
test("a customer pays, and the merchant sees the money arrive", async ({
  page,
  request,
  merchant,
}) => {
  const intent = await createIntent(request, merchant, {
    amount: 49_900,
    description: "Masala chai, 1 kg",
    customer: { email: "meera@example.com" },
  });

  await page.goto(intent.checkout_url);
  await expect(page.getByText("TEST MODE")).toBeVisible();
  await expect(page.getByRole("heading", { name: "₹499.00" })).toBeVisible();
  await expect(page.getByText("Masala chai, 1 kg")).toBeVisible();

  await page.getByRole("button", { name: "Pay ₹499.00" }).click();
  const razorpay = page.getByRole("dialog", { name: "Razorpay (test stub)" });
  await expect(razorpay).toContainText(merchant.businessName);
  await razorpay.getByRole("button", { name: "Pay with UPI" }).click();

  await expect(page.getByRole("status")).toHaveText("Payment received. Thank you!");
  await expect(page.getByRole("button", { name: /Pay/ })).toHaveCount(0);

  const paid = await getIntent(request, merchant, intent.id);
  expect(paid.status).toBe("succeeded");
  // The capture is in the merchant's books, and the books balance
  const auth = { Authorization: `Bearer ${merchant.key}` };
  const accounts = (await (
    await request.get(`${API}/v1/ledger/accounts`, { headers: auth })
  ).json()) as { accounts: { code: string; balance: number }[] };
  const receivable = accounts.accounts.find((a) => a.code === "gateway_receivable");
  expect(receivable?.balance).toBe(49_900);
  const verify = (await (
    await request.get(`${API}/v1/ledger/verify`, { headers: auth })
  ).json()) as {
    balanced: boolean;
  };
  expect(verify.balanced).toBe(true);
});

test("a declined payment can be tried again", async ({ page, request, merchant }) => {
  const intent = await createIntent(request, merchant, { amount: 120_000 });

  await page.goto(intent.checkout_url);
  await page.getByRole("button", { name: "Pay ₹1,200.00" }).click();
  await page.getByRole("button", { name: "Bank declines" }).click();
  await expect(page.getByRole("status")).toHaveText("Payment declined by bank. You can try again.");
  expect((await getIntent(request, merchant, intent.id)).status).toBe("requires_payment");

  // The customer closes Razorpay's window and pays again
  await page.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Pay ₹1,200.00" }).click();
  await page.getByRole("button", { name: "Pay with UPI" }).click();

  await expect(page.getByRole("status")).toHaveText("Payment received. Thank you!");
  expect((await getIntent(request, merchant, intent.id)).status).toBe("succeeded");
});

test("a link with the wrong secret shows nothing about the payment", async ({
  page,
  request,
  merchant,
}) => {
  const intent = await createIntent(request, merchant, { amount: 10_000 });
  const forged = intent.checkout_url.replace(/client_secret=[^&]+/, "client_secret=pi_guess");

  await page.goto(forged);

  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByText("₹100.00")).toHaveCount(0);
});
