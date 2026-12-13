// 信令链路自测：真实起服务 + 两个 socket.io 客户端，覆盖注册/鉴权/转发/审计
// 运行：node test/signaling.test.js
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 7199;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_FILE = path.join('/tmp', `rd-test-${Date.now()}.db`);

let passed = 0;
let failed = 0;

function check(name, cond, extra) {
  if (cond) {
    passed += 1;
    console.log(`  ✅ ${name}`);
  } else {
    failed += 1;
    console.log(`  ❌ ${name}`, extra ?? '');
  }
}

// 等待某个 socket 事件，带超时
function once(socket, event, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待事件超时: ${event}`)), timeout);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

// socket.io 的 emit + ack 封装成 Promise
function call(socket, event, payload) {
  return new Promise((resolve) => socket.emit(event, payload, resolve));
}

// 轮询等待服务就绪
async function waitReady(retries = 50) {
  for (let i = 0; i < retries; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/ping`);
      if (res.ok) return true;
    } catch {
      /* 还没起来，继续等 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('服务未能启动');
}

async function main() {
  // 1. 启动服务进程
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_FILE,
      ADMIN_PASSWORD: 'test123',
      JWT_SECRET: 'test-secret',
      // 本进程开启多控，用于验证一机多控
      ALLOW_MULTI_CONTROL: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(d));
  child.stderr.on('data', (d) => process.stderr.write(d));

  await waitReady();
  console.log('\n[1] 服务启动成功');

  // 2. 被控端注册
  const agent = io(`${BASE}/desk`, { transports: ['websocket'], reconnection: false });
  await once(agent, 'connect');
  const reg = await call(agent, 'agent:register', { name: '测试机', platform: 'macos' });
  check('被控端注册成功', reg.ok === true);
  check('设备码为 9 位数字', /^\d{9}$/.test(reg.code), reg.code);
  check('返回 6 位连接密码', /^\d{6}$/.test(reg.password), reg.password);
  check('返回 agent token', typeof reg.token === 'string' && reg.token.split('.').length === 3);
  console.log(`      设备码=${reg.code} 密码=${reg.password}`);

  // 3. 主控端错误密码
  const master = io(`${BASE}/desk`, { transports: ['websocket'], reconnection: false });
  await once(master, 'connect');
  const bad = await call(master, 'master:connect', { code: reg.code, password: '000000' });
  check('错误密码被拒绝', bad.ok === false, bad);

  // 4. 不存在的设备码
  const noDevice = await call(master, 'master:connect', { code: '000000000', password: '123456' });
  check('不存在的设备码被拒绝', noDevice.ok === false);

  // 5. 正确密码连接
  const roomStart = once(agent, 'room:start');
  const ok = await call(master, 'master:connect', { code: reg.code, password: reg.password });
  check('正确密码连接成功', ok.ok === true, ok);
  check('返回 roomId', typeof ok.roomId === 'string' && ok.roomId.length > 0);
  check('返回 ICE 配置', Array.isArray(ok.iceServers));
  const startEvent = await roomStart;
  check('被控端收到 room:start', startEvent.roomId === ok.roomId);

  // 6. SDP 双向转发
  const offerAtAgent = once(agent, 'rtc:signal');
  master.emit('rtc:signal', { roomId: ok.roomId, type: 'offer', data: { sdp: 'fake-offer', type: 'offer' } });
  const offer = await offerAtAgent;
  check('offer 转发到被控端', offer.type === 'offer' && offer.data.sdp === 'fake-offer');

  const answerAtMaster = once(master, 'rtc:signal');
  agent.emit('rtc:signal', { roomId: ok.roomId, type: 'answer', data: { sdp: 'fake-answer', type: 'answer' } });
  const answer = await answerAtMaster;
  check('answer 转发到主控端', answer.type === 'answer' && answer.data.sdp === 'fake-answer');

  // 7. 越权：伪造 roomId 不应被转发
  let leaked = false;
  const leakWatch = () => {
    leaked = true;
  };
  agent.on('rtc:signal', leakWatch);
  master.emit('rtc:signal', { roomId: 'not-exist-room', type: 'offer', data: { sdp: 'x' } });
  await new Promise((r) => setTimeout(r, 300));
  agent.off('rtc:signal', leakWatch);
  check('无效 roomId 不转发', leaked === false);

  // 8. 心跳
  const hb = await call(agent, 'agent:heartbeat', {});
  check('心跳正常且报告房间状态', hb.ok === true && hb.hasRoom === true, hb);

  // 8.5 一机多控：第二个主控同时接入
  const master2 = io(`${BASE}/desk`, { transports: ['websocket'], reconnection: false });
  await once(master2, 'connect');
  const start2 = once(agent, 'room:start');
  const ok2 = await call(master2, 'master:connect', { code: reg.code, password: reg.password });
  check('多控模式下第二个主控连接成功', ok2.ok === true, ok2);
  check('两路房间号不同', ok2.roomId !== ok.roomId);
  const startEvent2 = await start2;
  check('被控端收到第二路 room:start', startEvent2.roomId === ok2.roomId);

  // 信令必须按房间隔离：第二路的 offer 不能串到第一路
  let crossTalk = false;
  const crossWatch = (p) => {
    if (p.roomId !== ok.roomId) crossTalk = true;
  };
  master.on('rtc:signal', crossWatch);
  const offer2AtAgent = once(agent, 'rtc:signal');
  master2.emit('rtc:signal', { roomId: ok2.roomId, type: 'offer', data: { sdp: 'offer-2', type: 'offer' } });
  const offer2 = await offer2AtAgent;
  await new Promise((r) => setTimeout(r, 200));
  master.off('rtc:signal', crossWatch);
  check('第二路 offer 带到被控端', offer2.roomId === ok2.roomId && offer2.data.sdp === 'offer-2');
  check('信令不会串到另一路主控', crossTalk === false);

  // 心跳应报告并发数
  const hb2 = await call(agent, 'agent:heartbeat', {});
  check('心跳返回并发会话数', hb2.roomCount === 2, hb2);

  // 第二路离开不应轮换密码（第一路还在）
  let rotatedEarly = false;
  const earlyWatch = () => {
    rotatedEarly = true;
  };
  agent.on('agent:password', earlyWatch);
  const left2 = once(agent, 'peer:left');
  master2.emit('room:leave', { roomId: ok2.roomId });
  const l2 = await left2;
  await new Promise((r) => setTimeout(r, 300));
  agent.off('agent:password', earlyWatch);
  check('第二路离开只影响自己的房间', l2.roomId === ok2.roomId);
  check('仍有主控在线时不轮换密码', rotatedEarly === false);

  // 9. 主控离开 → 会话结束 + 密码轮换
  const peerLeft = once(agent, 'peer:left');
  const rotated = once(agent, 'agent:password');
  master.emit('room:leave', { roomId: ok.roomId });
  const left = await peerLeft;
  check('被控端收到 peer:left', left.reason === 'master-leave');
  const newPwd = await rotated;
  check('连接结束后密码自动轮换', typeof newPwd.password === 'string' && newPwd.password !== reg.password);

  // 10. 轮换后的旧密码应失效
  const reuse = await call(master, 'master:connect', { code: reg.code, password: reg.password });
  check('旧密码在轮换后失效', reuse.ok === false, reuse);

  // 11. 管理端接口
  const login = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'test123' }),
  }).then((r) => r.json());
  check('管理端登录成功', login.ok === true && !!login.token);

  const overview = await fetch(`${BASE}/api/admin/overview`, {
    headers: { authorization: `Bearer ${login.token}` },
  }).then((r) => r.json());
  check('概览接口返回设备在线数', overview.ok === true && overview.data.deviceOnline === 1, overview);
  // 新增：直连率 + 中继占比，两者互补，服务端必须先给出可用数值
  check(
    '概览返回直连率与中继占比',
    typeof overview.data.relayRatio === 'number' &&
      typeof overview.data.directRatio === 'number' &&
      Math.abs(overview.data.relayRatio + overview.data.directRatio - 100) < 0.2,
    overview.data
  );
  check(
    '中继次数为数字且不大于总连接数',
    typeof overview.data.sessionRelayTotal === 'number' &&
      overview.data.sessionRelayTotal <= overview.data.sessionTotal,
    overview.data
  );

  const sessions = await fetch(`${BASE}/api/admin/sessions`, {
    headers: { authorization: `Bearer ${login.token}` },
  }).then((r) => r.json());
  check('连接记录已落库', sessions.ok === true && sessions.data.length >= 1, sessions.data);
  check('连接记录有结束时间', sessions.data[0].ended_at > 0, sessions.data[0]);
  check('连接记录有时长', sessions.data[0].duration >= 0, sessions.data[0]);

  const noAuth = await fetch(`${BASE}/api/admin/devices`);
  check('未登录访问后台返回 401', noAuth.status === 401);

  // 12. 黑名单生效
  const addBlack = await fetch(`${BASE}/api/admin/blacklist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
    body: JSON.stringify({ deviceId: reg.deviceId, reason: '测试封禁' }),
  }).then((r) => r.json());
  check('新增黑名单成功', addBlack.ok === true);
  const blocked = await call(master, 'master:connect', { code: reg.code, password: newPwd.password });
  check('黑名单设备被拒绝连接', blocked.ok === false && blocked.error.includes('禁止'), blocked);

  // 13. 单控模式：默认配置下第二路应被拒绝
  const PORT2 = 7198;
  const BASE2 = `http://127.0.0.1:${PORT2}`;
  const DB2 = path.join('/tmp', `rd-test2-${Date.now()}.db`);
  const child2 = spawn(process.execPath, ['src/index.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT2), DB_FILE: DB2, JWT_SECRET: 'test-secret' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child2.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));

  // 等服务就绪
  for (let i = 0; i < 50; i += 1) {
    try {
      const r = await fetch(`${BASE2}/api/ping`);
      if (r.ok) break;
    } catch {
      /* 继续等 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  const agent2 = io(`${BASE2}/desk`, { transports: ['websocket'], reconnection: false });
  await once(agent2, 'connect');
  const reg2 = await call(agent2, 'agent:register', { name: '单控机', platform: 'macos' });
  const m1 = io(`${BASE2}/desk`, { transports: ['websocket'], reconnection: false });
  const m2 = io(`${BASE2}/desk`, { transports: ['websocket'], reconnection: false });
  await Promise.all([once(m1, 'connect'), once(m2, 'connect')]);
  const first = await call(m1, 'master:connect', { code: reg2.code, password: reg2.password });
  check('单控模式第一路连接成功', first.ok === true, first);
  const second = await call(m2, 'master:connect', { code: reg2.code, password: reg2.password });
  check('单控模式第二路被拒绝', second.ok === false && second.error.includes('正在被'), second);

  agent2.close();
  m1.close();
  m2.close();
  child2.kill('SIGTERM');

  // 收尾
  agent.close();
  master.close();
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 500));
  fs.rmSync(DB_FILE, { force: true });
  fs.rmSync(`${DB_FILE}-wal`, { force: true });
  fs.rmSync(`${DB_FILE}-shm`, { force: true });
  fs.rmSync(DB2, { force: true });
  fs.rmSync(`${DB2}-wal`, { force: true });
  fs.rmSync(`${DB2}-shm`, { force: true });

  console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('测试执行异常', err);
  process.exit(1);
});