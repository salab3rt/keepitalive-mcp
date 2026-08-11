import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/**
 * Drives the real server over stdio against a stub API, so these exercise the
 * actual transport, registration and error paths rather than the tool table in
 * isolation.
 */

interface Call {
  method: string;
  url: string;
  auth: string | undefined;
  idempotency: string | undefined;
  body: string;
}

const calls: Call[] = [];
let scopes = ["monitors:read", "monitors:write"];
/** When > 0, the stub answers 429 and decrements — used to test the retry. */
let throttleNext = 0;
let throttleRetryAfter = "1";

/**
 * The scope lattice, read from the backend rather than restated here, so the
 * stub cannot drift from the implications the API actually applies.
 */
function expandScopes(granted: string[]): string[] {
  const source = readFileSync(
    fileURLToPath(new URL("../../api/api_keys.go", import.meta.url)),
    "utf8",
  );
  const block = /scopeImplications = map\[string\]\[\]string\{([\s\S]*?)\n\}/.exec(source);
  assert.ok(block, "could not locate scopeImplications in api/api_keys.go");

  const implies = new Map<string, string[]>();
  for (const [, from, to] of block[1].matchAll(/"([^"]+)":\s*\{([^}]*)\}/g)) {
    implies.set(from, [...to.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  }
  assert.ok(implies.size > 0, "parsed an empty scope lattice; the regex likely broke");

  const seen = new Set<string>();
  const queue = [...granted];
  while (queue.length > 0) {
    const scope = queue.shift()!;
    if (seen.has(scope)) continue;
    seen.add(scope);
    queue.push(...(implies.get(scope) ?? []));
  }
  return [...seen];
}

// The request is recorded and answered only once its body has fully arrived —
// responding earlier would let a test observe `calls` before the body landed.
const api: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    calls.push({
      method: req.method ?? "",
      url: req.url ?? "",
      auth: req.headers.authorization,
      idempotency: req.headers["idempotency-key"] as string | undefined,
      body: Buffer.concat(chunks).toString(),
    });
    res.setHeader("content-type", "application/json");

    if (throttleNext > 0 && !req.url?.startsWith("/api/v1/me")) {
      throttleNext--;
      res.setHeader("retry-after", throttleRetryAfter);
      res.statusCode = 429;
      res.end(JSON.stringify({ code: "rate_limited", error: "rate limit exceeded" }));
      return;
    }

    if (req.url?.startsWith("/api/v1/me")) {
      // Mirrors the real /me: `scopes` as stored, `effective_scopes` as the
      // closure authorization tests. Returning only the stored set here would
      // let the gate look correct while the live API disagreed with it.
      res.end(
        JSON.stringify({
          account: { plan: "pro" },
          key: { scopes, effective_scopes: expandScopes(scopes) },
        }),
      );
      return;
    }
    if (req.url?.startsWith("/api/v1/summary")) {
      res.end(JSON.stringify({ up: 4, down: 1 }));
      return;
    }
    if (req.url?.startsWith("/api/v1/monitors/mon_missing")) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "monitor not found" }));
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/api/v1/monitors")) {
      res.statusCode = 201;
      res.end(JSON.stringify({ id: "mon_new", active: false }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "unstubbed" }));
  });
});

const listening = new Promise<number>((resolve) => {
  api.listen(0, "127.0.0.1", () => resolve((api.address() as { port: number }).port));
});

after(() => api.close());

async function connect(env: Record<string, string> = {}): Promise<Client> {
  const port = await listening;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("./index.js", import.meta.url))],
    env: {
      ...(process.env as Record<string, string>),
      KEEPITALIVE_API_KEY: "kia_live_test",
      KEEPITALIVE_BASE_URL: `http://127.0.0.1:${port}`,
      ...env,
    },
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  return client;
}

/**
 * Runs a test body against a connected client and always closes it.
 *
 * Closing inline at the end of each test leaks the spawned server whenever an
 * assertion throws, and node:test then waits on the live child instead of
 * reporting the failure — a suite that hangs rather than fails is worse than one
 * that fails loudly, since it hides which assertion broke.
 */
async function withClient(
  env: Record<string, string>,
  body: (client: Client) => Promise<void>,
): Promise<void> {
  const client = await connect(env);
  try {
    await body(client);
  } finally {
    await client.close();
  }
}

