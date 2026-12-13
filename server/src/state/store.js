// 运行时状态存储：单机用内存，配置 REDIS_URL 后切 Redis，支持多实例水平扩展
// 只存"跨节点必须共享"的东西：设备在线归属、房间元数据、密码错误计数
import { createClient } from 'redis';
import { config } from '../config.js';

// 设备在线记录的存活时间：必须大于心跳周期（25s），小于判离线阈值（70s）
const AGENT_TTL_SEC = 60;

// ---------------- 内存实现（默认，单进程） ----------------
function createMemoryStore() {
  const agents = new Map(); // code -> { socketId, nodeId, expireAt }
  const rooms = new Map(); // roomId -> room 对象
  const agentRooms = new Map(); // code -> Set<roomId>
  const fails = new Map(); // ip -> { count, firstAt }

  return {
    kind: 'memory',
    async setAgent(code, socketId) {
      agents.set(code, { socketId, nodeId: config.nodeId, expireAt: Date.now() + AGENT_TTL_SEC * 1000 });
    },
    async getAgent(code) {
      const rec = agents.get(code);
      if (!rec) return null;
      if (rec.expireAt < Date.now()) {
        agents.delete(code);
        return null;
      }
      return rec.socketId;
    },
    async refreshAgent(code, socketId) {
      const rec = agents.get(code);
      if (!rec || rec.socketId !== socketId) return false;
      rec.expireAt = Date.now() + AGENT_TTL_SEC * 1000;
      return true;
    },
    async removeAgent(code, socketId) {
      const rec = agents.get(code);
      // 只有归属者是当前连接时才删，避免踢旧连接时误删新连接
      if (rec && (!socketId || rec.socketId === socketId)) {
        agents.delete(code);
        return true;
      }
      return false;
    },
    async onlineCodes() {
      const now = Date.now();
      const out = [];
      for (const [code, rec] of agents) {
        if (rec.expireAt >= now) out.push(code);
        else agents.delete(code);
      }
      return out;
    },

    async putRoom(room) {
      rooms.set(room.roomId, { ...room });
      if (!agentRooms.has(room.agentCode)) agentRooms.set(room.agentCode, new Set());
      agentRooms.get(room.agentCode).add(room.roomId);
    },
    async getRoom(roomId) {
      return rooms.get(roomId) || null;
    },
    async delRoom(roomId) {
      const room = rooms.get(roomId);
      rooms.delete(roomId);
      if (room) {
        const set = agentRooms.get(room.agentCode);
        if (set) {
          set.delete(roomId);
          if (set.size === 0) agentRooms.delete(room.agentCode);
        }
      }
      return room || null;
    },
    async roomsOfAgent(code) {
      const set = agentRooms.get(code);
      return set ? [...set] : [];
    },
    async roomCount(code) {
      return agentRooms.get(code)?.size || 0;
    },
    async updateRoom(roomId, patch) {
      const room = rooms.get(roomId);
      if (!room) return null;
      Object.assign(room, patch);
      return room;
    },

    async hitFail(ip, windowMs) {
      const rec = fails.get(ip) || { count: 0, firstAt: Date.now() };
      if (Date.now() - rec.firstAt > windowMs) {
        rec.count = 0;
        rec.firstAt = Date.now();
      }
      rec.count += 1;
      fails.set(ip, rec);
      return rec.count;
    },
    async clearFail(ip) {
      fails.delete(ip);
    },
    async getFail(ip, windowMs) {
      const rec = fails.get(ip);
      if (!rec) return 0;
      if (Date.now() - rec.firstAt > windowMs) {
        fails.delete(ip);
        return 0;
      }
      return rec.count;
    },

    async close() {},
  };
}

