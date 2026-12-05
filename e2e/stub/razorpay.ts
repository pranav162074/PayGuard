import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";

import { FakeRazorpay } from "../../apps/api/tests/fakeRazorpay.js";

/**
 * Razorpay, for end-to-end tests: the API's tests' in-memory fake of the Orders and Payments
 * API, served over HTTP so the real API process can call it (RAZORPAY_API_URL), plus a
 * stand-in for Razorpay's checkout window.
 *
 * The browser loads Razorpay's script from checkout.razorpay.com; the tests route that URL
 * to /checkout.js here. It opens a small dialog where the "customer" pays or is declined,
 * and hands the checkout page what Razorpay's real window would: a payment id, the order id
 * and a signature made with the key secret (which only Razorpay and PayGuard's API know).
 */
export const STUB_PORT = Number(process.env.RAZORPAY_STUB_PORT ?? 9300);
export const KEY_ID = "rzp_test_e2estub0001";
export const KEY_SECRET = "e2e-stub-secret-not-a-real-key";

const razorpay = new FakeRazorpay(KEY_ID, KEY_SECRET);

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

// The browser-side window. Plain JavaScript: it runs in the checkout page.
const checkoutJs = (origin: string) => `
window.Razorpay = function (options) {
  var failed = function () {};
  this.on = function (event, callback) { if (event === "payment.failed") failed = callback; };
  this.open = function () {
    var dialog = document.createElement("dialog");
    dialog.setAttribute("aria-label", "Razorpay (test stub)");
    dialog.style.cssText = "border:0;border-radius:12px;padding:24px;font:16px system-ui;box-shadow:0 10px 40px #0004";
    dialog.innerHTML =
      '<p style="margin:0 0 4px;color:#555">Razorpay test window</p>' +
      '<p style="margin:0 0 16px;font-weight:600"></p>' +
      '<button data-outcome="success">Pay with UPI</button> ' +
      '<button data-outcome="failure">Bank declines</button> ' +
      '<button data-outcome="dismiss">Close</button>';
    dialog.querySelector("p + p").textContent = options.name + " · " + (options.amount / 100).toFixed(2) + " " + options.currency;
    document.body.appendChild(dialog);
    dialog.showModal();
    dialog.addEventListener("click", function (event) {
      var outcome = event.target.getAttribute && event.target.getAttribute("data-outcome");
      if (!outcome) return;
      // Like Razorpay's window: a declined payment leaves it open to try another way or
      // close; only success or closing it ends it
      if (outcome !== "failure") {
        dialog.close();
        dialog.remove();
      }
      if (outcome === "dismiss") {
        if (options.modal && options.modal.ondismiss) options.modal.ondismiss();
        return;
      }
      fetch(${JSON.stringify(origin)} + "/_stub/pay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ order_id: options.order_id, outcome: outcome }),
      }).then(function (res) { return res.json(); }).then(function (result) {
        if (outcome === "success")
          // Exactly what Razorpay's window hands over
          options.handler({
            razorpay_payment_id: result.razorpay_payment_id,
            razorpay_order_id: result.razorpay_order_id,
            razorpay_signature: result.razorpay_signature,
          });
        else failed({ error: { description: result.error_description, reason: "payment_failed" } });
      });
    });
  };
};
`;

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? "/", `http://localhost:${String(STUB_PORT)}`);
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };

    if (url.pathname === "/health") {
      res.writeHead(200).end("ok");
      return;
    }
    if (url.pathname === "/checkout.js") {
      res.writeHead(200, { "Content-Type": "application/javascript", ...cors });
      res.end(checkoutJs(`http://localhost:${String(STUB_PORT)}`));
      return;
    }
    if (url.pathname === "/_stub/pay") {
      if (req.method === "OPTIONS") {
        res.writeHead(204, cors).end();
        return;
      }
      const { order_id, outcome } = JSON.parse(await bodyOf(req)) as {
        order_id: string;
        outcome: "success" | "failure";
      };
      const payment = razorpay.pay(order_id, outcome);
      const signature = createHmac("sha256", KEY_SECRET)
        .update(`${order_id}|${payment.id}`)
        .digest("hex");
      res.writeHead(200, { "Content-Type": "application/json", ...cors });
      res.end(
        JSON.stringify({
          razorpay_payment_id: payment.id,
          razorpay_order_id: order_id,
          razorpay_signature: signature,
          error_description: payment.error_description,
        }),
      );
      return;
    }

    // Everything else is Razorpay's server API, answered by the fake
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await bodyOf(req);
    const answer = await razorpay.fetch(url.toString(), {
      method: req.method ?? "GET",
      headers: req.headers as Record<string, string>,
      body,
    });
    res.writeHead(answer.status, { "Content-Type": "application/json" });
    res.end(await answer.text());
  })().catch((err: unknown) => {
    res.writeHead(500).end(String(err));
  });
});

server.listen(STUB_PORT, () => {
  console.log(`Razorpay stub on http://localhost:${String(STUB_PORT)}`);
});
