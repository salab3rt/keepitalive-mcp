import { Agent, fetch as undiciFetch, type RequestInit } from "undici";
import type { Config } from "./config.js";

export interface Capabilities {
  plan: string;
  scopes: string[];
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`HTTP ${status}: ${body || "(empty response)"}`);
    this.name = "ApiError";
  }
}

/**
 * Longest we will pause inside a single tool call before giving the turn back.
 *
 * A rate limit window is a minute, so most waits are short. But blocking a tool
 * call for the full window looks like a hang to the client, and an MCP client
 * that times out mid-sleep is worse than an error the model can act on — so a
 * longer wait is reported rather than slept through.
 */
const MAX_RETRY_WAIT_MS = 20_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retry-After is seconds here; tolerate a malformed value by ignoring it. */
function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.ceil(seconds * 1000);
}

export class KeepitaliveClient {
  private readonly dispatcher?: Agent;
  private idempotencyKey?: string;

  constructor(private readonly config: Config) {
    // A self-signed certificate is normal for a LAN deployment. Scope the
    // exemption to this client's requests rather than setting
    // NODE_TLS_REJECT_UNAUTHORIZED, which would disable verification process-wide.
    if (config.insecureTls) {
      this.dispatcher = new Agent({ connect: { rejectUnauthorized: false } });
    }
  }

  async request(
    method: string,
    path: string,
    options: { query?: Record<string, unknown>; body?: unknown } = {},
  ): Promise<unknown> {
    const url = new URL(this.config.baseUrl + path);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }

    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        Accept: "application/json",
        "User-Agent": "keepitalive-mcp",
      },
      dispatcher: this.dispatcher,
    };

    if (options.body !== undefined) {
      init.body = JSON.stringify(options.body);
      (init.headers as Record<string, string>)["Content-Type"] = "application/json";
      // Every POST carries an idempotency key, but only a caller-supplied one
      // actually deduplicates: the server keys the stored response on
      // (user, key), so a retry has to present the SAME key to replay it. A
      // generated key is per-request and therefore only covers a retry inside
      // this one call — a model that re-invokes the tool after a timeout
      // generates a new one and creates a second record. The generated value is
      // the safe default (never accidentally replays an unrelated call); the
      // caller opts into real retry safety by passing idempotency_key.
      if (method === "POST") {
        (init.headers as Record<string, string>)["Idempotency-Key"] =
          this.idempotencyKey ?? crypto.randomUUID();
      }
    }

    let response = await undiciFetch(url, init);
    let text = await response.text();

    // A 429 is transient and the server tells us exactly how long to wait, so
    // absorb it here rather than handing the model an error it will read as a
    // monitoring problem. The request never reached a handler, so nothing was
    // created and replaying it is safe — including for POSTs.
    if (response.status === 429) {
      const waitMs = retryAfterMs(response.headers.get("retry-after")) ?? 2_000;
      if (waitMs <= MAX_RETRY_WAIT_MS) {
        await sleep(waitMs);
        response = await undiciFetch(url, init);
        text = await response.text();
      }
      if (response.status === 429) {
        const seconds = Math.ceil((retryAfterMs(response.headers.get("retry-after")) ?? waitMs) / 1000);
        throw new ApiError(
          429,
          `rate limited by the KEEPitALIVE API — wait ${seconds}s and try again. ` +
            `This is a client-side throttle, not a problem with the monitored services. ` +
            `Prefer get_summary or get_status over per-monitor calls to stay under it.`,
        );
      }
    }

    if (!response.ok) throw new ApiError(response.status, text.slice(0, 2000));
    if (!text) return { ok: true };

    try {
      return JSON.parse(text);
    } catch {
      // A non-JSON 200 means we reached something other than the API — most
      // often an HTML login page from a wrong base URL. Say that rather than
      // surfacing a parser error.
      throw new ApiError(
        response.status,
        `expected JSON but got ${response.headers.get("content-type") ?? "no content-type"}; ` +
          `check KEEPITALIVE_BASE_URL points at the API, not the app`,
      );
    }
  }

  /**
   * A shallow view of this client that pins one Idempotency-Key, so a tool can
   * opt into replay without every `run` having to thread the header itself.
   */
  withIdempotencyKey(key: string): KeepitaliveClient {
    const scoped: KeepitaliveClient = Object.create(this);
    scoped.idempotencyKey = key;
    return scoped;
  }

  /**
   * Reads the key's own scopes so the server registers only the tools this key
   * can actually use. A tool that would always 403 is worse than an absent one:
   * the model retries it, reasons about the failure, and reports a capability
   * problem as an outage.
   */
  async capabilities(): Promise<Capabilities> {
    const me = (await this.request("GET", "/me")) as {
      account?: { plan?: string };
      key?: { scopes?: string[]; effective_scopes?: string[] };
    };
    // effective_scopes is the closure the API authorizes against; scopes is only
    // what was stored. A triggers:write key really may list and read triggers,
    // so gating on the stored set alone withholds tools the key can use.
    // Falling back to the stored set keeps an older self-hosted backend working,
    // erring toward too few tools rather than tools that would 403.
    return {
      plan: me.account?.plan ?? "unknown",
      scopes: me.key?.effective_scopes ?? me.key?.scopes ?? [],
    };
  }
}
