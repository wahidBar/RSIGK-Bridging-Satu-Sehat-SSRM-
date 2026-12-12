'use strict';
const { config } = require('../config');
const { postText, normalizeError, is2xx, effectiveStatus } = require('./apiClient');
const crypto_ = require('./kycCrypto');
const logger = require('../logger');
const kycStatusStore = require('./kycStatusStore');

const url = (envName, path) => `${config.environments[envName].kycUrl}${path}`;

// Sesi KYC sementara: SATUSEHAT menyimpan public_key dari /generate-url per frame token,
// lalu mengenkripsi respons /challenge-code dengan public_key tersebut.
// Catatan: ketika browser membuka URL validasi (validation-web), halaman tersebut menjalankan
// init-secure yang menimpa public_key pada token itu dengan key milik browser.
// Karena itu kami juga menyimpan sesi khusus backend (backendSessions) atau membuat sesi baru otomatis
// bila dekripsi dengan frameToken gagal (oaep decoding error).
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 1000;
const sessions = new Map(); // frameToken -> { privateKey, envName, agent_name, agent_nik, expiresAt }
const backendSessions = new Map(); // `${envName}:${agent_nik}` -> { token, privateKey, expiresAt }

function pruneMap(map, now = Date.now()) {
  for (const [k, v] of map) {
    if (v.expiresAt <= now) map.delete(k);
  }
  while (map.size >= MAX_SESSIONS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function clearSessions() {
  sessions.clear();
  backendSessions.clear();
}

function fail(httpStatus, message, extra = {}) {
  return { ok: false, httpStatus, message, errorCode: null, requestId: null, ...extra };
}

function decryptKycResponse(raw, privateKey, envName, action) {
  if (!crypto_.isArmored(raw.text)) {
    if (!raw.data && raw.text) {
      logger.warn('kyc_response_not_armored', { env: envName, action, text: raw.text.slice(0, 200) });
    }
    return { ok: true, res: raw };
  }

  try {
    const decrypted = crypto_.decryptMessage(raw.text, privateKey);
    return { ok: true, res: { ...raw, data: JSON.parse(decrypted), text: '' } };
  } catch (e) {
    logger.error('kyc_decrypt_failed', { env: envName, action, message: e.message });
    if (raw.data) return { ok: true, res: raw };
    return {
      ok: false,
      decryptFailed: true,
      error: fail(502, 'Gagal mendekripsi respons KYC dari SATUSEHAT: ' + e.message),
    };
  }
}

/**
 * 4.1 Generate URL Validasi - WAJIB terenkripsi (server menolak JSON polos).
 * Request  : {agent_name, agent_nik, public_key} -> AES-GCM + RSA-OAEP(public key SATUSEHAT) -> text/plain
 * Response : terenkripsi dengan public_key yang kita kirim -> didekripsi memakai private key sesi.
 */
async function generateValidationUrl(envName, { agent_name, agent_nik }, { trackSession = true } = {}) {
  const envCfg = config.environments[envName];
  let kp;
  try {
    kp = await crypto_.generateClientKeyPair();
  } catch (e) {
    logger.error('kyc_keypair_failed', { env: envName, message: e.message });
    return fail(500, 'Gagal membuat RSA keypair untuk enkripsi KYC');
  }

  let armored;
  try {
    const plaintext = JSON.stringify({ agent_name, agent_nik, public_key: kp.publicKeyPem });
    armored = crypto_.encryptMessage(plaintext, envCfg.kycPublicKey, { lineWidth: config.kycArmorWidth });
  } catch (e) {
    logger.error('kyc_encrypt_failed', { env: envName, message: e.message });
    return fail(500, 'Gagal mengenkripsi request KYC: ' + e.message);
  }

  const raw = await postText(envName, url(envName, '/generate-url'), armored);

  logger.info('kyc_generate_url_raw', {
    env: envName,
    http_status: raw.status,
    is_armored: crypto_.isArmored(raw.text),
    text_preview: raw.text ? raw.text.slice(0, 80) : null,
  });

  const dec = decryptKycResponse(raw, kp.privateKey, envName, 'generate_url');
  if (!dec.ok) return dec.error;

  const r = dec.res;
  const status = effectiveStatus(r);
  const d = r.data && r.data.data;

  if (status < 300 && d && d.url) {
    const token = d.token || String(d.url).split('/').filter(Boolean).pop();
    if (token && trackSession) {
      pruneMap(sessions);
      sessions.set(token, {
        privateKey: kp.privateKey,
        envName,
        agent_name,
        agent_nik,
        expiresAt: Date.now() + SESSION_TTL_MS,
      });
    }
    return {
      ok: true,
      privateKey: kp.privateKey,
      data: { url: d.url, token, agent_name: d.agent_name },
    };
  }

  const errInfo = normalizeError({ ...r, status });
  logger.warn('kyc_generate_url_failed', { env: envName, status, message: errInfo.message });
  return { ok: false, ...errInfo };
}

async function getOrCreateBackendSession(envName, agent_name, agent_nik) {
  const key = `${envName}:${agent_nik}`;
  const hit = backendSessions.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    return { ok: true, token: hit.token, privateKey: hit.privateKey, fromCache: true };
  }
  const gen = await generateValidationUrl(envName, { agent_name, agent_nik }, { trackSession: false });
  if (!gen.ok) return gen;
  pruneMap(backendSessions);
  backendSessions.set(key, {
    token: gen.data.token,
    privateKey: gen.privateKey,
    expiresAt: Date.now() + SESSION_TTL_MS,
  });
  return { ok: true, token: gen.data.token, privateKey: gen.privateKey, fromCache: false };
}

async function sendChallengeCode(envName, { nik, name }, token, privateKey) {
  const envCfg = config.environments[envName];
  let armored;
  try {
    const plaintext = JSON.stringify({
      metadata: { method: 'request_per_nik' },
      data: { nik, name },
    });
    armored = crypto_.encryptMessage(plaintext, envCfg.kycPublicKey, { lineWidth: config.kycArmorWidth });
  } catch (e) {
    logger.error('kyc_encrypt_failed', { env: envName, action: 'challenge_code', message: e.message });
    return { ok: false, error: fail(500, 'Gagal mengenkripsi request challenge-code KYC: ' + e.message) };
  }

  const raw = await postText(envName, url(envName, '/challenge-code'), armored, {
    'X-Frame-Token': token,
  });

  logger.info('kyc_challenge_code_raw', {
    env: envName,
    http_status: raw.status,
    is_armored: crypto_.isArmored(raw.text),
    has_data: Boolean(raw.data),
  });

  const dec = decryptKycResponse(raw, privateKey, envName, 'challenge_code');
  if (!dec.ok) return { ok: false, decryptFailed: dec.decryptFailed, error: dec.error };

  const r = dec.res;
  const status = effectiveStatus(r);
  const d = r.data && r.data.data;

  if (status < 300 && is2xx(r) && d && d.challenge_code != null) {
    if (envName === 'production') {
      kycStatusStore.markValidated({
        nik,
        name: d.name || name,
        ihs_number: d.ihs_number || '',
        source: 'challenge_code',
        env: envName,
      });
    }
    return {
      ok: true,
      result: {
        ok: true,
        data: {
          name: d.name,
          ihs_number: d.ihs_number,
          challenge_code: String(d.challenge_code),
          created_timestamp: d.created_timestamp,
          expired_timestamp: d.expired_timestamp,
        },
      },
    };
  }

  const errInfo = normalizeError({ ...r, status });
  if (envName === 'production' && /Unknown method:\s*request_per_nik/i.test(errInfo.message)) {
    errInfo.message =
      `${errInfo.message} — Pada SATUSEHAT Production, metode request_per_nik tidak diaktifkan; ` +
      'pasien membuka kode verifikasi (Kode Akses) langsung di aplikasi SATUSEHAT Mobile lalu petugas memasukkannya pada form validasi KYC.';
  }
  logger.warn('kyc_challenge_code_failed', { env: envName, status, message: errInfo.message });
  return { ok: false, error: { ok: false, ...errInfo } };
}

/**
 * 4.2 Generate Kode Verifikasi -> challenge_code yang tampil di SATUSEHAT Mobile pasien.
 * Jika frame_token sudah dipakai oleh tab browser (yang menimpa public_key di SATUSEHAT via init-secure),
 * otomatis membuat sesi khusus backend menggunakan agent_name + agent_nik agar dekripsi tidak gagal OAEP.
 */
async function generateChallengeCode(envName, { nik, name }, { frameToken, agent_name, agent_nik } = {}) {
  const session = frameToken ? sessions.get(frameToken) : null;
  if (frameToken) {
    if (!session || session.expiresAt <= Date.now()) {
      if (session) sessions.delete(frameToken);
      if (!agent_name || !agent_nik) {
        return fail(400, 'Sesi KYC (frame_token) tidak ditemukan atau kedaluwarsa. Jalankan generate-url ulang.');
      }
    } else if (session.envName !== envName) {
      return fail(400, `frame_token dibuat untuk environment '${session.envName}', tidak cocok dengan '${envName}'`);
    }
  } else if (!agent_name || !agent_nik) {
    return fail(400, 'frame_token atau agent_name & agent_nik wajib diisi');
  }

  const effAgentName = agent_name || (session && session.agent_name);
  const effAgentNik = agent_nik || (session && session.agent_nik);

  // Jika ada sesi browser yang valid, coba pakai dulu; namun jika gagal dekripsi (karena tab browser
  // menjalankan init-secure dan menimpa key di SATUSEHAT), fallback ke sesi backend terpisah.
  if (session && session.expiresAt > Date.now()) {
    const res1 = await sendChallengeCode(envName, { nik, name }, frameToken, session.privateKey);
    if (res1.ok) return res1.result;
    if (!res1.decryptFailed || !effAgentName || !effAgentNik) return res1.error;

    logger.warn('kyc_session_key_rotated_fallback', { env: envName });
    backendSessions.delete(`${envName}:${effAgentNik}`);
  }

  const bs = await getOrCreateBackendSession(envName, effAgentName, effAgentNik);
  if (!bs.ok) return bs;

  let res2 = await sendChallengeCode(envName, { nik, name }, bs.token, bs.privateKey);
  if (res2.ok) return res2.result;

  if (res2.decryptFailed && bs.fromCache) {
    backendSessions.delete(`${envName}:${effAgentNik}`);
    const fresh = await getOrCreateBackendSession(envName, effAgentName, effAgentNik);
    if (!fresh.ok) return fresh;
    res2 = await sendChallengeCode(envName, { nik, name }, fresh.token, fresh.privateKey);
    if (res2.ok) return res2.result;
  }

  return res2.error;
}

module.exports = { generateValidationUrl, generateChallengeCode, clearSessions };
