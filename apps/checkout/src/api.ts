/** The checkout's view of a payment, from GET /v1/checkout/{id}. */
export type CheckoutStatus =
  "requires_payment" | "processing" | "succeeded" | "failed" | "canceled";

export type CheckoutData = {
  id: string;
  status: CheckoutStatus;
  amount: number; // paise
  currency: string;
  description: string | null;
  mode: "test" | "live";
  merchant: { name: string };
  customer: { email: string | null; phone: string | null };
  failure_reason: string | null;
  /** Present while the payment can be paid: what Razorpay's checkout needs. */
  razorpay: { key_id: string; order_id: string } | null;
};

/** What Razorpay's checkout hands back after a successful payment. */
export type RazorpayResult = {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
};

export class CheckoutError extends Error {
  override name = "CheckoutError";

  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const DEVICE_KEY = "payguard_device";

/**
 * A random id this browser keeps, so the risk engine can tell "the same device, ten cards"
 * from ten different customers. Not a fingerprint: it's random, and clearing site data
 * resets it. Without storage (private mode), there's none.
 */
export function deviceId(
  storage: Pick<Storage, "getItem" | "setItem"> | null = safeStorage(),
): string | null {
  if (!storage) return null;
  try {
    let id = storage.getItem(DEVICE_KEY);
    if (!id || !/^[A-Za-z0-9_-]{8,100}$/.test(id)) {
      id = crypto.randomUUID().replaceAll("-", "");
      storage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch {
    return null;
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

async function call(path: string, init: RequestInit = {}): Promise<CheckoutData> {
  let res: Response;
  const device = deviceId();
  const headers = new Headers(init.headers);
  if (device) headers.set("X-PayGuard-Device", device);
  try {
    res = await fetch(path, { ...init, headers });
  } catch {
    throw new CheckoutError("Couldn't reach the payment server. Check your connection.", 0);
  }
  const body = (await res.json().catch(() => null)) as
    CheckoutData | { error?: { message?: string } } | null;
  if (!res.ok) {
    const message =
      body && "error" in body && body.error?.message ? body.error.message : "Something went wrong";
    throw new CheckoutError(message, res.status);
  }
  return body as CheckoutData;
}

export type CheckoutApi = {
  load: (id: string, clientSecret: string) => Promise<CheckoutData>;
  confirm: (id: string, clientSecret: string, result: RazorpayResult) => Promise<CheckoutData>;
};

export const checkoutApi: CheckoutApi = {
  load: (id, clientSecret) =>
    call(
      `/v1/checkout/${encodeURIComponent(id)}?client_secret=${encodeURIComponent(clientSecret)}`,
    ),
  confirm: (id, clientSecret, result) =>
    call(`/v1/checkout/${encodeURIComponent(id)}/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_secret: clientSecret, ...result }),
    }),
};
