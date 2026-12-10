/**
 * Logging and tracing.
 *
 * Logs: pino, JSON lines to stdout (LOG_LEVEL, default "info"). Each line carries trace_id/span_id when it was
 * written inside a traced request. With OTEL_LOGS_EXPORTER=otlp, every log line is also sent to the OTLP collector.
 *
 * Traces: on when OTEL_EXPORTER_OTLP_ENDPOINT is set (unless OTEL_TRACES_EXPORTER=none), or with
 * OTEL_TRACES_EXPORTER=console. One server span per API/MCP request, an `op <name>` span per operation
 * (operations/run.ts `traced`), `withSpan` sections below that. SQL is counted on the span it ran in; only statements
 * slower than TRACE_SQL_SLOW_MS get their own. W3C traceparent is honoured and `traceresponse` returned.
 * Conventions: docs/observability.md.
 *
 * Standard OTel env vars apply: OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS, OTEL_SERVICE_NAME,
 * OTEL_RESOURCE_ATTRIBUTES. Nothing is exported unless configured; the CLI never exports.
 */
import { Writable } from "node:stream";
import {
  context,
  createContextKey,
  INVALID_SPAN_CONTEXT,
  logs,
  propagation,
  SeverityNumber,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Attributes,
  type Span,
  type SpanOptions,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { detectResources, envDetector, resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import {
  BatchSpanProcessor,
  ConsoleSpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";
import type { MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import pino from "pino";

const env = process.env;
const SERVICE_NAME = env.OTEL_SERVICE_NAME || "rental-ledger";
const otlpConfigured = !!(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
/** On once `initTelemetry` found somewhere to send spans. */
let tracingEnabled = false;
const otelLogsEnabled =
  !!(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT) &&
  (env.OTEL_LOGS_EXPORTER ?? "").split(",").includes("otlp") &&
  env.OTEL_SDK_DISABLED !== "true";

// ---------------------------------------------------------------- logs

const resource = () =>
  resourceFromAttributes({ "service.name": SERVICE_NAME }).merge(detectResources({ detectors: [envDetector] }));

let loggerProvider: LoggerProvider | null = null;
let tracerProvider: TracerProvider | null = null;

const SEVERITY: Record<number, [SeverityNumber, string]> = {
  10: [SeverityNumber.TRACE, "TRACE"],
  20: [SeverityNumber.DEBUG, "DEBUG"],
  30: [SeverityNumber.INFO, "INFO"],
  40: [SeverityNumber.WARN, "WARN"],
  50: [SeverityNumber.ERROR, "ERROR"],
  60: [SeverityNumber.FATAL, "FATAL"],
};

/** Turns pino's JSON lines into OTel log records, linked to the trace they were written in. */
function otelLogStream() {
  loggerProvider = new LoggerProvider({
    resource: resource(),
    processors: [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() })],
  });
  logs.setGlobalLoggerProvider(loggerProvider);
  const otel = loggerProvider.getLogger("rental-ledger");
  return new Writable({
    write(chunk, _enc, done) {
      try {
        const {
          level,
          time,
          msg,
          trace_id,
          span_id,
          pid: _p,
          hostname: _h,
          service: _s,
          ...rest
        } = JSON.parse(String(chunk)) as Record<string, unknown>;
        const attributes: Attributes = {};
        for (const [k, v] of Object.entries(rest))
          attributes[k] = v == null || typeof v !== "object" ? (v as string) : JSON.stringify(v);
        const [severityNumber, severityText] = SEVERITY[level as number] ?? [SeverityNumber.INFO, "INFO"];
        otel.emit({
          severityNumber,
          severityText,
          body: (msg as string) ?? "",
          attributes,
          timestamp: new Date(time as string),
          context:
            typeof trace_id === "string" && typeof span_id === "string"
              ? trace.setSpanContext(context.active(), {
                  traceId: trace_id,
                  spanId: span_id,
                  traceFlags: TraceFlags.SAMPLED,
                  isRemote: false,
                })
              : undefined,
        });
      } catch {
        /* never let telemetry break logging */
      }
      done();
    },
  });
}

/** The app logger. JSON to stdout; also to OTLP when OTEL_LOGS_EXPORTER=otlp. */
export const log = pino(
  {
    level: env.LOG_LEVEL || (env.VITEST ? "silent" : "info"),
    base: { service: SERVICE_NAME },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin() {
      const sc = trace.getActiveSpan()?.spanContext();
      return sc && trace.isSpanContextValid(sc) ? { trace_id: sc.traceId, span_id: sc.spanId } : {};
    },
  },
  otelLogsEnabled
    ? pino.multistream([{ stream: process.stdout }, { stream: otelLogStream() }])
    : pino.destination({ dest: 1, sync: true }),
);

// ---------------------------------------------------------------- traces

const INIT = Symbol.for("rental-ledger.telemetry");
const getTracer = () => trace.getTracer("rental-ledger");

/** A statement at least this slow gets a span of its own (0 = every statement); the rest are only counted. */
const SQL_SLOW_MS = Number(env.TRACE_SQL_SLOW_MS ?? 5) || 0;

/** SQL counted under a span: each of ours adds up what ran inside it, its own and its children's. */
type DbStats = { count: number; ms: number; parent?: DbStats };
const DB_STATS = createContextKey("rental-ledger.db-stats");
/** The request's server span, for attributes learned deeper down (the portfolio, the operation). */
const REQUEST_SPAN = createContextKey("rental-ledger.request-span");

function spanExporter(): SpanExporter | null {
  const kind = env.OTEL_TRACES_EXPORTER ?? "";
  if (env.OTEL_SDK_DISABLED === "true" || kind === "none") return null;
  if (kind === "console") return new ConsoleSpanExporter();
  return otlpConfigured ? new OTLPTraceExporter() : null;
}

/**
 * Start exporting traces if configured. Safe to call more than once (the dev server reloads modules). Tests pass their
 * own exporter, which is used as is, every time.
 */
export function initTelemetry(opts: { spanExporter?: SpanExporter } = {}) {
  const g = globalThis as Record<symbol, unknown>;
  if (g[INIT] && !opts.spanExporter) return;
  g[INIT] = true;
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  const exporter = opts.spanExporter ?? spanExporter();
  if (exporter) {
    trace.disable();
    tracerProvider = new TracerProvider({
      resource: resource(),
      spanProcessors: [
        opts.spanExporter ? new SimpleSpanProcessor({ exporter }) : new BatchSpanProcessor({ exporter }),
      ],
    });
    trace.setGlobalTracerProvider(tracerProvider);
    tracingEnabled = true;
  }
  if (!opts.spanExporter)
    log.info(
      { tracing: tracingEnabled, otel_logs: otelLogsEnabled, endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT || null },
      "telemetry initialised",
    );
}

/** Send every finished span now (tests read them right after a request). */
export async function flushTelemetry() {
  await tracerProvider?.forceFlush();
}

/** Flush and stop exporters (call on shutdown). */
export async function shutdownTelemetry() {
  await Promise.allSettled([tracerProvider?.shutdown(), loggerProvider?.shutdown()]);
}

/**
 * A refusal the caller caused (a 4xx: bad input, not found, not allowed) rather than a fault: the span keeps an unset
 * status and says why in `app.error`. Zod errors give each issue's field path and rule, never the value sent.
 */
function refusal(e: unknown): string | null {
  const err = e as { status?: unknown; name?: unknown; message?: unknown; issues?: unknown };
  if (err?.name === "ZodError" && Array.isArray(err.issues))
    return (err.issues as { path: PropertyKey[]; message: string }[])
      .map((i) => `${i.path.map(String).join(".") || "(input)"}: ${i.message}`)
      .join("; ");
  if (typeof err?.status === "number" && err.status < 500)
    return typeof err.message === "string" ? err.message : `status ${err.status}`;
  return null;
}

/** Spans that already have their error recorded, so a later, vaguer account of it doesn't replace it. */
const recorded = new WeakSet<Span>();

const setRefusal = (span: Span, why: string) => span.setAttribute("app.error", why.slice(0, 1000));

function recordError(span: Span, e: unknown) {
  recorded.add(span);
  const why = refusal(e);
  if (why != null) return void setRefusal(span, why);
  span.recordException(e as Error);
  span.setStatus({ code: SpanStatusCode.ERROR, message: (e as Error)?.message });
}

/** Record an error caught and answered by the caller on the current span (MCP answers a failed tool with a result). */
export function recordSpanError(e: unknown) {
  const span = trace.getActiveSpan();
  if (span) recordError(span, e);
}

/** A refusal known only by its text (the MCP SDK's answer to bad input), unless the span already says why it failed. */
export function recordRefusalText(why: string) {
  const span = trace.getActiveSpan();
  if (span && !recorded.has(span)) setRefusal(span, why);
}

/** A span of ours, current inside `ctx`, that adds up the SQL run inside it. */
function open(name: string, options: SpanOptions, parent = context.active()) {
  const span = getTracer().startSpan(name, options, parent);
  const stats: DbStats = { count: 0, ms: 0, parent: parent.getValue(DB_STATS) as DbStats | undefined };
  return { span, ctx: trace.setSpan(parent, span).setValue(DB_STATS, stats), stats };
}

function close(span: Span, stats: DbStats) {
  if (stats.count)
    span.setAttributes({ "app.db.query_count": stats.count, "app.db.time_ms": Math.round(stats.ms * 100) / 100 });
  span.end();
}

/**
 * Run `fn` inside a child span. Works for sync and async functions; records errors (a 4xx refusal as `app.error`, see
 * `refusal`) and the SQL run inside it (`app.db.query_count`, `app.db.time_ms`).
 */
export function withSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => T): T {
  if (!tracingEnabled) return fn(trace.wrapSpanContext(INVALID_SPAN_CONTEXT));
  const { span, ctx, stats } = open(name, { attributes });
  try {
    const out = context.with(ctx, fn, undefined, span);
    if (out && typeof (out as { then?: unknown }).then === "function")
      return (out as unknown as Promise<unknown>).then(
        (v) => (close(span, stats), v),
        (e) => {
          recordError(span, e);
          close(span, stats);
          throw e;
        },
      ) as T;
    close(span, stats);
    return out;
  } catch (e) {
    recordError(span, e);
    close(span, stats);
    throw e;
  }
}

/** Add attributes to the current request's server span (no-op outside a traced request). */
export function setRequestAttributes(attributes: Attributes) {
  (context.active().getValue(REQUEST_SPAN) as Span | undefined)?.setAttributes(attributes);
}

/**
 * The route pattern that handled the request (e.g. /api/transactions/:id), for low-cardinality span names.
 * Prefers the method-specific handler over ALL-method middleware and catch-alls: the first that matched, since it
 * answered (/api/transactions/similar, not the /api/transactions/:id registered after it).
 */
function routeOf(c: Parameters<MiddlewareHandler>[0]) {
  const routes = matchedRoutes(c);
  const pick =
    routes.find((r) => r.method !== "ALL" && !r.path.endsWith("*")) ?? routes.findLast((r) => !r.path.endsWith("*"));
  return pick?.path ?? "unmatched";
}

/**
 * The request path as it may be logged and traced: an invite link's token is a password until it's used, so
 * /invite/<token> and /api/auth/invites/<token>[/accept] keep only `:token`.
 */
export const loggablePath = (path: string) => path.replace(/^(\/invite|\/api\/auth\/invites)\/[^/]+/, "$1/:token");

/**
 * Hono middleware: a server span + one access-log line per request. The response's `traceresponse` header (W3C) names
 * the trace, so the app can show which one a failure was.
 */
export const httpTelemetry: MiddlewareHandler = async (c, next) => {
  const started = performance.now();
  const parent = propagation.extract(context.active(), Object.fromEntries(c.req.raw.headers));
  const traced = tracingEnabled
    ? open(
        c.req.method,
        {
          kind: SpanKind.SERVER,
          attributes: {
            "http.request.method": c.req.method,
            "url.path": loggablePath(c.req.path),
            "url.scheme": "http",
          },
        },
        parent,
      )
    : null;
  const ctx = traced ? traced.ctx.setValue(REQUEST_SPAN, traced.span) : parent;
  try {
    await context.with(ctx, () => next());
  } finally {
    const route = routeOf(c);
    const status = c.res.status;
    const actor = c.get("actor") as { user: { id: number }; via: string; apiKeyId: number | null } | null | undefined;
    const ms = Math.round((performance.now() - started) * 10) / 10;
    const fields = {
      method: c.req.method,
      route,
      path: loggablePath(c.req.path),
      status,
      duration_ms: ms,
      user_id: actor?.user.id,
      via: actor?.via,
      api_key_id: actor?.apiKeyId ?? undefined,
    };
    const write = () => {
      if (status >= 500) log.error(fields, "request failed");
      else log.info(fields, "request");
    };
    if (traced) {
      const { span, stats } = traced;
      span.updateName(`${c.req.method} ${route}`);
      span.setAttributes({
        "http.route": route,
        "http.response.status_code": status,
        ...(actor ? { "enduser.id": String(actor.user.id), "app.via": actor.via } : {}),
      });
      if (status >= 500) {
        if (c.error) span.recordException(c.error);
        span.setStatus({ code: SpanStatusCode.ERROR });
      } else if (status >= 400) {
        const why = c.error ? refusal(c.error) : null;
        if (why != null) setRefusal(span, why);
      }
      const sc = span.spanContext();
      try {
        const flags = (sc.traceFlags & TraceFlags.SAMPLED).toString(16).padStart(2, "0");
        c.res.headers.set("traceresponse", `00-${sc.traceId}-${sc.spanId}-${flags}`);
      } catch {
        /* a response with immutable headers keeps its own */
      }
      context.with(ctx, write);
      close(span, stats);
    } else write();
  }
};

/**
 * Wrap better-sqlite3 statements so each query is counted on the span it ran in (`app.db.query_count`,
 * `app.db.time_ms`). Only a statement slower than TRACE_SQL_SLOW_MS (default 5 ms; 0 = every one), or one that throws,
 * gets a span of its own. SQL outside traced work (startup outside `startup.migrate`, the CLI) isn't looked at.
 */
export function instrumentSqlite<T extends { prepare: (sql: string) => object }>(client: T): T {
  if (!tracingEnabled) return client;
  const prepare = client.prepare.bind(client);
  client.prepare = ((sql: string) => {
    const stmt = prepare(sql) as Record<string, unknown>;
    const op = sql.trim().split(/\s+/, 1)[0]!.toUpperCase();
    for (const m of ["run", "get", "all", "iterate"] as const) {
      const fn = stmt[m] as ((...a: unknown[]) => unknown) | undefined;
      if (typeof fn !== "function") continue;
      stmt[m] = (...args: unknown[]) => {
        const ctx = context.active();
        const stats = ctx.getValue(DB_STATS) as DbStats | undefined;
        if (!stats) return fn.apply(stmt, args);
        const start = performance.now();
        let failed: unknown = null;
        try {
          return fn.apply(stmt, args);
        } catch (e) {
          failed = e ?? new Error("statement failed");
          throw e;
        } finally {
          const ms = performance.now() - start;
          for (let s: DbStats | undefined = stats; s; s = s.parent) {
            s.count++;
            s.ms += ms;
          }
          if (failed || ms >= SQL_SLOW_MS) {
            const span = getTracer().startSpan(
              `sqlite ${op}`,
              {
                startTime: performance.timeOrigin + start,
                attributes: {
                  "db.system.name": "sqlite",
                  "db.operation.name": op,
                  "db.query.text": sql.slice(0, 2000),
                },
              },
              ctx,
            );
            if (failed) {
              span.recordException(failed as Error);
              span.setStatus({ code: SpanStatusCode.ERROR, message: (failed as Error)?.message });
            }
            span.end(performance.timeOrigin + start + ms);
          }
        }
      };
    }
    return stmt;
  }) as T["prepare"];
  return client;
}
