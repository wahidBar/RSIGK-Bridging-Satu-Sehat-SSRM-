#!/usr/bin/env node
'use strict';
/**
 * Membuat pesan terenkripsi untuk POST /kyc/v1/generate-url (uji manual di Postman).
 *   node scripts/kyc-encrypt.js --name "Nama Petugas" --nik 3201xxxxxxxxxxxx [--env sandbox|production]
 * Output (stdout): pesan "-----BEGIN ENCRYPTED MESSAGE-----..." -> tempel ke variabel Postman `encrypted_payload`.
 * Private key sesaat disimpan di .kyc-last-private.pem untuk mendekripsi respons (scripts/kyc-decrypt.js).
 */
const fs = require('fs');
const path = require('path');
const { config } = require('../src/config');
const c = require('../src/services/kycCrypto');

const arg = (k) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : undefined; };
const name = arg('name'); const nik = arg('nik'); const envName = (arg('env') || config.defaultEnv).toLowerCase();

if (!name || !/^\d{16}$/.test(nik || '') || !config.environments[envName]) {
  console.error('Pemakaian: node scripts/kyc-encrypt.js --name "Nama" --nik <16 digit> [--env sandbox|production]');
  process.exit(1);
}

(async () => {
  const kp = await c.generateClientKeyPair();
  fs.writeFileSync(path.join(__dirname, '..', '.kyc-last-private.pem'), kp.privateKeyPem, { mode: 0o600 });
  const msg = c.encryptMessage(
    JSON.stringify({ agent_name: name, agent_nik: nik, public_key: kp.publicKeyPem }),
    config.environments[envName].kycPublicKey,
    { lineWidth: config.kycArmorWidth },
  );
  process.stdout.write(msg + '\n');
  console.error(`\n[env=${envName}] private key sesaat disimpan di .kyc-last-private.pem (jangan di-commit).`);
})();
