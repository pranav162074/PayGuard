/**
 * Talking to the API as a signed-in person. The access token lives in memory only (gone on
 * reload, invisible to other tabs' scripts); the refresh token is an httpOnly cookie the
 * API set, scoped to /v1/auth, that this code never sees. On a 401 the client refreshes
 * once and retries, so a 15-minute access token expiring mid-review is invisible.
 */
import type {
  Analysis,
  Breakdown,
  Daily,
  Mode,
  ReviewDetail,
  ReviewList,
  Review,
  SearchResult,
  Session,
  SimilarCase,
} from "./types";

export class ApiError extends Error {
  override name = "ApiError";

  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}

type Fetch = typeof fetch;

async function errorOf(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as {
    error?: { code?: string; message?: string };
  } | null;
  return new ApiError(
    body?.error?.message ?? `HTTP ${res.status}`,
    res.status,
    body?.error?.code ?? "error",
  );
}

export class Api {
  private token: string | null = null;
  private refreshing: Promise<boolean> | null = null;

  constructor(
    private readonly onSignedOut: () => void,
    private readonly fetcher: Fetch = (...args) => fetch(...args),
  ) {}

  async login(email: string, password: string): Promise<Session> {
    const res = await this.fetcher("/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) throw await errorOf(res);
    const session = (await res.json()) as Session;
    this.token = session.accessToken;
    return session;
  }

  /** A new access token from the refresh cookie; false when there's no session to resume */
  refresh(): Promise<boolean> {
    // Several requests failing at once share one refresh: the API rotates the refresh
    // token, and presenting an old one revokes the whole session (theft detection)
    this.refreshing ??= (async () => {
      try {
        const res = await this.fetcher("/v1/auth/refresh", {
          method: "POST",
          credentials: "same-origin",
        });
        if (!res.ok) {
          this.token = null;
          return false;
        }
        this.token = ((await res.json()) as { accessToken: string }).accessToken;
        return true;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** After a reload: the refresh cookie, if still good, gives the session back */
  async resume(): Promise<Session | null> {
    if (!(await this.refresh())) return null;
    const me = await this.call<Omit<Session, "accessToken">>("/v1/me");
    return { ...me, accessToken: this.token ?? "" };
  }

  async logout(): Promise<void> {
    await this.fetcher("/v1/auth/logout", { method: "POST", credentials: "same-origin" }).catch(
      () => undefined,
    );
    this.token = null;
  }

  private async call<T>(
    path: string,
    init: { method?: string; body?: unknown } = {},
    retried = false,
  ): Promise<T> {
    const res = await this.fetcher(path, {
      method: init.method ?? "GET",
      headers: {
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    if (res.status === 401 && !retried) {
      if (await this.refresh()) return this.call<T>(path, init, true);
      this.onSignedOut();
      throw new ApiError("Your session ended. Sign in again.", 401, "unauthorized");
    }
    if (!res.ok) throw await errorOf(res);
    return (res.status === 204 ? null : await res.json()) as T;
  }

  reviews(mode: Mode, status: "open" | "resolved" = "open") {
    return this.call<ReviewList>(`/v1/risk/reviews?mode=${mode}&status=${status}`);
  }
  review(mode: Mode, id: string) {
    return this.call<ReviewDetail>(`/v1/risk/reviews/${encodeURIComponent(id)}?mode=${mode}`);
  }
  next(mode: Mode) {
    return this.call<Review | null>(`/v1/risk/reviews/next?mode=${mode}`, { method: "POST" });
  }
  claim(mode: Mode, id: string) {
    return this.call<Review>(`/v1/risk/reviews/${encodeURIComponent(id)}/claim?mode=${mode}`, {
      method: "POST",
    });
  }
  release(mode: Mode, id: string) {
    return this.call<Review>(`/v1/risk/reviews/${encodeURIComponent(id)}/release?mode=${mode}`, {
      method: "POST",
    });
  }
  resolve(
    mode: Mode,
    id: string,
    body: { outcome: "approved" | "rejected"; note?: string; refund?: boolean },
  ) {
    return this.call<Review>(`/v1/risk/reviews/${encodeURIComponent(id)}/resolve?mode=${mode}`, {
      method: "POST",
      body,
    });
  }

  analysis(mode: Mode, id: string, force = false) {
    return this.call<Analysis>(`/v1/risk/reviews/${encodeURIComponent(id)}/analysis?mode=${mode}`, {
      method: "POST",
      body: force ? { force: true } : {},
    });
  }
  similar(mode: Mode, id: string) {
    return this.call<{ data: SimilarCase[] }>(
      `/v1/risk/reviews/${encodeURIComponent(id)}/similar?mode=${mode}`,
    );
  }
  search(mode: Mode, query: string) {
    return this.call<SearchResult>(`/v1/payment_intents/search?mode=${mode}`, {
      method: "POST",
      body: { query },
    });
  }

  /** The last `days` days, today included (today as the API's time zone has it) */
  daily(mode: Mode, days: number) {
    return this.call<Daily>(`/v1/analytics/daily?mode=${mode}&days=${days}`);
  }
  breakdown(mode: Mode, days: number) {
    return this.call<Breakdown>(`/v1/analytics/breakdown?mode=${mode}&days=${days}`);
  }
}
