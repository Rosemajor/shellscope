'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

class AppError extends Error {
  constructor(message, code = 'INVALID_ARGUMENT') {
    super(message);
    this.name = 'AppError';
    this.code = code;
  }
}

function invalid(message) {
  throw new AppError(message, 'INVALID_ARGUMENT');
}

function object(value, name, maxBytes = 2 * 1024 * 1024) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    invalid(`${name} must be an object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalid(`${name} must be a plain object`);
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > maxBytes) invalid(`${name} is too large`);
  return value;
}

function array(value, name, { min = 0, max = 10000 } = {}) {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    invalid(`${name} must be an array containing ${min}..${max} items`);
  }
  return value;
}

function text(value, name, { min = 0, max = 4096, allowEmpty = true } = {}) {
  if (typeof value !== 'string') invalid(`${name} must be a string`);
  const length = value.length;
  if (length < min || length > max || (!allowEmpty && length === 0)) {
    invalid(`${name} has an invalid length`);
  }
  if (value.includes('\0')) invalid(`${name} contains a NUL byte`);
  return value;
}

function bool(value, name) {
  if (typeof value !== 'boolean') invalid(`${name} must be a boolean`);
  return value;
}

function int(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    invalid(`${name} must be an integer in ${min}..${max}`);
  }
  return value;
}

function identifier(value, name = 'id') {
  const result = text(value, name, { min: 1, max: 128, allowEmpty: false });
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(result)) invalid(`${name} contains invalid characters`);
  return result;
}

function oneOf(value, name, values) {
  if (!values.includes(value)) invalid(`${name} must be one of: ${values.join(', ')}`);
  return value;
}

function cloneData(value, name = 'value', depth = 0, budget = { count: 0 }) {
  if (depth > 24) invalid(`${name} is nested too deeply`);
  if (++budget.count > 100000) invalid(`${name} contains too many values`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid(`${name} contains a non-finite number`);
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 20000) invalid(`${name} contains too many items`);
    return value.map((item, index) => cloneData(item, `${name}[${index}]`, depth + 1, budget));
  }
  if (!value || typeof value !== 'object' || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    invalid(`${name} must contain only plain data`);
  }
  const result = {};
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') invalid(`${name} contains a forbidden property`);
    if (value[key] === undefined) continue;
    result[key] = cloneData(value[key], `${name}.${key}`, depth + 1, budget);
  }
  return result;
}

function randomId(prefix = 'id') {
  return `${prefix}-${crypto.randomUUID()}`;
}

function safeError(error, secrets = []) {
  let message = error instanceof Error ? error.message : String(error || 'Unknown error');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) message = message.split(secret).join('***');
  }
  message = message.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***').slice(0, 600);
  const result = { ok: false, error: message || 'Unknown error' };
  if (error && typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code)) result.code = error.code;
  return result;
}

function absolutePath(value, name = 'path') {
  const result = text(value, name, { min: 1, max: 4096, allowEmpty: false });
  if (!path.isAbsolute(result)) invalid(`${name} must be an absolute path`);
  return path.resolve(result);
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)));
}

async function canonicalize(input) {
  const absolute = path.resolve(input);
  let existing = absolute;
  const suffix = [];
  while (true) {
    try {
      const real = await fs.promises.realpath(existing);
      return path.resolve(real, ...suffix.reverse());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      suffix.push(path.basename(existing));
      existing = parent;
    }
  }
}

async function assertNoSymlinkComponents(root, target) {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new AppError('Path leaves the selected directory', 'PATH_DENIED');
  let current = root;
  const parts = relative.split(path.sep).filter(Boolean);
  for (let index = 0; index <= parts.length; index += 1) {
    try {
      const stat = await fs.promises.lstat(current);
      if (stat.isSymbolicLink()) throw new AppError('Symbolic links are not allowed here', 'PATH_DENIED');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (index < parts.length) current = path.join(current, parts[index]);
  }
}

function atomicWrite(file, data) {
  const target = path.resolve(file);
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, target);
    if (process.platform !== 'win32') {
      try {
        const dirFd = fs.openSync(directory, 'r');
        try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      } catch { /* Directory fsync is not supported on every filesystem. */ }
    }
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Best-effort cleanup. */ }
    }
    try { fs.unlinkSync(temporary); } catch { /* Best-effort cleanup. */ }
    throw error;
  }
}

function atomicWriteJson(file, value) {
  atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJson(file, maxBytes = 20 * 1024 * 1024) {
  const stat = await fs.promises.stat(file);
  if (!stat.isFile()) throw new AppError('Expected a regular file', 'INVALID_ARGUMENT');
  if (stat.size > maxBytes) throw new AppError('JSON file is too large', 'FILE_TOO_LARGE');
  const content = await fs.promises.readFile(file, 'utf8');
  try {
    return JSON.parse(content);
  } catch {
    throw new AppError('File is not valid JSON', 'INVALID_JSON');
  }
}

class PathGuard {
  constructor({ userData }) {
    this.userData = path.resolve(userData);
    this.grants = new Map();
  }

  async grant(input, kind) {
    const absolute = absolutePath(input);
    if (path.parse(absolute).root === absolute) invalid('Selecting a filesystem root is not allowed');
    const canonical = await canonicalize(absolute);
    let stat;
    try {
      stat = await fs.promises.stat(canonical);
    } catch (error) {
      if (error.code !== 'ENOENT' || kind !== 'file') throw error;
    }
    if (stat && ((kind === 'file' && !stat.isFile()) || (kind === 'dir' && !stat.isDirectory()))) {
      invalid(`Selected path is not a ${kind}`);
    }
    this.grants.set(canonical, kind);
    return canonical;
  }

  async file(input, { write = false } = {}) {
    const canonical = await canonicalize(absolutePath(input));
    if (this.grants.get(canonical) !== 'file') {
      throw new AppError('Local file access was not granted by a file dialog', 'PATH_DENIED');
    }
    let stat;
    try { stat = await fs.promises.stat(canonical); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (write) {
      await assertNoSymlinkComponents(path.dirname(canonical), canonical);
      return canonical;
    }
    if (!stat || !stat.isFile()) invalid('Selected file no longer exists or is not a regular file');
    return canonical;
  }

  async directory(input, { write = false } = {}) {
    const canonical = await canonicalize(absolutePath(input));
    const granted = [...this.grants.entries()].some(([root, kind]) => kind === 'dir' && isWithin(root, canonical));
    if (!granted) throw new AppError('Local directory access was not granted by a file dialog', 'PATH_DENIED');
    if (write) await assertNoSymlinkComponents(canonical, canonical);
    const stat = await fs.promises.stat(canonical);
    if (!stat.isDirectory()) invalid('Selected directory is not a directory');
    return canonical;
  }

  async existingFileOrDirectory(input) {
    const canonical = await canonicalize(absolutePath(input));
    if (this.grants.get(canonical) !== 'file' && this.grants.get(canonical) !== 'dir') {
      const asDirectory = [...this.grants.entries()].some(([root, kind]) => kind === 'dir' && isWithin(root, canonical));
      if (!asDirectory) throw new AppError('Local path access was not granted by a file dialog', 'PATH_DENIED');
    }
    const stat = await fs.promises.stat(canonical);
    if (!stat.isFile() && !stat.isDirectory()) invalid('Only files and directories can be opened');
    return canonical;
  }
}

module.exports = {
  AppError,
  PathGuard,
  absolutePath,
  array,
  assertNoSymlinkComponents,
  atomicWrite,
  atomicWriteJson,
  bool,
  canonicalize,
  cloneData,
  identifier,
  int,
  invalid,
  isWithin,
  object,
  oneOf,
  randomId,
  readJson,
  safeError,
  text
};
