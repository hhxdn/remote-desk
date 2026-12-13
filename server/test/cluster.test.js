// 多实例集群测试：两个服务节点共享 MySQL + Redis，验证跨节点信令
// 运行：node test/cluster.test.js（需本机 MySQL 与 Redis 可用）
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT_A = 7201;
const PORT_B = 7202;
const A = `http://127.0.0.1:${PORT_A}`;
const B = `http://127.0.0.1:${PORT_B}`;
const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379/3';

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed += 1;
    console.log(`  ✅ ${name}`);
  } else {
    failed += 1;
    console.log(`  ❌ ${name}`, extra === undefined ? '' : JSON.stringify(extra));
  }
}

function once(socket, event, timeout = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待事件超时: ${event}`)), timeout);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function call(socket, event, payload) {
  return new Promise((resolve) => socket.emit(event, payload, resolve));
}

async function waitReady(base, retries = 60) {
  for (let i = 0; i < retries; i += 1) {
    try {
      const res = await fetch(`${base}/api/ping`);
      if (res.ok) return;
    } catch {
      /* 继续等 */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`节点未启动: ${base}`);
}

// 起一个节点
function startNode(port, nodeId) {
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ID: nodeId,
      DB_DRIVER: 'mysql',
      MYSQL_HOST: process.env.MYSQL_HOST || '127.0.0.1',
      MYSQL_PORT: process.env.MYSQL_PORT || '3307',
      MYSQL_USER: process.env.MYSQL_USER || 'root',
      MYSQL_PASSWORD: process.env.MYSQL_PASSWORD || '',
      MYSQL_DATABASE: process.env.MYSQL_DATABASE || 'remote_desk_cluster',
      REDIS_URL,
      JWT_SECRET: 'cluster-secret',
      ALLOW_MULTI_CONTROL: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(d));
  child.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
  return child;
}

async function main() {
  // 清空本测试用的 Redis 库，避免上一次残留
  const { createClient } = await import('redis');
  const cli = createClient({ url: REDIS_URL });
  await cli.connect();
  await cli.flushDb();
  await cli.quit();

  const nodeA = startNode(PORT_A, 'node-a');
  const nodeB = startNode(PORT_B, 'node-b');
  await Promise.all([waitReady(A), waitReady(B)]);
  console.log(`\n[1] 两个节点已启动：${A} / ${B}`);

  // 被控端连到节点 B
  const agent = io(`${B}/desk`, { transports: ['websocket'], reconnection: false });
  await once(agent, 'connect');
  const reg = await call(agent, 'agent:register', { name: '集群被控机', platform: 'macos' });
  check('被控端在节点 B 注册成功', reg.ok === true, reg);
  console.log(`      设备码=${reg.code}`);

  // 主控端连到节点 A —— 跨节点也应该能查到设备在线
  const master = io(`${A}/desk`, { transports: ['websocket'], reconnection: false });
  await once(master, 'connect');
  const roomStartAtB = once(agent, 'room:start');
  const conn = await call(master, 'master:connect', { code: reg.code, password: reg.password });
  check('主控端在节点 A 能连上节点 B 的设备', conn.ok === true, conn);

  const startEvent = await roomStartAtB;
  check('room:start 跨节点送达被控端', startEvent.roomId === conn.roomId, startEvent);

  // 跨节点信令：offer 从 A 到 B
  const offerAtB = once(agent, 'rtc:signal');
  master.emit('rtc:signal', {
    roomId: conn.roomId,
    type: 'offer',
    data: { sdp: 'cluster-offer', type: 'offer' },
  });
  const offer = await offerAtB;
  check('offer 跨节点转发到被控端', offer.data?.sdp === 'cluster-offer', offer);

  // 跨节点信令：answer 从 B 回到 A
  const answerAtA = once(master, 'rtc:signal');
  agent.emit('rtc:signal', {
    roomId: conn.roomId,
    type: 'answer',
    data: { sdp: 'cluster-answer', type: 'answer' },
  });
  const answer = await answerAtA;
  check('answer 跨节点转发到主控端', answer.data?.sdp === 'cluster-answer', answer);

  // 心跳并发数在 Redis 中共享
  const hb = await call(agent, 'agent:heartbeat', {});
  check('心跳能读到跨节点并发数', hb.roomCount === 1, hb);

  // 节点 A 的后台能看到设备在线
  const login = await fetch(`${A}/api/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: process.env.ADMIN_PASSWORD || 'admin123' }),
  }).then((r) => r.json());
  const overview = await fetch(`${A}/api/admin/overview`, {
    headers: { authorization: `Bearer ${login.token}` },
  }).then((r) => r.json());
  check('节点 A 后台看到跨节点在线设备', overview.ok && overview.data.deviceOnline === 1, overview);

  // 主控离开：被控端收到通知，且在节点 A/ B 都能正确收尾
  const leftAtB = once(agent, 'peer:left');
  master.emit('room:leave', { roomId: conn.roomId });
  const left = await leftAtB;
  check('离开通知跨节点送达', left.reason === 'master-leave', left);

  const sessions = await fetch(`${A}/api/admin/sessions`, {
    headers: { authorization: `Bearer ${login.token}` },
  }).then((r) => r.json());
  check('集群会话落库并有结束时间', sessions.data.length >= 1 && sessions.data[0].ended_at > 0, sessions.data[0]);

  agent.close();
  master.close();
  nodeA.kill('SIGTERM');
  nodeB.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 600));

  console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('集群测试异常', err);
  process.exit(1);
});