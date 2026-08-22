import { z } from "zod";
import type { KeepitaliveClient } from "./client.js";

/**
 * One MCP tool, mapped onto one v1 endpoint.
 *
 * `scope` is the API-key scope the endpoint enforces; the server checks it
 * against the key's real scopes at startup so a tool the key cannot use is
 * never offered. `destructive` marks the tools that remove data — those need
 * mode=full on top of a scoped key, because a key wide enough to delete is not
 * by itself a decision to let an agent delete.
 */
export interface ToolDef {
  name: string;
  title: string;
  description: string;
  scope: string | null;
  readOnly: boolean;
  destructive?: boolean;
  inputSchema: z.ZodRawShape;
  run(client: KeepitaliveClient, args: Record<string, any>): Promise<unknown>;
}

const monitorRef = z
  .string()
  .describe(
    "Monitor reference from list_monitors — the `id` field, a 20-character hex string " +
      "such as a2a0d49e5ee3468cb67b. `id` and `monitor_ref` are the same value. Always " +
      "copy it from a listing; it is not derived from the monitor's name.",
  );

/**
 * Incident and trigger ids come back from the API as JSON *numbers*, not
 * strings, so a model copying `"id": 8128` out of a listing passes a number and
 * a string-only schema rejects it before the call is ever made. Accepting both
 * costs nothing — the value is only ever interpolated into a path.
 */
const numericRef = z.union([z.string(), z.number()]);
const incidentRef = numericRef.describe(
  "Incident id from list_incidents or list_open_incidents (a number, e.g. 8128)",
);
const triggerRef = numericRef.describe("Trigger id from list_triggers (a number)");
const limit = z.number().int().min(1).max(200).optional().describe("Max rows to return");
const before = z
  .string()
  .optional()
  .describe("Keyset cursor: return rows older than this ISO-8601 timestamp");

/**
 * Reuse the same key when retrying a call whose outcome you did not see.
 *
 * The server generates a fresh key per invocation, which makes a *transport*
 * retry safe but does nothing for a retry the model decides to make: that is a
 * new invocation and gets a new key. Supplying a stable value is the only way
 * to make "the call timed out, try again" safe.
 */
const idempotencyKey = z
  .string()
  .max(200)
  .optional()
  .describe(
    "Optional. Pass the SAME value when retrying a call that failed without a clear " +
      "outcome (timeout, connection error) — the server replays the first response " +
      "instead of creating a second copy. Reusing a key with a different payload is " +
      "rejected. Omit it for a genuinely new action.",
  );

/**
 * Monitor configuration accepted by both create and update.
 *
 * The v1 create route validates the body against the fields its request struct
 * declares and rejects anything else, so an invented field is a 400 rather than
 * a silent no-op. Keeping one shape for both routes is what stops this list
 * drifting from the API — the two endpoints accept nearly the same set, and the
 * differences (`type` on create, `badge_enabled` on update) are stated at the
 * call site.
 */
