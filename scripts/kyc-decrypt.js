#!/usr/bin/env node
'use strict';
/**
 * Mendekripsi respons terenkripsi generate-url memakai private key dari kyc-encrypt.js.
 *   node scripts/kyc-decrypt.js respons.txt        (atau)    pbpaste | node scripts/kyc-decrypt.js
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const c = require('../src/services/kycCrypto');

const keyFile = path.join(__dirname, '..', '.kyc-last-private.pem');
if (!fs.existsSync(keyFile)) { console.error('Jalankan scripts/kyc-encrypt.js dulu (private key belum ada).'); process.exit(1); }
const input = process.argv[2] ? fs.readFileSync(process.argv[2], 'utf8') : fs.readFileSync(0, 'utf8');
if (!c.isArmored(input)) { console.error('Input bukan pesan terenkripsi. Isi respons:\n' + input); process.exit(1); }

const out = c.decryptMessage(input, crypto.createPrivateKey(fs.readFileSync(keyFile, 'utf8')));
try { console.log(JSON.stringify(JSON.parse(out), null, 2)); } catch (_) { console.log(out); }
