'use strict';
// Meniru sisi SATUSEHAT KYC: punya RSA key sendiri, mendekripsi request, mengenkripsi respons ke public_key klien.
const crypto = require('crypto');
const c = require('../../src/services/kycCrypto');

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const priv = crypto.createPrivateKey(privateKey);

module.exports = {
  publicKeyPem: publicKey,
  decryptRequest: (armored) => JSON.parse(c.decryptMessage(armored, priv)),
  encryptResponse: (obj, clientPublicPem) => c.encryptMessage(JSON.stringify(obj), clientPublicPem),
  isArmored: c.isArmored,
};
