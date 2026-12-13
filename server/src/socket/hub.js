// 信令中心：设备注册、心跳、主控鉴权、SDP/ICE 转发、房间生命周期
// 设计原则：媒体走 P2P，服务器只做信令与状态，绝不碰视频流
// 状态统一走 state/store：单机是内存 Map，配 REDIS_URL 后是多实例共享的 Redis
import { config } from '../config.js';
import { deviceRepo, sessionRepo, blacklistRepo } from '../db/index.js';
import { getState } from '../state/store.js';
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

// 当前节点的 Socket.IO 命名空间引用：closeRoom 需要用它做跨节点定向投递
let deskIo = null;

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

// 生成新的连接密码并落库，返回明文（仅此一次可见）
async function issuePassword(deviceId) {
  const plain = generatePassword();
  await deviceRepo.updatePassword(deviceId, hashPassword(plain), Date.now() + config.passwordTtl * 1000);
  return plain;
}

// 结束房间：落会话、通知双方；被控端无剩余房间时才轮换密码
async function closeRoom(roomId, reason = 'leave') {
  const store = getState();
  const room = await store.delRoom(roomId);
  if (!room) return;

  const remaining = await store.roomCount(room.agentCode);

  // 收尾会话记录
  await sessionRepo.finish(room.sessionId, {
    relay: !!room.relay,
    fileCount: room.fileCount || 0,
  });

  // 定点通知两端：不依赖房间广播，天然支持跨节点
  const io = deskIo;
  const payload = { roomId, reason };
  if (io) {
    if (room.masterSocketId) io.to(room.masterSocketId).emit('peer:left', payload);
    if (room.agentSocketId) io.to(room.agentSocketId).emit('peer:left', payload);
  }

  // 只有所有主控都走了才换密码，避免多控并发时互相踢掉
  if (remaining === 0) {
    const device = await deviceRepo.findById(room.deviceId);
    if (device) {
      const plain = await issuePassword(device.id);
      const agentSocketId = await store.getAgent(room.agentCode);
      if (io && agentSocketId) io.to(agentSocketId).emit('agent:password', { password: plain });
    }
  }

  logger.info(
    `房间结束 room=${roomId} 原因=${reason} 时长=${Math.round((Date.now() - room.createdAt) / 1000)}s 剩余会话=${remaining}`
  );
}

