'use strict';

const crypto = require('node:crypto');
const { promisify } = require('node:util');
const {
  AppError,
  atomicWrite,
  atomicWriteJson,
  bool,
  int,
  object,
  readJson,
  text
} = require('./common.cjs');

const scryptAsync = promisify(crypto.scrypt);
const KDF = Object.freeze({ name: 'scrypt-sha256', N: 32768, r: 8, p: 1, keyLength: 32 });
const CIPHER = Object.freeze({ name: 'aes-256-gcm', ivBytes: 12, tagBytes: 16 });

function passwordValue(value) {
  const password = text(value, 'password', { min: 8, max: 256, allowEmpty: false });
  if (Buffer.byteLength(password, 'utf8') > 256) throw new AppError('password is too long', 'INVALID_ARGUMENT');
  return password;
}

function base64(value, name, bytes) {
  if (typeof value !== 'string' || value.length > (bytes ? 256 : 24 * 1024 * 1024) || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new AppError(`Invalid sync package field: ${name}`, 'INVALID_SYNC_PACKAGE');
  }
  const decoded = Buffer.from(value, 'base64');
  if (bytes && decoded.length !== bytes) throw new AppError(`Invalid sync package field length: ${name}`, 'INVALID_SYNC_PACKAGE');
  return decoded;
}

function aad(packageValue) {
  return Buffer.from(JSON.stringify({ version: packageValue.version, kdf: packageValue.kdf, salt: packageValue.salt, iv: packageValue.iv }), 'utf8');
}

class SyncManager {
  constructor({ store, userData, selectSave, selectOpen, paths }) {
    this.store = store;
    this.userData = userData;
    this.selectSave = selectSave;
    this.selectOpen = selectOpen;
    this.paths = paths;
  }

  async exportJson() {
    const selected = await this.selectSave('shellscope-state.json', [{ name: 'JSON', extensions: ['json'] }]);
    if (!selected) return { canceled: true };
    const file = await this.paths.file(selected, { write: true });
    atomicWriteJson(file, this.store.exportState(false));
    return { canceled: false, path: file, includeSecrets: false };
  }

  async importJson(file) {
    const local = await this.paths.file(file);
    const value = await readJson(local, 20 * 1024 * 1024);
    const state = await this.store.replaceState(value);
    return { path: local, imported: true, state };
  }

  async exportSync(password, includeSecrets = false) {
    passwordValue(password);
    bool(includeSecrets, 'includeSecrets');
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(CIPHER.ivBytes);
    const key = await scryptAsync(password, salt, 32, { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: 128 * 1024 * 1024 });
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const packageValue = {
      version: 1,
      kdf: { ...KDF },
      salt: salt.toString('base64'),
      iv: iv.toString('base64')
    };
    cipher.setAAD(aad(packageValue));
    const plaintext = Buffer.from(JSON.stringify(this.store.exportState(includeSecrets)), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const output = {
      ...packageValue,
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64')
    };
    const selected = await this.selectSave('shellscope-sync.shellscope', [{ name: 'Encrypted ShellScope sync', extensions: ['shellscope'] }]);
    if (!selected) return { canceled: true };
    const file = await this.paths.file(selected, { write: true });
    atomicWrite(file, `${JSON.stringify(output, null, 2)}\n`);
    return { canceled: false, path: file, includeSecrets };
  }

  async importSync(file, password) {
    passwordValue(password);
    const local = await this.paths.file(file);
    const packageValue = await readJson(local, 24 * 1024 * 1024);
    object(packageValue, 'sync package', 24 * 1024 * 1024);
    if (packageValue.version !== 1) throw new AppError('Unsupported sync package version', 'INVALID_SYNC_PACKAGE');
    const kdf = object(packageValue.kdf, 'sync package kdf', 4096);
    if (kdf.name !== 'scrypt-sha256' || !Number.isInteger(kdf.N) || kdf.N < 16384 || kdf.N > 262144 || (kdf.N & (kdf.N - 1)) !== 0 ||
        !Number.isInteger(kdf.r) || kdf.r < 1 || kdf.r > 16 || !Number.isInteger(kdf.p) || kdf.p < 1 || kdf.p > 4 || kdf.keyLength !== 32) {
      throw new AppError('Unsupported or unsafe sync KDF parameters', 'INVALID_SYNC_PACKAGE');
    }
    const salt = base64(packageValue.salt, 'salt', 16);
    const iv = base64(packageValue.iv, 'iv', 12);
    const tag = base64(packageValue.tag, 'tag', 16);
    const ciphertext = base64(packageValue.ciphertext, 'ciphertext');
    if (!ciphertext.length || ciphertext.length > 16 * 1024 * 1024) throw new AppError('Invalid sync ciphertext size', 'INVALID_SYNC_PACKAGE');
    const canonical = {
      version: 1,
      kdf: { name: 'scrypt-sha256', N: kdf.N, r: kdf.r, p: kdf.p, keyLength: 32 },
      salt: packageValue.salt,
      iv: packageValue.iv
    };
    const key = await scryptAsync(password, salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * 1024 * 1024 });
    let plaintext;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(aad(canonical));
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new AppError('Unable to decrypt sync package: wrong password or corrupted file', 'SYNC_DECRYPT_FAILED');
    }
    let value;
    try { value = JSON.parse(plaintext.toString('utf8')); } catch { throw new AppError('Decrypted sync package is not valid JSON', 'INVALID_SYNC_PACKAGE'); }
    const state = await this.store.replaceState(value);
    return { path: local, imported: true, state };
  }
}

module.exports = { SyncManager, KDF };
