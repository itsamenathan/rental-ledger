# Observability

Logs and traces are set up in `server/telemetry.ts`. Logs are pino JSON lines (see the CLAUDE.md logging note). This
page covers traces: what a trace contains, the names its spans and attributes use, and how to search them.

## What a trace shows

A trace should answer, in this order: why was this request slow, why did it fail, and who or what was it for.

```
GET /api/todo                          server span: route, status, user, portfolio, operation, SQL totals
└─ op get_todo                         one per operation, REST and MCP alike (operations/run.ts `traced`)
   ├─ todo.recurring                   parts of an operation that fans out (`withSpan`)
   ├─ todo.entries
   ├─ todo.manager
   │  ├─ manager.paperwork             reading and parsing a property's saved statements and invoices
   │  ├─ manager.context
   │  └─ manager.month                 one per saved month, with app.month
   │     └─ sqlite SELECT              only statements slower than TRACE_SQL_SLOW_MS, or that failed
   ├─ todo.occupancy
   ├─ todo.state_tax
   ├─ todo.duplicates
   └─ todo.receipts
```

`GET /api/todo/list` (the To do page, op `get_todo_list`) has the same sections, plus `todo.entry_rows` and
`todo.duplicate_rows` for the rows it lists.

Every span of ours counts the SQL that ran inside it, its children's included (`app.db.query_count`,
`app.db.time_ms`). A span whose duration is much longer than its `app.db.time_ms` spent that time in JavaScript. A
high query count with a low total time is usually the same query repeated in a loop.

Roots outside a request: `startup.migrate` (once per start, `app.migrations.applied`) and
`scheduler.calendar_refresh` (one per portfolio and tick). SQL outside these and outside requests isn't traced.

A download (backup, zip of receipts) is streamed after its spans have ended: the spans cover preparing it, not sending
it, so a slow backup download shows as a short request.

## Adding spans

- Operations: nothing to do. Both adapters wrap each one in `traced(op, …)`, and `server/telemetry.test.ts` checks
  that every operation, over REST and MCP, gets its span.
- A service that runs several independent parts wraps each in `withSpan("<area>.<part>", attrs, fn)`, as
  `services/todo.ts` does (`check(…)`). Do this where an operation fans out, not in every function. Current ones:
  `todo.*`, `overview.todo` (one per property), `manager.paperwork`, `manager.context`, `manager.month`,
  `import.match`,
  `import.match_payouts`, `backup.restore.unpack`, `backup.restore.safety_copy`.
- Background work outside a request: a root `withSpan("scheduler.<job>" | "startup.<step>", …)`.

`withSpan` works for sync and async functions. An error thrown inside it is recorded: a 4xx (an `AppError` under 500
or a `ZodError`) as `app.error` with the status left unset, anything else as an exception with an error status.

## Attributes

OTel's standard names where one exists (`http.*`, `url.path`, `db.system.name`, `db.operation.name`,
`db.query.text`, `enduser.id`). Ours are under `app.`:

| Attribute                                | On                     | Value                                                 |
| ---------------------------------------- | ---------------------- | ----------------------------------------------------- |
| `app.operation`                          | server span, `op`      | the operation's name (`search_transactions`)          |
| `app.portfolio.id`, `app.portfolio.slug` | server span (`op`: id) | the request's portfolio                               |
| `app.property.id`, `app.property.name`   | `op`, sections         | the operation's property, or `all`                    |
| `app.readonly`                           | `op`                   | whether the operation only reads                      |
| `app.result.count`                       | `op`                   | the answer's list length (or its first list field's)  |
| `app.error`                              | server span, `op`      | why it was refused: the message, or zod's field paths |
| `app.db.query_count`, `app.db.time_ms`   | every span of ours     | SQL run inside it                                     |
| `app.via`                                | server span            | `web`, `api` or `mcp`                                 |
| `app.month`, `app.rows`, `app.files`, …  | sections               | what the section worked on                            |

Never recorded: emails, amounts, request bodies, or SQL parameter values. `app.error` keeps zod's messages and field
paths, not the value sent.

## Settings

| Variable                       | Effect                                                                 |
| ------------------------------ | ---------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT`  | turns on traces, sent over OTLP/HTTP                                   |
| `OTEL_TRACES_EXPORTER=console` | print spans to stdout instead (local debugging, no collector)          |
| `OTEL_TRACES_EXPORTER=none`    | traces off                                                             |
| `TRACE_SQL_SLOW_MS`            | default `5`. SQL at least this slow gets a span. `0` = every statement |

## From the app to a trace

Every API response has a W3C `traceresponse` header (`00-<trace id>-<span id>-01`). When the server fails (a 5xx),
the app's error message ends with `(ref abcd1234)`, the first 8 characters of the trace id.

## Searching in HyperDX

Filter the traces source on `ServiceName = 'rental-ledger'`, then:

- A failure the app showed: `TraceId:abcd1234*`.
- Slowest operations: `SpanName:op*`, sorted by duration.
- Repeated queries: `SpanAttributes.app.db.query_count:>100`.
- One portfolio's activity: `SpanAttributes.app.portfolio.slug:<slug>`.
- Refusals: `SpanAttributes.app.error:*`.
- Agents only: `SpanAttributes.app.via:mcp`.
