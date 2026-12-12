'use strict';
const crypto = require('crypto');
const { promisify } = require('util');

/**
 * Enkripsi pesan KYC SATUSEHAT (hybrid):
 *  - AES-256-GCM, IV 12 byte, kunci AES acak per pesan
 *  - kunci AES dibungkus RSA-OAEP (SHA-256) dengan public key penerima
 *  - payload = wrappedKey || IV || ciphertext || tag(16) -> Base64 -> armor
 *  - armor: "-----BEGIN ENCRYPTED MESSAGE-----\r\n<base64>\r\n-----END ENCRYPTED MESSAGE-----"
 * Respons server memakai format yang sama, dibungkus dengan RSA public key milik fasyankes.
 */
const BEGIN = '-----BEGIN ENCRYPTED MESSAGE-----';
const END = '-----END ENCRYPTED MESSAGE-----';
const IV_LEN = 12;
const TAG_LEN = 16;
const OAEP = { padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' };

function armor(buf, lineWidth) {
  const b64 = buf.toString('base64');
  const lines = lineWidth > 0 ? b64.match(new RegExp(`.{1,${lineWidth}}`, 'g')) : [b64];
  return `${BEGIN}\r\n${lines.join('\r\n')}\r\n${END}`;
}

function isArmored(text) {
  return typeof text === 'string' && text.includes(BEGIN) && text.includes(END);
}

function encryptMessage(plaintext, recipientPublicKeyPem, { lineWidth = 76 } = {}) {
  const aesKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const wrapped = crypto.publicEncrypt({ key: recipientPublicKeyPem, ...OAEP }, aesKey);
  return armor(Buffer.concat([wrapped, iv, ct, tag]), lineWidth);
}

/**
 * Dekripsi respons terenkripsi dari SATUSEHAT.
 * @param {string} armored - Pesan terenkripsi berpola BEGIN/END ENCRYPTED MESSAGE
 * @param {crypto.KeyObject|string} privateKey - Private key RSA (KeyObject atau PEM string)
 * @returns {string} Plaintext JSON
 */
function decryptMessage(armored, privateKey) {
  // Ekstrak body antara BEGIN dan END, robust terhadap berbagai line ending
  const beginIdx = armored.indexOf(BEGIN);
  const endIdx = armored.indexOf(END);
  if (beginIdx === -1 || endIdx === -1) {
    throw new Error('Format pesan terenkripsi tidak valid (marker tidak ditemukan)');
  }

  const body = armored.slice(beginIdx + BEGIN.length, endIdx);
  const buf = Buffer.from(body.replace(/\s+/g, ''), 'base64');

  // Dapatkan KeyObject
  let keyObj;
  try {
    keyObj = typeof privateKey === 'string' || Buffer.isBuffer(privateKey)
      ? crypto.createPrivateKey(privateKey)
      : privateKey;
  } catch (e) {
    throw new Error('Private key tidak valid: ' + e.message);
  }

  // modulusLength dalam bit -> / 8 = bytes
  const keyLen = (keyObj.asymmetricKeyDetails && keyObj.asymmetricKeyDetails.modulusLength)
    ? keyObj.asymmetricKeyDetails.modulusLength / 8
    : 256; // default 2048-bit

  if (buf.length < keyLen + IV_LEN + TAG_LEN) {
    throw new Error(
      `Pesan terenkripsi terlalu pendek (${buf.length} bytes, minimal ${keyLen + IV_LEN + TAG_LEN})`
    );
  }

  const wrapped = buf.subarray(0, keyLen);
  const iv = buf.subarray(keyLen, keyLen + IV_LEN);
  const tag = buf.subarray(buf.length - TAG_LEN);
  const ct = buf.subarray(keyLen + IV_LEN, buf.length - TAG_LEN);

  let aesKey;
  try {
    aesKey = crypto.privateDecrypt({ key: keyObj, ...OAEP }, wrapped);
  } catch (e) {
    throw new Error('Gagal mendekripsi kunci AES (RSA-OAEP): ' + e.message);
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch (e) {
    throw new Error('Gagal mendekripsi pesan (AES-GCM auth tag tidak cocok): ' + e.message);
  }
}

/**
 * Pasangan kunci RSA 2048 baru (public PEM SPKI + private KeyObject).
 * Dibuat per request; private key tidak disimpan di memori lebih dari perlu.
 */
async function generateClientKeyPair() {
  const { publicKey, privateKey } = await promisify(crypto.generateKeyPair)('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    privateKey: crypto.createPrivateKey(privateKey),
  };
}

module.exports = { encryptMessage, decryptMessage, generateClientKeyPair, isArmored, BEGIN, END };