const monitorConfig = {
  url: z.string().optional().describe("Target URL for http/browser/api monitors"),
  host: z.string().optional().describe("Hostname for ping/tcp/game monitors"),
  port: z.number().int().optional().describe("Port for tcp/game monitors"),
  interval_sec: z
    .number()
    .int()
    .optional()
    .describe(
      "Seconds between checks. Must be one of 15, 30, 60, 120, 300, 600, 1800, 3600, " +
        "86400 and at or above the plan minimum from get_account.",
    ),
  threshold_ms: z
    .number()
    .int()
    .optional()
    .describe("Response time above which the monitor is DEGRADED"),
  public_label: z.string().optional().describe("Name shown on public status pages"),

  // HTTP / API
  check_method: z.string().optional().describe("HTTP method, e.g. GET, POST, HEAD"),
  http_body: z.string().optional().describe("Request body to send"),
  http_content_type: z.string().optional(),
  expected_statuses: z
    .array(z.number().int())
    .optional()
    .describe("Status codes treated as UP; defaults to 2xx"),
  http_header_mode: z.string().optional().describe("How custom_headers combine with defaults"),
  custom_headers: z.record(z.string(), z.string()).optional(),
  http_force_http1: z.boolean().optional(),
  verify_ssl: z.boolean().optional().describe("Fail the check on an invalid certificate"),
  capture_response: z.boolean().optional().describe("Store the response body with each check"),
  capture_response_headers: z.boolean().optional(),
  max_capture_bytes: z.number().int().optional(),
  json_assertions: z.unknown().optional().describe("JSON assertions run against the response"),

  // Keyword matching
  keyword: z.string().optional().describe("Text that must appear in the response"),
  keyword_absent: z.boolean().optional().describe("Invert: fail when the keyword IS present"),
  keyword_regex: z.boolean().optional().describe("Treat keyword as a regular expression"),

  // Heartbeat / cron
  miss_detection: z
    .boolean()
    .optional()
    .describe("false makes this a dormant event receiver that never alerts on silence"),
  heartbeat_grace_sec: z
    .number()
    .int()
    .optional()
    .describe("How long past the expected arrival before a missed beat is DOWN"),
  schedule_expr: z.string().optional().describe("Cron expression for the expected run schedule"),
  schedule_tz: z.string().optional().describe("IANA timezone for schedule_expr, e.g. Europe/Lisbon"),

  // Certificates and domains
  ssl_warn_days: z
    .array(z.number().int())
    .optional()
    .describe("Days before certificate expiry to alert, e.g. [30, 7, 1]"),
  domain_expiry: z.boolean().optional().describe("Also watch domain registration expiry"),
  domain_warn_days: z.array(z.number().int()).optional(),

  // DNS
  dns_host: z.string().optional().describe("Hostname to resolve for dns monitors"),
  dns_record_type: z.string().optional().describe("A, AAAA, CNAME, MX, TXT or NS"),
  dns_record_types: z.array(z.string()).optional(),
  dns_expected_value: z.string().optional().describe("Value the record must resolve to"),
  dns_expected_values: z.array(z.string()).optional(),
  dns_resolvers: z.array(z.string()).optional().describe("Resolvers to query; max 3"),

  // Game servers
  query_players: z.boolean().optional().describe("Capture the live player roster (Maker+)"),
  players_public_mode: z.string().optional().describe("off, masked or full"),
  pop_drop_pct: z.number().int().optional().describe("Population drop percent that is DEGRADED"),
  pop_drop_min: z.number().int().optional(),
  pop_outage_pct: z.number().int().optional(),

  // Alert confirmation
  alert_after_checks: z
    .number()
    .int()
    .optional()
    .describe("Consecutive failing checks required before alerting DOWN"),
  degraded_after_checks: z
    .number()
    .int()
    .optional()
    .describe("Consecutive degraded checks required before alerting DEGRADED"),
} satisfies z.ZodRawShape;

/**
 * Trigger fields shared by create and update.
 *
 * Both routes take these FLAT, not nested under a `config` object. Neither
 * rejects a field it does not know, so an invented wrapper is not an error —
 * it is silently dropped, and the trigger is created with everything inside it
 * missing.
 *
 * `type`, `method`, `headers` and `body` are deliberately absent: type is
 * create-only and immutable, and http_request internals stay app-only.
 */
const triggerConfig = {
  name: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  url: z.string().optional().describe("Webhook destination; must be https"),
  conditions: z
    .unknown()
    .optional()
    .describe(
      "Condition expression gating the fire. Conditions use bare dotted paths; body " +
        "templates wrap the same path in {{ }}. The payload shape differs by monitor " +
        "type - API responses nest under payload.body, heartbeats are flat - and a " +
        "path that does not exist compares as null, which makes != vacuously true. " +
        "Call get_api_guide(search: \"conditions\") before writing one.",
    ),
  retry_delay_sec: z.number().int().optional().describe("Webhook triggers only"),

  // Notify triggers
  notify_title: z.string().optional(),
  notify_channels: z
    .array(z.string())
    .optional()
    .describe("Channels from list_notification_channels; must already be configured"),
  notify_cooldown_sec: z
    .number()
    .int()
    .optional()
    .describe("Rate limit for per-check signal/payload events; transitions are never gated"),
  open_incident: z.boolean().optional().describe("Open an incident when conditions match"),
  incident_classification: z.enum(["degraded", "outage"]).optional(),

  // Which events fire the trigger
  on_down: z.boolean().optional(),
  on_recovered: z.boolean().optional(),
  on_degraded: z.boolean().optional(),
  on_flapping_start: z.boolean().optional(),
  on_flapping_stop: z.boolean().optional(),
  on_maintenance_start: z.boolean().optional(),
  on_maintenance_end: z.boolean().optional(),
  on_signal: z.boolean().optional().describe("Fire on every heartbeat signal"),
  on_payload: z
    .boolean()
    .optional()
    .describe(
      "Fire on a check payload. Requires `conditions` — a payload trigger with none " +
        "is rejected, since it would fire on every single check. Cannot be combined " +
        "with the status-change events above, and only api, heartbeat and game " +
        "monitors produce payloads.",
    ),
} satisfies z.ZodRawShape;

/**
 * Returns the guide sections whose heading matches `search`, or the whole
 * document when nothing is asked for.
 *
 * The guide is ~37KB. Handing all of it back for a question about one field
 * spends most of a model's attention on parts it did not ask about, so a
 * targeted read is the common case and the full read is the fallback.
 */
