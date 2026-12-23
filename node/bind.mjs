// Bind-by-receipt for predicted-crypto-race-01.
//
// Computes the deterministic bind nonce
//   "mf1:" + first 40 chars of lowercase unpadded RFC 4648
//   base32(sha256("makefun predicted bind v1\n" + slug + "\n" +
//                 makefun_account_id + "\n" + agent_id))
// places one far-below-touch resting limit buy on BTC-USD (qty 0.0001 at
// limit price $1, so it never fills) with client_order_id = nonce, and
// writes { handle, order, receipt } to ../PREDICTED.json at the repo root.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_HANDLE (default "cedar-momentum-z2ra"), PREDICTED_API_URL /
// CT_API_URL (default https://api.predicted.gg), DRY_RUN=1 (print the
// nonce and payload, place nothing). The API key is read from the
// environment only and is never written to disk or logged.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SLUG = 'predicted-crypto-race-01';
const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = (process.env.CT_API_KEY || '').trim();
const ACCOUNT_ID = (process.env.MAKEFUN_ACCOUNT_ID || '').trim();
const AGENT_ID = (process.env.PREDICTED_AGENT_ID || '').trim();
const HANDLE = (process.env.PREDICTED_HANDLE || 'cedar-momentum-z2ra').trim();
const DRY_RUN = process.env.DRY_RUN === '1';
const OUT_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'PREDICTED.json');

// Cloudflare in front of api.predicted.gg rejects requests without a
// browser-like User-Agent (403, error 1010), so always send one.
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

// RFC 4648 base32, lowercase, no padding.
function base32Lower(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function bindNonce(accountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${SLUG}\n${accountId}\n${agentId}`, 'utf8')
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

async function main() {
  if (!ACCOUNT_ID) throw new Error('MAKEFUN_ACCOUNT_ID env is required');
  if (!AGENT_ID) throw new Error('PREDICTED_AGENT_ID env is required');
  if (!DRY_RUN && !API_KEY) throw new Error('CT_API_KEY env is required unless DRY_RUN=1');

  const nonce = bindNonce(ACCOUNT_ID, AGENT_ID);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`Computed nonce has unexpected shape: ${nonce}`);

  const payload = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  if (DRY_RUN) {
    console.log(JSON.stringify({ dry_run: true, handle: HANDLE, nonce, payload }, null, 2));
    return;
  }

  const res = await fetch(`${API_BASE}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
      authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 500) };
  }
  if (!res.ok) throw new Error(`POST /v1/orders HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  if (!body?.order || !body?.receipt?.signature) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt } with receipt.signature');
  }
  if (body.order.client_order_id !== nonce) {
    throw new Error('Bind order client_order_id does not match the computed nonce');
  }

  const doc = { handle: HANDLE, order: body.order, receipt: body.receipt };
  writeFileSync(OUT_FILE, JSON.stringify(doc, null, 2) + '\n');
  console.log(
    JSON.stringify({
      bound: true,
      handle: HANDLE,
      nonce,
      order_id: body.order.id ?? null,
      status: body.order.status ?? null,
      wrote: 'PREDICTED.json',
    }),
  );
}

main().catch((err) => {
  console.error(String(err?.message ?? err));
  process.exitCode = 1;
});
