// Refreshes contract/openapi.json from a running KEEPitALIVE instance.
//
// The tool schemas are checked against this contract, so it is what stops the
// server offering a field the API rejects. It is committed rather than fetched
// at test time so the suite needs no instance and CI stays hermetic — the
// trade-off is that it goes stale silently, which is what this script and the
// diff it produces are for. Run it when the API adds or changes a field, and
// read the diff: a change here is a change to what the tools may send.
//
// Point it at an instance running the backend you are targeting. Aimed at an
// older deployment it will walk the contract BACKWARDS, dropping fields the
// tools legitimately send — the diff looks small and is easy to wave through.
// `npm test` is the backstop: it fails the moment the tools and the contract
// disagree, in either direction.
//
//   npm run contract:update
//   npm run contract:update -- https://status.example.com --insecure
import { writeFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Agent, fetch as undiciFetch } from "undici";

const args = process.argv.slice(2);
const insecure = args.includes("--insecure");
const origin = (args.find((a) => !a.startsWith("--")) ?? "https://keepitalive.dev").replace(/\/+$/, "");
const target = fileURLToPath(new URL("../contract/openapi.json", import.meta.url));

const response = await undiciFetch(`${origin}/api/openapi.json`, {
  dispatcher: insecure ? new Agent({ connect: { rejectUnauthorized: false } }) : undefined,
});
if (!response.ok) {
  console.error(`GET ${origin}/api/openapi.json -> ${response.status}`);
  process.exit(1);
}

const contract = await response.json();
if (!contract?.components?.schemas?.MonitorCreate) {
  // A login page or a proxy error page also parses as JSON sometimes; refusing
  // here beats writing rubbish over a contract the tests depend on.
  console.error("that response is not the KEEPitALIVE OpenAPI contract — check the origin");
  process.exit(1);
}

const next = JSON.stringify(contract, null, 2) + "\n";
const current = (() => {
  try {
    return readFileSync(target, "utf8");
  } catch {
    return "";
  }
})();

if (next === current) {
  console.log(`contract already current (${origin})`);
} else {
  writeFileSync(target, next);
  console.log(`contract updated from ${origin} — review the diff, then run npm test`);
}