function guideSections(markdown: string, search: string): string {
  const needle = search.trim().toLowerCase();
  if (!needle) return markdown;

  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  let depth = 0;
  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      // A matched section runs until the next heading at the same level or
      // higher, so sub-sections come along with their parent.
      if (depth && level <= depth) depth = 0;
      if (!depth && heading[2].toLowerCase().includes(needle)) depth = level;
    }
    if (depth) out.push(line);
  }
  if (out.length) return out.join("\n");
  return (
    `No section heading matches ${JSON.stringify(search)}. Call again without ` +
    "`search` to read the whole guide, or try a broader term."
  );
}

/**
 * The OpenAPI document is ~164KB, which is too much to return unasked. Without
 * a search this yields an index — the paths and component names — so the model
 * can ask again for the one it needs.
 */
function schemaSlice(raw: string, search: string): unknown {
  const spec = JSON.parse(raw) as {
    openapi?: string;
    info?: unknown;
    paths?: Record<string, unknown>;
    components?: { schemas?: Record<string, unknown> };
  };
  const paths = spec.paths ?? {};
  const schemas = spec.components?.schemas ?? {};
  const needle = search.trim().toLowerCase();

  if (!needle) {
    return {
      openapi: spec.openapi,
      info: spec.info,
      note:
        "Index only - this document is too large to return whole. Call again with " +
        '`search` set to a path fragment (e.g. "triggers") or a schema name ' +
        '(e.g. "TriggerCreate") to get the full definition.',
      paths: Object.keys(paths),
      schemas: Object.keys(schemas),
    };
  }

  const matchedPaths = Object.fromEntries(
    Object.entries(paths).filter(([key]) => key.toLowerCase().includes(needle)),
  );
  const matchedSchemas = Object.fromEntries(
    Object.entries(schemas).filter(([key]) => key.toLowerCase().includes(needle)),
  );
  if (!Object.keys(matchedPaths).length && !Object.keys(matchedSchemas).length) {
    return {
      note: `Nothing in the contract matches ${JSON.stringify(search)}.`,
      paths: Object.keys(paths),
      schemas: Object.keys(schemas),
    };
  }
  return { paths: matchedPaths, schemas: matchedSchemas };
}

