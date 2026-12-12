'use strict';
const { config } = require('../config');
const { postJson, normalizeError, is2xx } = require('./apiClient');

const url = (envName, path) => `${config.environments[envName].baseUrl}${path}`;

/** Siapkan payload sesuai Juknis (6 atribut + type_medical_summary bila emergency). */
function buildPayload(p, emergency) {
  const body = {
    patient_id: p.patient_id,
    patient_name: p.patient_name,
    practitioner_id: p.practitioner_id,
    practitioner_name: p.practitioner_name,
    organization_id: p.organization_id,
    organization_name: p.organization_name,
  };
  if (emergency) body.type_medical_summary = 'EMERGENCY';
  return body;
}

/** POST CHLink -> verificationUrl untuk consent pasien. */
async function createConsentLink(envName, params, { emergency = false } = {}) {
  const r = await postJson(envName, url(envName, '/v2/ntl/chl'), buildPayload(params, emergency));
  if (is2xx(r) && r.data && r.data.success) {
    return { ok: true, requestId: r.data.request_id || null, data: r.data.data };
  }
  return { ok: false, ...normalizeError(r) };
}

/** POST SHLink -> shlinkUrl untuk membuka SSRME. */
async function createShlink(envName, params) {
  const r = await postJson(envName, url(envName, '/v2/ntl/shl'), buildPayload(params, false));
  if (is2xx(r) && r.data && r.data.success) {
    return { ok: true, requestId: r.data.request_id || null, data: r.data.data };
  }
  const err = normalizeError(r);
  return { ok: false, consentRequired: r.status === 403 && err.errorCode === 'CONSENT_REQUIRED', ...err };
}

module.exports = { createConsentLink, createShlink, buildPayload };
