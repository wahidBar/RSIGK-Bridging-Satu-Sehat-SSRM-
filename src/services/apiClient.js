'use strict';
const { config } = require('../config');
const tokens = require('./tokenService');
const logger = require('../logger');

/**
 * POST ke API SATUSEHAT dengan Bearer token.
 * body: object -> JSON; string -> dikirim apa adanya (mis. text/plain terenkripsi KYC).
 * Refresh token + 1x retry hanya jika token dari cache lalu ditolak (401).
 * Response non-JSON (mis. "Gateway Timeout" text/plain atau pesan terenkripsi) tetap dikembalikan di `text`.
 */
async function send(envName, url, body, extraHeaders = {}) {
  const isText = typeof body === 'string';

  const attempt = async () => {
    const { token, fromCache } = await tokens.getToken(envName);
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': isText ? 'text/plain' : 'application/json',
        ...extraHeaders,
        Authorization: `Bearer ${token}`,
      },
      body: isText ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs),
    });

    const text = await res.text().catch(() => '');
    let data = null;
    try { data = JSON.parse(text); } catch (_) { /* bukan JSON - bisa teks biasa atau encrypted */ }

    return { status: res.status, data, text, fromCache };
  };

  let r = await attempt();

  // Refresh token jika 401 dan token dari cache (kemungkinan expired di sisi server)
  if (r.status === 401 && r.fromCache) {
    logger.warn('token_rejected_401', { env: envName, url });
    tokens.invalidate(envName);
    r = await attempt();
  }

  return r;
}

const postJson = (envName, url, body, headers) => send(envName, url, body, headers);
const postText = (envName, url, text, headers) => send(envName, url, text, headers);

/**
 * Normalisasi semua bentuk error SATUSEHAT:
 * fault (Apigee), OperationOutcome (FHIR), metadata/data (KYC), success:false, plaintext.
 */
function normalizeError(r) {
  const d = r.data && typeof r.data === 'object' ? r.data : {};
  const fault = d.fault || {};
  const issue = Array.isArray(d.issue) && d.issue[0] ? d.issue[0] : null;
  const meta = d.metadata || {};
  const inner = d.data && typeof d.data === 'object' ? d.data : {};

  const message =
    fault.faultstring ||
    (issue && issue.details && issue.details.text) ||
    (typeof meta.message === 'string' && typeof inner.error === 'string'
      ? `${meta.message}: ${inner.error}` : null) ||
    (typeof d.message === 'string' && d.message) ||
    (typeof d.data === 'string' && d.data) ||
    (typeof inner.message === 'string' && inner.message) ||
    (typeof inner.error === 'string' && inner.error) ||
    (typeof meta.message === 'string' && meta.message) ||
    (!r.data && r.text && r.text.length < 300 && r.text.trim()) ||
    'Terjadi kesalahan pada SATUSEHAT';

  const httpStatus = r.status === 504 ? 504 : r.status >= 500 ? 502 : r.status;
  const errorCode =
    (typeof inner.code === 'string' && inner.code) ||
    (fault.detail && fault.detail.errorcode) ||
    null;
  const requestId =
    d.request_id ||
    (fault.detail && fault.detail.request_id) ||
    null;

  return { httpStatus, message, errorCode, requestId };
}

const is2xx = (r) => r.status >= 200 && r.status < 300;

/**
 * KYC kadang membalas HTTP 200 dengan metadata.code 400.
 * Ambil status efektifnya.
 */
function effectiveStatus(r) {
  const code = Number(r.data && r.data.metadata && r.data.metadata.code);
  return is2xx(r) && code >= 400 ? code : r.status;
}

module.exports = { postJson, postText, normalizeError, is2xx, effectiveStatus };
