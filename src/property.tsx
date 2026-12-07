/**
 * Property scope: every app page lives under /<property slug>/… (or /all/… for the pages that can add up every
 * property), inside the portfolio's /<portfolio slug>/ basename. The shell reads the scope from the URL; pages get it from
 * useProperty() and build links with useScopedPath(). The portfolio's settings stay at /settings. A numeric segment is an
 * old property id (from /p/<id>/… links) and is redirected to the slug.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { matchPath, Navigate, useLocation, useNavigate, useParams } from "react-router";
import type { Property } from "./api.ts";
import { PropertyCtx, useProperty, useSession, type PropertyScope } from "./hooks.ts";
import { ALL_PAGES, propertyFor, propertySettingsPath, scopePath } from "./scope.ts";
import { openPortfolio, portfolioKey } from "./portfolio.ts";

// Per portfolio: property ids belong to one portfolio.
const SCOPE_KEY = portfolioKey("property-scope");
const LAST_KEY = portfolioKey("property-last");
const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage unavailable */
  }
};

/**
 * The scope to use when the URL doesn't say: the last one opened, else the first active property. Archived
 * properties open by URL but never become the default.
 */
function remembered(properties: Property[]) {
  const active = properties.filter((p) => !p.archived);
  const known = (k: string | null): k is string => k != null && active.some((p) => String(p.id) === k);
  const last = read(LAST_KEY);
  const single = known(last) ? Number(last) : ((active[0] ?? properties[0])?.id ?? 0);
  const many = active.length > 1;
  const stored = read(SCOPE_KEY);
  const key = stored === "all" && many ? "all" : known(stored) ? stored : String(single);
  return { key, single, many };
}

/** The URL segment for a scope key (an id or "all"). */
const segmentFor = (properties: Property[], key: string) =>
  key === "all" ? "all" : (properties.find((p) => String(p.id) === key)?.slug ?? key);

export function PropertyProvider({ children }: { children: ReactNode }) {
  const { overview } = useSession();
  const { pathname } = useLocation();
  const urlSeg = matchPath("/:seg/*", pathname)?.params.seg ?? null;
  const inUrl = propertyFor(overview.properties, urlSeg);
  const urlKey = inUrl ? String(inUrl.id) : urlSeg === "all" ? "all" : null;
  const value = useMemo<PropertyScope>(() => {
    const d = remembered(overview.properties);
    const key = urlKey && (urlKey !== "all" || d.many) ? urlKey : d.key;
    const property = key === "all" ? null : (overview.properties.find((p) => String(p.id) === key) ?? null);
    const id = property?.id ?? null;
    const segment = segmentFor(overview.properties, key);
    const single = id ?? d.single;
    return {
      key,
      segment,
      id,
      property,
      single,
      settingsPath: propertySettingsPath(segmentFor(overview.properties, String(single))),
      many: d.many,
      qs: `property_id=${key}`,
      path: (to: string) => scopePath(segment, to),
    };
  }, [overview.properties, urlKey]);
  useEffect(() => {
    if (urlKey !== value.key) return; // only remember a scope that was actually opened
    write(SCOPE_KEY, value.key);
    if (value.id != null) write(LAST_KEY, String(value.id));
  }, [urlKey, value.key, value.id]);
  return <PropertyCtx.Provider value={value}>{children}</PropertyCtx.Provider>;
}

/**
 * Wraps the /:seg/* routes. An old id goes to the property's slug; a segment that is no property is an old page
 * address (/transactions?…) and goes to that page of the remembered property; and a page that needs one property
 * opened in the all-properties view goes to the last property used.
 */
export function ScopeGuard({ children }: { children: ReactNode }) {
  const scope = useProperty();
  const { overview } = useSession();
  const params = useParams();
  const loc = useLocation();
  if (!overview.properties.length) return <Navigate to="/settings/properties" replace />;
  const seg = params.seg ?? "";
  if (seg !== "all" && !propertyFor(overview.properties, seg)) return <LegacyRedirect />;
  const rest = params["*"] ?? "";
  const want =
    scope.key === "all" && !ALL_PAGES.has(rest.split("/")[0]!)
      ? segmentFor(overview.properties, String(scope.single))
      : scope.segment;
  if (seg !== want) return <Navigate to={`/${want}${rest ? `/${rest}` : ""}${loc.search}${loc.hash}`} replace />;
  return children;
}

/**
 * Old addresses: /transactions?… (before properties) → /<property>/transactions?…, and /p/<id>/… (before readable
 * slugs) → /<that property's slug>/….
 */
export function LegacyRedirect() {
  const scope = useProperty();
  const loc = useLocation();
  const old = matchPath("/p/:seg/*", loc.pathname);
  const path = old
    ? `/${old.params.seg}${old.params["*"] ? `/${old.params["*"]}` : ""}`
    : scope.path(loc.pathname === "/review" ? "/todo" : loc.pathname);
  return <Navigate to={`${path}${loc.search}${loc.hash}`} replace />;
}