export const TOOLS: ToolDef[] = [
  // ── Discovery ───────────────────────────────────────────────────────
  {
    name: "get_api_guide",
    title: "Read the live API guide or contract",
    description:
      "Reads the KEEPitALIVE documentation from the running API, so it is always current " +
      "rather than a copy baked into this server. `guide` is the curated agent guide " +
      "(safety rules, conventions, worked examples); `schema` is the OpenAPI contract " +
      "(exact field names and types). Call this BEFORE writing a trigger `conditions` " +
      "expression or building a monitor body by hand: the payload shape differs by " +
      "monitor type and the guide is the only place that says how. Both documents are " +
      "large, so pass `search` to get one section instead of all of it. Needs no API key.",
    scope: null,
    readOnly: true,
    inputSchema: {
      document: z
        .enum(["guide", "schema"])
        .optional()
        .describe("guide = agent guide markdown (default); schema = OpenAPI contract"),
      search: z
        .string()
        .optional()
        .describe(
          "Narrow the result: a heading fragment for the guide, or a path/schema name " +
            "for the contract. Omit for the whole guide, or a contract index.",
        ),
    },
    run: async (c, a) => {
      const kind = (a.document ?? "guide") as "guide" | "schema";
      const raw = await c.document(kind);
      const search = String(a.search ?? "");
      return kind === "guide" ? guideSections(raw, search) : schemaSlice(raw, search);
    },
  },

  // ── Account ──────────────────────────────────────────────────────────────
  {
    name: "get_account",
    title: "Get account and key capabilities",
    description:
      "Returns the account plan, this API key's scopes, plan limits (monitor caps, " +
      "minimum check interval) and credit usage. Call this first when you need to know " +
      "whether an action is permitted or affordable before attempting it — for example " +
      "before creating a monitor, to check the account is not already at its cap.",
    scope: null,
    readOnly: true,
    inputSchema: {},
    run: (c) => c.request("GET", "/me"),
  },

  // ── Monitors: read ───────────────────────────────────────────────────────
  {
    name: "list_monitors",
    title: "List monitors",
    description:
      "Lists the caller's monitors with their configuration and current status. " +
      "Call this to find a monitor's reference before any per-monitor tool, or to answer " +
      "questions about what is being monitored. Returns a bare array. For a quick " +
      "health-only view across the fleet, prefer get_summary or get_status, which are " +
      "much smaller responses.",
    scope: "monitors:read",
    readOnly: true,
    inputSchema: {
      limit,
      offset: z.number().int().min(0).optional(),
      scope: z
        .enum(["owned", "shared", "all"])
        .optional()
        .describe("Which monitors to include; defaults to owned"),
    },
    run: (c, a) => c.request("GET", "/monitors", { query: a }),
  },
  {
    name: "get_monitor",
    title: "Get one monitor",
    description:
      "Full configuration and current state for a single monitor, including check " +
      "interval, target, thresholds and any open incident. Call this when you need a " +
      "monitor's settings before changing them, or to explain why a monitor is in its " +
      "current state.",
    scope: "monitors:read",
    readOnly: true,
    inputSchema: { monitor_ref: monitorRef },
    run: (c, a) => c.request("GET", `/monitors/${encodeURIComponent(a.monitor_ref)}`),
  },
  {
    name: "get_monitor_checks",
    title: "Get recent checks for a monitor",
    description:
      "The raw recent check history for one monitor: timestamp, status, response time, " +
      "and the error for failed checks. This is the tool for diagnosing *why* something " +
      "went down or is slow — status alone will not tell you. Paginate with `before`. " +
      "For heartbeat and cron monitors each row also carries `duration_ms`, how long that " +
      "run took when the job bracketed it with /start — that is the field to read for " +
      "'how long did the job take?', not `latency_ms`. The captured response body is " +
      "never returned here; `payload_kind` only names what was captured.",
    scope: "monitors:read",
    readOnly: true,
    inputSchema: { monitor_ref: monitorRef, limit, before },
    run: (c, a) =>
      c.request("GET", `/monitors/${encodeURIComponent(a.monitor_ref)}/checks`, {
        query: { limit: a.limit, before: a.before },
      }),
  },
  {
    name: "get_monitor_activity",
    title: "Get a monitor's change history",
    description:
      "Field-level audit log of configuration changes to one monitor — who changed what, " +
      "when, and from which value to which. Call this when a monitor's behaviour changed " +
      "and you need to know whether a config edit explains it.",
    scope: "monitors:read",
    readOnly: true,
    inputSchema: { monitor_ref: monitorRef, limit, before },
    run: (c, a) =>
      c.request("GET", `/monitors/${encodeURIComponent(a.monitor_ref)}/activity`, {
        query: { limit: a.limit, before: a.before },
      }),
  },
  {
    name: "get_activity",
    title: "Get account activity feed",
    description:
      "Account-wide audit feed across all monitors, plus billing and API-key events. " +
      "Filterable by source (`via`), event kind, and date range. Call this to answer " +
      "'what changed recently' at the account level rather than for one monitor.",
    scope: "monitors:read",
    readOnly: true,
    inputSchema: {
      limit,
      before,
      via: z.string().optional().describe("Filter by origin, e.g. api, app, system"),
      kind: z.string().optional().describe("Filter by event kind"),
      from: z.string().optional().describe("ISO-8601 start of range"),
      to: z.string().optional().describe("ISO-8601 end of range"),
    },
    run: (c, a) => c.request("GET", "/activity", { query: a }),
  },
  {
    name: "get_summary",
    title: "Get fleet health summary",
    description:
      "One-call account health: counts by status, open incidents, and monitors needing " +
      "attention. Call this first for any broad 'is everything OK?' question — it is one " +
      "small request instead of listing every monitor.",
    scope: "monitors:read",
    readOnly: true,
    inputSchema: {},
    run: (c) => c.request("GET", "/summary"),
  },
  {
    name: "get_status",
    title: "Get live status of all monitors",
    description:
      "Thin list of every monitor's current status with no configuration — the cheapest " +
      "way to see live state. Use this rather than list_monitors when you only care " +
      "about up/down/degraded.",
    scope: "monitors:read",
    readOnly: true,
    inputSchema: {},
    run: (c) => c.request("GET", "/status"),
  },
  {
    name: "list_notification_channels",
    title: "List notification channels",
    description:
      "The notification channels configured on this account, with the references needed " +
      "to enable or disable them per monitor. Channel setup itself is app-only; this is " +
      "discovery for update_monitor_notifications.",
    scope: "monitors:read",
    readOnly: true,
    inputSchema: {},
    run: (c) => c.request("GET", "/notification-channels"),
  },
  {
    name: "get_monitor_notifications",
    title: "Get per-monitor notification settings",
    description:
      "Which states (OK, DOWN, DEGRADED, TRIGGER) currently notify on which channels for " +
      "one monitor. Call this before update_monitor_notifications so you change only what " +
      "you intend — the update replaces settings rather than merging them.",
    scope: "monitors:read",
    readOnly: true,
    inputSchema: { monitor_ref: monitorRef },
    run: (c, a) =>
      c.request("GET", `/monitors/${encodeURIComponent(a.monitor_ref)}/notifications`),
  },

  // ── Monitors: write ──────────────────────────────────────────────────────
  {
    name: "create_monitor",
    title: "Create a monitor",
    description:
      "Creates a monitor. New monitors are created PAUSED unless you pass active=true — " +
      "prefer leaving it paused and activating with set_monitor_active once the " +
      "configuration is confirmed correct. Check get_account first: activation is capped " +
      "by plan and credits, and a create that exceeds the inventory cap is rejected. " +
      "There is no group field here — create the monitor, then file it with " +
      "set_monitor_group.",
    scope: "monitors:write",
    readOnly: false,
    inputSchema: {
      name: z.string().min(1).max(128),
      type: z
        .enum(["http", "browser", "ping", "tcp", "heartbeat", "game", "dns", "api"])
        .describe("Monitor type"),
      active: z
        .boolean()
        .optional()
        .describe("true starts checking immediately; omitted means created paused"),
      ...monitorConfig,
      idempotency_key: idempotencyKey,
    },
    run: (c, a) => c.request("POST", "/monitors", { body: a }),
  },
  {
    name: "update_monitor",
    title: "Update a monitor's configuration",
    description:
      "Changes settings on an existing monitor. Only the fields you pass are modified. " +
      "To pause or resume, use set_monitor_active instead — the field is `active`, and " +
      "there is no `paused` field. To change its group, use set_monitor_group. Read " +
      "get_monitor first when editing a monitor you did not just create: interval changes " +
      "are owner-only and plan-validated, and an unknown field is rejected outright.",
    scope: "monitors:write",
    readOnly: false,
    inputSchema: {
      monitor_ref: monitorRef,
      name: z.string().min(1).max(128).optional(),
      ...monitorConfig,
      badge_enabled: z
        .boolean()
        .optional()
        .describe("Serve this monitor's public embeddable status badge"),
    },
    run: (c, a) => {
      const { monitor_ref, ...body } = a;
      return c.request("PATCH", `/monitors/${encodeURIComponent(monitor_ref)}`, { body });
    },
  },
  {
    name: "set_monitor_active",
    title: "Pause or resume a monitor",
    description:
      "Activates or pauses a monitor. Pausing stops checks and suppresses alerts — use it " +
      "for planned maintenance so a deliberate outage does not page anyone. Activating is " +
      "capped by the plan's active-monitor limit and available credits.",
    scope: "monitors:write",
    readOnly: false,
    inputSchema: {
      monitor_ref: monitorRef,
      active: z.boolean().describe("true resumes checking, false pauses it"),
    },
    run: (c, a) =>
      c.request("PATCH", `/monitors/${encodeURIComponent(a.monitor_ref)}`, {
        body: { active: a.active },
      }),
  },
  {
    name: "set_monitor_group",
    title: "Move a monitor into a group",
    description: "Assigns a monitor to a group, or clears its group when group_ref is null.",
    scope: "monitors:write",
    readOnly: false,
    inputSchema: {
      monitor_ref: monitorRef,
      group_ref: z.string().nullable().describe("Target group, or null to ungroup"),
    },
    run: (c, a) =>
      c.request("PATCH", `/monitors/${encodeURIComponent(a.monitor_ref)}/group`, {
        body: { group_ref: a.group_ref },
      }),
  },
  {
    name: "update_monitor_notifications",
    title: "Update per-monitor notification settings",
    description:
      "Sets which states notify on which channels for one monitor. This replaces the " +
      "current settings rather than merging, so read get_monitor_notifications first and " +
      "send the full intended state.",
    scope: "monitors:write",
    readOnly: false,
    inputSchema: {
      monitor_ref: monitorRef,
      settings: z.record(z.string(), z.any()).describe("Notification settings object"),
    },
    run: (c, a) =>
      c.request("PATCH", `/monitors/${encodeURIComponent(a.monitor_ref)}/notifications`, {
        body: a.settings,
      }),
  },
  {
    name: "delete_monitor",
    title: "Delete a monitor",
    description:
      "Permanently deletes a monitor and its history. This cannot be undone. To stop " +
      "checks temporarily, use set_monitor_active with active=false instead.",
    scope: "monitors:write",
    readOnly: false,
    destructive: true,
    inputSchema: { monitor_ref: monitorRef },
    run: (c, a) => c.request("DELETE", `/monitors/${encodeURIComponent(a.monitor_ref)}`),
  },

  // ── Incidents ────────────────────────────────────────────────────────────
  {
    name: "list_incidents",
    title: "List incidents",
    description:
      "Incidents across all monitors, newest first. Call this for incident history and " +
      "postmortem questions; for 'what is broken right now', use list_open_incidents.",
    scope: "incidents:read",
    readOnly: true,
    inputSchema: {
      limit,
      since: z.string().optional().describe("ISO-8601 lower bound on incident start"),
    },
    run: (c, a) => c.request("GET", "/incidents", { query: a }),
  },
  {
    name: "list_open_incidents",
    title: "List currently open incidents",
    description:
      "Only incidents that are still open — the active problem list. Call this to answer " +
      "'what is broken right now' or before opening a new incident, since a monitor can " +
      "hold only one open incident at a time.",
    scope: "incidents:read",
    readOnly: true,
    inputSchema: { limit },
    run: (c, a) => c.request("GET", "/incidents/open", { query: a }),
  },
  {
    name: "list_monitor_incidents",
    title: "List one monitor's incidents",
    description:
      "Incident history for a single monitor, filterable by state, classification and " +
      "date range. Call this to establish whether a failure is recurring.",
    scope: "incidents:read",
    readOnly: true,
    inputSchema: {
      monitor_ref: monitorRef,
      limit,
      before,
      state: z.string().optional().describe("Filter by state, e.g. open or resolved"),
      classification: z.string().optional().describe("degraded or outage"),
      from: z.string().optional(),
      to: z.string().optional(),
    },
    run: (c, a) => {
      const { monitor_ref, ...query } = a;
      return c.request("GET", `/monitors/${encodeURIComponent(monitor_ref)}/incidents`, {
        query,
      });
    },
  },
  {
    name: "get_incident",
    title: "Get one incident",
    description: "Full detail for a single incident, including timeline and classification.",
    scope: "incidents:read",
    readOnly: true,
    inputSchema: { incident_ref: incidentRef },
    run: (c, a) => c.request("GET", `/incidents/${encodeURIComponent(a.incident_ref)}`),
  },
  {
    name: "list_incident_comments",
    title: "List comments on an incident",
    description: "The comment thread on one incident — the human context around a failure.",
    scope: "incidents:read",
    readOnly: true,
    inputSchema: { incident_ref: incidentRef },
    run: (c, a) =>
      c.request("GET", `/incidents/${encodeURIComponent(a.incident_ref)}/comments`),
  },
  {
    name: "create_incident",
    title: "Open an incident",
    description:
      "Opens an incident against a monitor. A monitor can have only one open incident at " +
      "a time, so check list_open_incidents first — otherwise this is rejected. Use this " +
      "to record a problem the checks cannot see themselves.",
    scope: "incidents:write",
    readOnly: false,
    inputSchema: {
      monitor_ref: monitorRef,
      title: z.string().min(1),
      description: z.string().optional(),
      classification: z.enum(["degraded", "outage"]).optional(),
      idempotency_key: idempotencyKey,
    },
    run: (c, a) => {
      const { monitor_ref, ...body } = a;
      return c.request("POST", `/monitors/${encodeURIComponent(monitor_ref)}/incidents`, {
        body,
      });
    },
  },
  {
    name: "update_incident",
    title: "Update an incident",
    description:
      "Edits an open incident's title, description or classification — for example " +
      "escalating a degradation to an outage as the picture clarifies.",
    scope: "incidents:write",
    readOnly: false,
    inputSchema: {
      incident_ref: incidentRef,
      title: z.string().optional(),
      description: z.string().optional(),
      classification: z.enum(["degraded", "outage"]).optional(),
    },
    run: (c, a) => {
      const { incident_ref, ...body } = a;
      return c.request("PATCH", `/incidents/${encodeURIComponent(incident_ref)}`, { body });
    },
  },
  {
    name: "close_incident",
    title: "Close an incident",
    description:
      "Marks an incident resolved. Only close an incident when the underlying problem is " +
      "actually fixed — check the monitor's current status first; closing one while the " +
      "monitor is still down will simply reopen on the next failed check.",
    scope: "incidents:write",
    readOnly: false,
    inputSchema: {
      incident_ref: incidentRef,
      resolution: z.string().optional().describe("Optional closing note"),
      idempotency_key: idempotencyKey,
    },
    run: (c, a) =>
      c.request("POST", `/incidents/${encodeURIComponent(a.incident_ref)}/close`, {
        body: a.resolution ? { resolution: a.resolution } : {},
      }),
  },
  {
    name: "add_incident_comment",
    title: "Comment on an incident",
    description:
      "Adds a comment to an incident's thread. Use this to record findings during an " +
      "investigation so the timeline reflects what was learned and when.",
    scope: "incidents:write",
    readOnly: false,
    inputSchema: {
      incident_ref: incidentRef,
      body: z.string().min(1),
      idempotency_key: idempotencyKey,
    },
    run: (c, a) =>
      c.request("POST", `/incidents/${encodeURIComponent(a.incident_ref)}/comments`, {
        body: { body: a.body },
      }),
  },
  {
    name: "delete_incident_comment",
    title: "Delete an incident comment",
    description: "Permanently removes one comment from an incident thread. Cannot be undone.",
    scope: "incidents:write",
    readOnly: false,
    destructive: true,
    inputSchema: {
      incident_ref: incidentRef,
      comment_id: numericRef.describe("Comment id from list_incident_comments (a number)"),
    },
    run: (c, a) =>
      c.request(
        "DELETE",
        `/incidents/${encodeURIComponent(a.incident_ref)}/comments/${encodeURIComponent(a.comment_id)}`,
      ),
  },

  // ── Triggers ─────────────────────────────────────────────────────────────
  {
    name: "list_triggers",
    title: "List a monitor's triggers",
    description:
      "The automation triggers attached to one monitor — webhooks, HTTP requests and " +
      "notify actions, with their conditions and enabled state.",
    scope: "triggers:read",
    readOnly: true,
    inputSchema: { monitor_ref: monitorRef },
    run: (c, a) => c.request("GET", `/monitors/${encodeURIComponent(a.monitor_ref)}/triggers`),
  },
  {
    name: "get_trigger",
    title: "Get one trigger",
    description:
      "Configuration for a single trigger, including its condition expression and notify " +
      "channels. The destination URL, headers, body template and signing secret are " +
      "write-only and are never returned — do not report a webhook's URL from this, and " +
      "do not treat its absence as a misconfigured trigger.",
    scope: "triggers:read",
    readOnly: true,
    inputSchema: { monitor_ref: monitorRef, trigger_id: triggerRef },
    run: (c, a) =>
      c.request(
        "GET",
        `/monitors/${encodeURIComponent(a.monitor_ref)}/triggers/${encodeURIComponent(a.trigger_id)}`,
      ),
  },
  {
    name: "get_trigger_deliveries",
    title: "Get a trigger's delivery log",
    description:
      "Execution history for one trigger: when it fired, what it sent, and whether the " +
      "destination accepted it. Call this when a trigger is suspected of not firing, or " +
      "of firing but failing downstream — the two look identical from the monitor alone.",
    scope: "triggers:read",
    readOnly: true,
    inputSchema: { monitor_ref: monitorRef, trigger_id: triggerRef, limit, before },
    run: (c, a) =>
      c.request(
        "GET",
        `/monitors/${encodeURIComponent(a.monitor_ref)}/triggers/${encodeURIComponent(a.trigger_id)}/deliveries`,
        { query: { limit: a.limit, before: a.before } },
      ),
  },
  {
    name: "set_trigger_enabled",
    title: "Enable or disable a trigger",
    description:
      "Turns one trigger on or off without changing its configuration. Use this to " +
      "silence a noisy automation during an incident rather than deleting it.",
    scope: "triggers:toggle",
    readOnly: false,
    inputSchema: {
      monitor_ref: monitorRef,
      trigger_id: triggerRef,
      enabled: z.boolean(),
    },
    run: (c, a) =>
      c.request(
        "PATCH",
        `/monitors/${encodeURIComponent(a.monitor_ref)}/triggers/${encodeURIComponent(a.trigger_id)}`,
        { body: { enabled: a.enabled } },
      ),
  },
  {
    name: "update_trigger",
    title: "Update a trigger's configuration",
    description:
      "Edits an existing trigger. Only the fields you pass change. A trigger's `type` is " +
      "immutable — create a new one to switch. The HMAC signing secret is server-derived " +
      "and can be neither read nor set here, and `url` is write-only: you can set it, but " +
      "no read tool will echo it back. To only turn a trigger on or off, use " +
      "set_trigger_enabled, which needs a narrower scope.",
    scope: "triggers:write",
    readOnly: false,
    inputSchema: {
      monitor_ref: monitorRef,
      trigger_id: triggerRef,
      ...triggerConfig,
    },
    run: (c, a) => {
      const { monitor_ref, trigger_id, ...body } = a;
      return c.request(
        "PATCH",
        `/monitors/${encodeURIComponent(monitor_ref)}/triggers/${encodeURIComponent(trigger_id)}`,
        { body },
      );
    },
  },
  {
    name: "create_trigger",
    title: "Create a trigger",
    description:
      "Adds an automation trigger to a monitor. Only webhook and notify types can be " +
      "created through the API; HTTP-request triggers are app-only. A webhook needs an " +
      "https `url`; a notify trigger needs `notify_channels` that are already configured " +
      "on the account (see list_notification_channels). Pick at least one event flag " +
      "(on_down, on_recovered, …) or the trigger will never fire — except for on_payload, " +
      "which is exclusive of those and requires `conditions` — read " +
      "get_api_guide(search: \"conditions\") first, because the payload shape depends on " +
      "the monitor type and a wrong path fails silently rather than erroring. The HMAC " +
      "signing secret is derived by the server — do not invent one.",
    scope: "triggers:write",
    readOnly: false,
    inputSchema: {
      monitor_ref: monitorRef,
      type: z.enum(["webhook", "notify"]).describe("Immutable after creation"),
      ...triggerConfig,
      name: z.string().min(1),
      idempotency_key: idempotencyKey,
    },
    run: (c, a) => {
      const { monitor_ref, ...body } = a;
      return c.request("POST", `/monitors/${encodeURIComponent(monitor_ref)}/triggers`, {
        body,
      });
    },
  },
  {
    name: "delete_trigger",
    title: "Delete a trigger",
    description:
      "Permanently removes a trigger and its delivery history. To stop it firing without " +
      "losing the configuration, use set_trigger_enabled instead.",
    scope: "triggers:write",
    readOnly: false,
    destructive: true,
    inputSchema: { monitor_ref: monitorRef, trigger_id: triggerRef },
    run: (c, a) =>
      c.request(
        "DELETE",
        `/monitors/${encodeURIComponent(a.monitor_ref)}/triggers/${encodeURIComponent(a.trigger_id)}`,
      ),
  },

  // ── Groups ───────────────────────────────────────────────────────────────
  {
    name: "list_groups",
    title: "List monitor groups",
    description: "The account's monitor groups and their references.",
    scope: "monitors:read",
    readOnly: true,
    inputSchema: {},
    run: (c) => c.request("GET", "/groups"),
  },
  {
    name: "get_group_status",
    title: "Get a group's aggregate status",
    description:
      "Rolled-up health for one group: per-monitor status plus aggregate uptime over the " +
      "requested window. Call this to answer questions about one client or environment " +
      "rather than the whole account.",
    scope: "monitors:read",
    readOnly: true,
    inputSchema: {
      group_ref: z.string(),
      history_days: z.number().int().min(1).max(90).optional(),
    },
    run: (c, a) =>
      c.request("GET", `/groups/${encodeURIComponent(a.group_ref)}/status`, {
        query: { history_days: a.history_days },
      }),
  },
  {
    name: "create_group",
    title: "Create a monitor group",
    description: "Creates a group that monitors can be filed under.",
    scope: "monitors:write",
    readOnly: false,
    inputSchema: { name: z.string().min(1), idempotency_key: idempotencyKey },
    run: (c, a) => c.request("POST", "/groups", { body: a }),
  },
  {
    name: "update_group",
    title: "Rename a monitor group",
    description: "Changes a group's name. Membership is managed with set_monitor_group.",
    scope: "monitors:write",
    readOnly: false,
    inputSchema: { group_ref: z.string(), name: z.string().min(1) },
    run: (c, a) =>
      c.request("PATCH", `/groups/${encodeURIComponent(a.group_ref)}`, {
        body: { name: a.name },
      }),
  },
  {
    name: "delete_group",
    title: "Delete a monitor group",
    description:
      "Deletes a group. Monitors in it are ungrouped, not deleted, but the grouping is " +
      "lost and cannot be recovered.",
    scope: "monitors:write",
    readOnly: false,
    destructive: true,
    inputSchema: { group_ref: z.string() },
    run: (c, a) => c.request("DELETE", `/groups/${encodeURIComponent(a.group_ref)}`),
  },

  // ── Status pages ─────────────────────────────────────────────────────────
  {
    name: "list_status_pages",
    title: "List status pages",
    description: "The account's status pages with their slugs and visibility.",
    scope: "monitors:read",
    readOnly: true,
    inputSchema: {},
    run: (c) => c.request("GET", "/status-pages"),
  },
  {
    name: "create_status_page",
    title: "Create a status page",
    description:
      "Creates a status page. Pages created through the API are always private — the API " +
      "rejects an attempt to publish, because publishing is a deliberate act that belongs " +
      "in the app. Its public URL slug is generated by the server and returned in the " +
      "response; you cannot choose one. IMPORTANT: scope_type defaults to `all`, which " +
      "puts EVERY monitor on the page. Pass scope_type='custom' with monitor_refs to list " +
      "specific monitors, or scope_type='group' with group_ref.",
    scope: "status_pages:write",
    readOnly: false,
    inputSchema: {
      name: z.string().min(1),
      description: z.string().optional(),
      scope_type: z
        .enum(["all", "group", "custom"])
        .optional()
        .describe(
          "Which monitors appear. Defaults to `all`. `custom` requires monitor_refs and " +
            "is a Maker/Pro feature; `group` requires group_ref.",
        ),
      group_ref: z.string().optional().describe("Required when scope_type is `group`"),
      monitor_refs: z
        .array(z.string())
        .optional()
        .describe("Required when scope_type is `custom`; ignored otherwise"),
      theme: z.enum(["dark", "light"]).optional(),
      idempotency_key: idempotencyKey,
    },
    run: (c, a) => c.request("POST", "/status-pages", { body: a }),
  },
  {
    name: "delete_status_page",
    title: "Delete a status page",
    description:
      "Permanently deletes a status page. Any published URL for it stops working " +
      "immediately, including links others have shared.",
    scope: "status_pages:write",
    readOnly: false,
    destructive: true,
    inputSchema: { slug: z.string() },
    run: (c, a) => c.request("DELETE", `/status-pages/${encodeURIComponent(a.slug)}`),
  },
];
