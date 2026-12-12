'use strict';
// Audit trail lokal (JSON Lines). Tidak menyimpan token / SHLink URL.
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'logs');
const file = path.join(dir, 'audit.jsonl');

function record(entry) {
  if (process.env.AUDIT_DISABLED === 'true') return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFile(file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', () => {});
  } catch (_) {
    /* audit tidak boleh menjatuhkan request */
  }
}

module.exports = { record };