/**
 * Where a page opened in another portfolio should land: the same settings or help page; else the same page across
 * all its properties when that page has an all-properties view (one property: the guard narrows it), else its
 * overview. Never a property remembered from this portfolio: the ids and slugs belong to this one.
 */
function pathInOtherPortfolio(pathname: string) {
  const [first = "", rest = ""] = pathname.replace(/^\//, "").split(/\/(.*)/s);
  if (first === "settings" || first === "help") return pathname;
  const page = rest.split("/")[0]!;
  return ALL_PAGES.has(page) && page ? `/all/${page}` : "/all";
}

/**
 * The shell's "you are here": one button that always names the portfolio and the property (or All properties), and
 * opens a panel to switch. Its top half is this portfolio's properties; under "Switch portfolio" are the login's other
 * portfolios (a full page load into one, `pathInOtherPortfolio`). With nothing to switch to it's a plain label.
 */
export function PropertySwitcher({ className }: { className?: string }) {
  const scope = useProperty();
  const { overview, portfolio, portfolios } = useSession();
  const navigate = useNavigate();
  const loc = useLocation();
  const [open, setOpen] = useState(false);
  // Opened from the keyboard: focus moves into the panel (a mouse click leaves it on the button, no focus ring).
  const [byKeyboard, setByKeyboard] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const others = portfolios.filter((p) => !p.archived && p.slug !== portfolio.slug);
  // Archived properties only while one is open, as the way back.
  const options = overview.properties.filter((p) => !p.archived || p.id === scope.id);
  const canSwitch = options.length > 1 || scope.many || others.length > 0;
  const here = scope.key === "all" ? "All properties" : (scope.property?.name ?? "");

  useEffect(() => {
    if (!open) return;
    const items = () => [...(box.current?.querySelectorAll<HTMLElement>(".scope-pop [role^=menuitem]") ?? [])];
    if (byKeyboard) (items().find((el) => el.getAttribute("aria-checked") === "true") ?? items()[0])?.focus();
    const away = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        button.current?.focus();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const list = items();
      const at = list.indexOf(document.activeElement as HTMLElement);
      const next = e.key === "ArrowDown" ? (at + 1) % list.length : (at - 1 + list.length) % list.length;
      list[next]?.focus();
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", keys);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", keys);
    };
  }, [open, byKeyboard]);

  const label = (
    <>
      <span className="scope-portfolio">
        {portfolio.name}
        {portfolio.viewing ? " · read-only" : ""}
      </span>
      <span className="scope-property">{here}</span>
    </>
  );
  if (!canSwitch)
    return (
      <div className={`scope-switcher ${className ?? ""}`}>
        <div className="scope-current">{label}</div>
      </div>
    );

  const goProperty = (key: string) => {
    setOpen(false);
    if (key === scope.key) return;
    const rest = matchPath("/:seg/*", loc.pathname)?.params["*"] ?? "";
    const seg = segmentFor(overview.properties, key);
    // Stay on the same page (and filters) when it exists for the new choice, else open its overview.
    const keep = key !== "all" || ALL_PAGES.has(rest.split("/")[0]!);
    void navigate(keep && rest ? `/${seg}/${rest}${loc.search}` : `/${seg}`);
  };
  const item = (key: string, name: string, note?: string) => (
    <button
      key={key}
      type="button"
      role="menuitemradio"
      aria-checked={scope.key === key}
      className="menu-item scope-item"
      onClick={() => goProperty(key)}
    >
      <span className="scope-check" aria-hidden="true">
        {scope.key === key ? "✓" : ""}
      </span>
      <span className="grow">{name}</span>
      {note && <span className="muted">{note}</span>}
    </button>
  );

  return (
    <div className={`scope-switcher ${className ?? ""}`} ref={box}>
      <button
        ref={button}
        type="button"
        className="scope-current scope-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${portfolio.name}, ${here}. Switch property or portfolio`}
        onClick={(e) => {
          setByKeyboard(e.detail === 0);
          setOpen((o) => !o);
        }}
      >
        {label}
        <span className="scope-chevron" aria-hidden="true" />
      </button>
      {open && (
        <div className="scope-pop" role="menu" aria-label="Switch property or portfolio">
          <div className="scope-pop-title" role="presentation">
            Properties in {portfolio.name}
          </div>
          {options.map((p) => item(String(p.id), p.name, p.archived ? "archived" : undefined))}
          {scope.many && item("all", "All properties", "added together")}
          {others.length > 0 && (
            <>
              <div className="scope-pop-sep" role="separator" />
              <div className="scope-pop-title" role="presentation">
                Switch portfolio
              </div>
              {others.map((b) => (
                <button
                  key={b.slug}
                  type="button"
                  role="menuitem"
                  className="menu-item scope-item"
                  onClick={() => openPortfolio(b.slug, pathInOtherPortfolio(loc.pathname))}
                >
                  <span className="grow">
                    {b.name}
                    {b.property_count != null && (
                      <span className="muted">
                        {" "}
                        · {b.property_count} {b.property_count === 1 ? "property" : "properties"}
                      </span>
                    )}
                  </span>
                  <span className="muted" aria-hidden="true">
                    →
                  </span>
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
