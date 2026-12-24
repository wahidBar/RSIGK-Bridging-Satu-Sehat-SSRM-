'use strict';
const express = require('express');
const { config } = require('../config');
const { requireApiKey, resolveEnv } = require('../middleware/auth');
const db = require('../services/dbService');
const kycStatusStore = require('../services/kycStatusStore');
const fhir = require('../services/fhirService');

const router = express.Router();
router.use(requireApiKey);

const NIK_RE = /^\d{16}$/;
const str = (v, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

router.get('/status', async (_req, res, next) => {
  try {
    const info = await db.pingDb();
    res.json({ success: true, data: info });
  } catch (e) { next(e); }
});

router.get('/doctors', async (_req, res, next) => {
  try {
    const doctors = await db.listDoctors();
    res.json({ success: true, data: doctors });
  } catch (e) { next(e); }
});

router.get('/ssrme', async (req, res, next) => {
  if (!config.enableSsrme) {
    return res.status(503).json({
      success: true,
      code: 503,
      message: 'Terhubung',
    });
  }
  try {
    const data = await db.listSsrmeVisits({
      q: str(req.query.q),
      unit: str(req.query.unit),
      onlyReady: req.query.only_ready !== 'false',
      page: req.query.page,
      limit: req.query.limit,
    });
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

router.get('/kyc', async (req, res, next) => {
  try {
    const allowed = new Set(['all', 'unvalidated', 'validated', 'no_ihs', 'has_ihs']);
    const rawFilter = str(req.query.filter, 20).toLowerCase() || 'all';
    const filter = allowed.has(rawFilter) ? rawFilter : 'all';

    const data = await db.listKycPatients({
      q: str(req.query.q),
      filter,
      page: req.query.page,
      limit: req.query.limit,
    });
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

router.post('/sync-ihs', resolveEnv, async (req, res, next) => {
  try {
    const niks = Array.isArray(req.body && req.body.niks) ? req.body.niks : [];
    if (niks.length > 100) {
      return res.status(400).json({
        success: false,
        code: 400,
        message: 'Maksimal 100 NIK per permintaan sinkronisasi',
      });
    }
    const results = await fhir.lookupPatientsBatch(req.ssEnv, niks);
    res.json({ success: true, env: req.ssEnv, data: results });
  } catch (e) { next(e); }
});

router.post('/kyc-status', (req, res) => {
  const b = req.body || {};
  const nik = str(b.nik, 16);
  if (!NIK_RE.test(nik)) {
    return res.status(400).json({ success: false, code: 400, message: 'nik harus 16 digit angka' });
  }

  const validated = b.validated !== false;
  if (validated) {
    const entry = kycStatusStore.markValidated({
      nik,
      no_rm: str(b.no_rm, 30),
      name: str(b.name, 150),
      ihs_number: str(b.ihs_number, 30),
      agent_name: str(b.agent_name, 150),
      source: 'manual',
      env: 'production',
    });
    db.invalidateStats();
    return res.json({ success: true, data: { validated: true, entry } });
  }

  kycStatusStore.unmarkValidated(nik, str(b.ihs_number, 30));
  db.invalidateStats();
  return res.json({ success: true, data: { validated: false, nik } });
});

module.exports = router;

