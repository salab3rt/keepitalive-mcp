#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ApiError, KeepitaliveClient } from "./client.js";
import { loadConfig } from "./config.js";
import { gateTools } from "./gate.js";
import { TOOLS } from "./tools.js";

// stdout is the MCP transport — anything written there that is not a protocol
// message corrupts the session. All diagnostics go to stderr.
const log = (message: string) => process.stderr.write(`[keepitalive-mcp] ${message}\n`);

async function main(): Promise<void> {
  const config = loadConfig();
  const client = new KeepitaliveClient(config);

  let scopes: string[];
  let plan: string;
  try {
    ({ scopes, plan } = await client.capabilities());
  } catch (error) {
    // Failing here rather than at first tool call means the user sees the real
    // problem (bad key, wrong URL, unreachable host) in the client's startup
    // log, instead of the model reporting a monitoring outage that isn't one.
    throw new Error(
      `could not reach ${config.baseUrl}/me — ${error instanceof Error ? error.message : error}`,
    );
  }

  const { allowed, withheld } = gateTools(TOOLS, config, scopes);

  const server = new McpServer({ name: "keepitalive", version: "0.1.0" });

  for (const tool of allowed) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: tool.destructive ?? false,
          openWorldHint: true,
        },
      },
      async (args: Record<string, any>) => {
        try {
          // idempotency_key is transport, not payload: lift it out here so it
          // becomes a header rather than a body field the API would reject.
          const { idempotency_key: idemKey, ...rest } = args ?? {};
          const scoped = idemKey ? client.withIdempotencyKey(String(idemKey)) : client;
          const result = await tool.run(scoped, rest);
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
          // Returned as an error result rather than thrown so the model can read
          // the API's own message and correct itself — a thrown exception
          // surfaces as an opaque transport failure.
          const text =
            error instanceof ApiError
              ? `KEEPitALIVE API error ${error.status}: ${error.body}`
              : `Request failed: ${error instanceof Error ? error.message : String(error)}`;
          return { isError: true, content: [{ type: "text" as const, text }] };
        }
      },
    );
  }

  log(`plan=${plan} scopes=[${scopes.join(", ")}] mode=${config.mode}`);
  log(`serving ${allowed.length} tools (${withheld.length} withheld)`);
  for (const item of withheld) log(`  withheld ${item.name}: ${item.reason}`);

  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  log(`fatal: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
