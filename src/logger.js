'use strict';
// Logger sederhana. TIDAK PERNAH mencatat access token, client secret, maupun SHLink URL
// (Juknis: token tidak boleh di log; SHLink = URL sensitif).
const SENSITIVE = /(token|secret|authorization|shlinkurl|verificationurl|api[-_]?key|client[-_]?id|client[-_]?secret)/i;

function redact(obj) {
  if (obj == null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(redact);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = SENSITIVE.test(k) ? '[REDACTED]' : redact(v);
  }
  return out;
}

function log(level, msg, meta) {
  const line = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...(meta ? { meta: redact(meta) } : {}),
  };
  (level === 'error' ? console.error : console.log)(JSON.stringify(line));
}

module.exports = {
  info: (m, x) => log('info', m, x),
  warn: (m, x) => log('warn', m, x),
  error: (m, x) => log('error', m, x),
  redact,
};