test("registers tools and authenticates with the key", () =>
  withClient({}, async (client) => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);

  assert.ok(names.includes("get_summary"), "read tool missing");
  assert.ok(names.includes("update_monitor"), "write tool missing for a write-scoped key");
  assert.ok(!names.includes("list_incidents"), "incidents:read not held, tool must be absent");
  assert.ok(!names.includes("delete_monitor"), "destructive tool must need mode=full");

  const me = calls.find((c) => c.url.includes("/me"));
  assert.equal(me?.auth, "Bearer kia_live_test");
  }));

test("a tool call reaches the API and returns its body", () =>
  withClient({}, async (client) => {
  const result = (await client.callTool({ name: "get_summary", arguments: {} })) as {
    content: Array<{ text: string }>;
    isError?: boolean;
  };
  assert.ok(!result.isError);
  assert.deepEqual(JSON.parse(result.content[0].text), { up: 4, down: 1 });
  }));

test("an API error comes back as a readable tool error, not a transport failure", () =>
  withClient({}, async (client) => {
  const result = (await client.callTool({
    name: "get_monitor",
    arguments: { monitor_ref: "mon_missing" },
  })) as { content: Array<{ text: string }>; isError?: boolean };

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /404/);
  assert.match(result.content[0].text, /monitor not found/);
  }));

test("every POST carries an idempotency key even when the caller supplies none", () => {
  scopes = ["monitors:read", "monitors:write", "incidents:write"];
  return withClient({ KEEPITALIVE_MCP_MODE: "full" }, async (client) => {
  calls.length = 0;
  await client.callTool({
    name: "create_incident",
    arguments: { monitor_ref: "mon_1", title: "test" },
  });
  const post = calls.find((c) => c.method === "POST");
  assert.ok(post, "no POST reached the API");
  assert.ok(post.idempotency && post.idempotency.length > 0, "POST sent without Idempotency-Key");
  });
});

test("mode=read leaves no write tool registered", () => {
  scopes = ["monitors:read", "monitors:write"];
  return withClient({ KEEPITALIVE_MCP_MODE: "read" }, async (client) => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  assert.ok(names.includes("get_summary"));
  assert.ok(!names.includes("update_monitor"), "mode=read must withhold writes");
  });
});

/**
 * The v1 create route validates the body against the fields CreateMonitorRequest
 * declares and rejects anything else, so a field this server invents is a 400 at
 * runtime — exactly how `group_ref` failed: plausible, documented elsewhere in
 * the API, and accepted by nothing. Reading the Go struct is what makes this
 * catch drift instead of restating today's list.
 */
function goCreateMonitorFields(): Set<string> {
  const source = readFileSync(
    fileURLToPath(new URL("../../api/monitors.go", import.meta.url)),
    "utf8",
  );
  const struct = /type CreateMonitorRequest struct \{([\s\S]*?)\n\}/.exec(source);
  assert.ok(struct, "could not locate CreateMonitorRequest in api/monitors.go");
  const fields = [...struct[1].matchAll(/json:"([^",]+)/g)].map((m) => m[1]);
  assert.ok(fields.length > 10, `parsed only ${fields.length} fields; the regex likely broke`);
  return new Set(fields);
}

test("create_monitor sends only fields the API's create body accepts", () => {
  scopes = ["monitors:read", "monitors:write"];
  return withClient({}, async (client) => {
  const { tools } = await client.listTools();
  const create = tools.find((t) => t.name === "create_monitor");
  assert.ok(create, "create_monitor not registered");

  const accepted = goCreateMonitorFields();
  const sent = Object.keys(create.inputSchema.properties ?? {}).filter(
    // Lifted into a header before the body is built, so it is never a body field.
    (f) => f !== "idempotency_key",
  );
  const rejected = sent.filter((f) => !accepted.has(f));
  assert.deepEqual(rejected, [], `create_monitor offers fields the API rejects: ${rejected}`);
  });
});

