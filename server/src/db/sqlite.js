// SQLite 驱动：Node 22 内置 node:sqlite，零原生依赖，开箱即跑
// 方法全部 async，与 MySQL 驱动保持同一套签名，上层无需区分
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

let db;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS device (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    code                TEXT    NOT NULL UNIQUE,
    name                TEXT    NOT NULL,
    platform            TEXT    NOT NULL,
    password_hash       TEXT    NOT NULL,
    password_expires_at INTEGER NOT NULL,
    online              INTEGER NOT NULL DEFAULT 0,
    last_seen_at        INTEGER,
    group_name          TEXT    DEFAULT '默认分组',
    created_at          INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id     TEXT    NOT NULL,
    device_id   INTEGER NOT NULL,
    device_code TEXT    NOT NULL,
    master_ip   TEXT,
    master_ua   TEXT,
    relay       INTEGER NOT NULL DEFAULT 0,
    file_count  INTEGER NOT NULL DEFAULT 0,
    started_at  INTEGER NOT NULL,
    ended_at    INTEGER,
    duration    INTEGER
  );
  CREATE TABLE IF NOT EXISTS blacklist (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ip         TEXT,
    device_id  INTEGER,
    reason     TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_device_code ON device(code);
  CREATE INDEX IF NOT EXISTS idx_session_device ON session_log(device_id);
  CREATE INDEX IF NOT EXISTS idx_session_room ON session_log(room_id);
`;

export async function initDb({ dbFile }) {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  db = new DatabaseSync(dbFile);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

function getDb() {
  if (!db) throw new Error('数据库尚未初始化');
  return db;
}

// ---------------- 设备 ----------------
export const deviceRepo = {
  async findByCode(code) {
    return getDb().prepare('SELECT * FROM device WHERE code = ?').get(code);
  },
  async findById(id) {
    return getDb().prepare('SELECT * FROM device WHERE id = ?').get(id);
  },
  async list() {
    return getDb().prepare('SELECT * FROM device ORDER BY COALESCE(last_seen_at, 0) DESC').all();
  },
  async codeExists(code) {
    return !!(await this.findByCode(code));
  },
  async insert({ code, name, platform, passwordHash, passwordExpiresAt, groupName }) {
    const now = Date.now();
    const info = getDb()
      .prepare(
        `INSERT INTO device (code, name, platform, password_hash, password_expires_at, online, last_seen_at, group_name, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`
      )
      .run(code, name, platform, passwordHash, passwordExpiresAt, now, groupName || '默认分组', now);
    return this.findById(Number(info.lastInsertRowid));
  },
  async updatePassword(id, passwordHash, passwordExpiresAt) {
    getDb()
      .prepare('UPDATE device SET password_hash = ?, password_expires_at = ? WHERE id = ?')
      .run(passwordHash, passwordExpiresAt, id);
  },
  async setOnline(id, online, ts = Date.now()) {
    getDb()
      .prepare('UPDATE device SET online = ?, last_seen_at = ? WHERE id = ?')
      .run(online ? 1 : 0, ts, id);
  },
  async touch(id, ts = Date.now()) {
    getDb().prepare('UPDATE device SET last_seen_at = ? WHERE id = ?').run(ts, id);
  },
  async updateMeta(id, { name, groupName }) {
    const current = await this.findById(id);
    if (!current) return null;
    getDb()
      .prepare('UPDATE device SET name = ?, group_name = ? WHERE id = ?')
      .run(name ?? current.name, groupName ?? current.group_name, id);
    return this.findById(id);
  },
  async remove(id) {
    return getDb().prepare('DELETE FROM device WHERE id = ?').run(id);
  },
  async resetOnlineState() {
    getDb().prepare('UPDATE device SET online = 0').run();
  },
};

// ---------------- 连接记录 ----------------
export const sessionRepo = {
  async start({ roomId, deviceId, deviceCode, masterIp, masterUa }) {
    const info = getDb()
      .prepare(
        `INSERT INTO session_log (room_id, device_id, device_code, master_ip, master_ua, relay, started_at)
         VALUES (?, ?, ?, ?, ?, 0, ?)`
      )
      .run(roomId, deviceId, deviceCode, masterIp, masterUa, Date.now());
    return Number(info.lastInsertRowid);
  },
  async finish(id, { relay = false, fileCount = 0 } = {}) {
    const row = getDb().prepare('SELECT * FROM session_log WHERE id = ?').get(id);
    if (!row || row.ended_at) return row;
    const now = Date.now();
    getDb()
      .prepare(
        'UPDATE session_log SET ended_at = ?, duration = ?, relay = ?, file_count = ? WHERE id = ?'
      )
      .run(now, Math.round((now - row.started_at) / 1000), relay ? 1 : 0, fileCount, id);
    return getDb().prepare('SELECT * FROM session_log WHERE id = ?').get(id);
  },
  async list(limit = 100) {
    return getDb().prepare('SELECT * FROM session_log ORDER BY started_at DESC LIMIT ?').all(limit);
  },
  async stats() {
    return getDb()
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(duration), 0) AS totalDuration,
                COALESCE(ROUND(AVG(duration)), 0) AS avgDuration,
                COALESCE(SUM(CASE WHEN relay = 1 THEN 1 ELSE 0 END), 0) AS relayTotal
         FROM session_log WHERE ended_at IS NOT NULL`
      )
      .get();
  },
};

// ---------------- 黑名单 ----------------
export const blacklistRepo = {
  async list() {
    return getDb().prepare('SELECT * FROM blacklist ORDER BY created_at DESC').all();
  },
  async add({ ip, deviceId, reason }) {
    const info = getDb()
      .prepare('INSERT INTO blacklist (ip, device_id, reason, created_at) VALUES (?, ?, ?, ?)')
      .run(ip || null, deviceId || null, reason || '', Date.now());
    return getDb().prepare('SELECT * FROM blacklist WHERE id = ?').get(Number(info.lastInsertRowid));
  },
  async remove(id) {
    return getDb().prepare('DELETE FROM blacklist WHERE id = ?').run(id);
  },
  async isBlocked({ ip, deviceId }) {
    const row = getDb()
      .prepare(
        `SELECT id FROM blacklist
         WHERE (ip IS NOT NULL AND ip = ?) OR (device_id IS NOT NULL AND device_id = ?)
         LIMIT 1`
      )
      .get(ip || '', deviceId || -1);
    return !!row;
  },
};