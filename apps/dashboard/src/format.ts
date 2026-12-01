const rupees = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });

/** Amounts are in paise */
export function money(paise: number, currency = "INR"): string {
  if (currency !== "INR") return `${(paise / 100).toFixed(2)} ${currency}`;
  return rupees.format(paise / 100);
}

export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 172_800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

/** "9:41 left" until a claim runs out; "expired" after */
export function timeLeft(iso: string, now = Date.now()): string {
  const s = Math.floor((new Date(iso).getTime() - now) / 1000);
  if (s <= 0) return "expired";
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} left`;
}

/** What each feature means, for people (the engine's names are for code) */
export const FEATURE_LABELS: Record<string, string> = {
  log_amount: "Amount",
  amount: "Amount",
  amount_zscore: "How unusual the amount is for this merchant",
  "velocity.ip.10m": "Attempts from this IP, 10 min",
  "velocity.ip.1h": "Attempts from this IP, 1 h",
  "velocity.device.10m": "Attempts from this device, 10 min",
  "velocity.device.1h": "Attempts from this device, 1 h",
  "velocity.email.1h": "Attempts with this email, 1 h",
  "velocity.email.24h": "Attempts with this email, 24 h",
  "amount_sum.email.24h": "Spent with this email, 24 h",
  "log_amount_sum.email.24h": "Spent with this email, 24 h",
  "distinct.emails_per_device.24h": "Emails used on this device, 24 h",
  "distinct.devices_per_email.24h": "Devices used with this email, 24 h",
  "distinct.ips_per_email.24h": "IPs used with this email, 24 h",
  "failures.ip.1h": "Blocked attempts from this IP, 1 h",
  new_device_for_email: "New device for this email",
  has_device: "Device known",
  has_email: "Email given",
  disposable_email: "Throwaway email domain",
  ip_private: "Private or reserved IP",
  email_domain: "Email domain",
  "customer.successful_payments": "Earlier successful payments",
  hour_ist: "Hour (IST)",
  hour_sin: "Time of day",
  hour_cos: "Time of day",
  currency: "Currency",
};

export const label = (feature: string) => FEATURE_LABELS[feature] ?? feature;

export function featureValue(feature: string, value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (feature === "amount" || feature === "amount_sum.email.24h") return money(Number(value));
  return typeof value === "string" || typeof value === "number"
    ? String(value)
    : JSON.stringify(value);
}
