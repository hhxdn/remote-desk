// 管理端接口：登录、设备管理、连接审计、黑名单、强制断开
// 仅管理端使用，被控端/主控端的实时通信全部走 Socket.IO
import Router from '@koa/router';
import { config } from '../../config.js';
import { deviceRepo, sessionRepo, blacklistRepo } from '../../db/index.js';
import { signToken, verifyToken } from '../../utils/crypto.js';
import { getOnlineDeviceCodes, getRoomByAgent, closeRoomById } from '../../socket/hub.js';

export const adminRouter = new Router({ prefix: '/api/admin' });

// 管理端鉴权中间件
async function requireAdmin(ctx, next) {
  const header = ctx.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const payload = verifyToken(token);
  if (!payload || payload.role !== 'admin') {
    ctx.status = 401;
    ctx.body = { ok: false, error: '未登录或登录已过期' };
    return;
  }
  await next();
}

// 登录：MVP 阶段用配置文件中的账号，后续可平滑替换成用户表
adminRouter.post('/login', async (ctx) => {
  const { username, password } = ctx.request.body || {};
  if (username !== config.adminUser || password !== config.adminPassword) {
    ctx.status = 401;
    ctx.body = { ok: false, error: '账号或密码错误' };
    return;
  }
  const token = signToken({ role: 'admin', username }, config.adminTokenTtl);
  ctx.body = { ok: true, token, username };
});

// 概览：设备总数、在线数、会话统计
adminRouter.get('/overview', requireAdmin, async (ctx) => {
  const devices = await deviceRepo.list();
  const online = await getOnlineDeviceCodes();
  const stats = await sessionRepo.stats();
  ctx.body = {
    ok: true,
    data: {
      deviceTotal: devices.length,
      deviceOnline: online.length,
      sessionTotal: stats.total,
      sessionTotalDuration: stats.totalDuration,
      sessionAvgDuration: stats.avgDuration,
      // 中继占比：越高说明 P2P 打洞成功率越差，该查 STUN/TURN 与两端网络策略
      sessionRelayTotal: stats.relayTotal || 0,
      relayRatio: stats.total ? Math.round(((stats.relayTotal || 0) / stats.total) * 1000) / 10 : 0,
      // 直连成功率，和 relayRatio 互补，后台看这个更直观
      directRatio: stats.total ? Math.round((1 - (stats.relayTotal || 0) / stats.total) * 1000) / 10 : 0,
    },
  };
});

// 设备列表：带在线状态与当前是否在远控
adminRouter.get('/devices', requireAdmin, async (ctx) => {
  const list = await deviceRepo.list();
  const devices = [];
  for (const d of list) {
    devices.push({
      id: d.id,
      code: d.code,
      name: d.name,
      platform: d.platform,
      groupName: d.group_name,
      online: !!d.online,
      controlling: !!(await getRoomByAgent(d.code)),
      lastSeenAt: d.last_seen_at,
      createdAt: d.created_at,
    });
  }
  ctx.body = { ok: true, data: devices };
});

// 修改设备名 / 分组
adminRouter.patch('/devices/:id', requireAdmin, async (ctx) => {
  const id = Number(ctx.params.id);
  const { name, groupName } = ctx.request.body || {};
  const updated = await deviceRepo.updateMeta(id, { name, groupName });
  if (!updated) {
    ctx.status = 404;
    ctx.body = { ok: false, error: '设备不存在' };
    return;
  }
  ctx.body = { ok: true };
});

// 删除设备
adminRouter.delete('/devices/:id', requireAdmin, async (ctx) => {
  await deviceRepo.remove(Number(ctx.params.id));
  ctx.body = { ok: true };
});

// 强制断开某台设备的当前远控会话
adminRouter.post('/devices/:code/kick', requireAdmin, async (ctx) => {
  const room = await getRoomByAgent(ctx.params.code);
  if (!room) {
    ctx.body = { ok: false, error: '该设备当前没有进行中的远控' };
    return;
  }
  await closeRoomById(room.roomId, 'admin-kick');
  ctx.body = { ok: true };
});

// 连接记录
adminRouter.get('/sessions', requireAdmin, async (ctx) => {
  const limit = Math.min(Number(ctx.query.limit || 100), 500);
  ctx.body = { ok: true, data: await sessionRepo.list(limit) };
});

// 黑名单列表
adminRouter.get('/blacklist', requireAdmin, async (ctx) => {
  ctx.body = { ok: true, data: await blacklistRepo.list() };
});

// 新增黑名单
adminRouter.post('/blacklist', requireAdmin, async (ctx) => {
  const { ip, deviceId, reason } = ctx.request.body || {};
  if (!ip && !deviceId) {
    ctx.status = 400;
    ctx.body = { ok: false, error: 'ip 与 deviceId 至少提供一个' };
    return;
  }
  ctx.body = { ok: true, data: await blacklistRepo.add({ ip, deviceId, reason }) };
});

// 移除黑名单
adminRouter.delete('/blacklist/:id', requireAdmin, async (ctx) => {
  await blacklistRepo.remove(Number(ctx.params.id));
  ctx.body = { ok: true };
});