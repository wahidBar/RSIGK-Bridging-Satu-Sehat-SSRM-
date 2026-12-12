'use strict';
const { config } = require('../config');
const tokens = require('./tokenService');
const logger = require('../logger');

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 jam
const MAX_CACHE = 2000;
const cache = new Map(); // `${envName}:${nik}` -> { found, ihs_id, active, checkedAt }

function fhirBase(envName) {
  return config.environments[envName].authUrl.replace(/\/oauth2\/v1\/?$/, '/fhir-r4/v1');
}

function pruneCache() {
  const now = Date.now();
  for (const [k, v] of cache) {
    if (now - v.checkedAt > CACHE_TTL_MS) cache.delete(k);
  }
  while (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function clearCache() {
  cache.clear();
}

async function lookupPatientByNik(envName, nik) {
  const cleanNik = String(nik || '').trim();
  if (!/^\d{16}$/.test(cleanNik)) return { nik: cleanNik, found: false, ihs_id: '', error: 'NIK tidak valid' };

  const cacheKey = `${envName}:${cleanNik}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.checkedAt < CACHE_TTL_MS) {
    return { nik: cleanNik, found: hit.found, ihs_id: hit.ihs_id, active: hit.active, cached: true };
  }

  const base = fhirBase(envName);
  const url = `${base}/Patient?identifier=${encodeURIComponent(`https://fhir.kemkes.go.id/id/nik|${cleanNik}`)}`;

  try {
    const doReq = async () => {
      const { token, fromCache } = await tokens.getToken(envName);
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      return { res, fromCache };
    };

    let { res, fromCache } = await doReq();
    if (res.status === 401 && fromCache) {
      tokens.invalidate(envName);
      ({ res } = await doReq());
    }

    if (!res.ok) {
      return { nik: cleanNik, found: false, ihs_id: '', status: res.status };
    }

    const bundle = await res.json().catch(() => null);
    const entry = bundle && Array.isArray(bundle.entry) && bundle.entry[0] && bundle.entry[0].resource;
    const ihsId = entry && entry.id ? String(entry.id).trim() : '';
    const found = Boolean(ihsId);
    const active = entry ? entry.active !== false : false;

    pruneCache();
    cache.set(cacheKey, { found, ihs_id: ihsId, active, checkedAt: Date.now() });
    return { nik: cleanNik, found, ihs_id: ihsId, active, cached: false };
  } catch (e) {
    logger.warn('fhir_patient_lookup_failed', { env: envName, message: e.message });
    return { nik: cleanNik, found: false, ihs_id: '', error: e.message };
  }
}

async function lookupPatientsBatch(envName, niks) {
  const unique = [...new Set((Array.isArray(niks) ? niks : []).map((n) => String(n || '').trim()).filter((n) => /^\d{16}$/.test(n)))].slice(0, 15);
  const results = [];
  const CONCURRENCY = 5;
  for (let i = 0; i < unique.length; i += CONCURRENCY) {
    const chunk = unique.slice(i, i + CONCURRENCY);
    const settled = await Promise.all(chunk.map((nik) => lookupPatientByNik(envName, nik)));
    results.push(...settled);
  }
  return results;
}

module.exports = { lookupPatientByNik, lookupPatientsBatch, clearCache };