// 注册所有 socket 事件
export function registerSocket(io) {
  const desk = io.of('/desk');
  deskIo = desk;

  desk.on('connection', (socket) => {
    logger.debug('socket 连接', socket.id, clientIp(socket));

    // ---------- 被控端：注册 ----------
    // 带 token 表示是同一台设备重启后重连，可恢复设备身份
    socket.on('agent:register', async (payload, ack) => {
      try {
        const store = getState();
        const { token, name, platform } = payload || {};
        let device = null;

        // 1) 尝试用 token 恢复身份
        if (token) {
          const decoded = verifyToken(token);
          if (decoded && decoded.role === 'agent' && decoded.deviceId) {
            device = await deviceRepo.findById(decoded.deviceId);
          }
        }

        // 2) 没有身份则新建一台设备
        if (!device) {
          let code = generateDeviceCode();
          let guard = 0;
          while ((await deviceRepo.codeExists(code)) && guard < 20) {
            code = generateDeviceCode();
            guard += 1;
          }
          device = await deviceRepo.insert({
            code,
            name: name || `未命名设备-${code.slice(-4)}`,
            platform: platform || 'unknown',
            passwordHash: 'pending',
            passwordExpiresAt: 0,
          });
        }

        // 3) 每次注册都签发新密码（设备重启即换密码，降低泄露风险）
        const plain = await issuePassword(device.id);
        // 4) 标记在线 + 记录归属（Redis 下带 TTL，靠心跳续期）
        await deviceRepo.setOnline(device.id, true);
        await store.setAgent(device.code, socket.id);

        // 同一 socket 之前注册过别的设备，清掉旧记录
        const prev = socket.data.agentCode;
        if (prev && prev !== device.code) await store.removeAgent(prev, socket.id);

        socket.data.role = 'agent';
        socket.data.agentCode = device.code;
        socket.data.deviceId = device.id;

        if (name || platform) {
          await deviceRepo.updateMeta(device.id, { name: name || device.name });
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
    socket.on('agent:heartbeat', async (payload, ack) => {
      const code = socket.data.agentCode;
      if (!code) return ack?.({ ok: false, error: '未注册' });
      try {
        const store = getState();
        const device = await deviceRepo.findByCode(code);
        if (!device) return ack?.({ ok: false, error: '设备不存在' });
        await deviceRepo.touch(device.id);
        // 续期；记录已过期（例如 Redis 抖动）则直接重建
        const alive = await store.refreshAgent(code, socket.id);
        if (!alive) await store.setAgent(code, socket.id);
        const roomCount = await store.roomCount(code);
        ack?.({ ok: true, online: true, hasRoom: roomCount > 0, roomCount });
      } catch (err) {
        logger.error('agent:heartbeat 失败', err);
        ack?.({ ok: false, error: '心跳处理失败' });
      }
    });

    // ---------- 被控端：主动刷新密码 ----------
    socket.on('agent:rotate-password', async (payload, ack) => {
      const code = socket.data.agentCode;
      if (!code) return ack?.({ ok: false, error: '未注册' });
      try {
        const device = await deviceRepo.findByCode(code);
        if (!device) return ack?.({ ok: false, error: '设备不存在' });
        const plain = await issuePassword(device.id);
        ack?.({ ok: true, password: plain, passwordExpiresAt: Date.now() + config.passwordTtl * 1000 });
      } catch (err) {
        logger.error('agent:rotate-password 失败', err);
        ack?.({ ok: false, error: '刷新失败' });
      }
    });

    // ---------- 主控端：连接设备 ----------
    socket.on('master:connect', async (payload, ack) => {
      try {
        const store = getState();
        const { code, password } = payload || {};
        const ip = clientIp(socket);
        const ua = socket.handshake.headers['user-agent'] || '';

        // 防爆破：同 IP 连续失败过多则暂时拒绝（Redis 下是全局计数）
        const failCount = await store.getFail(ip, config.authFailWindow);
        if (failCount >= config.authFailLimit) {
          return ack?.({ ok: false, error: '尝试次数过多，请稍后再试' });
        }

        const device = await deviceRepo.findByCode(code);
        if (!device) return ack?.({ ok: false, error: '设备不存在或设备码错误' });

        // 黑名单校验
        if (await blacklistRepo.isBlocked({ ip, deviceId: device.id })) {
          return ack?.({ ok: false, error: '已被禁止连接' });
        }

        // 密码有效期校验
        if (Date.now() > device.password_expires_at) {
          return ack?.({ ok: false, error: '连接密码已过期，请在被控端刷新' });
        }

        // 密码校验
        if (!verifyPassword(password, device.password_hash)) {
          await store.hitFail(ip, config.authFailWindow);
          return ack?.({ ok: false, error: '连接密码错误' });
        }
        await store.clearFail(ip);

        // 单控 / 多控判定
        const roomCount = await store.roomCount(device.code);
        if (!config.allowMultiControl && roomCount > 0) {
          return ack?.({ ok: false, error: '该设备正在被其它主控端控制' });
        }
        if (roomCount >= config.maxRoomsPerAgent) {
          return ack?.({ ok: false, error: '该设备并发连接数已达上限' });
        }

        // 被控端必须在线（Redis 下可跨节点查到）
        const agentSocketId = await store.getAgent(device.code);
        if (!agentSocketId) {
          return ack?.({ ok: false, error: '被控端不在线，请确认对方客户端已启动' });
        }

        // 建房间
        const roomId = generateRoomId();
        const sessionId = await sessionRepo.start({
          roomId,
          deviceId: device.id,
          deviceCode: device.code,
          masterIp: ip,
          masterUa: ua,
        });

        const room = {
          roomId,
          agentCode: device.code,
          agentSocketId,
          masterSocketId: socket.id,
          deviceId: device.id,
          sessionId,
          createdAt: Date.now(),
          relay: false,
          fileCount: 0,
        };
        await store.putRoom(room);

        socket.data.role = 'master';
        socket.data.roomId = roomId;
        socket.join(roomId);

        // 通知被控端有人连入（定向投递，跨节点由 adapter 负责）
        desk.to(agentSocketId).emit('room:start', { roomId, master: { ip, ua } });

        ack?.({
          ok: true,
          roomId,
          sessionId,
          iceServers: iceServers(),
          peer: { code: device.code, name: device.name, platform: device.platform },
        });
        logger.info(`主控连接成功 code=${device.code} room=${roomId} ip=${ip}`);
      } catch (err) {
        logger.error('master:connect 失败', err);
        ack?.({ ok: false, error: '服务器内部错误' });
      }
    });

    // ---------- 双向：SDP / ICE 转发 ----------
    socket.on('rtc:signal', async (payload) => {
      try {
        const store = getState();
        const { roomId, type, data } = payload || {};
        const room = await store.getRoom(roomId);
        if (!room) return;
        // 校验发起方确实属于该房间，防止越权投递
        if (socket.id !== room.masterSocketId && socket.id !== room.agentSocketId) return;

        const targetId = socket.id === room.masterSocketId ? room.agentSocketId : room.masterSocketId;
        logger.debug(`转发信令 ${type} room=${roomId} from=${socket.id.slice(0, 6)} to=${String(targetId).slice(0, 6)}`);
        desk.to(targetId).emit('rtc:signal', { roomId, type, data, from: socket.id });

        // 记录是否走中继（候选类型为 relay 时标记）
        if (type === 'candidate' && typeof data?.candidate === 'string' && data.candidate.includes(' typ relay ')) {
          await store.updateRoom(roomId, { relay: true });
        }
      } catch (err) {
        logger.error('rtc:signal 失败', err);
      }
    });

    // ---------- 双向：控制指令降级通道 ----------
    // DataChannel 建不起来时，主控可改走服务器转发键鼠（延迟略高但可用）
    socket.on('ctrl:relay', async (payload) => {
      try {
        const store = getState();
        const { roomId, event } = payload || {};
        const room = await store.getRoom(roomId);
        if (!room) return;
        const targetId = socket.id === room.masterSocketId ? room.agentSocketId : room.masterSocketId;
        desk.to(targetId).emit('ctrl:relay', { roomId, event });
      } catch (err) {
        logger.error('ctrl:relay 失败', err);
      }
    });

    // ---------- 主控端：文件传输计数（用于审计） ----------
    socket.on('file:transferred', async (payload) => {
      try {
        const { roomId, count } = payload || {};
        const store = getState();
        const room = await store.getRoom(roomId);
        if (room) await store.updateRoom(roomId, { fileCount: (room.fileCount || 0) + Number(count || 0) });
      } catch (err) {
        logger.error('file:transferred 失败', err);
      }
    });

    // ---------- 主动离开 ----------
    socket.on('room:leave', async (payload) => {
      const roomId = payload?.roomId || socket.data.roomId;
      if (roomId) await closeRoom(roomId, 'master-leave');
    });

    // ---------- 断线处理 ----------
    socket.on('disconnect', async (reason) => {
      try {
        const store = getState();
        const { role, agentCode, roomId } = socket.data;

        if (role === 'agent' && agentCode) {
          // 只有归属者是当前 socket 才置离线，避免踢旧连接时误伤新连接
          const owned = await store.removeAgent(agentCode, socket.id);
          if (owned) {
            const device = await deviceRepo.findByCode(agentCode);
            if (device) await deviceRepo.setOnline(device.id, false);
            for (const rid of await store.roomsOfAgent(agentCode)) {
              await closeRoom(rid, 'agent-offline');
            }
            logger.info(`被控端离线 code=${agentCode} 原因=${reason}`);
          }
        }

        if (role === 'master' && roomId) {
          await closeRoom(roomId, 'master-offline');
        }
      } catch (err) {
        logger.error('disconnect 处理失败', err);
      }
    });
  });

  // ---------- 心跳超时巡检 ----------
  // 断网时 disconnect 不一定及时触发，靠巡检兜底
  const timer = setInterval(async () => {
    try {
      const store = getState();
      const now = Date.now();
      for (const code of await store.onlineCodes()) {
        const socketId = await store.getAgent(code);
        if (!socketId) continue;
        const device = await deviceRepo.findByCode(code);
        if (!device) continue;
        if (now - (device.last_seen_at || 0) > config.heartbeatTimeout) {
          const sock = desk.sockets.get(socketId);
          // 在本节点就先断开，让统一的下线逻辑生效；不在本节点则直接清状态
          if (sock) sock.disconnect(true);
          else {
            await store.removeAgent(code, socketId);
            await deviceRepo.setOnline(device.id, false);
            for (const rid of await store.roomsOfAgent(code)) await closeRoom(rid, 'agent-timeout');
          }
        }
      }
    } catch (err) {
      logger.error('心跳巡检失败', err);
    }
  }, config.sweepInterval);

  desk.on('close', () => clearInterval(timer));

  return desk;
}

// 供 HTTP 层查询在线设备
export async function getOnlineDeviceCodes() {
  return getState().onlineCodes();
}

// 供 HTTP 层判断设备是否在房间中（多控时返回第一路）
export async function getRoomByAgent(code) {
  const store = getState();
  const ids = await store.roomsOfAgent(code);
  if (!ids.length) return null;
  return store.getRoom(ids[0]);
}

// 供 HTTP 层统计某设备的并发会话数
export async function getRoomCountByAgent(code) {
  return getState().roomCount(code);
}

export async function closeRoomById(roomId, reason = 'admin-kick') {
  await closeRoom(roomId, reason);
}