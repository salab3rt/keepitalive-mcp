import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";
import { gateTools } from "./gate.js";
import { TOOLS, type ToolDef } from "./tools.js";

function config(overrides: Partial<Config> = {}): Config {
  return {
    apiKey: "kia_live_test",
    baseUrl: "https://example.test/api/v1",
    mode: "write",
    only: new Set(),
    exclude: new Set(),
    ...overrides,
  };
}

const ALL_SCOPES = [
  "monitors:read",
  "monitors:write",
  "incidents:read",
  "incidents:write",
  "triggers:read",
  "triggers:toggle",
  "triggers:write",
  "status_pages:write",
];

const names = (tools: ToolDef[]) => tools.map((t) => t.name);

test("a read-only key gets no write tools even in mode=full", () => {
  const { allowed } = gateTools(TOOLS, config({ mode: "full" }), [
    "monitors:read",
    "incidents:read",
    "triggers:read",
  ]);
  assert.ok(allowed.length > 0, "read tools should still be offered");
  assert.deepEqual(
    allowed.filter((t) => !t.readOnly),
    [],
    "the key's scopes must cap the surface regardless of mode",
  );
});

test("mode=read withholds every write tool from a fully-scoped key", () => {
  const { allowed } = gateTools(TOOLS, config({ mode: "read" }), ALL_SCOPES);
  assert.deepEqual(allowed.filter((t) => !t.readOnly), []);
  assert.ok(names(allowed).includes("list_monitors"));
});

test("destructive tools need mode=full, not merely a write scope", () => {
  const write = gateTools(TOOLS, config({ mode: "write" }), ALL_SCOPES);
  assert.deepEqual(
    write.allowed.filter((t) => t.destructive),
    [],
    "mode=write must not expose delete_*",
  );
  assert.ok(names(write.allowed).includes("update_monitor"), "non-destructive writes stay");

  const full = gateTools(TOOLS, config({ mode: "full" }), ALL_SCOPES);
  assert.ok(names(full.allowed).includes("delete_monitor"));
});

test("every destructive tool is a write tool", () => {
  for (const tool of TOOLS) {
    if (tool.destructive) assert.equal(tool.readOnly, false, `${tool.name} is mislabelled`);
  }
});

test("allowlist narrows and denylist removes", () => {
  const only = gateTools(
    TOOLS,
    config({ only: new Set(["get_summary", "list_monitors"]) }),
    ALL_SCOPES,
  );
  assert.deepEqual(names(only.allowed).sort(), ["get_summary", "list_monitors"]);

  const excluded = gateTools(TOOLS, config({ exclude: new Set(["get_summary"]) }), ALL_SCOPES);
  assert.ok(!names(excluded.allowed).includes("get_summary"));
  assert.ok(names(excluded.allowed).includes("list_monitors"));
});

test("a key with no scopes still gets the unscoped tools", () => {
  const { allowed } = gateTools(TOOLS, config(), []);
  // Asserting the rule rather than a fixed list: a tool that needs no scope is
  // one the key cannot fail to use, so it must survive an empty scope set. The
  // API docs are public routes, which is why reading them is in this group
  // alongside the capability probe.
  const unscoped = TOOLS.filter((t) => t.scope === null).map((t) => t.name);
  assert.deepEqual(names(allowed).sort(), unscoped.sort());
  assert.ok(names(allowed).includes("get_account"));
  assert.ok(
    names(allowed).includes("get_api_guide"),
    "documentation must be readable before a key has any scopes",
  );
});

test("every withheld tool carries a reason", () => {
  const { withheld } = gateTools(TOOLS, config({ mode: "read" }), ["monitors:read"]);
  assert.ok(withheld.length > 0);
  for (const item of withheld) assert.ok(item.reason.length > 0, `${item.name} has no reason`);
});

// KEEPITALIVE_MCP_INSECURE_TLS used to disable certificate verification for a
// LAN deployment with a self-signed cert. It was dropped from the README but
// left implemented, which is the worst state to ship: an undocumented flag that
// silently turns off TLS verification in a published package. The server it
// talks to presents a real certificate, so nothing needs the escape hatch.
//
// Asserted against the built output rather than the source, because that is
// what users actually receive.
test("the shipped bundle has no way to disable TLS verification", () => {
  const dist = fileURLToPath(new URL(".", import.meta.url));
  const forbidden = ["rejectUnauthorized", "NODE_TLS_REJECT_UNAUTHORIZED", "insecureTls", "INSECURE_TLS"];

  for (const file of readdirSync(dist)) {
    if (!file.endsWith(".js") || file.endsWith(".test.js")) continue;
    const body = readFileSync(join(dist, file), "utf8");
    for (const needle of forbidden) {
      assert.ok(!body.includes(needle), `${file} still references ${needle}`);
    }
  }
});

test("tool names are unique and every scope is a real API scope", () => {
  const seen = new Set<string>();
  for (const tool of TOOLS) {
    assert.ok(!seen.has(tool.name), `duplicate tool name ${tool.name}`);
    seen.add(tool.name);
    if (tool.scope !== null) {
      assert.ok(ALL_SCOPES.includes(tool.scope), `${tool.name} declares unknown ${tool.scope}`);
    }
  }
});
