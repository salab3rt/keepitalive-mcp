/**
 * Runtime configuration, read from the environment because that is all an MCP
 * client gives us — the server is launched as a subprocess with no argv we
 * control.
 */

export type Mode = "read" | "write" | "full";

export interface Config {
  apiKey: string;
  baseUrl: string;
  mode: Mode;
  /** Explicit allowlist. When non-empty, only these tool names are registered. */
  only: Set<string>;
  /** Explicit denylist, applied after every other rule. */
  exclude: Set<string>;
  /** Accept self-signed certificates. For a LAN deployment, never for production. */
  insecureTls: boolean;
}

const DEFAULT_BASE_URL = "https://keepitalive.dev/api/v1";

function parseList(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

function parseMode(raw: string | undefined): Mode {
  const value = (raw ?? "write").trim().toLowerCase();
  if (value === "read" || value === "write" || value === "full") return value;
  throw new Error(
    `KEEPITALIVE_MCP_MODE must be read, write, or full (got ${JSON.stringify(raw)})`,
  );
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = (env.KEEPITALIVE_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error(
      "KEEPITALIVE_API_KEY is not set. Create a key under Settings → API access " +
        "and pass it in the MCP server's env block.",
    );
  }

  // Accept either the API root or a bare origin, so a user who pastes
  // https://keepitalive.dev gets a working server instead of a 404 per call.
  let baseUrl = (env.KEEPITALIVE_BASE_URL ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  if (!/\/api\/v1$/.test(baseUrl)) baseUrl = `${baseUrl}/api/v1`;

  return {
    apiKey,
    baseUrl,
    mode: parseMode(env.KEEPITALIVE_MCP_MODE),
    only: parseList(env.KEEPITALIVE_MCP_TOOLS),
    exclude: parseList(env.KEEPITALIVE_MCP_EXCLUDE_TOOLS),
    insecureTls: (env.KEEPITALIVE_MCP_INSECURE_TLS ?? "").toLowerCase() === "true",
  };
}
