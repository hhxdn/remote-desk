// 信令中心：设备注册、心跳、主控鉴权、SDP/ICE 转发、房间生命周期
// 设计原则：媒体走 P2P，服务器只做信令与状态，绝不碰视频流
import { config } from '../config.js';
import { deviceRepo, sessionRepo, blacklistRepo } from '../db.js';
import {
  hashPassword,
  verifyPassword,
  generateDeviceCode,
  generatePassword,
  generateRoomId,
  signToken,
  verifyToken,
} from '../utils/crypto.js';
import { logger } from '../utils/logger.js';

// 运行时状态（不落库：进程重启后由客户端重连恢复）
const agentSockets = new Map(); // deviceCode -> socketId
const rooms = new Map(); // roomId -> room 对象
const agentRooms = new Map(); // deviceCode -> Set<roomId>（支持一机多控）
const authFails = new Map(); // ip -> { count, firstAt }

// 对外暴露的 ICE 配置，客户端建连时使用
function iceServers() {
  const list = [];
  // 默认公共 STUN 仅用于本地/测试，生产必须换成自建 coturn
  const stun = process.env.STUN_URL || 'stun:stun.l.google.com:19302';
  if (stun) list.push({ urls: stun });
  if (process.env.TURN_URL) {
    list.push({
      urls: process.env.TURN_URL,
      username: process.env.TURN_USER || '',
      credential: process.env.TURN_PASS || '',
    });
  }
  return list;
}

// 取真实客户端 IP：兼容反向代理
function clientIp(socket) {
  const fwd = socket.handshake.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return socket.handshake.address || '';
}

// 生成一个新的连接密码并落库，返回明文（仅此一次可见）
function issuePassword(deviceId) {
  const plain = generatePassword();
  deviceRepo.updatePassword(deviceId, hashPassword(plain), Date.now() + config.passwordTtl * 1000);
  return plain;
}

// 结束房间：落会话、通知双方；被控端无剩余房间时才轮换密码
function closeRoom(roomId, reason = 'leave') {
  const room = rooms.get(roomId);
  if (!room) return;
  rooms.delete(roomId);

  // 从该设备的房间集合中摘除；集合空了才算彻底空闲
  const set = agentRooms.get(room.agentCode);
  let remaining = 0;
  if (set) {
    set.delete(roomId);
    remaining = set.size;
    if (remaining === 0) agentRooms.delete(room.agentCode);
  }

  // 收尾会话记录
  sessionRepo.finish(room.sessionId, {
    relay: room.relay,
    fileCount: room.fileCount,
  });

  const io = room.io;
  io.to(roomId).emit('peer:left', { roomId, reason });

  // 只有所有主控都走了才换密码，避免多控并发时互相踢掉
  if (remaining === 0) {
    const device = deviceRepo.findById(room.deviceId);
    if (device) {
      const plain = issuePassword(device.id);
      const agentSocketId = agentSockets.get(room.agentCode);
      if (agentSocketId) io.to(agentSocketId).emit('agent:password', { password: plain });
    }
  }

  io.in(roomId).socketsLeave(roomId);
  logger.info(
    `房间结束 room=${roomId} 原因=${reason} 时长=${Math.round((Date.now() - room.createdAt) / 1000)}s 剩余会话=${remaining}`
  );
}

