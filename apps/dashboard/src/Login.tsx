import { useState, type SyntheticEvent } from "react";

import { ApiError, type Api } from "./api";
import type { Session } from "./types";

const text = (value: FormDataEntryValue | null) => (typeof value === "string" ? value : "");

export function Login({ api, onSignedIn }: { api: Api; onSignedIn: (s: Session) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      onSignedIn(await api.login(text(form.get("email")), text(form.get("password"))));
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.status === 429
            ? "Too many attempts. Wait a few minutes."
            : "Wrong email or password."
          : "Couldn't reach PayGuard.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <h1>PayGuard</h1>
      <p className="muted">Sign in to review flagged payments.</p>
      <form onSubmit={(e) => void submit(e)} className="stack">
        <label>
          Email
          <input name="email" type="email" autoComplete="username" required />
        </label>
        <label>
          Password
          <input name="password" type="password" autoComplete="current-password" required />
        </label>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <button type="submit" disabled={busy}>
          {busy ? "Signing in..." : "Sign in"}
        </button>
      </form>
    </main>
  );
}
