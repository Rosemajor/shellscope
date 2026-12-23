'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const {
  AppError,
  absolutePath,
  array,
  assertNoSymlinkComponents,
  canonicalize,
  invalid,
  isWithin,
  object
} = require('./common.cjs');

const MAX_ENTRIES = 20000;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024 * 1024;

async function inspectSource(root, stats, base) {
  const stat = await fs.promises.lstat(root);
  if (stat.isSymbolicLink()) throw new AppError('Symbolic links cannot be archived', 'PATH_DENIED');
  if (stat.isFile()) {
    stats.files += 1;
    stats.bytes += stat.size;
    return [{ path: root, size: stat.size, directory: false }];
  }
  if (!stat.isDirectory()) throw new AppError('Only regular files and directories can be archived', 'INVALID_ARCHIVE_SOURCE');
  const nodes = [{ path: root, relative: base, directory: true, size: 0 }];
  async function walk(directory, prefix) {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (++stats.entries > MAX_ENTRIES) throw new AppError('Archive contains too many entries', 'ARCHIVE_LIMIT');
      const absolute = path.join(directory, entry.name);
      const info = await fs.promises.lstat(absolute);
      if (info.isSymbolicLink()) throw new AppError(`Symbolic link is not allowed: ${entry.name}`, 'PATH_DENIED');
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (info.isDirectory()) {
        nodes.push({ path: absolute, relative, directory: true, size: 0 });
        await walk(absolute, relative);
      } else if (info.isFile()) {
        stats.files += 1;
        stats.bytes += info.size;
        nodes.push({ path: absolute, relative, directory: false, size: info.size });
      } else throw new AppError(`Unsupported filesystem entry: ${entry.name}`, 'INVALID_ARCHIVE_SOURCE');
      if (stats.bytes > MAX_TOTAL_BYTES) throw new AppError('Archive content exceeds the 8 GiB limit', 'ARCHIVE_LIMIT');
    }
  }
  await walk(root, base);
  return nodes;
}

class ArchiveManager {
  constructor({ paths }) {
    this.paths = paths;
  }

