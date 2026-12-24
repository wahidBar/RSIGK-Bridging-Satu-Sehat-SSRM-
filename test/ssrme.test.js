'use strict';
process.env.NODE_ENV = 'test';
process.env.APP_API_KEY = 'test-api-key-test-api-key-1234';
process.env.SATUSEHAT_ENV = 'sandbox';
process.env.ENABLE_SSRME = 'true';
process.env.ALLOW_ENV_OVERRIDE = 'true';
process.env.ENABLE_TEST_UI = 'true';
process.env.AUDIT_DISABLED = 'true';
process.env.SATU_SEHAT_SSO_SECRET = 'test-sso-secret-with-at-least-32-characters';
process.env.SESSION_SECRET = 'test-session-secret-with-at-least-32-characters';
process.env.REDIS_URL = 'redis://127.0.0.1:6379';
process.env.SSO_LOGOUT_RETURN_URL = 'http://sobat.rs/rsig/billing/logout_proc.php';
process.env.SSO_LOGOUT_FALLBACK_URL = 'http://192.168.0.150/rsig/billing/logout_proc.php';
for (const e of ['SANDBOX', 'PRODUCTION']) {
  process.env[`SS_${e}_CLIENT_ID`] = `cid-${e}`;
  process.env[`SS_${e}_CLIENT_SECRET`] = `sec-${e}`;
  process.env[`SS_${e}_ORG_ID`] = `org-${e}`;
  process.env[`SS_${e}_ORG_NAME`] = `RS ${e}`;
}

const platform = require('./helpers/fakePlatform');
process.env.SS_SANDBOX_KYC_PUBLIC_KEY = platform.publicKeyPem;
process.env.SS_PRODUCTION_KYC_PUBLIC_KEY = platform.publicKeyPem;

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const session = require('express-session');
const jwt = require('jsonwebtoken');
const { createApp } = require('../src/app');
const tokens = require('../src/services/tokenService');
const kycService = require('../src/services/kycService');
const dbService = require('../src/services/dbService');
const kycStatusStore = require('../src/services/kycStatusStore');
const fhirService = require('../src/services/fhirService');
const { config, DEFAULT_KYC_PUBLIC_KEYS } = require('../src/config');

const realFetch = global.fetch;
let calls = [];
let shlMode = 'ok'; // ok | consent
let kycMode = 'ok'; // ok | business | timeout | garbled | missingbegin | prodUnknownMethod
let lastKycRequest = null;
let lastChallengeRequest = null;
const sessionClientKeys = new Map();
let tokenSeq = 0;
const makeUrlResp = (token) => ({
  metadata: { code: '200', message: 'OK' },
  data: {
    agent_name: 'Petugas',
    agent_nik: '3201000000000001',
    token,
    url: `https://x.kemkes.go.id/kyc/v1/validation-web/${token}`,
  },
});
const URL_RESP = makeUrlResp('tk-12345678');
const CHALLENGE_RESP = {
  metadata: { code: '200', message: 'OK' },
  data: {
    nik: '3201000000000002',
    name: 'Budi',
    ihs_number: 'P123',
    challenge_code: 804821,
    created_timestamp: 'a',
    expired_timestamp: 'b',
  },
};

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

