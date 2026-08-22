import assert from "node:assert/strict";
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
 * The live API contract.
 *
 * Fetched rather than vendored: a committed copy only proves the tools match
 * whatever the contract looked like when someone last refreshed it, which is
 * exactly the drift this check exists to catch. Testing against the running API
 * means a field added or removed there fails the suite the same day.
 *
 * The trade-off is that these tests need the network and the published contract
 * has to be current before a release. Override the origin to test against a
 * pre-release deployment.
 */
const CONTRACT_URL =
  process.env.KEEPITALIVE_CONTRACT_URL ?? "https://keepitalive.dev/api/openapi.json";

const contract = await (async () => {
  let response;
  try {
    response = await fetch(CONTRACT_URL);
  } catch (cause) {
    throw new Error(
      `could not fetch the API contract from ${CONTRACT_URL} — these tests check the ` +
        `tool schemas against the live API, so they need network access. ` +
        `Set KEEPITALIVE_CONTRACT_URL to point elsewhere. (${cause})`,
    );
  }
  if (!response.ok) {
    throw new Error(`GET ${CONTRACT_URL} -> ${response.status}`);
  }
  const body = (await response.json()) as { components?: { schemas?: Record<string, any> } };
  if (!body?.components?.schemas?.MonitorCreate) {
    // A login page or a proxy error page can parse as JSON. Say so here rather
    // than letting every schema lookup fail with an unhelpful undefined.
    throw new Error(`${CONTRACT_URL} did not return the KEEPitALIVE OpenAPI contract`);
  }
  return body as { components: { schemas: Record<string, any> } };
})();

/** Property names a request schema accepts, following allOf/oneOf composition. */
function contractProperties(schemaName: string): Set<string> {
  const schemas = contract.components.schemas;
  const seen = new Set<string>();
  const walk = (node: any) => {
    if (!node) return;
    if (node.$ref) return walk(schemas[String(node.$ref).split("/").pop()!]);
    for (const key of Object.keys(node.properties ?? {})) seen.add(key);
    for (const part of node.allOf ?? []) walk(part);
    for (const part of node.oneOf ?? []) walk(part);
  };
  walk(schemas[schemaName]);
  assert.ok(seen.size > 0, `contract schema ${schemaName} exposed no properties`);
  return seen;
}

/**
 * The scope lattice the stub uses to build effective_scopes.
 *
 * Stated here rather than parsed from the backend because the MCP server does
 * not implement it — it reads key.effective_scopes off /me and trusts the
 * server's closure. This only has to make the stub answer like the real /me.
 */
const SCOPE_IMPLIES: Record<string, string[]> = {
  "triggers:toggle": ["triggers:read"],
  "triggers:write": ["triggers:toggle"],
};

