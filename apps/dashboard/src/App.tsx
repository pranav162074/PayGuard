import { useCallback, useEffect, useMemo, useState } from "react";

import { Analytics } from "./Analytics";
import { Api } from "./api";
import { CaseView } from "./CaseView";
import { Login } from "./Login";
import { Queue } from "./Queue";
import { Search } from "./Search";
import type { Mode, Session } from "./types";

/** "#/reviews/rv_123" → the case; anything else → the queue */
function route(
  hash: string,
): { page: "queue" } | { page: "search" } | { page: "analytics" } | { page: "case"; id: string } {
  if (hash === "#/search") return { page: "search" };
  if (hash === "#/analytics") return { page: "analytics" };
  const match = /^#\/reviews\/([A-Za-z0-9_]+)$/.exec(hash);
  return match?.[1] ? { page: "case", id: match[1] } : { page: "queue" };
}

export function App({ fetcher }: { fetcher?: typeof fetch } = {}) {
  const [session, setSession] = useState<Session | null>(null);
  const [checking, setChecking] = useState(true);
  const [mode, setMode] = useState<Mode>("test");
  const [hash, setHash] = useState(() => window.location.hash);
  const api = useMemo(
    () =>
      new Api(() => {
        setSession(null);
      }, fetcher),
    [fetcher],
  );

  useEffect(() => {
    const onHash = () => {
      setHash(window.location.hash);
    };
    window.addEventListener("hashchange", onHash);
    return () => {
      window.removeEventListener("hashchange", onHash);
    };
  }, []);

  useEffect(() => {
    let live = true;
    api
      .resume()
      .then((resumed) => {
        if (live && resumed) setSession(resumed);
      })
      .catch(() => undefined)
      .finally(() => {
        if (live) setChecking(false);
      });
    return () => {
      live = false;
    };
  }, [api]);

  const go = useCallback((to: string) => {
    window.location.hash = to;
    setHash(to);
  }, []);

  if (checking) return <p className="muted center">Loading...</p>;
  if (!session) return <Login api={api} onSignedIn={setSession} />;

  const current = route(hash);
  return (
    <div className="shell">
      <header className="top">
        <a href="#/" className="brand">
          PayGuard
        </a>
        <nav aria-label="Main">
          <a href="#/" aria-current={current.page === "queue" ? "page" : undefined}>
            Review queue
          </a>
          <a href="#/search" aria-current={current.page === "search" ? "page" : undefined}>
            Search payments
          </a>
          <a href="#/analytics" aria-current={current.page === "analytics" ? "page" : undefined}>
            Analytics
          </a>
        </nav>
        <div className="who">
          <label className="mode">
            <span className="sr-only">Mode</span>
            <select
              value={mode}
              onChange={(e) => {
                setMode(e.target.value as Mode);
              }}
              aria-label="Mode"
            >
              <option value="test">Test data</option>
              <option value="live">Live data</option>
            </select>
          </label>
          <span>
            {session.user.name} · {session.merchant.name}
          </span>
          <span className="badge">{session.role}</span>
          <button
            type="button"
            className="link"
            onClick={() => {
              void api.logout().then(() => {
                setSession(null);
              });
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      <main className="content">
        {current.page === "search" ? (
          <Search api={api} mode={mode} />
        ) : current.page === "analytics" ? (
          <Analytics api={api} mode={mode} />
        ) : current.page === "case" ? (
          <CaseView
            key={`${current.id}:${mode}`}
            api={api}
            mode={mode}
            id={current.id}
            session={session}
            go={go}
          />
        ) : (
          <Queue api={api} mode={mode} go={go} />
        )}
      </main>
    </div>
  );
}
