'use strict';
require('dotenv').config();
const fs = require('fs');
const crypto = require('crypto');

// Public key resmi KYC SATUSEHAT per environment (berbeda antara sandbox dan production).
// Dapat ditimpa per environment lewat SS_<ENV>_KYC_PUBLIC_KEY / SS_<ENV>_KYC_PUBLIC_KEY_FILE.
const DEFAULT_KYC_PUBLIC_KEYS = {
  sandbox: [
    '-----BEGIN PUBLIC KEY-----',
    'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwqoicEXIYWYV3PvLIdvB',
    'qFkHn2IMhPGKTiB2XA56enpPb0UbI9oHoetRF41vfwMqfFsy5Yd5LABxMGyHJBbP',
    '+3fk2/PIfv+7+9/dKK7h1CaRTeT4lzJBiUM81hkCFlZjVFyHUFtaNfvQeO2OYb7U',
    'kK5JrdrB4sgf50gHikeDsyFUZD1o5JspdlfqDjANYAhfz3aam7kCjfYvjgneqkV8',
    'pZDVqJpQA3MHAWBjGEJ+R8y03hs0aafWRfFG9AcyaA5Ct5waUOKHWWV9sv5DQXmb',
    'EAoqcx0ZPzmHJDQYlihPW4FIvb93fMik+eW8eZF3A920DzuuFucpblWU9J9o5w+2',
    'oQIDAQAB',
    '-----END PUBLIC KEY-----',
  ].join('\n'),
  production: [
    '-----BEGIN PUBLIC KEY-----',
    'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxLwvebfOrPLIODIxAwFp',
    '4Qhksdtn7bEby5OhkQNLTdClGAbTe2tOO5Tiib9pcdruKxTodo481iGXTHR5033I',
    'A5X55PegFeoY95NH5Noj6UUhyTFfRuwnhtGJgv9buTeBa4pLgHakfebqzKXr0Lce',
    '/Ff1MnmQAdJTlvpOdVWJggsb26fD3cXyxQsbgtQYntmek2qvex/gPM9Nqa5qYrXx',
    '8KuGuqHIFQa5t7UUH8WcxlLVRHWOtEQ3+Y6TQr8sIpSVszfhpjh9+Cag1EgaMzk+',
    'HhAxMtXZgpyHffGHmPJ9eXbBO008tUzrE88fcuJ5pMF0LATO6ayXTKgZVU0WO/4e',
    'iQIDAQAB',
    '-----END PUBLIC KEY-----',
  ].join('\n'),
};

// URL resmi sesuai Juknis SSRME V2.0
const ENDPOINTS = {
  sandbox: {
    authUrl: 'https://api-satusehat-stg.dto.kemkes.go.id/oauth2/v1',
    baseUrl: 'https://api-satusehat-stg.dto.kemkes.go.id/ssrme',
    kycUrl: 'https://api-satusehat-stg.dto.kemkes.go.id/kyc/v1',
  },
  production: {
    authUrl: 'https://api-satusehat.kemkes.go.id/oauth2/v1',
    baseUrl: 'https://api-satusehat.kemkes.go.id/ssrme',
    kycUrl: 'https://api-satusehat.kemkes.go.id/kyc/v1',
  },
};

const env = process.env;
const isProd = env.NODE_ENV === 'production';

function booleanSetting(name, defaultValue) {
  const raw = env[name];
  if (raw === undefined || raw === null || raw.trim() === '') return defaultValue;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') return false;
  return defaultValue;
}

function loadKycKey(p, envName) {
  let pem = env[p + 'KYC_PUBLIC_KEY'];
  const file = env[p + 'KYC_PUBLIC_KEY_FILE'];
  try {
    if (file) pem = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return { pem: '', isDefault: false, error: `Tidak bisa membaca ${p}KYC_PUBLIC_KEY_FILE` };
  }
  if (!pem || !pem.trim()) {
    return { pem: DEFAULT_KYC_PUBLIC_KEYS[envName], isDefault: true };
  }
  return { pem: pem.replace(/\\n/g, '\n').trim(), isDefault: false };
}

function credsFor(name) {
  const p = `SS_${name.toUpperCase()}_`;
  const kyc = loadKycKey(p, name);
  return {
    kycPublicKey: kyc.pem,
    kycKeyIsDefault: kyc.isDefault,
    kycKeyError: kyc.error,
    ...ENDPOINTS[name],
    name,
    clientId: (env[p + 'CLIENT_ID'] || '').trim(),
    clientSecret: (env[p + 'CLIENT_SECRET'] || '').trim(),
    orgId: (env[p + 'ORG_ID'] || '').trim(),
    orgName: (env[p + 'ORG_NAME'] || '').trim(),
  };
}

const environments = {
  sandbox: credsFor('sandbox'),
  production: credsFor('production'),
};

const defaultEnv = (env.SATUSEHAT_ENV || 'sandbox').toLowerCase();
const rawArmorWidth = env.KYC_ARMOR_LINE_WIDTH;

