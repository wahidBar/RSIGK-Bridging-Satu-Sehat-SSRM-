'use strict';
const express = require('express');
const { requireApiKey, resolveEnv } = require('../middleware/auth');
const svc = require('../services/kycService');
const audit = require('../audit');

const router = express.Router();
router.use(requireApiKey, resolveEnv);

const NIK_RE = /^\d{16}$/;
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const maskNik = (nik) => `${nik.slice(0, 4)}********${nik.slice(-4)}`;
const bad = (res, message) => res.status(400).json({ success: false, code: 400, message });

function sendFail(res, env, r) {
  res.status(r.httpStatus).json({
    success: false, env, code: r.httpStatus, message: r.message, error_code: r.errorCode, request_id: r.requestId,
  });
}

/**
 * Generate URL Validasi KYC (buka tab baru). Request ke SATUSEHAT dienkripsi di server (AES-GCM + RSA-OAEP).
 * Body: { agent_name, agent_nik }  -> petugas/operator fasyankes yang melakukan validasi.
 * Respons: data.url dan data.token.
 */
router.post('/generate-url', async (req, res, next) => {
  try {
    const agent_name = str(req.body && req.body.agent_name);
    const agent_nik = str(req.body && req.body.agent_nik, 16);
    if (!agent_name) return bad(res, 'agent_name wajib diisi');
    if (!NIK_RE.test(agent_nik)) return bad(res, 'agent_nik harus 16 digit angka');

    const r = await svc.generateValidationUrl(req.ssEnv, { agent_name, agent_nik });
    audit.record({ action: 'KYC_GENERATE_URL', env: req.ssEnv, agent_nik: maskNik(agent_nik), agent_name, ok: r.ok, http_status: r.httpStatus, ip: req.ip });
    if (!r.ok) return sendFail(res, req.ssEnv, r);

    res.set('Cache-Control', 'no-store'); // URL memuat token validasi
    res.json({ success: true, env: req.ssEnv, data: r.data });
  } catch (e) { next(e); }
});

/**
 * Generate Kode Verifikasi (muncul di SATUSEHAT Mobile pasien).
 * Body: { nik, name, frame_token?, agent_name?, agent_nik? }
 * Memerlukan frame_token dari generate-url ATAU agent_name + agent_nik untuk membuat sesi backend otomatis.
 */
router.post('/challenge-code', async (req, res, next) => {
  try {
    const nik = str(req.body && req.body.nik, 16);
    const name = str(req.body && req.body.name);
    if (!NIK_RE.test(nik)) return bad(res, 'nik harus 16 digit angka');
    if (!name) return bad(res, 'name wajib diisi');

    const frameToken = str((req.body && req.body.frame_token) || req.get('x-frame-token'), 100);
    if (frameToken && !/^[A-Za-z0-9._-]{8,100}$/.test(frameToken)) return bad(res, 'frame_token tidak valid');

    const agent_name = str(req.body && req.body.agent_name);
    const agent_nik = str(req.body && req.body.agent_nik, 16);
    if (agent_nik && !NIK_RE.test(agent_nik)) return bad(res, 'agent_nik harus 16 digit angka');

    if (!frameToken && (!agent_name || !agent_nik)) {
      return bad(res, 'frame_token atau agent_name & agent_nik wajib diisi');
    }

    const r = await svc.generateChallengeCode(req.ssEnv, { nik, name }, { frameToken, agent_name, agent_nik });
    audit.record({
      action: 'KYC_CHALLENGE_CODE', env: req.ssEnv, patient_nik: maskNik(nik),
      ihs_number: r.ok ? r.data.ihs_number : undefined,
      operator_id: str((req.body && req.body.operator_id) || req.get('x-operator-id')),
      ok: r.ok, http_status: r.httpStatus, ip: req.ip, // challenge_code sengaja tidak dicatat
    });
    if (!r.ok) return sendFail(res, req.ssEnv, r);

    res.set('Cache-Control', 'no-store');
    res.json({ success: true, env: req.ssEnv, data: r.data });
  } catch (e) { next(e); }
});

module.exports = router;
