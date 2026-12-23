// Cedar Momentum — sandbox entrypoint for predicted-crypto-race-01.
//
// The make.fun sandbox is network-isolated and scores nothing this
// program computes: it only reads /output/PREDICTED.json, the
// bind-by-receipt file that ties the live predicted.gg agent
// (cedar-momentum-z2ra) to this entry. So this entrypoint does exactly
// one job, deterministically: validate /bot/PREDICTED.json and copy its
// bytes unchanged to $MAKEFUN_OUTPUT_DIR/PREDICTED.json (default
// /output). It is executed twice by the grader and must produce
// byte-identical output, hence no timestamps, no randomness, no
// reformatting of the JSON.
//
// Validation mirrors the bind_file hard gate: valid UTF-8 JSON within
// 16,384 bytes, a handle, an order whose client_order_id is the
// mf1:<40-char base32> bind nonce, and a signed receipt. Failing loudly
// here beats silently shipping a malformed bind file.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BIND_BYTES = 16384;
const NONCE_PATTERN = /^mf1:[a-z2-7]{40}$/;

function resolveBindFile(): string {
  // In the sandbox the repository is mounted at /bot. Locally (dev
  // checks) fall back to the PREDICTED.json beside this file.
  if (existsSync("/bot/PREDICTED.json")) return "/bot/PREDICTED.json";
  const beside = join(dirname(fileURLToPath(import.meta.url)), "PREDICTED.json");
  if (existsSync(beside)) return beside;
  throw new Error("PREDICTED.json not found at /bot/PREDICTED.json or beside main.ts");
}

function validateBindFile(path: string): { handle: string; nonce: string } {
  const size = statSync(path).size;
  if (size === 0 || size > MAX_BIND_BYTES) {
    throw new Error(`PREDICTED.json is ${size} bytes; the bind gate allows 1..${MAX_BIND_BYTES}`);
  }
  const text = readFileSync(path, "utf8");
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error("PREDICTED.json is not valid JSON");
  }
  const root = doc as { handle?: unknown; order?: unknown; receipt?: unknown };
  if (typeof root.handle !== "string" || root.handle.length === 0) {
    throw new Error("PREDICTED.json must carry the agent handle");
  }
  const order = root.order as { client_order_id?: unknown; symbol?: unknown } | undefined;
  const nonce = order?.client_order_id;
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) {
    throw new Error("PREDICTED.json order.client_order_id must be the mf1:<40-char base32> bind nonce");
  }
  const receipt = root.receipt as { signature?: unknown; agent_id?: unknown } | undefined;
  if (typeof receipt?.signature !== "string" || receipt.signature.length === 0) {
    throw new Error("PREDICTED.json receipt.signature is missing");
  }
  return { handle: root.handle, nonce };
}

function main(): void {
  const source = resolveBindFile();
  const { handle } = validateBindFile(source);
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  mkdirSync(outDir, { recursive: true });
  const destination = join(outDir, "PREDICTED.json");
  copyFileSync(source, destination);
  console.log(`PREDICTED.json validated for handle ${handle} and copied to ${destination}`);
}

main();
