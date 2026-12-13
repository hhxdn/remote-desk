// 安全工具：JWT 签发校验、密码哈希、设备码/连接密码生成
// 全部基于 node:crypto，不引入第三方鉴权库，便于审计
import crypto from 'node:crypto';
import { config } from '../config.js';

// ---------- Base64URL ----------
function b64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(input) {
  const pad = input.length % 4 === 0 ? '' : '='.repeat(4 - (input.length % 4));
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64').toString('utf8');
}

// ---------- 极简 JWT（HS256） ----------
// 只实现本项目需要的部分：签发 + 校验 + 过期检查
export function signToken(payload, ttlSec) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ ...payload, iat: now, exp: now + ttlSec }));
  const data = `${header}.${body}`;
  const sig = b64url(crypto.createHmac('sha256', config.jwtSecret).update(data).digest());
  return `${data}.${sig}`;
}

export function verifyToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expect = b64url(crypto.createHmac('sha256', config.jwtSecret).update(`${header}.${body}`).digest());
  // 定长比较，避免时序侧信道
  if (sig.length !== expect.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  let payload;
  try {
    payload = JSON.parse(b64urlDecode(body));
  } catch {
    return null;
  }
  if (payload.exp && payload.exp * 1000 < Date.now()) return null;
  return payload;
}

// ---------- 密码哈希（scrypt） ----------
export function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(plain), salt, 32).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(plain, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const [algo, salt, hash] = stored.split('$');
  if (algo !== 'scrypt' || !salt || !hash) return false;
  const calc = crypto.scryptSync(String(plain), salt, 32).toString('hex');
  if (calc.length !== hash.length) return false;
  return crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash));
}

// ---------- 设备码 / 连接密码 ----------
// 9 位设备码：首位非 0，与 ToDesk 习惯一致，便于口头传达
export function generateDeviceCode() {
  let code = String(crypto.randomInt(1, 10));
  for (let i = 0; i < 8; i += 1) code += String(crypto.randomInt(0, 10));
  return code;
}

// 6 位一次性连接密码
export function generatePassword() {
  let pwd = '';
  for (let i = 0; i < 6; i += 1) pwd += String(crypto.randomInt(0, 10));
  return pwd;
}

// 房间号：随机串，防止被枚举
export function generateRoomId() {
  return crypto.randomBytes(12).toString('hex');
}