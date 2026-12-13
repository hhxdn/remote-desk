// 数据访问层：使用 Node 22 内置的 node:sqlite，零原生依赖，开箱即跑
// 生产环境如需 MySQL，可按 docs/架构设计.md 中的 DDL 迁移，接口保持不变
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

let db;

// 初始化数据库与表结构（幂等）
export function initDb() {
  // 确保数据目录存在
  fs.mkdirSync(path.dirname(config.dbFile), { recursive: true });
  db = new DatabaseSync(config.dbFile);
  // WAL 模式：读写并发更友好
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  // 设备表：一台被控设备一条记录
  db.exec(`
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
  `);

  // 连接记录表：每次远控一条，用于审计
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_log (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id    TEXT    NOT NULL,
      device_id  INTEGER NOT NULL,
      device_code TEXT   NOT NULL,
      master_ip  TEXT,
      master_ua  TEXT,
      relay      INTEGER NOT NULL DEFAULT 0,
      file_count INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL,
      ended_at   INTEGER,
      duration   INTEGER
    );
  `);

  // 黑名单表：按 IP 或设备封禁
  db.exec(`
    CREATE TABLE IF NOT EXISTS blacklist (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ip         TEXT,
      device_id  INTEGER,
      reason     TEXT,
      created_at INTEGER NOT NULL
    );
  `);

  db.exec('CREATE INDEX IF NOT EXISTS idx_device_code ON device(code);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_session_device ON session_log(device_id);');
  return db;
}

// 单例访问，避免重复打开文件
export function getDb() {
  if (!db) throw new Error('数据库尚未初始化，请先调用 initDb()');
  return db;
}

// ---------------- 设备 ----------------
export const deviceRepo = {
  // 按设备码查询
  findByCode(code) {
    return getDb().prepare('SELECT * FROM device WHERE code = ?').get(code);
  },
  // 按主键查询
  findById(id) {
    return getDb().prepare('SELECT * FROM device WHERE id = ?').get(id);
  },
  // 列出全部设备（后台用），按最后活跃倒序
  list() {
    return getDb()
      .prepare('SELECT * FROM device ORDER BY COALESCE(last_seen_at, 0) DESC')
      .all();
  },
  // 设备码是否已存在
  codeExists(code) {
    return !!this.findByCode(code);
  },
  // 新增设备
  insert({ code, name, platform, passwordHash, passwordExpiresAt, groupName }) {
    const info = getDb()
      .prepare(
        `INSERT INTO device (code, name, platform, password_hash, password_expires_at, online, last_seen_at, group_name, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`
      )
      .run(
        code,
        name,
        platform,
        passwordHash,
        passwordExpiresAt,
        Date.now(),
        groupName || '默认分组',
        Date.now()
      );
    return this.findById(Number(info.lastInsertRowid));
  },
  // 更新密码（轮换）
  updatePassword(id, passwordHash, passwordExpiresAt) {
    getDb()
      .prepare('UPDATE device SET password_hash = ?, password_expires_at = ? WHERE id = ?')
      .run(passwordHash, passwordExpiresAt, id);
  },
  // 更新在线状态与心跳时间
  setOnline(id, online, ts = Date.now()) {
    getDb()
      .prepare('UPDATE device SET online = ?, last_seen_at = ? WHERE id = ?')
      .run(online ? 1 : 0, ts, id);
  },
  // 仅刷新心跳
  touch(id, ts = Date.now()) {
    getDb().prepare('UPDATE device SET last_seen_at = ? WHERE id = ?').run(ts, id);
  },
  // 修改设备名/分组
  updateMeta(id, { name, groupName }) {
    const current = this.findById(id);
    if (!current) return null;
    getDb()
      .prepare('UPDATE device SET name = ?, group_name = ? WHERE id = ?')
      .run(name ?? current.name, groupName ?? current.group_name, id);
    return this.findById(id);
  },
  // 删除设备
  remove(id) {
    return getDb().prepare('DELETE FROM device WHERE id = ?').run(id);
  },
  // 启动时把所有设备置为离线（进程重启后旧状态不可信）
  resetOnlineState() {
    getDb().prepare('UPDATE device SET online = 0').run();
  },
};

// ---------------- 连接记录 ----------------
export const sessionRepo = {
  start({ roomId, deviceId, deviceCode, masterIp, masterUa }) {
    const info = getDb()
      .prepare(
        `INSERT INTO session_log (room_id, device_id, device_code, master_ip, master_ua, relay, started_at)
         VALUES (?, ?, ?, ?, ?, 0, ?)`
      )
      .run(roomId, deviceId, deviceCode, masterIp, masterUa, Date.now());
    return Number(info.lastInsertRowid);
  },
  finish(id, { relay = false, fileCount = 0 } = {}) {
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
  list(limit = 100) {
    return getDb()
      .prepare('SELECT * FROM session_log ORDER BY started_at DESC LIMIT ?')
      .all(limit);
  },
  // 统计：总连接数、总时长、平均时长
  stats() {
    return getDb()
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(duration), 0) AS totalDuration,
                COALESCE(ROUND(AVG(duration)), 0) AS avgDuration
         FROM session_log WHERE ended_at IS NOT NULL`
      )
      .get();
  },
};

// ---------------- 黑名单 ----------------
export const blacklistRepo = {
  list() {
    return getDb().prepare('SELECT * FROM blacklist ORDER BY created_at DESC').all();
  },
  add({ ip, deviceId, reason }) {
    const info = getDb()
      .prepare('INSERT INTO blacklist (ip, device_id, reason, created_at) VALUES (?, ?, ?, ?)')
      .run(ip || null, deviceId || null, reason || '', Date.now());
    return getDb()
      .prepare('SELECT * FROM blacklist WHERE id = ?')
      .get(Number(info.lastInsertRowid));
  },
  remove(id) {
    return getDb().prepare('DELETE FROM blacklist WHERE id = ?').run(id);
  },
  // 判断某个 IP 或设备是否被封禁
  isBlocked({ ip, deviceId }) {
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