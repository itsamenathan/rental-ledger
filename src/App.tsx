import Utilities from "./pages/Utilities.tsx";
import Mortgage from "./pages/Mortgage.tsx";
import { lazy, Suspense, useEffect, useState, type FormEvent } from "react";
import { BrowserRouter, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from "react-router";
import { api, DEFAULT_SETTINGS, SAVED_EVENT, type Me } from "./api.ts";
import {
  BASENAME,
  PORTFOLIO_LOST_EVENT,
  forgetPortfolio,
  lastPortfolio,
  PORTFOLIO_SLUG,
  rememberPortfolio,
} from "./portfolio.ts";
import { setOutboxPortfolios } from "./outbox.ts";
import { InvitePage, NoPortfolio, ViewingBanner } from "./pages/Portfolios.tsx";
import { clearApiCache } from "./sign-out.ts";
import { CacheFailureCtx, useApi, useProperty, useSession } from "./hooks.ts";
import { ConfirmProvider, Modal, SessionProvider, ToastProvider } from "./lib.tsx";
import { OutboxProvider, SyncBanner } from "./components/Outbox.tsx";
import Overview from "./pages/Overview.tsx";
import MonthPage from "./pages/Month.tsx";
import Categories from "./pages/Categories.tsx";
import RecurringPage from "./pages/Recurring.tsx";
import Transactions from "./pages/Transactions.tsx";
import AddEntry from "./pages/AddEntry.tsx";
import Todo from "./pages/Todo.tsx";
import type { TodoSummary } from "../server/services/todo.ts";
import Occupancy from "./pages/Occupancy.tsx";
import CalendarPage from "./pages/Calendar.tsx";
import Reports from "./pages/Reports.tsx";
import StateTax from "./pages/StateTax.tsx";
import ImportCsv from "./pages/ImportCsv.tsx";
import ManagerStatement from "./pages/ManagerStatement.tsx";
import Files from "./pages/Files.tsx";
import Help from "./pages/Help.tsx";
import Settings, { PropertySettings } from "./pages/Settings.tsx";

/** The component gallery (docs/ui.md): dev server only, and never in the production bundle. */
const UiGallery = import.meta.env.DEV ? lazy(() => import("./pages/UiGallery.tsx")) : null;
import { LegacyRedirect, PropertyProvider, PropertySwitcher, ScopeGuard } from "./property.tsx";

/** Where a signed-in page outside any portfolio goes: the last one used, else the only (or first) open one. */
function pickPortfolio(me: Me): string | null {
  const mine = (me.portfolios ?? []).filter((p) => !p.archived && p.slug !== PORTFOLIO_SLUG);
  const last = lastPortfolio();
  return mine.find((p) => p.slug === last)?.slug ?? me.portfolio?.slug ?? mine[0]?.slug ?? null;
}

/** Into a portfolio, keeping the rest of the address (an old /transactions or /p/1/… link, the installed app's start). */
const enter = (slug: string) =>
  location.replace(`/${slug}${location.pathname === "/" ? "" : location.pathname}${location.search}${location.hash}`);

export default function App() {
  const [failed, setFailed] = useState(false);
  if (failed) return <RetryCleanup onDone={() => setFailed(false)} />;
  return (
    <CacheFailureCtx.Provider value={() => setFailed(true)}>
      <Start />
    </CacheFailureCtx.Provider>
  );
}

function RetryCleanup({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [retried, setRetried] = useState(false);
  const retry = async () => {
    setBusy(true);
    if (await clearApiCache()) return onDone();
    setBusy(false);
    setRetried(true);
  };
  return (
    <div className="login">
      <div className="card login-card">
        <h1>Signed out</h1>
        <div className="alert warn" role="alert">
          {retried
            ? "Still couldn’t remove saved copies of your data."
            : "This browser couldn’t remove saved copies of your data."}{" "}
          Try again before sharing this device.
        </div>
        <p className="muted small">Unsynced changes will stay on this device.</p>
        <button className="btn primary block" disabled={busy} onClick={() => void retry()}>
          {busy ? "Trying…" : "Try again"}
        </button>
      </div>
    </div>
  );
}

function Start() {
  // Invite links work signed in or out, outside any portfolio.
  if (location.pathname.startsWith("/invite/"))
    return (
      <BrowserRouter>
        <ToastProvider>
          <Routes>
            <Route
              path="/invite/:token"
              element={
                <ConfirmProvider>
                  <InvitePage />
                </ConfirmProvider>
              }
            />
          </Routes>
        </ToastProvider>
      </BrowserRouter>
    );
  return <Booted />;
}

function Booted() {
  const [me, setMe] = useState<Me | null>(null);
  const refresh = () =>
    api<Me>("auth/me")
      .then(setMe)
      .catch(() => {
        // Offline start of the installed app at "/": go to the portfolio used last (its pages are cached).
        const last = !PORTFOLIO_SLUG && lastPortfolio();
        if (last) enter(last);
        else setMe({ user: null, can_write: false });
      });
  useEffect(() => {
    void refresh();
    const onExpired = () => setMe({ user: null, can_write: false });
    // No access to this page's portfolio any more: start over in one they can open (or the "no portfolio" page).
    const onLost = () => {
      if (!PORTFOLIO_SLUG) return;
      forgetPortfolio();
      location.assign("/");
    };
    window.addEventListener("auth:expired", onExpired);
    window.addEventListener(PORTFOLIO_LOST_EVENT, onLost);
    return () => {
      window.removeEventListener("auth:expired", onExpired);
      window.removeEventListener(PORTFOLIO_LOST_EVENT, onLost);
    };
  }, []);
  const slug = me?.portfolio?.slug;
  useEffect(() => {
    if (slug && slug === PORTFOLIO_SLUG) rememberPortfolio(slug);
    else if (me?.user && PORTFOLIO_SLUG && !slug) forgetPortfolio(); // an old link to a portfolio they can't open
  }, [slug, me]);

  if (!me) return <div className="boot">Loading…</div>;
  if (!me.user)
    return (
      <BrowserRouter basename={BASENAME}>
        <Routes>
          <Route path="*" element={<Login onDone={refresh} />} />
        </Routes>
      </BrowserRouter>
    );
  if (!PORTFOLIO_SLUG || !me.portfolio) {
    const pick = pickPortfolio(me);
    if (pick) {
      // Outside any portfolio: in, keeping the page. One they can't open (a typo, access lost): another one's start.
      if (PORTFOLIO_SLUG) location.replace(`/${pick}`);
      else enter(pick);
      return <div className="boot">Loading…</div>;
    }
  }
  if (!PORTFOLIO_SLUG || !me.portfolio)
    return (
      <BrowserRouter basename={BASENAME}>
        <ToastProvider>
          <ConfirmProvider>
            <NoPortfolio me={me} onLogout={() => setMe({ user: null, can_write: false })} />
          </ConfirmProvider>
        </ToastProvider>
      </BrowserRouter>
    );
  setOutboxPortfolios(me.portfolios ?? []);
  return (
    <BrowserRouter basename={BASENAME}>
      <ToastProvider>
        <ConfirmProvider>
          <SessionProvider
            user={me.user}
            canWrite={me.can_write}
            portfolio={me.portfolio}
            portfolios={me.portfolios ?? []}
            settings={{ ...DEFAULT_SETTINGS, ...me.settings }}
            onLogout={() => setMe({ user: null, can_write: false })}
          >
            <OutboxProvider>
              <PropertyProvider>
                <Shell />
              </PropertyProvider>
            </OutboxProvider>
          </SessionProvider>
        </ConfirmProvider>
      </ToastProvider>
    </BrowserRouter>
  );
}

const NAV = [
  { to: "/mortgage", label: "Mortgage", icon: "M3 10L12 3l9 7v11H3z M8 14h8M8 17h5" },
  { to: "/utilities", label: "Utilities", icon: "M13 2L4 14h7l-1 8 10-13h-8z" },
  { to: "/", label: "Overview", icon: "M3 13h8V3H3zm10 8h8V11h-8zM3 21h8v-6H3zm10-18v6h8V3z" },
  { to: "/todo", label: "To do", icon: "M9 12l2 2 4-4M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z" },
  { to: "/statement", label: "Manager", icon: "M4 4h16v16H4zM8 9h8M8 13h8M8 17h5" },
  {
    to: "/files",
    label: "Files",
    icon: "M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48",
  },
  { to: "/categories", label: "Categories", icon: "M3 3h18v18H3zM3 9h18M3 15h18M9 3v18" },
  { to: "/transactions", label: "Transactions", icon: "M4 6h16M4 12h16M4 18h10" },
  { to: "/add", label: "Add", icon: "M12 5v14M5 12h14", primary: true },
  {
    to: "/recurring",
    label: "Recurring",
    icon: "M17 2l4 4-4 4M3 11V9a4 4 0 0 1 4-4h14M7 22l-4-4 4-4M21 13v2a4 4 0 0 1-4 4H3",
  },
  { to: "/reports", label: "Taxes", icon: "M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6" },
  { to: "/state-tax", label: "State tax", icon: "M3 21h18M5 21V10l7-5 7 5v11M9 21v-6h6v6M12 3v2" },
  { to: "/calendar", label: "Calendar", icon: "M4 5h16v15H4zM4 10h16M9 3v4M15 3v4M8 14h3v3H8z" },
  { to: "/occupancy", label: "Occupancy", icon: "M4 5h16v15H4zM4 10h16M9 3v4M15 3v4" },
  {
    to: "/property",
    label: "Property",
    icon: "M3 11l9-7 9 7M5 10v10h14V10M10 20v-6h4v6",
  },
  {
    to: "/help",
    label: "Help",
    icon: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01",
  },
  {
    to: "/settings",
    label: "Settings",
    icon: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
  },
];
/** Sidebar groups (Add transaction is a button above them; Settings sits at the bottom). */
const SIDEBAR: { title?: string; items: string[] }[] = [
  {
    title: "Money",
    items: [
      "/",
      "/todo",
      "/transactions",
      "/files",
      "/statement",
      "/categories",
      "/recurring",
      "/utilities",
      "/mortgage",
    ],
  },
  { title: "Occupancy", items: ["/calendar", "/occupancy"] },
  { title: "Taxes", items: ["/reports", "/state-tax"] },
];
const MOBILE_NAV = ["/", "/transactions", "/add", "/todo"];
/**
 * Everything else on a phone lives behind the bottom bar's "More" button, in the sidebar's groups and order
 * (minus what the bottom bar already shows), with Property and Settings last as in the sidebar.
 */
const MOBILE_MORE: { title?: string; items: string[] }[] = [
  ...SIDEBAR.map((g) => ({ ...g, items: g.items.filter((to) => !MOBILE_NAV.includes(to)) })),
  { title: "Setup", items: ["/property", "/settings", "/help"] },
]
  .filter((g) => g.items.length)
  // A heading over a lone item of the same name ("Taxes" → Taxes) only repeats it.
  .map((g) =>
    g.items.length === 1 && NAV.find((n) => n.to === g.items[0])?.label === g.title ? { items: g.items } : g,
  );
const MORE_ICON = "M5 12h.01M12 12h.01M19 12h.01";

export function Icon({ d, size = 20 }: { d: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

/** "v2026-09-01 · 5d17935", the hash linking to its commit (set at build time, see vite.config.ts). */
function BuildVersion() {
  const { date, sha, url } = __APP_BUILD__;
  const short = sha?.slice(0, 7);
  return (
    <small className="build-version">
      v{date}
      {short && " · "}
      {short && url ? (
        <a href={url} target="_blank" rel="noopener noreferrer" title={`Commit ${sha}`}>
          {short}
        </a>
      ) : (
        short
      )}
    </small>
  );
}

function Shell() {
  const { user, logout, canWrite } = useSession();
  const scope = useProperty();
  const todo = useApi<TodoSummary>(`todo?${scope.qs}`);
  const loc = useLocation();
  const navigate = useNavigate();
  const [moreOpen, setMoreOpen] = useState(false);
  /** Where a nav item goes: pages under this property; "Property" is its settings page. */
  const href = (to: string) => (to === "/property" ? scope.settingsPath : scope.path(to));
  const visible = (to: string) =>
    (to !== "/utilities" || scope.property?.track_utilities) && (to !== "/mortgage" || scope.property?.track_mortgage);
  const moreActive = MOBILE_MORE.flatMap((g) => g.items).some((to) => loc.pathname.startsWith(href(to)));
  // leaving the page closes the More menu, however it was left (the back button too)
  const [menuPath, setMenuPath] = useState(loc.pathname);
  if (menuPath !== loc.pathname) {
    setMenuPath(loc.pathname);
    setMoreOpen(false);
  }
  useEffect(() => {
    void todo.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc.pathname]);

  // Keyboard shortcut: "n" opens quick add from anywhere (outside inputs).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (
        e.key === "n" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !/INPUT|TEXTAREA|SELECT/.test(t.tagName) &&
        !t.isContentEditable
      ) {
        e.preventDefault();
        void navigate(href("/add"));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigate, scope.key]);

  // Refresh the badge after any save (api() announces each one); a burst of saves reloads it once.
  const reloadTodo = todo.reload;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onSaved = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void reloadTodo(), 300);
    };
    window.addEventListener(SAVED_EVENT, onSaved);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(SAVED_EVENT, onSaved);
    };
  }, [reloadTodo]);
  const badge = (to: string) =>
    to === "/todo" && todo.data?.total ? <span className="nav-count">{todo.data.total}</span> : null;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <img src="/favicon.svg" alt="" width={28} height={28} />
          <span>Rental Ledger</span>
        </div>
        <PropertySwitcher className="sidebar-switcher" />
        {canWrite && (
          <NavLink to={href("/add")} className="btn primary block sidebar-add">
            <Icon d="M12 5v14M5 12h14" size={18} /> Add transaction
          </NavLink>
        )}
        <nav>
          {SIDEBAR.map((g) => (
            <div key={g.title} className="nav-group">
              {g.title && <div className="nav-title">{g.title}</div>}
              {g.items.filter(visible).map((to) => {
                const n = NAV.find((x) => x.to === to)!;
                return (
                  <NavLink key={to} to={href(to)} end={to === "/"}>
                    <Icon d={n.icon} />
                    <span>{n.label}</span>
                    {badge(to)}
                  </NavLink>
                );
              })}
            </div>
          ))}
          <div className="nav-spacer" />
          <NavLink to={href("/property")} title={scope.property?.name}>
            <Icon d={NAV.find((x) => x.to === "/property")!.icon} />
            <span>Property</span>
          </NavLink>
          <NavLink to="/settings">
            <Icon d={NAV.find((x) => x.to === "/settings")!.icon} />
            <span>Settings</span>
          </NavLink>
          <NavLink to="/help">
            <Icon d={NAV.find((x) => x.to === "/help")!.icon} />
            <span>Help</span>
          </NavLink>
        </nav>
        <div className="sidebar-foot">
          <div className="who" title={user.email}>
            {user.name || user.email}
            <BuildVersion />
          </div>
          <button className="link" onClick={() => void logout()}>
            Sign out
          </button>
        </div>
      </aside>
      <main className="content">
        <PropertySwitcher className="mobile-switcher" />
        <ViewingBanner />
        <SyncBanner />
        <Routes>
          <Route
            path="/:seg/*"
            element={
              <ScopeGuard>
                {/* key: a page's own state (filters, forms) starts fresh for another property */}
                <Routes key={scope.key}>
                  <Route index element={<Overview />} />
                  <Route path="months/:ym" element={<MonthPage />} />
                  <Route path="categories" element={<Categories />} />
                  <Route path="recurring" element={<RecurringPage />} />
                  <Route path="utilities" element={<Utilities />} />
                  <Route path="mortgage" element={<Mortgage />} />
                  <Route path="transactions" element={<Transactions />} />
                  <Route path="add" element={canWrite ? <AddEntry /> : <Navigate to={scope.path("/")} />} />
                  <Route path="todo" element={<Todo />} />
                  <Route path="calendar" element={<CalendarPage />} />
                  <Route path="occupancy" element={<Occupancy />} />
                  <Route path="reports" element={<Reports />} />
                  <Route path="state-tax" element={<StateTax />} />
                  <Route path="import" element={<ImportCsv />} />
                  <Route path="files" element={<Files />} />
                  <Route path="statement" element={<ManagerStatement />} />
                  <Route path="statement/:month" element={<ManagerStatement />} />
                  <Route path="settings" element={<PropertySettings />} />
                  <Route path="*" element={<Navigate to={scope.path("/")} replace />} />
                </Routes>
              </ScopeGuard>
            }
          />
          <Route path="/settings/*" element={<Settings />} />
          <Route path="/help" element={<Help />} />
          {UiGallery && (
            <Route
              path="/dev/ui"
              element={
                <Suspense fallback={null}>
                  <UiGallery />
                </Suspense>
              }
            />
          )}
          <Route path="/p/*" element={<LegacyRedirect />} />
          <Route path="*" element={<LegacyRedirect />} />
        </Routes>
      </main>
      <nav className="bottom-nav">
        {MOBILE_NAV.map((to) => NAV.find((n) => n.to === to)!)
          .filter((n) => canWrite || n.to !== "/add")
          .map((n) => (
            <NavLink
              key={n.to}
              to={href(n.to)}
              end={n.to === "/"}
              className={n.primary ? "nav-primary" : undefined}
              aria-label={n.label}
            >
              <Icon d={n.icon} size={n.primary ? 26 : 22} />
              {!n.primary && <span>{n.label}</span>}
              {badge(n.to)}
            </NavLink>
          ))}
        <button
          type="button"
          className={moreActive ? "active" : undefined}
          aria-label="More"
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen(true)}
        >
          <Icon d={MORE_ICON} size={22} />
          <span>More</span>
        </button>
      </nav>
      {moreOpen && (
        <Modal title="More" onClose={() => setMoreOpen(false)}>
          <nav className="more-menu">
            {MOBILE_MORE.map((g) => (
              <div key={g.items[0]} className="more-group">
                {g.title && <div className="nav-title">{g.title}</div>}
                {g.items.filter(visible).map((to) => {
                  const n = NAV.find((x) => x.to === to)!;
                  return (
                    <NavLink key={to} to={href(to)} onClick={() => setMoreOpen(false)}>
                      <Icon d={n.icon} />
                      <span>{n.label}</span>
                    </NavLink>
                  );
                })}
              </div>
            ))}
          </nav>
          <div className="more-foot">
            <div className="who" title={user.email}>
              {user.name || user.email}
              <BuildVersion />
            </div>
            <button className="link" onClick={() => void logout()}>
              Sign out
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const cfg = useApi<{ needs_setup: boolean; password_login: boolean; oidc: { name: string } | null }>("auth/config");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(() => new URLSearchParams(location.search).get("error"));
  const [busy, setBusy] = useState(false);
  if (!cfg.data) return <div className="boot">Loading…</div>;
  const setup = cfg.data.needs_setup;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(setup ? "auth/setup" : "auth/login", { method: "POST", json: { email, password, name } });
      // Back to an invite link that sent them to sign in; into this address's portfolio if it has one (a session that
      // ran out); else pick one afresh.
      const next = new URLSearchParams(location.search).get("next");
      if (next?.startsWith("/invite/")) location.assign(next);
      else if (PORTFOLIO_SLUG) location.reload();
      else {
        history.replaceState(null, "", "/");
        onDone();
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <form className="card login-card" onSubmit={submit}>
        <div className="brand">
          <img src="/favicon.svg" alt="" width={36} height={36} />
          <span>Rental Ledger</span>
        </div>
        <h1>{setup ? "Create the admin account" : "Sign in"}</h1>
        {setup && <p className="muted">No accounts exist yet. The first account becomes the administrator.</p>}
        {error && <div className="alert error">{error}</div>}
        {cfg.data.oidc && !setup && (
          <>
            <a className="btn primary block" href="/api/auth/oidc/start">
              Sign in with {cfg.data.oidc.name}
            </a>
            {cfg.data.password_login && <div className="divider">or</div>}
          </>
        )}
        {(cfg.data.password_login || setup) && (
          <>
            {setup && (
              <label>
                Name
                <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
              </label>
            )}
            <label>
              Email
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                autoFocus
              />
            </label>
            <label>
              Password
              <input
                type="password"
                required
                minLength={setup ? 10 : 1}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={setup ? "new-password" : "current-password"}
              />
            </label>
            <button className="btn primary block" disabled={busy}>
              {busy ? "…" : setup ? "Create account" : "Sign in"}
            </button>
          </>
        )}
      </form>
    </div>
  );
}