test("monitor type enum matches the types the API accepts", () => {
  scopes = ["monitors:read", "monitors:write"];
  return withClient({}, async (client) => {
  const { tools } = await client.listTools();
  const create = tools.find((t) => t.name === "create_monitor");

  const schema = readFileSync(
    fileURLToPath(new URL("../../api/apiv1_schema.go", import.meta.url)),
    "utf8",
  );
  const declared = /monitorTypes := \[\]any\{([^}]*)\}/.exec(schema);
  assert.ok(declared, "could not locate monitorTypes in api/apiv1_schema.go");
  const want = [...declared[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();

  const got = [...((create!.inputSchema.properties as any)?.type?.enum ?? [])].sort();
  assert.deepEqual(got, want, "monitor type enum has drifted from the API");
  });
});

test("a caller-supplied idempotency key becomes a header, not a body field", () => {
  scopes = ["monitors:read", "monitors:write"];
  return withClient({}, async (client) => {
  calls.length = 0;
  await client.callTool({
    name: "create_monitor",
    arguments: { name: "test", type: "http", url: "https://x.test", idempotency_key: "stable-1" },
  });

  const post = calls.find((c) => c.method === "POST");
  assert.ok(post, "no POST reached the API");
  assert.equal(post.idempotency, "stable-1", "caller's key was not used");
  assert.ok(
    !("idempotency_key" in JSON.parse(post.body)),
    "idempotency_key leaked into the body, which the create route rejects",
  );
  });
});

test("create_status_page sends only fields the API's create body accepts", () => {
  scopes = ["monitors:read", "status_pages:write"];
  return withClient({}, async (client) => {
    const { tools } = await client.listTools();
    const create = tools.find((t) => t.name === "create_status_page");
    assert.ok(create, "create_status_page not registered");

    const source = readFileSync(
      fileURLToPath(new URL("../../api/status_pages.go", import.meta.url)),
      "utf8",
    );
    const struct = /type statusPageRequest struct \{([\s\S]*?)\n\}/.exec(source);
    assert.ok(struct, "could not locate statusPageRequest in api/status_pages.go");
    const accepted = new Set([...struct[1].matchAll(/json:"([^",]+)/g)].map((m) => m[1]));

    // `slug` was the trap here: the server generates the public id itself, so a
    // slug in the body is ignored and the agent reports a URL that does not exist.
    const sent = Object.keys(create.inputSchema.properties ?? {}).filter(
      (f) => f !== "idempotency_key",
    );
    const rejected = sent.filter((f) => !accepted.has(f));
    assert.deepEqual(rejected, [], `create_status_page offers fields the API ignores: ${rejected}`);
  });
});

test("update_trigger sends only fields the trigger PATCH whitelists", () => {
  scopes = ["monitors:read", "triggers:write"];
  return withClient({}, async (client) => {
    const { tools } = await client.listTools();
    const update = tools.find((t) => t.name === "update_trigger");
    assert.ok(update, "update_trigger not registered");

    const source = readFileSync(
      fileURLToPath(new URL("../../api/apiv1.go", import.meta.url)),
      "utf8",
    );
    const block = /triggerPatchV1AllowedFields = map\[string\]bool\{([\s\S]*?)\n\}/.exec(source);
    assert.ok(block, "could not locate triggerPatchV1AllowedFields in api/apiv1.go");
    const accepted = new Set([...block[1].matchAll(/"([^"]+)":/g)].map((m) => m[1]));

    const sent = Object.keys(update.inputSchema.properties ?? {}).filter(
      (f) => f !== "monitor_ref" && f !== "trigger_id",
    );
    const rejected = sent.filter((f) => !accepted.has(f));
    assert.deepEqual(rejected, [], `update_trigger offers fields the API rejects: ${rejected}`);
  });
});

test("create_trigger sends only fields models.Trigger declares", () => {
  // The create route decodes straight into models.Trigger and is not wrapped in
  // withKnownBodyFields, so a wrapper object like `config` is not rejected —
  // it is dropped, and the trigger is created with its url and event flags unset.
  scopes = ["monitors:read", "triggers:write"];
  return withClient({}, async (client) => {
    const { tools } = await client.listTools();
    const create = tools.find((t) => t.name === "create_trigger");
    assert.ok(create, "create_trigger not registered");

    const source = readFileSync(
      fileURLToPath(new URL("../../models/triggers.go", import.meta.url)),
      "utf8",
    );
    const struct = /type Trigger struct \{([\s\S]*?)\n\}/.exec(source);
    assert.ok(struct, "could not locate models.Trigger in models/triggers.go");
    const accepted = new Set([...struct[1].matchAll(/json:"([^",]+)/g)].map((m) => m[1]));
    assert.ok(accepted.size > 10, `parsed only ${accepted.size} fields; the regex likely broke`);

    const sent = Object.keys(create.inputSchema.properties ?? {}).filter(
      (f) => f !== "monitor_ref" && f !== "idempotency_key",
    );
    const rejected = sent.filter((f) => !accepted.has(f));
    assert.deepEqual(rejected, [], `create_trigger offers fields the API drops: ${rejected}`);
  });
});

