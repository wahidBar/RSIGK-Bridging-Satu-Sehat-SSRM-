'use strict';
const { config } = require('../config');

// Cache token per environment (sandbox & production terpisah).
const cache = new Map(); // envName -> { token, expiresAt }
const inflight = new Map(); // envName -> Promise (cegah thundering herd)
const SAFETY_MARGIN_MS = 60 * 1000;

async function fetchToken(envCfg) {
  const url = `${envCfg.authUrl}/accesstoken?grant_type=client_credentials`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: envCfg.clientId, client_secret: envCfg.clientSecret }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.access_token) {
    const err = new Error('Gagal mendapatkan access token SATUSEHAT (cek Client ID/Secret & environment)');
    err.status = 502;
    err.upstreamStatus = res.status;
    throw err;
  }
  const ttl = Number(data.expires_in) || 3599;
  return { token: data.access_token, expiresAt: Date.now() + ttl * 1000 - SAFETY_MARGIN_MS };
}

/** @returns {Promise<{token:string, fromCache:boolean}>} */
async function getToken(envName) {
  const hit = cache.get(envName);
  if (hit && hit.expiresAt > Date.now()) return { token: hit.token, fromCache: true };

  if (!inflight.has(envName)) {
    const p = fetchToken(config.environments[envName])
      .then((t) => { cache.set(envName, t); return t; })
      .finally(() => inflight.delete(envName));
    inflight.set(envName, p);
  }
  const t = await inflight.get(envName);
  return { token: t.token, fromCache: false };
}

function invalidate(envName) { cache.delete(envName); }
function clearAll() { cache.clear(); inflight.clear(); }

module.exports = { getToken, invalidate, clearAll };
