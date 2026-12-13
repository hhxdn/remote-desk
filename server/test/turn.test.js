// TURN 凭证测试：两种认证模式的凭证格式，并用 openssl 独立复算 HMAC 做交叉验证
import { spawn, execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';
import { parseTurnUrls, buildRestCredential, buildIceServers } from '../src/utils/turn.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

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

// 用 openssl 复算 base64(HMAC-SHA1(secret, username))，与 coturn 的算法对齐
function opensslHmac(secret, msg) {
  return execFileSync(
    'sh',
    ['-c', `printf '%s' "$1" | openssl dgst -sha1 -hmac "$2" -binary | base64`, 'sh', msg, secret],
    { encoding: 'utf8' }
  ).trim();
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
      /* 等启动 */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`服务未启动 ${base}`);
}

function startServer(port, env) {
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DB_FILE: `/tmp/rd-turn-${port}.db`, ...env },
    stdio: 'ignore',
  });
  return child;
}

async function main() {
  console.log('\n[1] URL 解析与凭证算法');

  check('逗号分隔解析为数组', JSON.stringify(parseTurnUrls('turn:a:3478,turn:b:3478?transport=tcp')) ===
    JSON.stringify(['turn:a:3478', 'turn:b:3478?transport=tcp']));
  check('空值返回空数组', parseTurnUrls('').length === 0 && parseTurnUrls(undefined).length === 0);

  const secret = 'test-static-auth-secret';
  const now = 1700000000000; // 固定时间，结果可复现
  const cred = buildRestCredential(secret, 'abc123', 3600, now);

  check('username 形如 过期时间戳:标识', /^\d{10}:abc123$/.test(cred.username), cred.username);
  check('过期时间 = 当前秒 + ttl', cred.expiry === Math.floor(now / 1000) + 3600, cred);
  check('credential 为 28 位 base64（SHA1 长度）', cred.credential.length === 28, cred.credential);

  // 与 coturn 同算法独立复算
  check('HMAC 与 openssl 计算结果一致', cred.credential === opensslHmac(secret, cred.username), {
    js: cred.credential,
    openssl: opensslHmac(secret, cred.username),
  });

  // 换了 secret 结果必须不同
  check('不同 secret 产出不同凭证', buildRestCredential('other', 'abc123', 3600, now).credential !== cred.credential);

  console.log('\n[2] buildIceServers 模式选择');

  const restList = buildIceServers({ TURN_URLS: 'turn:a:3478,turns:a:5349', TURN_SECRET: secret }, 'dev1', now);
  check('REST 模式只产出一条 TURN，带多个 urls', restList.length === 2 && restList[1].urls.length === 2, restList);
  check('REST 模式 username 带设备标识', restList[1].username.endsWith(':dev1'), restList[1].username);

  const staticList = buildIceServers({ TURN_URL: 'turn:a:3478', TURN_USER: 'deskuser', TURN_PASS: 'deskpass' }, 'dev1', now);
  check('静态模式原样下发账号密码', staticList[1].username === 'deskuser' && staticList[1].credential === 'deskpass', staticList[1]);

  const secretWins = buildIceServers(
    { TURN_URL: 'turn:a:3478', TURN_SECRET: secret, TURN_USER: 'u', TURN_PASS: 'p' },
    'dev1',
    now
  );
  check('同时配 secret 与静态账号时优先 REST 模式', secretWins[1].username.includes(':dev1'), secretWins[1]);

  const noTurn = buildIceServers({}, 'dev1', now);
  check('没配 TURN 时只下 STUN', noTurn.length === 1 && String(noTurn[0].urls[0]).startsWith('stun:'), noTurn);

  const noIce = buildIceServers({ STUN_URL: '', TURN_URL: '' }, 'dev1', now);
  check('STUN 与 TURN 全空时返回空数组', noIce.length === 0, noIce);

  console.log('\n[3] 服务端真实下发（REST 模式）');

  const port = 7197;
  const srv = startServer(port, {
    TURN_URLS: 'turn:127.0.0.1:3478,turn:127.0.0.1:3478?transport=tcp',
    TURN_SECRET: secret,
    TURN_TTL: '600',
    STUN_URL: 'stun:127.0.0.1:3478',
  });
  await waitReady(`http://127.0.0.1:${port}`);

  const agent = io(`http://127.0.0.1:${port}/desk`, { transports: ['websocket'], reconnection: false });
  await new Promise((r) => agent.on('connect', r));
  const reg = await call(agent, 'agent:register', { name: 'turn-test', platform: 'macos' });

  const turn = (reg.iceServers || []).find((x) => String([].concat(x.urls)[0]).startsWith('turn'));
  check('注册返回里带 TURN', !!turn, reg.iceServers);
  check('TURN 同时给出 udp 与 tcp 入口', [].concat(turn.urls).length === 2, turn.urls);
  check('凭证符合 REST 格式', /^\d{10}:\d{8,}$/.test(turn.username), turn.username);
  check('凭证能被 openssl 复算通过', opensslHmac(secret, turn.username) === turn.credential);
  check('凭证有效期为配置的 600 秒', Number(turn.username.split(':')[0]) - Math.floor(Date.now() / 1000) <= 600, turn.username);

  // 主控连接也应拿到同一套 TURN
  const master = io(`http://127.0.0.1:${port}/desk`, { transports: ['websocket'], reconnection: false });
  await new Promise((r) => master.on('connect', r));
  const conn = await call(master, 'master:connect', { code: reg.code, password: reg.password });
  const mturn = (conn.iceServers || []).find((x) => String([].concat(x.urls)[0]).startsWith('turn'));
  check('主控连接返回里同样带 TURN', !!mturn);
  check('主控拿到的 username 以 roomId 结尾', mturn.username.endsWith(`:${conn.roomId}`), mturn.username);

  agent.close();
  master.close();
  srv.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 500));

  console.log('\n[4] 服务端真实下发（静态账号模式）');

  const port2 = 7196;
  const srv2 = startServer(port2, { TURN_URL: 'turn:127.0.0.1:3478', TURN_USER: 'deskuser', TURN_PASS: 'deskpass' });
  await waitReady(`http://127.0.0.1:${port2}`);
  const agent2 = io(`http://127.0.0.1:${port2}/desk`, { transports: ['websocket'], reconnection: false });
  await new Promise((r) => agent2.on('connect', r));
  const reg2 = await call(agent2, 'agent:register', { name: 'turn-static', platform: 'macos' });
  const t2 = (reg2.iceServers || []).find((x) => String([].concat(x.urls)[0]).startsWith('turn'));
  check('静态模式原样下发账号', t2.username === 'deskuser' && t2.credential === 'deskpass', t2);
  agent2.close();
  srv2.kill('SIGTERM');

  console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('TURN 测试异常', err);
  process.exit(1);
});