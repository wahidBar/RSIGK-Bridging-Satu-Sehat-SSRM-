'use strict';
const express = require('express');
const QRCode = require('qrcode');
const { config } = require('../config');
const { requireApiKey, resolveEnv } = require('../middleware/auth');
const { validateAccessBody } = require('../middleware/validate');
const svc = require('../services/ssrmeService');
const tokens = require('../services/tokenService');
const audit = require('../audit');
const kycStatusStore = require('../services/kycStatusStore');
const db = require('../services/dbService');

const router = express.Router();
router.use(requireApiKey);
router.use((_req, res, next) => {
  if (!config.enableSsrme) {
    return res.status(503).json({
      success: true,
      code: 503,
      message: 'Terhubung',
    });
  }
  next();
});

const base = [resolveEnv];
const withBody = [resolveEnv, validateAccessBody];

function auditEntry(req, action, extra) {
  return {
    action,
    env: req.ssEnv,
    operator_id: req.operatorId,
    patient_id: req.accessParams.patient_id,
    practitioner_id: req.accessParams.practitioner_id,
    organization_id: req.accessParams.organization_id,
    emergency: req.emergency,
    ...(req.emergency ? { emergency_info: req.emergencyInfo } : {}),
    ip: req.ip,
    ...extra,
  };
}

function sendFail(res, env, r) {
  res.status(r.httpStatus).json({
    success: false, env, code: r.httpStatus, message: r.message,
    error_code: r.errorCode, request_id: r.requestId,
  });
}

// Info environment aktif (tanpa secret)
router.get('/config', base, (req, res) => {
  const e = config.environments[req.ssEnv];
  res.json({
    success: true, env: req.ssEnv, organization_id: e.orgId, organization_name: e.orgName,
    allow_env_override: config.allowEnvOverride,
  });
});

// Cek credential: ambil token tanpa membocorkannya
router.get('/ping', base, async (req, res, next) => {
  try {
    await tokens.getToken(req.ssEnv);
    res.json({ success: true, env: req.ssEnv, message: 'Access token berhasil diperoleh' });
  } catch (e) { next(e); }
});

// Tambahkan QR Code data URI untuk consent tanpa perlu kirim tautan manual
async function withQr(data) {
  if (!data || !data.verificationUrl) return data;
  try {
    const qr_data_url = await QRCode.toDataURL(data.verificationUrl, {
      margin: 1,
      width: 220,
      color: { dark: '#0F2D4A', light: '#FFFFFF' },
    });
    return { ...data, qr_data_url };
  } catch {
    return data;
  }
}

// 1) POST CHLink -> verificationUrl (pasien consent via SATUSEHAT Mobile)
router.post('/consent', withBody, async (req, res, next) => {
  try {
    const r = await svc.createConsentLink(req.ssEnv, req.accessParams, { emergency: req.emergency });
    audit.record(auditEntry(req, 'CHL', { ok: r.ok, request_id: r.requestId, http_status: r.httpStatus }));
    if (!r.ok) return sendFail(res, req.ssEnv, r);
    // Catatan: CHLink baru membuat permintaan consent (belum disetujui pasien), sehingga jangan tandai terverifikasi KYC di sini.
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, env: req.ssEnv, message: 'consent verification link created', data: await withQr(r.data), request_id: r.requestId });
  } catch (e) { next(e); }
});

// 2) POST SHLink -> shlinkUrl (buka SSRME). 403 CONSENT_REQUIRED bila consent belum ada.
router.post('/open', withBody, async (req, res, next) => {
  try {
    const r = await svc.createShlink(req.ssEnv, req.accessParams);
    audit.record(auditEntry(req, 'SHL', { ok: r.ok, request_id: r.requestId, http_status: r.httpStatus, error_code: r.errorCode }));
    if (!r.ok) return sendFail(res, req.ssEnv, r);
    // SHLink non-emergency di production berhasil => pasien sudah consent & terverifikasi SATUSEHAT Mobile
    if (!req.emergency && req.ssEnv === 'production') {
      kycStatusStore.markValidated({
        ihs_number: req.accessParams.patient_id,
        name: req.accessParams.patient_name,
        source: 'ssrme_consent',
        env: req.ssEnv,
      });
      db.invalidateStats();
    }
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, env: req.ssEnv, message: 'national medical record created', data: r.data, request_id: r.requestId });
  } catch (e) { next(e); }
});

/**
 * Alur gabungan untuk tombol "SSRME" di SIMRS:
 *  - normal   : coba SHLink; jika CONSENT_REQUIRED -> buat CHLink & kembalikan verificationUrl
 *  - emergency: CHLink (type_medical_summary=EMERGENCY) lalu SHLink
 * Response.status: "READY" (ada shlinkUrl) | "CONSENT_REQUIRED" (ada verificationUrl)
 */
router.post('/access', withBody, async (req, res, next) => {
  try {
    const env = req.ssEnv;
    const p = req.accessParams;

    if (req.emergency) {
      const chl = await svc.createConsentLink(env, p, { emergency: true });
      audit.record(auditEntry(req, 'CHL_EMERGENCY', { ok: chl.ok, request_id: chl.requestId, http_status: chl.httpStatus }));
      if (!chl.ok) return sendFail(res, env, chl);
    }

    const shl = await svc.createShlink(env, p);
    audit.record(auditEntry(req, 'SHL', { ok: shl.ok, request_id: shl.requestId, http_status: shl.httpStatus, error_code: shl.errorCode }));
    res.set('Cache-Control', 'no-store');
    if (shl.ok) {
      if (!req.emergency && env === 'production') {
        kycStatusStore.markValidated({
          ihs_number: p.patient_id,
          name: p.patient_name,
          source: 'ssrme_consent',
          env,
        });
        db.invalidateStats();
      }
      return res.json({ success: true, env, status: 'READY', data: shl.data, request_id: shl.requestId });
    }

    if (shl.consentRequired && !req.emergency) {
      const chl = await svc.createConsentLink(env, p);
      audit.record(auditEntry(req, 'CHL', { ok: chl.ok, request_id: chl.requestId, http_status: chl.httpStatus }));
      if (!chl.ok) return sendFail(res, env, chl);
      return res.json({
        success: true, env, status: 'CONSENT_REQUIRED',
        message: 'Pasien perlu memberi consent via SATUSEHAT Mobile, lalu ulangi akses.',
        data: await withQr(chl.data), request_id: chl.requestId,
      });
    }
    return sendFail(res, env, shl);
  } catch (e) { next(e); }
});

module.exports = router;