global.fetch = async (url, opts = {}) => {
  url = String(url);
  if (!url.includes('api-satusehat')) return realFetch(url, opts); // request ke server test lokal
  calls.push({ url, opts });
  if (url.includes('/accesstoken')) return json(200, { access_token: 'tok-' + url.includes('-stg'), expires_in: '3599' });
  if (url.endsWith('/v2/ntl/chl')) {
    return json(200, {
      success: true, code: 200, message: 'consent verification link created',
      data: { shlinkId: 'x', verificationUrl: 'https://v', expiredAt: 'soon' }, request_id: 'r1',
    });
  }
  if (url.endsWith('/v2/ntl/shl')) {
    if (shlMode === 'consent') return json(403, { success: false, code: 403, message: 'consent required', data: { code: 'CONSENT_REQUIRED' }, request_id: 'r2' });
    return json(200, {
      success: true, code: 200, message: 'national medical record created',
      data: { consentId: 'c', expiredAt: 'soon', partial: false, shlinkUrl: 'https://shl', warnings: [] }, request_id: 'r3',
    });
  }
  if (url.endsWith('/kyc/v1/generate-url')) {
    if (kycMode === 'timeout') return new Response('Gateway Timeout', { status: 504, headers: { 'Content-Type': 'text/plain' } });
    const reject = (err) => json(200, { metadata: { code: '400', message: 'Error: Bad Request' }, data: { error: err } });
    const body = String(opts.body || '');
    if (kycMode === 'missingbegin') return reject('missing begin tag');
    if (!platform.isArmored(body) || !String(opts.headers['Content-Type']).startsWith('text/plain')) return reject('missing begin tag');
    let req;
    try { req = platform.decryptRequest(body); } catch (_) { return reject('Failed to decrypt message'); }
    lastKycRequest = { req, raw: body };
    if (kycMode === 'garbled') return new Response('-----BEGIN ENCRYPTED MESSAGE-----\r\nAAAA\r\n-----END ENCRYPTED MESSAGE-----', { status: 200 });
    const tok = kycMode === 'rotatedBrowserKey' && tokenSeq++ > 0 ? `tk-backend-${tokenSeq}` : URL_RESP.data.token;
    sessionClientKeys.set(tok, req.public_key);
    return new Response(platform.encryptResponse(makeUrlResp(tok), req.public_key), { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  if (url.endsWith('/kyc/v1/challenge-code')) {
    if (kycMode === 'business') return json(403, { resourceType: 'OperationOutcome', issue: [{ severity: 'invalid', code: 'value', details: { text: 'resource cannot be accessed due to business rule' } }] });
    const reject = (err) => json(200, { metadata: { code: '400', message: 'Error: Bad Request' }, data: { error: err } });
    const body = String(opts.body || '');
    if (!platform.isArmored(body) || !String(opts.headers['Content-Type']).startsWith('text/plain')) return reject('Failed to decrypt message');
    const frameToken = opts.headers['X-Frame-Token'];
    const clientPubKey = frameToken && sessionClientKeys.get(frameToken);
    if (!clientPubKey) return reject('Invalid or missing public key');
    let req;
    try { req = platform.decryptRequest(body); } catch (_) { return reject('Failed to decrypt message'); }
    lastChallengeRequest = { req, raw: body };
    if (kycMode === 'prodUnknownMethod') {
      const errBody = { metadata: { code: '400', message: 'Error: Bad Request' }, data: { error: 'Unknown method: request_per_nik' } };
      return new Response(platform.encryptResponse(errBody, clientPubKey), { status: 200, headers: { 'Content-Type': 'text/plain' } });
    }
    if (kycMode === 'rotatedBrowserKey' && frameToken === URL_RESP.data.token) {
      // Simulasi tab browser validation-web yang menimpa public_key dengan key browser sendiri
      return new Response(platform.encryptResponse(CHALLENGE_RESP, platform.publicKeyPem), { status: 200, headers: { 'Content-Type': 'text/plain' } });
    }
    return new Response(platform.encryptResponse(CHALLENGE_RESP, clientPubKey), { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  if (url.includes('/fhir-r4/v1/Patient')) {
    if (url.includes('3529011310000002')) {
      return json(200, { resourceType: 'Bundle', total: 1, entry: [{ resource: { id: 'P99900011122', active: true } }] });
    }
    return json(200, { resourceType: 'Bundle', total: 0, entry: [] });
  }
  return json(404, {});
};

const body = { patient_id: 'P1', patient_name: 'Tn. A', practitioner_id: '1000', practitioner_name: 'dr. B' };
let server, base;
let uiSessionCookie;
const usedSsoJtis = new Set();
const redisClient = {
  async set(key, _value, options) {
    assert.deepEqual(options, { NX: true, EX: 120 });
    if (usedSsoJtis.has(key)) return null;
    usedSsoJtis.add(key);
    return 'OK';
  },
};
test.before(async () => {
  server = createApp({ redisClient, sessionStore: new session.MemoryStore() }).listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/ssrme`;
});
test.after(() => server.close());
test.beforeEach(() => {
  calls = [];
  shlMode = 'ok';
  kycMode = 'ok';
  tokenSeq = 0;
  lastKycRequest = null;
  lastChallengeRequest = null;
  sessionClientKeys.clear();
  kycService.clearSessions();
  kycStatusStore.clearAll();
  fhirService.clearCache();
  dbService.setPool(null);
  tokens.clearAll();
});

const kycBase = () => base.replace('/api/ssrme', '/api/kyc');
const appBase = () => base.replace('/api/ssrme', '');
const post = (path, b, h = {}) => realFetch((path.startsWith('/kyc') ? kycBase() + path.slice(4) : base + path), {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': process.env.APP_API_KEY, ...h }, body: JSON.stringify(b),
});
const uiRequest = (url, opts = {}) => realFetch(url, {
  ...opts,
  headers: { ...(opts.headers || {}), ...(uiSessionCookie ? { Cookie: uiSessionCookie } : {}) },
});

test('SSO memvalidasi JWT, memakai jti sekali, dan mengunci UI tanpa session', async () => {
  const direct = await realFetch(appBase() + '/', {
    headers: { Accept: 'text/html' },
    redirect: 'manual',
  });
  assert.equal(direct.status, 303);
  assert.equal(direct.headers.get('location'), '/auth/logout');

  const uiApi = await realFetch(appBase() + '/ui-api/config', { redirect: 'manual' });
  assert.equal(uiApi.status, 401);
  assert.equal(uiApi.headers.get('location'), '/auth/logout');

  const token = jwt.sign(
    { username: 'operator-simrs' },
    process.env.SATU_SEHAT_SSO_SECRET,
    {
      subject: 'user-123',
      jwtid: 'sso-test-jti',
      issuer: 'billing2',
      audience: 'satu-sehat',
      expiresIn: '60s',
    },
  );
  const response = await realFetch(appBase() + '/auth/sso', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ sso_token: token }),
    redirect: 'manual',
  });
  assert.equal(response.status, 303);
  const setCookie = response.headers.get('set-cookie');
  const expiresAt = Date.parse(setCookie.match(/Expires=([^;]+)/i)[1]);
  assert.ok(expiresAt - Date.now() > 29 * 60 * 1000);
  assert.ok(expiresAt - Date.now() <= 30 * 60 * 1000);
  const cookie = setCookie.split(';', 1)[0];
  uiSessionCookie = cookie;
  const uiPage = await realFetch(appBase() + '/', { headers: { Cookie: cookie } });
  assert.equal(uiPage.status, 200);

  const replay = await realFetch(appBase() + '/auth/sso', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ sso_token: token }),
  });
  assert.equal(replay.status, 401);
});

test('SSO menolak signature yang salah', async () => {
  const token = jwt.sign({ username: 'operator-simrs' }, 'wrong-secret', {
    subject: 'user-123',
    jwtid: 'sso-invalid-signature',
    issuer: 'billing2',
    audience: 'satu-sehat',
    expiresIn: '60s',
  });
  const response = await realFetch(appBase() + '/auth/sso', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ sso_token: token }),
  });
  assert.equal(response.status, 401);
});

test('UI dan endpoint SSO ditutup jika session store tidak tersedia', async () => {
  const appWithoutStore = createApp().listen(0);
  const url = `http://127.0.0.1:${appWithoutStore.address().port}`;
  try {
    assert.equal((await realFetch(`${url}/`)).status, 503);
    assert.equal((await realFetch(`${url}/auth/sso`, { method: 'POST' })).status, 503);
    assert.equal((await realFetch(`${url}/auth/logout`)).status, 503);
  } finally {
    await new Promise((resolve) => appWithoutStore.close(resolve));
  }
});

test('SSRME bisa dinonaktifkan tanpa menonaktifkan endpoint KYC', async () => {
  const previous = config.enableSsrme;
  config.enableSsrme = false;
  const app = createApp().listen(0);
  const url = `http://127.0.0.1:${app.address().port}`;
  const headers = { 'X-API-Key': process.env.APP_API_KEY, 'Content-Type': 'application/json' };
  try {
    const uiConfig = await uiRequest(appBase() + '/ui-api/config');
    assert.equal(uiConfig.status, 200);
    assert.equal((await uiConfig.json()).ssrme_enabled, false);
    assert.equal((await uiRequest(appBase() + '/ui-api/ssrme/ping')).status, 503);
    assert.equal((await uiRequest(appBase() + '/ui-api/patients/ssrme')).status, 503);

    const ssrme = await realFetch(`${url}/api/ssrme/ping`, { headers });
    assert.equal(ssrme.status, 503);
    assert.equal((await ssrme.json()).message, 'Modul SSRME sedang dinonaktifkan sementara');

    const visits = await realFetch(`${url}/api/patients/ssrme`, { headers });
    assert.equal(visits.status, 503);

    const kyc = await realFetch(`${url}/api/kyc/generate-url`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(kyc.status, 400);
  } finally {
    config.enableSsrme = previous;
    await new Promise((resolve) => app.close(resolve));
  }
});

test('tanpa API key -> 401', async () => {
  const r = await realFetch(base + '/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 401);
});

test('validasi: field wajib', async () => {
  const r = await post('/open', { patient_id: 'P1' });
  assert.equal(r.status, 400);
});

test('sandbox: pakai URL staging & org dari config, bukan dari client', async () => {
  const r = await post('/open', { ...body, organization_id: 'HACK' });
  assert.equal(r.status, 200);
  const shl = calls.find((c) => c.url.endsWith('/ssrme/v2/ntl/shl'));
  assert.ok(shl.url.startsWith('https://api-satusehat-stg.dto.kemkes.go.id/'));
  assert.equal(JSON.parse(shl.opts.body).organization_id, 'org-SANDBOX');
});

test('production via override header: URL & credential production', async () => {
  const r = await post('/open', body, { 'X-SS-Env': 'production' });
  assert.equal(r.status, 200);
  assert.ok(calls.every((c) => c.url.startsWith('https://api-satusehat.kemkes.go.id/')));
  assert.equal((await r.json()).env, 'production');
});

test('token di-cache per environment', async () => {
  await post('/open', body); await post('/open', body);
  assert.equal(calls.filter((c) => c.url.includes('/accesstoken')).length, 1);
});

test('/access: consent belum ada -> CHL & status CONSENT_REQUIRED', async () => {
  shlMode = 'consent';
  const d = await (await post('/access', body)).json();
  assert.equal(d.status, 'CONSENT_REQUIRED');
  assert.equal(d.data.verificationUrl, 'https://v');
  assert.ok(d.data.qr_data_url.startsWith('data:image/png;base64,'));
});

test('/consent: kembalikan verificationUrl beserta qr_data_url', async () => {
  const r = await post('/consent', body);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.data.verificationUrl, 'https://v');
  assert.ok(d.data.qr_data_url.startsWith('data:image/png;base64,'));
});

test('/access: consent ada -> READY + shlinkUrl', async () => {
  const d = await (await post('/access', body)).json();
  assert.equal(d.status, 'READY');
  assert.equal(d.data.shlinkUrl, 'https://shl');
});

test('emergency: wajib alasan & pengantar; CHL membawa type_medical_summary', async () => {
  assert.equal((await post('/access', { ...body, emergency: true })).status, 400);
  const r = await post('/access', { ...body, emergency: true, emergency_reason: 'henti jantung', companion_name: 'Budi' });
  assert.equal(r.status, 200);
  const chl = calls.find((c) => c.url.endsWith('/v2/ntl/chl'));
  assert.equal(JSON.parse(chl.opts.body).type_medical_summary, 'EMERGENCY');
});

test('/open tanpa consent -> 403 CONSENT_REQUIRED diteruskan', async () => {
  shlMode = 'consent';
  const r = await post('/open', body);
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error_code, 'CONSENT_REQUIRED');
});

const agent = { agent_name: 'Petugas', agent_nik: '3201000000000001' };
const pasien = { nik: '3201000000000002', name: 'Budi' };

test('config default KYC public key berbeda antara sandbox dan production', () => {
  assert.notEqual(DEFAULT_KYC_PUBLIC_KEYS.sandbox, DEFAULT_KYC_PUBLIC_KEYS.production);
  assert.match(DEFAULT_KYC_PUBLIC_KEYS.production, /xLwvebfOrPLIODIxAwFp/);
});

test('KYC tanpa API key -> 401', async () => {
  const r = await realFetch(kycBase() + '/challenge-code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 401);
});

test('KYC validasi: NIK harus 16 digit & frame_token wajib', async () => {
  assert.equal((await post('/kyc/challenge-code', { nik: '123', name: 'A' })).status, 400);
  assert.equal((await post('/kyc/challenge-code', pasien)).status, 400);
  assert.equal((await post('/kyc/challenge-code', { ...pasien, frame_token: 'bad token!' })).status, 400);
  assert.equal((await post('/kyc/challenge-code', { ...pasien, frame_token: 'unknown-token-123' })).status, 400);
  assert.equal((await post('/kyc/generate-url', { agent_name: 'A', agent_nik: 'abc' })).status, 400);
});

test('KYC generate-url: request terenkripsi (text/plain, armor CRLF, baris <=76), respons didekripsi', async () => {
  const r = await post('/kyc/generate-url', agent);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const d = await r.json();
  assert.equal(d.data.url, URL_RESP.data.url);
  assert.equal(d.data.token, 'tk-12345678');

  const c = calls.find((x) => x.url.endsWith('/kyc/v1/generate-url'));
  assert.ok(c.url.startsWith('https://api-satusehat-stg.dto.kemkes.go.id/kyc/v1/'));
  assert.equal(c.opts.headers['Content-Type'], 'text/plain');
  const raw = lastKycRequest.raw;
  assert.ok(raw.startsWith('-----BEGIN ENCRYPTED MESSAGE-----\r\n') && raw.endsWith('-----END ENCRYPTED MESSAGE-----'));
  assert.ok(raw.split('\r\n').slice(1, -1).every((l) => l.length <= 76));
  // isi terdekripsi di sisi "SATUSEHAT"
  assert.equal(lastKycRequest.req.agent_name, agent.agent_name);
  assert.equal(lastKycRequest.req.agent_nik, agent.agent_nik);
  assert.match(lastKycRequest.req.public_key, /^-----BEGIN PUBLIC KEY-----/);
});

test('KYC generate-url: server menolak -> HTTP 200 + metadata.code 400 dipetakan ke 400 dengan detail', async () => {
  const orig = platform.decryptRequest; platform.decryptRequest = () => { throw new Error('x'); };
  try {
    const r = await post('/kyc/generate-url', agent);
    assert.equal(r.status, 400);
    assert.match((await r.json()).message, /Failed to decrypt message/);
  } finally { platform.decryptRequest = orig; }
});

test('KYC generate-url: respons terenkripsi rusak -> 502', async () => {
  kycMode = 'garbled';
  const r = await post('/kyc/generate-url', agent);
  assert.equal(r.status, 502);
  assert.match((await r.json()).message, /mendekripsi/);
});

test('KYC challenge-code: alur sesi generate-url -> challenge-code terenkripsi & didekripsi', async () => {
  const g = await (await post('/kyc/generate-url', agent)).json();
  const r = await post('/kyc/challenge-code', { ...pasien, frame_token: g.data.token });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.data.challenge_code, '804821');
  assert.equal(d.data.ihs_number, 'P123');

  const chCall = calls.find((x) => x.url.endsWith('/challenge-code'));
  assert.equal(chCall.opts.headers['Content-Type'], 'text/plain');
  assert.equal(chCall.opts.headers['X-Frame-Token'], g.data.token);
  assert.deepEqual(lastChallengeRequest.req, { metadata: { method: 'request_per_nik' }, data: pasien });
});

test('KYC challenge-code: fallback otomatis saat frame_token ditimpa key browser (RSA-OAEP mismatch)', async () => {
  kycMode = 'rotatedBrowserKey';
  const g = await (await post('/kyc/generate-url', agent)).json();
  const r = await post('/kyc/challenge-code', { ...pasien, frame_token: g.data.token });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.data.challenge_code, '804821');
  assert.equal(calls.filter((x) => x.url.endsWith('/generate-url')).length, 2);
});

test('KYC challenge-code: langsung tanpa frame_token memakai agent_name & agent_nik', async () => {
  const r = await post('/kyc/challenge-code', { ...pasien, ...agent });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).data.challenge_code, '804821');
});

test('KYC challenge-code: menolak frame_token beda environment', async () => {
  const g = await (await post('/kyc/generate-url', agent)).json();
  const r = await post('/kyc/challenge-code', { ...pasien, frame_token: g.data.token }, { 'X-SS-Env': 'production' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).message, /environment/i);
});

test('KYC production via override: URL kyc production & pesan informatif saat request_per_nik ditolak', async () => {
  kycMode = 'prodUnknownMethod';
  const g = await (await post('/kyc/generate-url', agent, { 'X-SS-Env': 'production' })).json();
  const r = await post('/kyc/challenge-code', { ...pasien, frame_token: g.data.token }, { 'X-SS-Env': 'production' });
  assert.equal(r.status, 400);
  assert.ok(calls.find((x) => x.url.endsWith('/challenge-code')).url.startsWith('https://api-satusehat.kemkes.go.id/kyc/v1/'));
  const msg = (await r.json()).message;
  assert.match(msg, /Unknown method: request_per_nik/);
  assert.match(msg, /SATUSEHAT Mobile/);
});

test('KYC error OperationOutcome (business rule) diteruskan', async () => {
  const g = await (await post('/kyc/generate-url', agent)).json();
  kycMode = 'business';
  const r = await post('/kyc/challenge-code', { ...pasien, frame_token: g.data.token });
  assert.equal(r.status, 403);
  assert.match((await r.json()).message, /business rule/);
});

test('KYC upstream text/plain Gateway Timeout -> 504 dengan pesan', async () => {
  kycMode = 'timeout';
  const r = await post('/kyc/generate-url', agent);
  assert.equal(r.status, 504);
  assert.equal((await r.json()).message, 'Gateway Timeout');
});

test('KYC: detail data.error dari SATUSEHAT ikut diteruskan', async () => {
  kycMode = 'missingbegin';
  const r = await post('/kyc/generate-url', agent);
  assert.equal(r.status, 400);
  assert.match((await r.json()).message, /missing begin tag/);
});

test('/api/patients tetap memakai API key, /ui-api memerlukan session SSO', async () => {
  const rApi = await realFetch(base.replace('/api/ssrme', '/api/patients/status'));
  assert.equal(rApi.status, 401);

  const rUi = await uiRequest(base.replace('/api/ssrme', '/ui-api/ssrme/config'));
  assert.equal(rUi.status, 200);
  const cfg = await rUi.json();
  assert.equal(cfg.success, true);
  assert.equal(cfg.env, 'sandbox');
});

test('Modul pasien SSRME & KYC: mock DB + filter status KYC tervalidasi/belum', async () => {
  const mockRows = [
    {
      id: 102, kunjungan_id: 5002, pelayanan_id: 9002, no_rm: '080285',
      ihs_id_pasien: 'P01521788033', pasien_nama: 'ISMIYANTI. NY',
      nik_pasien: '3529011310000001', ihs_id_dokter: '10001324256',
      dokter_nama: null, dokter_nik: '3529010101800001',
      nama_unit: 'Poli Mata', tgl_kunjungan: '2026-12-01 08:00:00',
      diagnosa_kode: 'H52', diagnosa_nama: 'Refraction',
    },
    {
      id: 101, kunjungan_id: 5001, pelayanan_id: 9001, no_rm: '081876',
      ihs_id_pasien: null, pasien_nama: 'KHOLIS.TN',
      nik_pasien: '3529011310000002', ihs_id_dokter: '10001324256',
      dokter_nama: 'dr. Fardian Yedasukma, Sp.M', dokter_nik: '3529010101800001',
      nama_unit: 'Poli Mata', tgl_kunjungan: '2026-11-30 08:00:00',
      diagnosa_kode: 'H52', diagnosa_nama: 'Refraction',
    },
  ];
  dbService.setPool({
    async query(sql, params = []) {
      const s = String(sql);
      if (s.includes('SELECT 1')) return [[{ 1: 1 }]];
      if (s.includes('FROM b_ms_pegawai')) {
        return [[{ id: 1, ihs_id_dokter: '10001324256', dokter_nama: 'dr. Fardian Yedasukma, Sp.M', dokter_nik: '3529010101800001' }]];
      }
      if (s.includes('FROM b_ms_unit')) {
        return [[{ id: 10, nama_unit: 'Poli Mata' }]];
      }
      if (s.includes('SUM(ihs_id REGEXP')) {
        return [[{ total: 2, has_ihs: 1 }]];
      }
      if (s.includes('SELECT COUNT(*) AS total FROM b_ms_pasien')) {
        if (s.includes('NOT IN')) return [[{ total: mockRows.filter((r) => !params.includes(r.nik_pasien)).length }]];
        if (s.includes('IN (')) return [[{ total: mockRows.filter((r) => params.includes(r.nik_pasien)).length }]];
        return [[{ total: 2 }]];
      }
      if (s.includes('SELECT pl.pasien_id')) {
        return [[{ pasien_id: 102, nama_unit: 'Poli Mata', tgl_kunjungan: '2026-12-01' }]];
      }
      if (s.includes('SELECT COUNT(*) AS total') && s.includes('FROM b_pelayanan pl')) {
        return [[{ total: 1 }]];
      }
      if (s.includes('FROM b_pelayanan pl')) {
        return [[{ ...mockRows[0], dokter_nama: null }]];
      }
      if (s.includes('FROM b_ms_pasien')) {
        let filtered = mockRows;
        if (s.includes('NOT IN')) filtered = mockRows.filter((r) => !params.includes(r.nik_pasien));
        else if (s.includes('IN (')) filtered = mockRows.filter((r) => params.includes(r.nik_pasien));
        return [filtered];
      }
      return [[mockRows[0]]];
    },
  });

  const uiBase = base.replace('/api/ssrme', '/ui-api/patients');
  // SSRME list enriches missing dokter_nama from cache
  const rSsrme = await (await uiRequest(`${uiBase}/ssrme`)).json();
  assert.equal(rSsrme.success, true);
  assert.equal(rSsrme.data.rows[0].practitioner_name, 'dr. Fardian Yedasukma, Sp.M');
  assert.equal(rSsrme.data.rows[0].ready, true);

  // Mark 1 patient validated via API
  const rMark = await uiRequest(`${uiBase}/kyc-status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nik: '3529011310000001', no_rm: '080285', name: 'ISMIYANTI. NY', validated: true }),
  });
  assert.equal(rMark.status, 200);

  const rVal = await (await uiRequest(`${uiBase}/kyc?filter=validated`)).json();
  assert.equal(rVal.data.rows.length, 1);
  assert.equal(rVal.data.rows[0].nik, '3529011310000001');
  assert.equal(rVal.data.rows[0].kyc_validated, true);

  const rUnval = await (await uiRequest(`${uiBase}/kyc?filter=unvalidated`)).json();
  assert.equal(rUnval.data.rows.length, 1);
  assert.equal(rUnval.data.rows[0].nik, '3529011310000002');
  assert.equal(rUnval.data.rows[0].kyc_validated, false);

  const rSyncTooLarge = await uiRequest(`${uiBase}/sync-ihs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ niks: Array.from({ length: 101 }, (_, i) => String(i).padStart(16, '0')) }),
  });
  assert.equal(rSyncTooLarge.status, 400);
  assert.equal((await rSyncTooLarge.json()).message, 'Maksimal 100 NIK per permintaan sinkronisasi');

  // Sync IHS via FHIR Patient lookup
  const rSync = await uiRequest(`${uiBase}/sync-ihs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ niks: ['3529011310000002', '3529011310000099'] }),
  });
  assert.equal(rSync.status, 200);
  const jSync = await rSync.json();
  assert.equal(jSync.data.find((x) => x.nik === '3529011310000002').ihs_id, 'P99900011122');
  assert.equal(jSync.data.find((x) => x.nik === '3529011310000099').found, false);

  // Sandbox SHLink & challenge-code MUST NOT mark patient KYC validated
  const rSandOpen = await post('/open', { ...body, patient_id: 'P01521788033' });
  assert.equal(rSandOpen.status, 200);
  assert.equal(kycStatusStore.getStatus('', 'P01521788033'), null);

  // Production POST /consent (CHLink baru dibuat, belum disetujui pasien) MUST NOT mark patient KYC validated
  const rProdConsent = await post('/consent', { ...body, patient_id: 'P01521788999' }, { 'X-SS-Env': 'production' });
  assert.equal(rProdConsent.status, 200);
  assert.equal(kycStatusStore.getStatus('', 'P01521788999'), null);

  // Production non-emergency SHLink success auto-marks KYC status by IHS number
  const rProdOpen = await post('/open', { ...body, patient_id: 'P01521788033' }, { 'X-SS-Env': 'production' });
  assert.equal(rProdOpen.status, 200);
  assert.equal(kycStatusStore.getStatus('', 'P01521788033').source, 'ssrme_consent');
  assert.equal(kycStatusStore.getStatus('', 'P01521788033').env, 'production');

  // Unmark by NIK + IHS clears entry originally recorded by IHS key
  const rUnmark = await uiRequest(`${uiBase}/kyc-status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nik: '3529011310000001', ihs_number: 'P01521788033', validated: false }),
  });
  assert.equal(rUnmark.status, 200);
  assert.equal(kycStatusStore.getStatus('3529011310000001', 'P01521788033'), null);
});