function expandScopes(granted: string[]): string[] {
  const seen = new Set<string>();
  const queue = [...granted];
  while (queue.length > 0) {
    const scope = queue.shift()!;
    if (seen.has(scope)) continue;
    seen.add(scope);
    queue.push(...(SCOPE_IMPLIES[scope] ?? []));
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

    // The public documentation routes. These sit at the origin, not under
    // /api/v1, and take no Authorization header — the tests below assert the
    // server does not send one.
    if (req.url === "/api/agent") {
      res.setHeader("content-type", "text/markdown");
      res.end(
        [
          "# KEEPitALIVE agent guide",
          "intro prose",
          "",
          "## Conditions",
          "The payload shape differs by monitor type.",
          "",
          "### Nested payloads",
          "API responses live under payload.body.",
          "",
          "## Groups",
          "unrelated section",
        ].join("\n"),
      );
      return;
    }
    if (req.url === "/api/openapi.json") {
      res.end(
        JSON.stringify({
          openapi: "3.1.0",
          info: { title: "KEEPitALIVE" },
          paths: { "/monitors": {}, "/monitors/{ref}/triggers": { post: { summary: "create" } } },
          components: { schemas: { TriggerCreate: { type: "object" }, Monitor: { type: "object" } } },
        }),
      );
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
 * The v1 create route rejects any body field it does not declare, so a field
 * this server invents is a 400 at runtime — exactly how `group_ref` failed:
 * plausible, documented elsewhere in the API, and accepted by nothing.
 */
test("create_monitor sends only fields the API's create body accepts", () => {
  scopes = ["monitors:read", "monitors:write"];
  return withClient({}, async (client) => {
  const { tools } = await client.listTools();
  const create = tools.find((t) => t.name === "create_monitor");
  assert.ok(create, "create_monitor not registered");

  const accepted = contractProperties("MonitorCreate");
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

  // Each MonitorCreate variant pins its own `type` const, so their union is
  // exactly the set of types the API accepts.
  const schemas = contract.components.schemas;
  const want = (schemas.MonitorCreate.oneOf as Array<{ $ref: string }>)
    .map((ref) => schemas[ref.$ref.split("/").pop()!].properties.type.const as string)
    .sort();
  assert.ok(want.length > 3, `parsed only ${want.length} monitor types from the contract`);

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

    const accepted = contractProperties("StatusPageCreate");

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

    const accepted = contractProperties("TriggerPatch");

    const sent = Object.keys(update.inputSchema.properties ?? {}).filter(
      (f) => f !== "monitor_ref" && f !== "trigger_id",
    );
    const rejected = sent.filter((f) => !accepted.has(f));
    assert.deepEqual(rejected, [], `update_trigger offers fields the API rejects: ${rejected}`);
  });
});

test("create_trigger sends only fields the API's create body accepts", () => {
  // Trigger create takes its fields flat and ignores anything it does not know,
  // so a wrapper object like `config` is not rejected — it is dropped, and the
  // trigger is created with its url and event flags unset.
  scopes = ["monitors:read", "triggers:write"];
  return withClient({}, async (client) => {
    const { tools } = await client.listTools();
    const create = tools.find((t) => t.name === "create_trigger");
    assert.ok(create, "create_trigger not registered");

    const accepted = contractProperties("TriggerCreate");

    const sent = Object.keys(create.inputSchema.properties ?? {}).filter(
      (f) => f !== "monitor_ref" && f !== "idempotency_key",
    );
    const rejected = sent.filter((f) => !accepted.has(f));
    assert.deepEqual(rejected, [], `create_trigger offers fields the API drops: ${rejected}`);
  });
});

test("every id the API serves as a number is accepted as one", () => {
  // Incidents, triggers and comments are addressed by integer ids, and a model
  // copying `"id": 8128` out of a listing passes a number. A string-only schema
  // rejects that before the request is made — the tool fails validation while
  // holding a perfectly valid id. Caught three times now (incidents, triggers,
  // then comments), so it is pinned for every such field rather than per field.
  const NUMERIC_ID_FIELDS = ["incident_ref", "trigger_id", "comment_id"];
  scopes = ["monitors:read", "monitors:write", "incidents:write", "triggers:write"];
  return withClient({ KEEPITALIVE_MCP_MODE: "full" }, async (client) => {
    const { tools } = await client.listTools();
    const offenders: string[] = [];

    for (const tool of tools) {
      for (const [name, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
        if (!NUMERIC_ID_FIELDS.includes(name)) continue;
        const node = schema as any;
        const accepts = (t: string) =>
          node.type === t || (node.anyOf ?? node.oneOf ?? []).some((v: any) => v.type === t);
        if (!accepts("number")) offenders.push(`${tool.name}.${name}`);
      }
    }
    assert.deepEqual(offenders, [], `these reject the numeric id the API returns: ${offenders}`);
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

/**
 * The guide is proxied rather than vendored so it cannot drift from the API it
 * documents — which is the failure these tests exist to prevent. A copy baked
 * into the tool descriptions is what taught agents the wrong payload paths.
 */
test("get_api_guide reads the live guide without sending the API key", () => {
  scopes = ["monitors:read"];
  return withClient({}, async (client) => {
    calls.length = 0;
    const result = (await client.callTool({
      name: "get_api_guide",
      arguments: {},
    })) as { content: Array<{ text: string }>; isError?: boolean };

    assert.ok(!result.isError, result.content[0]?.text);
    assert.match(result.content[0].text, /KEEPitALIVE agent guide/);

    const doc = calls.find((c) => c.url === "/api/agent");
    assert.ok(doc, "the guide was not fetched from the API");
    assert.equal(
      doc.auth,
      undefined,
      "the bearer token must not go to a public route that never asks for it",
    );
  });
});

test("get_api_guide is offered even to a key with no scopes", () => {
  scopes = [];
  return withClient({}, async (client) => {
    const { tools } = await client.listTools();
    assert.ok(tools.map((t) => t.name).includes("get_api_guide"));
  });
});

test("searching the guide returns one section, not the whole document", () => {
  scopes = ["monitors:read"];
  return withClient({}, async (client) => {
    const result = (await client.callTool({
      name: "get_api_guide",
      arguments: { search: "conditions" },
    })) as { content: Array<{ text: string }> };

    const text = result.content[0].text;
    assert.match(text, /payload shape differs/);
    // Sub-sections come with their parent...
    assert.match(text, /API responses live under payload.body/);
    // ...but an unrelated sibling section does not.
    assert.ok(!/unrelated section/.test(text), "the search returned the whole guide");
  });
});

test("a search that matches nothing says so instead of returning everything", () => {
  scopes = ["monitors:read"];
  return withClient({}, async (client) => {
    const result = (await client.callTool({
      name: "get_api_guide",
      arguments: { search: "zzz-not-a-heading" },
    })) as { content: Array<{ text: string }> };

    const text = result.content[0].text;
    assert.match(text, /No section heading matches/);
    assert.ok(!/agent guide/i.test(text) || text.length < 500);
  });
});

test("the contract is indexed by default, never dumped whole", () => {
  scopes = ["monitors:read"];
  return withClient({}, async (client) => {
    const result = (await client.callTool({
      name: "get_api_guide",
      arguments: { document: "schema" },
    })) as { content: Array<{ text: string }> };

    const payload = JSON.parse(result.content[0].text);
    assert.deepEqual(payload.paths, ["/monitors", "/monitors/{ref}/triggers"]);
    assert.deepEqual(payload.schemas, ["TriggerCreate", "Monitor"]);
    // The index lists names only; the definitions must not ride along, or the
    // size guard this exists for does nothing.
    assert.equal(typeof payload.paths[0], "string");
    assert.match(payload.note, /Index only/);
  });
});

test("searching the contract returns the matching definitions", () => {
  scopes = ["monitors:read"];
  return withClient({}, async (client) => {
    const result = (await client.callTool({
      name: "get_api_guide",
      arguments: { document: "schema", search: "triggercreate" },
    })) as { content: Array<{ text: string }> };

    const payload = JSON.parse(result.content[0].text);
    assert.deepEqual(payload.schemas, { TriggerCreate: { type: "object" } });
    assert.deepEqual(payload.paths, {}, "an unrelated path came along");
  });
});

test("the documents are fetched once per process, not once per call", () => {
  scopes = ["monitors:read"];
  return withClient({}, async (client) => {
    calls.length = 0;
    await client.callTool({ name: "get_api_guide", arguments: {} });
    await client.callTool({ name: "get_api_guide", arguments: { search: "groups" } });
    await client.callTool({ name: "get_api_guide", arguments: {} });

    assert.equal(
      calls.filter((c) => c.url === "/api/agent").length,
      1,
      "the guide was refetched; a model consulting it per write would pay for it each time",
    );
  });
});