test("a write scope grants the read tools its scope implies", () => {
  // The API expands triggers:write -> triggers:toggle -> triggers:read before
  // authorizing, so a write-only key really may list and read triggers. Gating
  // on the stored scopes alone withheld those tools from a key that holds them.
  scopes = ["triggers:write"];
  return withClient({}, async (client) => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const tool of ["list_triggers", "get_trigger", "get_trigger_deliveries"]) {
      assert.ok(names.includes(tool), `${tool} withheld from a triggers:write key`);
    }
    assert.ok(names.includes("set_trigger_enabled"), "toggle withheld from a write key");
  });
});

test("a 429 is absorbed by waiting the server's Retry-After", () => {
  scopes = ["monitors:read", "monitors:write"];
  return withClient({}, async (client) => {
    calls.length = 0;
    throttleNext = 1;
    throttleRetryAfter = "1";

    const result = (await client.callTool({ name: "get_summary", arguments: {} })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    assert.ok(!result.isError, `429 reached the model: ${result.content?.[0]?.text}`);
    assert.deepEqual(JSON.parse(result.content[0].text), { up: 4, down: 1 });
    assert.equal(
      calls.filter((c) => c.url.includes("/summary")).length,
      2,
      "expected exactly one retry after the 429",
    );
  });
});

test("a retried POST reuses its idempotency key", () => {
  // The retry re-sends the same request, so it must carry the same key —
  // otherwise the retry the client performs is the double-create the key exists
  // to prevent.
  scopes = ["monitors:read", "monitors:write"];
  return withClient({}, async (client) => {
    calls.length = 0;
    throttleNext = 1;
    throttleRetryAfter = "1";

    await client.callTool({
      name: "create_monitor",
      arguments: { name: "retry", type: "http", url: "https://x.test" },
    });
    const posts = calls.filter((c) => c.method === "POST");
    assert.equal(posts.length, 2, "expected the POST to be retried once");
    assert.ok(posts[0].idempotency, "first POST had no Idempotency-Key");
    assert.equal(posts[0].idempotency, posts[1].idempotency, "retry used a different key");
  });
});

test("a persistent 429 becomes a readable error, not an outage report", () => {
  scopes = ["monitors:read", "monitors:write"];
  return withClient({}, async (client) => {
    throttleNext = 2; // fail the call and its retry
    throttleRetryAfter = "1";

    const result = (await client.callTool({ name: "get_summary", arguments: {} })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    throttleNext = 0;
    assert.equal(result.isError, true);
    const text = result.content[0].text;
    assert.match(text, /rate limited/i);
    assert.match(text, /not a problem with the monitored services/i);
  });
});

test("an implausible Retry-After is reported rather than slept through", () => {
  scopes = ["monitors:read", "monitors:write"];
  return withClient({}, async (client) => {
    calls.length = 0;
    throttleNext = 1;
    throttleRetryAfter = "3600"; // an hour — must not block the tool call

    const started = Date.now();
    const result = (await client.callTool({ name: "get_summary", arguments: {} })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    throttleNext = 0;
    throttleRetryAfter = "1";
    assert.equal(result.isError, true, "should surface rather than wait an hour");
    // Also assert the message, or this test passes just as happily against a
    // client with no 429 handling at all — which is exactly what it must catch.
    assert.match(result.content[0].text, /not a problem with the monitored services/i);
    assert.ok(Date.now() - started < 5_000, "the tool call blocked instead of returning");
    assert.equal(
      calls.filter((c) => c.url.includes("/summary")).length,
      1,
      "should not have retried when the wait is too long",
    );
  });
});

test("the exclude list removes a tool the key would otherwise allow", () =>
  withClient({ KEEPITALIVE_MCP_EXCLUDE_TOOLS: "get_summary" }, async (client) => {
  const { tools } = await client.listTools();
  assert.ok(!tools.map((t) => t.name).includes("get_summary"));
  }));