test('logout SSO menghapus session dan mengarahkan ke host utama dengan fallback IP', async () => {
  const previousPrimary = config.sso.logoutReturnUrl;
  const previousFallback = config.sso.logoutFallbackUrl;
  const primaryServer = http.createServer((_req, res) => res.end('ok')).listen(0);
  const fallbackServer = http.createServer((_req, res) => res.end('ok')).listen(0);
  const primaryUrl = `http://127.0.0.1:${primaryServer.address().port}/rsig/billing/logout_proc.php`;
  const fallbackUrl = `http://127.0.0.1:${fallbackServer.address().port}/rsig/billing/logout_proc.php`;
  const closeServer = (server) => new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(resolve);
  });

  try {
    config.sso.logoutReturnUrl = primaryUrl;
    config.sso.logoutFallbackUrl = fallbackUrl;
    const response = await realFetch(appBase() + '/auth/logout?return=https://attacker.example/', {
      headers: { Cookie: uiSessionCookie },
      redirect: 'manual',
    });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), primaryUrl);
    assert.match(response.headers.get('set-cookie'), /^satu_sehat\.sid=;/);

    await closeServer(primaryServer);
    const fallbackResponse = await realFetch(appBase() + '/auth/logout', { redirect: 'manual' });
    assert.equal(fallbackResponse.status, 303);
    assert.equal(fallbackResponse.headers.get('location'), fallbackUrl);

    const staleSession = await realFetch(appBase() + '/', {
      headers: { Cookie: uiSessionCookie, Accept: 'text/html' },
      redirect: 'manual',
    });
    assert.equal(staleSession.status, 303);
    assert.equal(staleSession.headers.get('location'), '/auth/logout');
    uiSessionCookie = null;
  } finally {
    config.sso.logoutReturnUrl = previousPrimary;
    config.sso.logoutFallbackUrl = previousFallback;
    await Promise.all([closeServer(primaryServer), closeServer(fallbackServer)]);
  }
});

