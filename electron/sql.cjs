'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  AppError,
  atomicWrite,
  identifier,
  int,
  invalid,
  object,
  safeError,
  text
} = require('./common.cjs');

function normalizeValue(value, depth = 0) {
  if (depth > 20) return String(value);
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value)) return { base64: value.toString('base64') };
  if (value instanceof Uint8Array) return { base64: Buffer.from(value).toString('base64') };
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      result[key] = normalizeValue(item, depth + 1);
    }
    return result;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  return value;
}

class SQLManager {
  constructor({ store, paths }) {
    this.store = store;
    this.paths = paths;
    this.connections = new Map();
  }

  async sqlConnect(connectionId) {
    identifier(connectionId, 'connectionId');
    if (this.connections.has(connectionId)) return { connectionId, connected: true, reused: true };
    const config = this.store.getSqlConnection(connectionId);
    let connection;
    try {
      if (config.type === 'mysql') connection = await this.connectMysql(config);
      else if (config.type === 'postgres') connection = await this.connectPostgres(config);
      else if (config.type === 'sqlite') connection = await this.connectSqlite(config);
      else throw new AppError('Unsupported SQL connection type', 'INVALID_SQL_TYPE');
    } catch (error) {
      if (connection) await this.closeConnection(connection).catch(() => {});
      throw error;
    }
    this.connections.set(connectionId, connection);
    return { connectionId, type: config.type, connected: true, reused: false };
  }

  async connectMysql(config) {
    text(config.host, 'SQL host', { min: 1, max: 253, allowEmpty: false });
    if (/[\r\n\s]/.test(config.host)) invalid('SQL host contains whitespace');
    const mysql = require('mysql2/promise');
    const pool = mysql.createPool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password || '',
      database: config.database || undefined,
      waitForConnections: true,
      connectionLimit: 4,
      connectTimeout: 10000,
      multipleStatements: false,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
      supportBigNumbers: true,
      bigNumberStrings: true
    });
    const client = await pool.getConnection();
    try { await client.query('SELECT 1'); } finally { client.release(); }
    return { type: 'mysql', pool };
  }

  async connectPostgres(config) {
    text(config.host, 'SQL host', { min: 1, max: 253, allowEmpty: false });
    if (/[\r\n\s]/.test(config.host)) invalid('SQL host contains whitespace');
    const { Pool } = require('pg');
    const pool = new Pool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password || '',
      database: config.database || undefined,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000,
      max: 4,
      allowExitOnIdle: false,
      application_name: 'ShellScope'
    });
    pool.on('error', (error) => console.error('[ShellScope] PostgreSQL idle pool error:', safeError(error, [config.password]).error));
    const client = await pool.connect();
    try { await client.query('SELECT 1'); } finally { client.release(); }
    return { type: 'postgres', pool };
  }

  async connectSqlite(config) {
    text(config.filePath, 'SQLite filePath', { min: 1, max: 4096, allowEmpty: false });
    if (!path.isAbsolute(config.filePath)) invalid('SQLite filePath must be absolute');
    let exists = true;
    let file;
    let stat;
    try {
      stat = await fs.promises.stat(config.filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      exists = false;
    }
    file = await this.paths.file(config.filePath, { write: !exists });
    if (exists) {
      if (!stat.isFile()) invalid('SQLite path is not a regular file');
      if (stat.size > 1024 * 1024 * 1024) throw new AppError('SQLite database exceeds the 1 GiB limit', 'FILE_TOO_LARGE');
    }
    const initSqlJs = require('sql.js');
    const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
    const SQL = await initSqlJs({ locateFile: () => wasmPath });
    const db = exists ? new SQL.Database(new Uint8Array(await fs.promises.readFile(file))) : new SQL.Database();
    return { type: 'sqlite', db, file, exists };
  }

  active(connectionId) {
    identifier(connectionId, 'connectionId');
    const connection = this.connections.get(connectionId);
    if (!connection) throw new AppError('SQL connection is not open', 'SQL_NOT_CONNECTED');
    return connection;
  }

  async sqlExecute(connectionId, sql, options = {}) {
    identifier(connectionId, 'connectionId');
    const query = text(sql, 'sql', { min: 1, max: 1024 * 1024, allowEmpty: false });
    object(options, 'options', 16 * 1024);
    const limit = int(options.limit ?? 500, 'options.limit', { min: 1, max: 5000 });
    const connection = this.active(connectionId);
    if (connection.type === 'mysql') return this.executeMysql(connection, query, limit);
    if (connection.type === 'postgres') return this.executePostgres(connection, query, limit);
    return this.executeSqlite(connection, query, limit);
  }

  async executeMysql(connection, query, limit) {
    const [rows, fields] = await connection.pool.query({ sql: query, rowsAsArray: false });
    const list = Array.isArray(rows) ? rows : [];
    const limited = list.slice(0, limit).map(normalizeValue);
    return {
      columns: (fields || []).map((field) => field.name),
      rows: limited,
      rowCount: limited.length,
      affectedRows: Number.isFinite(rows?.affectedRows) ? rows.affectedRows : 0,
      truncated: list.length > limit
    };
  }

  async executePostgres(connection, query, limit) {
    const result = await connection.pool.query({ text: query, rowMode: 'array' });
    const list = Array.isArray(result.rows) ? result.rows : [];
    const limited = list.slice(0, limit).map(normalizeValue);
    return {
      columns: (result.fields || []).map((field) => field.name),
      rows: limited,
      rowCount: limited.length,
      affectedRows: result.rowCount ?? 0,
      truncated: list.length > limit
    };
  }

  async executeSqlite(connection, query, limit) {
    const results = connection.db.exec(query);
    const last = results.length ? results[results.length - 1] : { columns: [], values: [] };
    const rows = last.values.slice(0, limit).map((row) => {
      const record = {};
      last.columns.forEach((column, index) => { record[column] = normalizeValue(row[index]); });
      return record;
    });
    const affectedRows = /^\s*(?:SELECT|PRAGMA|EXPLAIN)\b/i.test(query) ? 0 : connection.db.getRowsModified();
    const data = connection.db.export();
    atomicWrite(connection.file, Buffer.from(data));
    connection.exists = true;
    return {
      columns: last.columns.slice(),
      rows,
      rowCount: rows.length,
      affectedRows,
      truncated: last.values.length > limit,
      statements: results.length
    };
  }

  async sqlDisconnect(connectionId) {
    identifier(connectionId, 'connectionId');
    const connection = this.connections.get(connectionId);
    if (!connection) return { connectionId, disconnected: false };
    this.connections.delete(connectionId);
    await this.closeConnection(connection);
    return { connectionId, disconnected: true };
  }

  async closeConnection(connection) {
    if (connection.type === 'sqlite') {
      try { connection.db.close(); } catch { /* Already closed. */ }
      return;
    }
    if (connection.type === 'mysql') await connection.pool.end();
    else await connection.pool.end();
  }

  async closeAll() {
    const results = await Promise.allSettled([...this.connections.values()].map((connection) => this.closeConnection(connection)));
    this.connections.clear();
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}

module.exports = { SQLManager, normalizeValue };