  async zipArchive(inputPaths, out) {
    const sources = array(inputPaths, 'paths', { min: 1, max: 1000 });
    const output = await this.paths.file(out, { write: true });
    const entries = [];
    const names = new Set();
    const stats = { entries: 0, files: 0, bytes: 0 };
    for (const source of sources) {
      let canonical;
      let stat;
      try {
        canonical = await canonicalize(absolutePath(source, 'archive source'));
        stat = await fs.promises.stat(canonical);
        if (stat.isFile()) canonical = await this.paths.file(canonical);
        else if (stat.isDirectory()) canonical = await this.paths.directory(canonical);
        else invalid('Archive source must be a file or directory');
      } catch (error) {
        if (error.code === 'ENOENT') throw new AppError('Archive source does not exist', 'NOT_FOUND');
        throw error;
      }
      if (isWithin(canonical, output)) throw new AppError('Archive output cannot be inside an input directory', 'INVALID_ARCHIVE_OUTPUT');
      const base = path.basename(canonical);
      const nodes = stat.isFile()
        ? [{ path: canonical, relative: base, directory: false, size: stat.size }]
        : await inspectSource(canonical, stats, base);
      if (stat.isFile()) { stats.files += 1; stats.bytes += stat.size; }
      for (const node of nodes) {
        const name = node.relative.replace(/\\/g, '/');
        if (names.has(name.toLowerCase())) throw new AppError(`Duplicate archive entry: ${name}`, 'INVALID_ARCHIVE_SOURCE');
        names.add(name.toLowerCase());
        entries.push(node);
      }
    }
    if (stats.bytes > MAX_TOTAL_BYTES) throw new AppError('Archive content exceeds the 8 GiB limit', 'ARCHIVE_LIMIT');
    const temporary = path.join(path.dirname(output), `.${path.basename(output)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.part`);
    const { ZipArchive } = require('archiver');
    const archive = new ZipArchive({ zlib: { level: 6 } });
    let outputStream;
    try {
      outputStream = fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 });
      await new Promise((resolve, reject) => {
        let settled = false;
        const fail = (error) => {
          if (settled) return;
          settled = true;
          archive.abort();
          outputStream.destroy();
          reject(error);
        };
        archive.on('warning', fail);
        archive.on('error', fail);
        outputStream.on('error', fail);
        outputStream.on('close', () => { if (!settled) { settled = true; resolve(); } });
        archive.pipe(outputStream);
        for (const entry of entries) {
          if (entry.directory) archive.append('', { name: `${entry.relative}/` });
          else archive.file(entry.path, { name: entry.relative });
        }
        archive.finalize().catch(fail);
      });
      await fs.promises.rename(temporary, output);
    } catch (error) {
      outputStream?.destroy();
      try { await fs.promises.unlink(temporary); } catch { /* Best-effort cleanup. */ }
      throw error;
    }
    return { path: output, entries: entries.length, files: stats.files, bytes: stats.bytes };
  }

  async extractArchive(file, out) {
    const source = await this.paths.file(file);
    let destination;
    try {
      destination = await this.paths.directory(out, { write: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const canonical = await canonicalize(out);
      if (!this.paths.grants.has(canonical) || this.paths.grants.get(canonical) !== 'dir') throw error;
      await fs.promises.mkdir(canonical, { recursive: true, mode: 0o700 });
      destination = await this.paths.directory(canonical, { write: true });
    }
    const yauzl = require('yauzl');
    const openZip = promisify(yauzl.open);
    const openReadStream = (zipfile, entry) => new Promise((resolve, reject) => {
      zipfile.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream));
    });
    const names = new Set();
    const createdFiles = new Set();
    let entries = 0;
    let bytes = 0;
    const onEntry = (entry) => {
      entries += 1;
      if (entries > MAX_ENTRIES) throw new AppError('Archive contains too many entries', 'ARCHIVE_LIMIT');
      const name = String(entry.fileName || '');
      if (!name || name.includes('\0') || name.includes('\\') || name.includes(':') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
        throw new AppError(`Unsafe archive entry: ${name}`, 'ZIP_SLIP_BLOCKED');
      }
      const normalizedName = name.endsWith('/') ? name.slice(0, -1) : name;
      const parts = normalizedName.split('/');
      if (!normalizedName || parts.some((part) => !part || part === '.' || part === '..')) {
        throw new AppError(`Unsafe archive entry: ${name}`, 'ZIP_SLIP_BLOCKED');
      }
      const target = path.resolve(destination, ...parts);
      if (!isWithin(destination, target) || target === destination) throw new AppError(`Archive entry leaves output directory: ${name}`, 'ZIP_SLIP_BLOCKED');
      const lowerName = process.platform === 'win32' ? name.toLowerCase() : name;
      if (names.has(lowerName)) throw new AppError(`Duplicate archive entry: ${name}`, 'INVALID_ARCHIVE');
      names.add(lowerName);
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (mode !== 0 && mode !== 0o100000 && mode !== 0o040000) throw new AppError(`Links and special files are not allowed: ${name}`, 'UNSAFE_ARCHIVE_ENTRY');
      bytes += entry.uncompressedSize;
      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 || bytes > 2 * 1024 * 1024 * 1024) {
        throw new AppError('Archive exceeds the 2 GiB extraction limit', 'ARCHIVE_LIMIT');
      }
      if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > 500) throw new AppError('Archive compression ratio is unsafe', 'ARCHIVE_LIMIT');
      let current = destination;
      for (let index = 0; index <= parts.length; index += 1) {
        try {
          if (fs.lstatSync(current).isSymbolicLink()) throw new AppError(`Symbolic link is not allowed: ${name}`, 'PATH_DENIED');
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (index < parts.length) current = path.join(current, parts[index]);
      }
      if (mode !== 0o040000 && !name.endsWith('/')) {
        try {
          fs.lstatSync(target);
          throw new AppError(`Refusing to overwrite existing file: ${name}`, 'FILE_EXISTS');
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        createdFiles.add(target);
      }
    };
    const zipfile = await openZip(source, { lazyEntries: true, strictFileNames: true });
    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const fail = (error) => {
          if (settled) return;
          settled = true;
          zipfile.close();
          reject(error);
        };
        zipfile.on('error', fail);
        zipfile.on('close', () => { if (!settled) resolve(); });
        zipfile.on('entry', async (entry) => {
          if (settled) return;
          try {
            if (entry.fileName.startsWith('__MACOSX/')) {
              zipfile.readEntry();
              return;
            }
            onEntry(entry);
            const target = path.resolve(destination, entry.fileName.replace(/\/$/, ''));
            const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
            const windowsDirectory = (entry.versionMadeBy >> 8) === 0 && entry.externalFileAttributes === 16;
            const directory = unixMode === 0o040000 || entry.fileName.endsWith('/') || windowsDirectory;
            await assertNoSymlinkComponents(destination, target);
            if (directory) {
              await fs.promises.mkdir(target, { recursive: true, mode: 0o700 });
            } else {
              await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
              await assertNoSymlinkComponents(destination, target);
              const input = await openReadStream(zipfile, entry);
              await pipeline(input, fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }));
            }
            zipfile.readEntry();
          } catch (error) { fail(error); }
        });
        zipfile.readEntry();
      });
    } catch (error) {
      await Promise.allSettled([...createdFiles].map((created) => fs.promises.unlink(created)));
      throw error;
    }
    return { file: source, out: destination, entries, bytes };
  }
}

module.exports = { ArchiveManager };