test('rate limit API eksternal tidak memblokir UI internal atau logout', async () => {
  const appWithIsolatedLimiters = createApp({
    redisClient: {
      async set() { return 'OK'; },
    },
    sessionStore: new session.MemoryStore(),
  }).listen(0);
  const url = `http://127.0.0.1:${appWithIsolatedLimiters.address().port}`;

  try {
    let apiWasLimited = false;
    for (let i = 0; i < 245; i += 1) {
      const response = await realFetch(`${url}/api/no-such-route`);
      if (response.status === 429) apiWasLimited = true;
    }
    assert.equal(apiWasLimited, true);

    const token = jwt.sign({ username: 'operator-simrs' }, process.env.SATU_SEHAT_SSO_SECRET, {
      subject: 'user-isolated-limiter',
      jwtid: 'sso-isolated-limiter',
      issuer: 'billing2',
      audience: 'satu-sehat',
      expiresIn: '60s',
    });
    const login = await realFetch(`${url}/auth/sso`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ sso_token: token }),
      redirect: 'manual',
    });
    assert.equal(login.status, 303);
    const cookie = login.headers.get('set-cookie').split(';', 1)[0];

    const uiConfig = await realFetch(`${url}/ui-api/config`, { headers: { Cookie: cookie } });
    assert.equal(uiConfig.status, 200);

    const logout = await realFetch(`${url}/auth/logout`, { redirect: 'manual' });
    assert.equal(logout.status, 303);
  } finally {
    await new Promise((resolve) => appWithIsolatedLimiters.close(resolve));
  }
});
