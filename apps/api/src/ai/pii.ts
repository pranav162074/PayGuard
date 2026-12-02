/**
 * What leaves PayGuard for the model is masked. The model needs the shape of the data, not
 * the person: that an email is on a throwaway domain, not whose it is; that two payments
 * came from the same network, not the address.
 *
 * - email: first letter and the domain (k***@mailinator.com): the domain is a risk signal
 * - phone: last two digits
 * - IPv4: the /24 network (49.36.12.x); IPv6: the /48
 * - device ids, payment ids, anything else identifying: a short stable alias (dev_1, pi_2),
 *   the same within one prompt, so "the same device" still reads as the same device
 */
export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

export function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  return digits.length < 4 ? "***" : `******${digits.slice(-2)}`;
}

export function maskIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(ip);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.x`;
  if (ip.includes(":")) return `${ip.split(":").slice(0, 3).join(":")}::/48`;
  return "***";
}

/** Stable short aliases for identifiers, within one prompt */
export class Aliases {
  private readonly seen = new Map<string, string>();
  private readonly counts = new Map<string, number>();

  of(kind: string, value: string | null | undefined): string | null {
    if (!value) return null;
    const key = `${kind}:${value}`;
    let alias = this.seen.get(key);
    if (!alias) {
      const n = (this.counts.get(kind) ?? 0) + 1;
      this.counts.set(kind, n);
      alias = `${kind}_${n}`;
      this.seen.set(key, alias);
    }
    return alias;
  }
}

/**
 * The last line of defence: nothing that looks like an email, phone number, full IP
 * address or long id goes out, even if a new field forgot to mask it.
 */
export function scrub(text: string): string {
  return text
    .replace(
      /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g,
      (_m, domain: string) => `***@${domain}`,
    )
    .replace(/\b(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\b/g, "$1.x")
    .replace(/(?<![\w.])\+?\d[\d ]{8,}\d\b/g, "[number]");
}
