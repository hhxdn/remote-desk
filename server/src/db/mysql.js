// MySQL 驱动：mysql2/promise 连接池，方法签名与 SQLite 驱动完全一致
// 注意：MySQL 没有 ON CONFLICT，也没有 RETURNING，统一用 LAST_INSERT_ID 回查
import mysql from 'mysql2/promise';

let pool;

// 表结构：与 SQLite 版语义一致，类型换成 MySQL 的
// 使用 BIGINT 存毫秒时间戳（2038 问题与 INT 溢出都避开）
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS device (
    id                  INT AUTO_INCREMENT PRIMARY KEY,
    code                VARCHAR(16)  NOT NULL UNIQUE,
    name                VARCHAR(128) NOT NULL,
    platform            VARCHAR(32)  NOT NULL,
    password_hash       VARCHAR(255) NOT NULL,
    password_expires_at BIGINT       NOT NULL,
    online              TINYINT      NOT NULL DEFAULT 0,
    last_seen_at        BIGINT       NULL,
    group_name          VARCHAR(64)  DEFAULT '默认分组',
    created_at          BIGINT       NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS session_log (
    id          INT AUTO_INCREMENT PRIMARY KEY,
    room_id     VARCHAR(64) NOT NULL,
    device_id   INT         NOT NULL,
    device_code VARCHAR(16) NOT NULL,
    master_ip   VARCHAR(64),
    master_ua   VARCHAR(512),
    relay       TINYINT     NOT NULL DEFAULT 0,
    file_count  INT         NOT NULL DEFAULT 0,
    started_at  BIGINT      NOT NULL,
    ended_at    BIGINT      NULL,
    duration    INT         NULL,
    INDEX idx_session_device (device_id),
    INDEX idx_session_room (room_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS blacklist (
    id         INT AUTO_INCREMENT PRIMARY KEY,
    ip         VARCHAR(64),
    device_id  INT,
    reason     VARCHAR(255),
    created_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

export async function initDb({ mysql: cfg }) {
  pool = mysql.createPool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    connectionLimit: 10,
    charset: 'utf8mb4',
    // 毫秒时间戳用 BIGINT，默认返回字符串，这里统一转成数字
    supportBigNumbers: true,
    bigNumberStrings: false,
  });
  // 逐条建表，便于定位是哪张表失败
  for (const sql of SCHEMA) {
    await pool.query(sql);
  }
  return pool;
}

function getPool() {
  if (!pool) throw new Error('数据库尚未初始化');
  return pool;
}

// 取单行
async function one(sql, params = []) {
  const [rows] = await getPool().query(sql, params);
  return rows[0];
}

// 取多行
async function many(sql, params = []) {
  const [rows] = await getPool().query(sql, params);
  return rows;
}

// 执行写操作，返回 insertId / affectedRows
async function run(sql, params = []) {
  const [result] = await getPool().query(sql, params);
  return result;
}

// 数字字段统一转成 number，避免上层拿到字符串做比较
function normalizeDevice(row) {
  if (!row) return row;
  return {
    ...row,
    id: Number(row.id),
    password_expires_at: Number(row.password_expires_at),
    online: Number(row.online),
    last_seen_at: row.last_seen_at === null ? null : Number(row.last_seen_at),
    created_at: Number(row.created_at),
  };
}

function normalizeSession(row) {
  if (!row) return row;
  return {
    ...row,
    id: Number(row.id),
    device_id: Number(row.device_id),
    relay: Number(row.relay),
    file_count: Number(row.file_count),
    started_at: Number(row.started_at),
    ended_at: row.ended_at === null ? null : Number(row.ended_at),
    duration: row.duration === null ? null : Number(row.duration),
  };
}

// ---------------- 设备 ----------------
export const deviceRepo = {
  async findByCode(code) {
    return normalizeDevice(await one('SELECT * FROM device WHERE code = ?', [code]));
  },
  async findById(id) {
    return normalizeDevice(await one('SELECT * FROM device WHERE id = ?', [id]));
  },
  async list() {
    const rows = await many('SELECT * FROM device ORDER BY COALESCE(last_seen_at, 0) DESC');
    return rows.map(normalizeDevice);
  },
  async codeExists(code) {
    return !!(await this.findByCode(code));
  },
  async insert({ code, name, platform, passwordHash, passwordExpiresAt, groupName }) {
    const now = Date.now();
    const res = await run(
      `INSERT INTO device (code, name, platform, password_hash, password_expires_at, online, last_seen_at, group_name, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      [code, name, platform, passwordHash, passwordExpiresAt, now, groupName || '默认分组', now]
    );
    return this.findById(res.insertId);
  },
  async updatePassword(id, passwordHash, passwordExpiresAt) {
    await run('UPDATE device SET password_hash = ?, password_expires_at = ? WHERE id = ?', [
      passwordHash,
      passwordExpiresAt,
      id,
    ]);
  },
  async setOnline(id, online, ts = Date.now()) {
    await run('UPDATE device SET online = ?, last_seen_at = ? WHERE id = ?', [online ? 1 : 0, ts, id]);
  },
  async touch(id, ts = Date.now()) {
    await run('UPDATE device SET last_seen_at = ? WHERE id = ?', [ts, id]);
  },
  async updateMeta(id, { name, groupName }) {
    const current = await this.findById(id);
    if (!current) return null;
    await run('UPDATE device SET name = ?, group_name = ? WHERE id = ?', [
      name ?? current.name,
      groupName ?? current.group_name,
      id,
    ]);
    return this.findById(id);
  },
  async remove(id) {
    return run('DELETE FROM device WHERE id = ?', [id]);
  },
  async resetOnlineState() {
    await run('UPDATE device SET online = 0');
  },
};

// ---------------- 连接记录 ----------------
export const sessionRepo = {
  async start({ roomId, deviceId, deviceCode, masterIp, masterUa }) {
    const res = await run(
      `INSERT INTO session_log (room_id, device_id, device_code, master_ip, master_ua, relay, started_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
      [roomId, deviceId, deviceCode, masterIp || '', masterUa || '', Date.now()]
    );
    return res.insertId;
  },
  async finish(id, { relay = false, fileCount = 0 } = {}) {
    const row = normalizeSession(await one('SELECT * FROM session_log WHERE id = ?', [id]));
    if (!row || row.ended_at) return row;
    const now = Date.now();
    await run('UPDATE session_log SET ended_at = ?, duration = ?, relay = ?, file_count = ? WHERE id = ?', [
      now,
      Math.round((now - row.started_at) / 1000),
      relay ? 1 : 0,
      fileCount,
      id,
    ]);
    return normalizeSession(await one('SELECT * FROM session_log WHERE id = ?', [id]));
  },
  async list(limit = 100) {
    const rows = await many('SELECT * FROM session_log ORDER BY started_at DESC LIMIT ?', [
      Number(limit),
    ]);
    return rows.map(normalizeSession);
  },
  async stats() {
    const row = await one(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(duration), 0) AS totalDuration,
              COALESCE(ROUND(AVG(duration)), 0) AS avgDuration,
              COALESCE(SUM(CASE WHEN relay = 1 THEN 1 ELSE 0 END), 0) AS relayTotal
       FROM session_log WHERE ended_at IS NOT NULL`
    );
    return {
      total: Number(row.total || 0),
      totalDuration: Number(row.totalDuration || 0),
      avgDuration: Number(row.avgDuration || 0),
      // 走中继的会话数，用来算 P2P 直连成功率
      relayTotal: Number(row.relayTotal || 0),
    };
  },
};

// ---------------- 黑名单 ----------------
export const blacklistRepo = {
  async list() {
    const rows = await many('SELECT * FROM blacklist ORDER BY created_at DESC');
    return rows.map((r) => ({ ...r, id: Number(r.id), device_id: r.device_id === null ? null : Number(r.device_id) }));
  },
  async add({ ip, deviceId, reason }) {
    const res = await run('INSERT INTO blacklist (ip, device_id, reason, created_at) VALUES (?, ?, ?, ?)', [
      ip || null,
      deviceId || null,
      reason || '',
      Date.now(),
    ]);
    const row = await one('SELECT * FROM blacklist WHERE id = ?', [res.insertId]);
    return { ...row, id: Number(row.id), device_id: row.device_id === null ? null : Number(row.device_id) };
  },
  async remove(id) {
    return run('DELETE FROM blacklist WHERE id = ?', [id]);
  },
  async isBlocked({ ip, deviceId }) {
    const row = await one(
      `SELECT id FROM blacklist
       WHERE (ip IS NOT NULL AND ip = ?) OR (device_id IS NOT NULL AND device_id = ?)
       LIMIT 1`,
      [ip || '', deviceId || -1]
    );
    return !!row;
  },
};

// 关停时释放连接池，避免 MySQL 侧留下大量 Sleep 连接
export async function closeDb() {
  await pool.end();
}
