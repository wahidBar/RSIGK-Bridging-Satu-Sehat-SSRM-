'use strict';
const { config } = require('../config');

const REQUIRED = ['patient_id', 'patient_name', 'practitioner_id', 'practitioner_name'];
const MAX = 200;

/** Validasi body, isi organization_* dari config environment (bukan dari client). */
function validateAccessBody(req, res, next) {
  const b = req.body || {};
  const errors = [];
  const clean = {};

  for (const f of REQUIRED) {
    const v = typeof b[f] === 'string' ? b[f].trim() : '';
    if (!v) errors.push(`${f} wajib diisi`);
    else if (v.length > MAX) errors.push(`${f} terlalu panjang`);
    clean[f] = v;
  }

  const envCfg = config.environments[req.ssEnv];
  clean.organization_id = envCfg.orgId;
  clean.organization_name = envCfg.orgName;

  const emergency = b.emergency === true;
  let emergencyInfo = null;
  if (emergency) {
    const reason = typeof b.emergency_reason === 'string' ? b.emergency_reason.trim() : '';
    const companion = typeof b.companion_name === 'string' ? b.companion_name.trim() : '';
    if (!reason) errors.push('emergency_reason wajib diisi pada kondisi emergency');
    if (!companion) errors.push('companion_name (pengantar/wali) wajib diisi pada kondisi emergency');
    emergencyInfo = {
      reason: reason.slice(0, 1000),
      companion_name: companion.slice(0, MAX),
      companion_relation: typeof b.companion_relation === 'string' ? b.companion_relation.trim().slice(0, MAX) : '',
      companion_contact: typeof b.companion_contact === 'string' ? b.companion_contact.trim().slice(0, 50) : '',
    };
  }

  if (errors.length) return res.status(400).json({ success: false, code: 400, message: errors.join('; ') });

  req.accessParams = clean;
  req.emergency = emergency;
  req.emergencyInfo = emergencyInfo;
  req.operatorId = String(b.operator_id || req.get('x-operator-id') || '').trim().slice(0, MAX);
  next();
}

module.exports = { validateAccessBody };
