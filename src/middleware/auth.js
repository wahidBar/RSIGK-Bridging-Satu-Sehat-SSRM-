'use strict';
const crypto = require('crypto');
const { config, isConfigured } = require('../config');

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Autentikasi SIMRS -> aplikasi ini lewat header X-API-Key. */
function requireApiKey(req, res, next) {
  const key = req.get('x-api-key');
  if (!key || !safeEqual(key, config.apiKey)) {
    return res.status(401).json({ success: false, code: 401, message: 'API key tidak valid' });
  }
  next();
}

/** Tentukan environment SATUSEHAT untuk request ini. */
function resolveEnv(req, res, next) {
  let name = config.defaultEnv;
  const override = req.get('x-ss-env');
  if (override) {
    if (!config.allowEnvOverride) {
      return res.status(403).json({ success: false, code: 403, message: 'Override environment tidak diizinkan' });
    }
    name = override.toLowerCase();
  }
  if (!config.environments[name]) {
    return res.status(400).json({ success: false, code: 400, message: "Environment harus 'sandbox' atau 'production'" });
  }
  if (!isConfigured(config.environments[name])) {
    return res.status(400).json({ success: false, code: 400, message: `Credential environment '${name}' belum dikonfigurasi` });
  }
  req.ssEnv = name;
  next();
}

module.exports = { requireApiKey, resolveEnv };
