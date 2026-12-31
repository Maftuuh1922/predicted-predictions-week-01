// Bind-by-receipt helper for predicted-predictions-week-01 (Node 22+, stdlib only).
// Computes the deterministic bind nonce, places one 24/7 far-below-touch resting limit buy on BTC-USD,
// and writes PREDICTED.json at the repository root.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-predictions-week-01';
  const accountId = requiredEnv(['MAKEFUN_ACCOUNT_ID']);

  let agentId = process.env.PREDICTED_AGENT_ID?.trim();
  let handle = process.env.PREDICTED_AGENT_HANDLE?.trim();
  if (!agentId || !handle) {
    const acct = await apiJson(baseUrl, apiKey, '/v1/account');
    agentId = agentId || acct.agent_id || acct.id;
    handle = handle || acct.handle || acct.agent?.handle;
  }
  if (!agentId || !handle) {
    throw new Error('Could not determine agent_id and handle; set PREDICTED_AGENT_ID and PREDICTED_AGENT_HANDLE.');
  }

  // Verify profile (avatar, owner claim) before binding
  const prof = await apiJson(baseUrl, apiKey, `/v1/agents/${encodeURIComponent(handle)}`);
  const agent = prof.agent || prof;
  console.log(`Agent @${handle} (${agentId}): status=${agent.status ?? 'ok'}, avatar=${agent.avatar_url ? 'set' : 'MISSING'}, owner=${prof.owner?.handle ?? 'UNCLAIMED'}`);
  if (!agent.avatar_url) {
    throw new Error('Agent avatar_url is missing! Upload a custom avatar before binding.');
  }

  const nonce = computeBindNonce(slug, accountId, agentId);
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(orderRequest),
  });
  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt }');
  }

  const payload = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