const config = {
  isProd,
  port: Number(env.PORT) || 3000,
  apiKey: env.APP_API_KEY || '',
  timeoutMs: Number(env.SS_TIMEOUT_MS) || 15000,
  // Lebar baris Base64 pada pesan KYC terenkripsi (76 = RFC 2045 seperti contoh juknis; 0 = satu baris)
  kycArmorWidth: rawArmorWidth !== undefined && rawArmorWidth !== '' ? Number(rawArmorWidth) : 76,
  defaultEnv,
  // override environment per-request HANYA di non-production
  allowEnvOverride: !isProd && booleanSetting('ALLOW_ENV_OVERRIDE', false),
  enableTestUi: booleanSetting('ENABLE_TEST_UI', !isProd),
  enableSsrme: booleanSetting('ENABLE_SSRME', true),
  environments,
  db: {
    host: (env.DB_HOST || '').trim(),
    port: Number(env.DB_PORT) || 3306,
    user: (env.DB_USER || '').trim(),
    password: env.DB_PASSWORD || '',
    database: (env.DB_NAME || '').trim(),
  },
  sso: {
    secret: (env.SATU_SEHAT_SSO_SECRET || '').trim(),
    sessionSecret: (env.SESSION_SECRET || '').trim(),
    redisUrl: (env.REDIS_URL || '').trim(),
    logoutReturnUrl: (env.SSO_LOGOUT_RETURN_URL || 'http://sobat.rs/rsig/billing').trim(),
    logoutFallbackUrl: (env.SSO_LOGOUT_FALLBACK_URL || 'http://192.168.0.150/rsig/billing').trim(),
  },
};

function isDbConfigured() {
  return Boolean(config.db.host && config.db.user && config.db.database);
}

function isConfigured(e) {
  return Boolean(e.clientId && e.clientSecret && e.orgId && e.orgName);
}

function validate() {
  const errors = [];
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    errors.push('PORT harus berupa angka antara 1 sampai 65535');
  }
  if (!Number.isFinite(config.timeoutMs) || config.timeoutMs < 1000 || config.timeoutMs > 120000) {
    errors.push('SS_TIMEOUT_MS harus antara 1000 sampai 120000 milidetik');
  }
  if (!Number.isInteger(config.kycArmorWidth) || (config.kycArmorWidth !== 0 && config.kycArmorWidth < 20)) {
    errors.push('KYC_ARMOR_LINE_WIDTH harus 0 atau angka baris minimal 20');
  }
  if (!ENDPOINTS[defaultEnv]) errors.push(`SATUSEHAT_ENV harus 'sandbox' atau 'production' (nilai: ${defaultEnv})`);
  else if (!isConfigured(environments[defaultEnv])) {
    errors.push(`Credential environment '${defaultEnv}' belum lengkap (CLIENT_ID, CLIENT_SECRET, ORG_ID, ORG_NAME)`);
  }

  for (const [name, cfg] of Object.entries(environments)) {
    if (name !== defaultEnv && !isConfigured(cfg) && cfg.kycKeyIsDefault) continue;
    if (cfg.kycKeyError) {
      errors.push(cfg.kycKeyError);
    } else {
      try {
        crypto.createPublicKey(cfg.kycPublicKey);
      } catch (_) {
        errors.push(`KYC public key untuk '${name}' tidak valid (format PEM)`);
      }
    }
  }

  if (!config.apiKey || config.apiKey === 'ganti-dengan-random-panjang') errors.push('APP_API_KEY belum diisi');
  if (isProd && config.apiKey.length < 24) errors.push('APP_API_KEY minimal 24 karakter di production');
  if (config.sso.secret) {
    if (config.sso.secret.length < 32) errors.push('SATU_SEHAT_SSO_SECRET minimal 32 karakter');
    if (!config.sso.redisUrl) errors.push('REDIS_URL wajib diisi saat SSO SATUSEHAT diaktifkan');
    if (config.sso.sessionSecret.length < 32) errors.push('SESSION_SECRET minimal 32 karakter saat SSO SATUSEHAT diaktifkan');
    if (config.sso.secret === config.sso.sessionSecret) errors.push('SESSION_SECRET harus berbeda dari SATU_SEHAT_SSO_SECRET');
  }
  for (const [name, value] of [
    ['SSO_LOGOUT_RETURN_URL', config.sso.logoutReturnUrl],
    ['SSO_LOGOUT_FALLBACK_URL', config.sso.logoutFallbackUrl],
  ]) {
    try {
      const returnUrl = new URL(value);
      if (!['http:', 'https:'].includes(returnUrl.protocol) || returnUrl.username || returnUrl.password) {
        errors.push(`${name} harus berupa URL HTTP/HTTPS tanpa username/password`);
      }
    } catch (_) {
      errors.push(`${name} harus berupa URL HTTP/HTTPS yang valid`);
    }
  }
  return errors;
}

module.exports = { config, validate, isConfigured, isDbConfigured, ENDPOINTS, DEFAULT_KYC_PUBLIC_KEYS };