// 注册所有 socket 事件
export function registerSocket(io) {
  const desk = io.of('/desk');

  desk.on('connection', (socket) => {
    logger.debug('socket 连接', socket.id, clientIp(socket));

    // ---------- 被控端：注册 ----------
    // 带 token 表示是同一台设备重启后重连，可恢复设备身份
    socket.on('agent:register', (payload, ack) => {
      try {
        const { token, name, platform } = payload || {};
        let device = null;

        // 1) 尝试用 token 恢复身份
        if (token) {
          const decoded = verifyToken(token);
          if (decoded && decoded.role === 'agent' && decoded.deviceId) {
            device = deviceRepo.findById(decoded.deviceId);
          }
        }

        // 2) 没有身份则新建一台设备
        if (!device) {
          let code = generateDeviceCode();
          // 极小概率重复，重试几次保证唯一
          let guard = 0;
          while (deviceRepo.codeExists(code) && guard < 20) {
            code = generateDeviceCode();
            guard += 1;
          }
          device = deviceRepo.insert({
            code,
            name: name || `未命名设备-${code.slice(-4)}`,
            platform: platform || 'unknown',
            passwordHash: 'pending',
            passwordExpiresAt: 0,
          });
        }

        // 3) 每次注册都签发新密码（设备重启即换密码，降低泄露风险）
        const plain = issuePassword(device.id);
        // 4) 标记在线 + 记录 socket
        deviceRepo.setOnline(device.id, true);
        agentSockets.set(device.code, socket.id);

        // 同一设备重复注册时，踢掉旧连接，避免双开导致信令错乱
        const prev = socket.data.agentCode;
        if (prev && prev !== device.code) agentSockets.delete(prev);

        socket.data.role = 'agent';
        socket.data.agentCode = device.code;
        socket.data.deviceId = device.id;

        // 如果设备名/平台有变化则更新
        if (name || platform) {
          deviceRepo.updateMeta(device.id, { name: name || device.name });
        }

        const newToken = signToken(
          { role: 'agent', deviceId: device.id, code: device.code },
          config.deviceTokenTtl
        );

        ack?.({
          ok: true,
          deviceId: device.id,
          code: device.code,
          password: plain,
          passwordExpiresAt: Date.now() + config.passwordTtl * 1000,
          token: newToken,
          iceServers: iceServers(),
        });
        logger.info(`设备注册 code=${device.code} name=${device.name} platform=${device.platform}`);
      } catch (err) {
        logger.error('agent:register 失败', err);
        ack?.({ ok: false, error: '注册失败' });
      }
    });

    // ---------- 被控端：心跳 ----------
    socket.on('agent:heartbeat', (payload, ack) => {
      const code = socket.data.agentCode;
      if (!code) return ack?.({ ok: false, error: '未注册' });
      const device = deviceRepo.findByCode(code);
      if (!device) return ack?.({ ok: false, error: '设备不存在' });
      deviceRepo.touch(device.id);
      const roomCount = agentRooms.get(code)?.size || 0;
      ack?.({ ok: true, online: true, hasRoom: roomCount > 0, roomCount });
    });

    // ---------- 被控端：主动刷新密码 ----------
    socket.on('agent:rotate-password', (payload, ack) => {
      const code = socket.data.agentCode;
      if (!code) return ack?.({ ok: false, error: '未注册' });
      const device = deviceRepo.findByCode(code);
      if (!device) return ack?.({ ok: false, error: '设备不存在' });
      const plain = issuePassword(device.id);
      ack?.({ ok: true, password: plain, passwordExpiresAt: Date.now() + config.passwordTtl * 1000 });
    });

    // ---------- 主控端：连接设备 ----------
    socket.on('master:connect', (payload, ack) => {
      try {
        const { code, password } = payload || {};
        const ip = clientIp(socket);
        const ua = socket.handshake.headers['user-agent'] || '';

        // 防爆破：同 IP 连续失败过多则暂时拒绝
        const fail = authFails.get(ip);
        if (fail && fail.count >= config.authFailLimit && Date.now() - fail.firstAt < config.authFailWindow) {
          return ack?.({ ok: false, error: '尝试次数过多，请稍后再试' });
        }

        const device = deviceRepo.findByCode(code);
        if (!device) return ack?.({ ok: false, error: '设备不存在或设备码错误' });

        // 黑名单校验
        if (blacklistRepo.isBlocked({ ip, deviceId: device.id })) {
          return ack?.({ ok: false, error: '已被禁止连接' });
        }

        // 密码有效期校验
        if (Date.now() > device.password_expires_at) {
          return ack?.({ ok: false, error: '连接密码已过期，请在被控端刷新' });
        }

        // 密码校验
        if (!verifyPassword(password, device.password_hash)) {
          const rec = authFails.get(ip) || { count: 0, firstAt: Date.now() };
          rec.count += 1;
          if (Date.now() - rec.firstAt > config.authFailWindow) {
            rec.count = 1;
            rec.firstAt = Date.now();
          }
          authFails.set(ip, rec);
          return ack?.({ ok: false, error: '连接密码错误' });
        }
        authFails.delete(ip);

        // 单控模式：设备已被控制则拒绝；开启多控则允许多个主控同时接入
        const existing = agentRooms.get(device.code);
        const roomCount = existing ? existing.size : 0;
        if (!config.allowMultiControl && roomCount > 0) {
          return ack?.({ ok: false, error: '该设备正在被其它主控端控制' });
        }
        // 多控模式下也要有上限，避免单设备被无限挂载
        if (roomCount >= config.maxRoomsPerAgent) {
          return ack?.({ ok: false, error: '该设备并发连接数已达上限' });
        }

        // 被控端必须在线
        const agentSocketId = agentSockets.get(device.code);
        if (!agentSocketId) {
          return ack?.({ ok: false, error: '被控端不在线，请确认对方客户端已启动' });
        }

        // 建房间
        const roomId = generateRoomId();
        const sessionId = sessionRepo.start({
          roomId,
          deviceId: device.id,
          deviceCode: device.code,
          masterIp: ip,
          masterUa: ua,
        });

        const room = {
          roomId,
          io: desk,
          agentCode: device.code,
          agentSocketId,
          masterSocketId: socket.id,
          deviceId: device.id,
          sessionId,
          createdAt: Date.now(),
          relay: false,
          fileCount: 0,
        };
        rooms.set(roomId, room);
        if (!agentRooms.has(device.code)) agentRooms.set(device.code, new Set());
        agentRooms.get(device.code).add(roomId);

        socket.data.role = 'master';
        socket.data.roomId = roomId;
        socket.join(roomId);
        // 被控端也加入同一个 socket.io 房间，便于后续广播
        const agentSocket = desk.sockets.get(agentSocketId);
        agentSocket?.join(roomId);

        // 通知被控端有人连入（用于弹出提示条）
        desk.to(agentSocketId).emit('room:start', {
          roomId,
          master: { ip, ua },
        });

        ack?.({
          ok: true,
          roomId,
          sessionId,
          iceServers: iceServers(),
          peer: {
            code: device.code,
            name: device.name,
            platform: device.platform,
          },
        });
        logger.info(`主控连接成功 code=${device.code} room=${roomId} ip=${ip}`);
      } catch (err) {
        logger.error('master:connect 失败', err);
        ack?.({ ok: false, error: '服务器内部错误' });
      }
    });

    // ---------- 双向：SDP / ICE 转发 ----------
    socket.on('rtc:signal', (payload) => {
      const { roomId, type, data } = payload || {};
      const room = rooms.get(roomId);
      if (!room) return;
      // 校验发起方确实属于该房间，防止越权投递
      if (socket.id !== room.masterSocketId && socket.id !== room.agentSocketId) return;

      const targetId = socket.id === room.masterSocketId ? room.agentSocketId : room.masterSocketId;
      logger.debug(`转发信令 ${type} room=${roomId} from=${socket.id.slice(0, 6)} to=${targetId.slice(0, 6)}`);
      desk.to(targetId).emit('rtc:signal', { roomId, type, data, from: socket.id });

      // 记录是否走中继（候选类型为 relay 时标记）
      if (type === 'candidate' && typeof data?.candidate === 'string' && data.candidate.includes(' typ relay ')) {
        room.relay = true;
      }
    });

    // ---------- 双向：控制指令降级通道 ----------
    // DataChannel 建不起来时，主控可改走服务器转发键鼠（延迟略高但可用）
    socket.on('ctrl:relay', (payload) => {
      const { roomId, event } = payload || {};
      const room = rooms.get(roomId);
      if (!room) return;
      const targetId = socket.id === room.masterSocketId ? room.agentSocketId : room.masterSocketId;
      desk.to(targetId).emit('ctrl:relay', { roomId, event });
    });

    // ---------- 主控端：文件传输计数（用于审计） ----------
    socket.on('file:transferred', (payload) => {
      const { roomId, count } = payload || {};
      const room = rooms.get(roomId);
      if (room) room.fileCount += Number(count || 0);
    });

    // ---------- 主动离开 ----------
    socket.on('room:leave', (payload) => {
      const roomId = payload?.roomId || socket.data.roomId;
      if (roomId) closeRoom(roomId, 'master-leave');
    });

    // ---------- 断线处理 ----------
    socket.on('disconnect', (reason) => {
      const { role, agentCode, roomId } = socket.data;

      if (role === 'agent' && agentCode) {
        // 只有当前 socket 才是该设备的活跃连接时才处理，避免踢旧连接时误置离线
        if (agentSockets.get(agentCode) === socket.id) {
          agentSockets.delete(agentCode);
          const device = deviceRepo.findByCode(agentCode);
          if (device) deviceRepo.setOnline(device.id, false);
          // 该设备的所有房间一并结束
          const set = agentRooms.get(agentCode);
          for (const rid of [...(set || [])]) closeRoom(rid, 'agent-offline');
          logger.info(`被控端离线 code=${agentCode} 原因=${reason}`);
        }
      }

      if (role === 'master') {
        if (roomId && rooms.has(roomId)) closeRoom(roomId, 'master-offline');
      }
    });
  });

  // ---------- 心跳超时巡检 ----------
  // 断网时 disconnect 不一定及时触发，靠巡检兜底
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [code, socketId] of agentSockets) {
      const device = deviceRepo.findByCode(code);
      if (!device) continue;
      if (now - (device.last_seen_at || 0) > config.heartbeatTimeout) {
        const sock = desk.sockets.get(socketId);
        // 先断开 socket，让统一的下线逻辑生效
        if (sock) sock.disconnect(true);
        else {
          agentSockets.delete(code);
          deviceRepo.setOnline(device.id, false);
        }
      }
    }
  }, config.sweepInterval);

  // 进程退出时清理定时器
  desk.on('close', () => clearInterval(timer));

  return desk;
}

// 供 HTTP 层查询在线设备
export function getOnlineDeviceCodes() {
  return [...agentSockets.keys()];
}

// 供 HTTP 层判断设备是否在房间中（多控时返回第一路）
export function getRoomByAgent(code) {
  const set = agentRooms.get(code);
  if (!set || set.size === 0) return null;
  return rooms.get([...set][0]) || null;
}

// 供 HTTP 层统计某设备的并发会话数
export function getRoomCountByAgent(code) {
  return agentRooms.get(code)?.size || 0;
}

export function closeRoomById(roomId, reason = 'admin-kick') {
  closeRoom(roomId, reason);
}