// ---------------- Redis 实现（多实例） ----------------
function createRedisStore(client) {
  const K = {
    agent: (code) => `rd:agent:${code}`,
    agentLast: (code) => `rd:agentlast:${code}`,
    room: (roomId) => `rd:room:${roomId}`,
    agentRooms: (code) => `rd:agentrooms:${code}`,
    fail: (ip) => `rd:fail:${ip}`,
  };

  return {
    kind: 'redis',
    async setAgent(code, socketId) {
      // 附带最后一次心跳时间，供后台判断"在线但很久没心跳"
      await client.set(K.agent(code), JSON.stringify({ socketId, nodeId: config.nodeId }), {
        EX: AGENT_TTL_SEC,
      });
      await client.set(K.agentLast(code), String(Date.now()));
    },
    async getAgent(code) {
      const raw = await client.get(K.agent(code));
      if (!raw) return null;
      try {
        return JSON.parse(raw).socketId;
      } catch {
        return null;
      }
    },
    async refreshAgent(code, socketId) {
      const raw = await client.get(K.agent(code));
      if (!raw) return false;
      let rec;
      try {
        rec = JSON.parse(raw);
      } catch {
        return false;
      }
      if (rec.socketId !== socketId) return false;
      await client.set(K.agent(code), raw, { EX: AGENT_TTL_SEC });
      await client.set(K.agentLast(code), String(Date.now()));
      return true;
    },
    async removeAgent(code, socketId) {
      const raw = await client.get(K.agent(code));
      if (!raw) return false;
      let rec;
      try {
        rec = JSON.parse(raw);
      } catch {
        return false;
      }
      if (socketId && rec.socketId !== socketId) return false;
      await client.del(K.agent(code));
      return true;
    },
    async onlineCodes() {
      const out = [];
      for await (const key of client.scanIterator({ MATCH: 'rd:agent:*', COUNT: 100 })) {
        const code = key.slice('rd:agent:'.length);
        if (await client.exists(key)) out.push(code);
      }
      return out;
    },

    async putRoom(room) {
      await client.set(K.room(room.roomId), JSON.stringify({ ...room, io: undefined }));
      await client.sAdd(K.agentRooms(room.agentCode), room.roomId);
    },
    async getRoom(roomId) {
      const raw = await client.get(K.room(roomId));
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    },
    async delRoom(roomId) {
      const room = await this.getRoom(roomId);
      if (!room) return null;
      await client.del(K.room(roomId));
      await client.sRem(K.agentRooms(room.agentCode), roomId);
      return room;
    },
    async roomsOfAgent(code) {
      return client.sMembers(K.agentRooms(code));
    },
    async roomCount(code) {
      return client.sCard(K.agentRooms(code));
    },
    async updateRoom(roomId, patch) {
      const room = await this.getRoom(roomId);
      if (!room) return null;
      const next = { ...room, ...patch };
      await client.set(K.room(roomId), JSON.stringify(next));
      return next;
    },

    async hitFail(ip, windowMs) {
      const key = K.fail(ip);
      const count = await client.incr(key);
      // 首次自增时设置过期，形成滑动窗口
      if (count === 1) await client.pExpire(key, windowMs);
      return count;
    },
    async clearFail(ip) {
      await client.del(K.fail(ip));
    },
    async getFail(ip) {
      const v = await client.get(K.fail(ip));
      return Number(v || 0);
    },

    async close() {
      await client.quit().catch(() => undefined);
    },
  };
}

let store = null;

// 初始化：REDIS_URL 存在则连 Redis，否则用内存
export async function initState() {
  if (!config.redisUrl) {
    store = createMemoryStore();
    return store;
  }
  const client = createClient({ url: config.redisUrl });
  client.on('error', (err) => console.error('[state] Redis 错误', err.message));
  await client.connect();
  await client.ping();
  store = createRedisStore(client);
  return store;
}

export function getState() {
  if (!store) throw new Error('状态存储尚未初始化');
  return store;
}

// Socket.IO 的 Redis 适配器：让不同节点上的 socket 能互相投递
export async function attachRedisAdapter(io) {
  if (!config.redisUrl) return false;
  const { createAdapter } = await import('@socket.io/redis-adapter');
  const pub = createClient({ url: config.redisUrl });
  const sub = pub.duplicate();
  await Promise.all([pub.connect(), sub.connect()]);
  io.adapter(createAdapter(pub, sub));
  return true;
}