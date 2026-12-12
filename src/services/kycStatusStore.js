'use strict';
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', '..', 'logs', 'kyc-validated.json');
let store = null; // nik -> { nik, no_rm, name, ihs_number, agent_name, source, env, validated_at }
let ihsIndex = null; // ihs_number -> entry

function isMemoryOnly() {
  return process.env.AUDIT_DISABLED === 'true' || process.env.NODE_ENV === 'test';
}

function load() {
  if (store) return store;
  store = new Map();
  ihsIndex = new Map();
  if (isMemoryOnly()) return store;
  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          // Hanya muat status tervalidasi dari environment production (abaikan entri sandbox/lama)
          if (v && typeof v === 'object' && v.env === 'production') {
            store.set(k, v);
            if (v.ihs_number) ihsIndex.set(String(v.ihs_number).trim(), v);
          }
        }
      }
    }
  } catch (_) {
    /* abaikan file rusak agar tidak menjatuhkan server */
  }
  return store;
}

function persist() {
  if (isMemoryOnly()) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const obj = Object.fromEntries(load().entries());
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) {
    /* jangan menjatuhkan request jika disk gagal tulis */
  }
}

function getStatus(nik, ihsId = '') {
  load();
  if (nik) {
    const byNik = store.get(String(nik).trim());
    if (byNik) return byNik;
  }
  if (ihsId && ihsIndex) {
    const byIhs = ihsIndex.get(String(ihsId).trim());
    if (byIhs) return byIhs;
  }
  return null;
}

function getValidatedNiks() {
  return Array.from(load().keys());
}

function getValidatedIhsIds() {
  load();
  return ihsIndex ? Array.from(ihsIndex.keys()) : [];
}

function markValidated({ nik = '', no_rm = '', name = '', ihs_number = '', agent_name = '', source = 'auto', env = '' }) {
  if (env !== 'production') return null;
  const cleanNik = String(nik || '').trim();
  const cleanIhs = String(ihs_number || '').trim();
  if (!/^\d{16}$/.test(cleanNik) && !/^P[0-9A-Za-z]+$/.test(cleanIhs)) return null;

  const key = /^\d{16}$/.test(cleanNik) ? cleanNik : cleanIhs;
  // Jika sebelumnya tersimpan dengan key IHS saja, bersihkan agar tidak ganda
  if (key === cleanNik && cleanIhs && load().has(cleanIhs)) {
    store.delete(cleanIhs);
  }
  const entry = {
    nik: cleanNik,
    no_rm: String(no_rm || '').trim(),
    name: String(name || '').trim(),
    ihs_number: cleanIhs,
    agent_name: String(agent_name || '').trim(),
    source,
    env: 'production',
    validated_at: new Date().toISOString(),
  };
  load().set(key, entry);
  if (cleanIhs && ihsIndex) ihsIndex.set(cleanIhs, entry);
  persist();
  return entry;
}

function unmarkValidated(nik, ihsId = '') {
  const cleanNik = String(nik || '').trim();
  const cleanIhs = String(ihsId || '').trim();
  load();
  let existed = false;

  const existing = cleanNik ? store.get(cleanNik) : null;
  const targetIhs = cleanIhs || (existing && existing.ihs_number) || '';

  if (cleanNik && store.delete(cleanNik)) existed = true;
  if (targetIhs && store.delete(targetIhs)) existed = true;
  if (targetIhs && ihsIndex) {
    const byIhs = ihsIndex.get(targetIhs);
    if (byIhs && byIhs.nik) store.delete(byIhs.nik);
    ihsIndex.delete(targetIhs);
  }
  if (existed) persist();
  return existed;
}

function countValidated() {
  return load().size;
}

function clearAll() {
  store = new Map();
  ihsIndex = new Map();
}

module.exports = {
  getStatus,
  getValidatedNiks,
  getValidatedIhsIds,
  markValidated,
  unmarkValidated,
  countValidated,
  clearAll,
};
