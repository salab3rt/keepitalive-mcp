import type { Config } from "./config.js";
import type { ToolDef } from "./tools.js";

export interface GateResult {
  allowed: ToolDef[];
  /** Why each withheld tool was withheld, for the startup banner on stderr. */
  withheld: Array<{ name: string; reason: string }>;
}

/**
 * Decides which tools this process will offer.
 *
 * Four layers, each able only to remove: the key's own scopes, the operator's
 * mode, an optional allowlist, and an optional denylist. A tool survives only
 * if every layer permits it, so the effective surface can never exceed what the
 * API key already grants — narrowing here is additional safety, not the only
 * safety.
 */
export function gateTools(tools: ToolDef[], config: Config, scopes: string[]): GateResult {
  const held = new Set(scopes);
  const allowed: ToolDef[] = [];
  const withheld: Array<{ name: string; reason: string }> = [];

  for (const tool of tools) {
    if (tool.scope !== null && !held.has(tool.scope)) {
      withheld.push({ name: tool.name, reason: `key lacks scope ${tool.scope}` });
      continue;
    }
    if (!tool.readOnly && config.mode === "read") {
      withheld.push({ name: tool.name, reason: "mode=read excludes writes" });
      continue;
    }
    if (tool.destructive && config.mode !== "full") {
      withheld.push({
        name: tool.name,
        reason: `destructive; needs mode=full (currently ${config.mode})`,
      });
      continue;
    }
    if (config.only.size > 0 && !config.only.has(tool.name)) {
      withheld.push({ name: tool.name, reason: "not in KEEPITALIVE_MCP_TOOLS" });
      continue;
    }
    if (config.exclude.has(tool.name)) {
      withheld.push({ name: tool.name, reason: "in KEEPITALIVE_MCP_EXCLUDE_TOOLS" });
      continue;
    }
    allowed.push(tool);
  }

  return { allowed, withheld };
}
