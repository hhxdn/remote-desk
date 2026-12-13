// 端到端互控测试：真实 Chrome，两个页面（被控端 + 主控端）跑通完整 WebRTC 链路
// 屏幕源用 canvas.captureStream() 替代（只替换采集来源，信令/编码/通道全部是真实链路）
// 运行：node test/e2e.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.resolve(ROOT, '../server');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 7102;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_FILE = path.join('/tmp', `rd-e2e-${Date.now()}.db`);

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

async function waitReady(retries = 60) {
  for (let i = 0; i < retries; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/ping`);
      if (res.ok) return;
    } catch {
      /* 继续等 */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('服务未能启动');
}

// 在被控页注入：记录主控下发的输入事件（替代 Electron 的注入桥）
const INPUT_HOOK = `
  window.__inputs = [];
  window.remoteDeskApi = {
    platform: 'e2e',
    input: (evt) => window.__inputs.push(evt),
    saveFile: async () => 'ok',
    setPrivacyScreen: () => {},
    quit: () => {},
  };
`;

// 用 canvas 流替换 getDisplayMedia（Chrome headless 无法真正采集桌面）
const CAPTURE_STUB = `
  // 用 Chrome 的假摄像头代替桌面采集：它不受标签页可见性影响，能稳定产帧
  navigator.mediaDevices.getDisplayMedia = async () => {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    });
    window.__canvasStream = stream;
    return stream;
  };
`;

async function main() {
  // 1. 启动服务（会自动托管 web/dist）
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: SERVER_DIR,
    env: { ...process.env, PORT: String(PORT), DB_FILE, ADMIN_PASSWORD: 'test123', JWT_SECRET: 'e2e' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(d));
  await waitReady();
  console.log('\n[1] 服务已启动，静态资源已托管');

  // 2. 启动 Chrome
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      // 关闭后台标签页节流：多路测试时被控页在后台仍需持续产帧
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
    ],
  });

  const hostPage = await browser.newPage();
  await hostPage.evaluateOnNewDocument(INPUT_HOOK);
  await hostPage.evaluateOnNewDocument(CAPTURE_STUB);
  hostPage.on('console', (m) => process.env.VERBOSE && console.log('  [host]', m.text()));
  hostPage.on('pageerror', (e) => console.log('  [host error]', e.message));

  await hostPage.goto(`${BASE}/host`, { waitUntil: 'networkidle2' });
  console.log('[2] 被控页已打开');

  // 3. 等待注册完成，抓取设备码与密码
  await hostPage.waitForFunction(
    () => {
      const boxes = document.querySelectorAll('.code-box');
      return boxes.length >= 2 && /^\d{9}$/.test(boxes[0].textContent.trim());
    },
    { timeout: 15000 }
  );
  const { code, password } = await hostPage.evaluate(() => {
    const boxes = document.querySelectorAll('.code-box');
    return { code: boxes[0].textContent.trim(), password: boxes[1].textContent.trim() };
  });
  check('被控页显示 9 位设备码', /^\d{9}$/.test(code), code);
  check('被控页显示 6 位密码', /^\d{6}$/.test(password), password);
  console.log(`      设备码=${code} 密码=${password}`);

  // 4. 点击开始共享
  await hostPage.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('开始共享'));
    btn?.click();
  });
  await hostPage.waitForFunction(() => !!window.__canvasStream, { timeout: 8000 });
  await hostPage.waitForFunction(() => document.body.innerText.includes('共享中'), { timeout: 8000 });
  check('被控端屏幕采集已启动', true);

  // 5. 主控页连接
  const masterPage = await browser.newPage();
  masterPage.on('console', (m) => process.env.VERBOSE && console.log('  [master]', m.text()));
  masterPage.on('pageerror', (e) => console.log('  [master error]', e.message));
  await masterPage.goto(BASE, { waitUntil: 'networkidle2' });

  await masterPage.type('input.code:nth-of-type(1), input.input.code', code).catch(() => {});
  // 上面的选择器在部分环境不稳，改用逐元素定位
  await masterPage.evaluate(
    ({ code, password }) => {
      const inputs = [...document.querySelectorAll('input')];
      const setVal = (el, v) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal(inputs[0], code);
      setVal(inputs[1], password);
    },
    { code, password }
  );
  await masterPage.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('开始远控'));
    btn?.click();
  });
  console.log('[3] 主控端已提交连接');

  // 6. 等待进入控制页并连上
  await masterPage.waitForFunction(() => location.pathname === '/control', { timeout: 15000 });
  check('主控端跳转到控制页', true);

  await masterPage.waitForFunction(
    () => {
      const v = document.querySelector('video.screen');
      return v && v.videoWidth > 0 && v.readyState >= 2;
    },
    { timeout: 20000 }
  );
  const videoInfo = await masterPage.evaluate(() => {
    const v = document.querySelector('video.screen');
    return { w: v.videoWidth, h: v.videoHeight, readyState: v.readyState };
  });
  check('主控端收到视频画面', videoInfo.w > 0 && videoInfo.h > 0, videoInfo);
  // 编码器起步会先降到低分辨率再爬升，给 15 秒观察窗
  let finalInfo = videoInfo;
  try {
    await masterPage.waitForFunction(
      () => document.querySelector('video.screen')?.videoWidth >= 1280,
      { timeout: 15000 }
    );
    finalInfo = await masterPage.evaluate(() => {
      const v = document.querySelector('video.screen');
      return { w: v.videoWidth, h: v.videoHeight };
    });
  } catch {
    finalInfo = await masterPage.evaluate(() => {
      const v = document.querySelector('video.screen');
      return { w: v.videoWidth, h: v.videoHeight };
    });
  }
  check('画面爬升到采集分辨率 1280×720', finalInfo.w === 1280 && finalInfo.h === 720, finalInfo);
  check('画面比例保持 16:9 未拉伸', Math.abs(finalInfo.w / finalInfo.h - 16 / 9) < 0.02, finalInfo);

  // 7. 校验状态与统计栏
  await masterPage.waitForFunction(
    () => document.querySelector('.dot.connected') !== null,
    { timeout: 10000 }
  );
  check('连接状态为已连接', true);

  // 8. 鼠标移动注入
  const box = await masterPage.evaluate(() => {
    const r = document.querySelector('video.screen').getBoundingClientRect();
    return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.4 };
  });
  await masterPage.mouse.move(box.x, box.y);
  await masterPage.mouse.move(box.x + 40, box.y + 20);
  await new Promise((r) => setTimeout(r, 600));

  const mouseEvents = await hostPage.evaluate(() => window.__inputs.filter((e) => e.t === 'm'));
  check('被控端收到鼠标移动事件', mouseEvents.length > 0, mouseEvents.length);
  check(
    '鼠标坐标已归一化到 0~1',
    mouseEvents.length > 0 && mouseEvents[0].x >= 0 && mouseEvents[0].x <= 1 && mouseEvents[0].y >= 0 && mouseEvents[0].y <= 1,
    mouseEvents[0]
  );

  // 9. 键盘注入
  await masterPage.keyboard.press('KeyA');
  await new Promise((r) => setTimeout(r, 500));
  const keyEvents = await hostPage.evaluate(() => window.__inputs.filter((e) => e.t === 'kd'));
  check('被控端收到键盘按下事件', keyEvents.length > 0 && keyEvents[0].code === 'KeyA', keyEvents);

  // 10. 鼠标点击
  await masterPage.mouse.click(box.x, box.y);
  await new Promise((r) => setTimeout(r, 500));
  const clickEvents = await hostPage.evaluate(() => window.__inputs.filter((e) => e.t === 'md'));
  check('被控端收到鼠标按下事件', clickEvents.length > 0 && clickEvents[0].b === 'left', clickEvents);

  // 11. 服务端会话审计
  const login = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'test123' }),
  }).then((r) => r.json());
  const sessions = await fetch(`${BASE}/api/admin/sessions`, {
    headers: { authorization: `Bearer ${login.token}` },
  }).then((r) => r.json());
  check('服务端记录了本次会话', sessions.data.length === 1, sessions.data.length);
  check('会话设备码正确', sessions.data[0]?.device_code === code, sessions.data[0]?.device_code);
  check('会话记录主控 IP', !!sessions.data[0]?.master_ip, sessions.data[0]?.master_ip);

  // 12. 断开
  await masterPage.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('断开'));
    btn?.click();
  });
  await new Promise((r) => setTimeout(r, 1200));
  check('断开后回到首页', (await masterPage.evaluate(() => location.pathname)) === '/');

  // 13. 会话收尾
  const sessions2 = await fetch(`${BASE}/api/admin/sessions`, {
    headers: { authorization: `Bearer ${login.token}` },
  }).then((r) => r.json());
  check('会话已写入结束时间', sessions2.data[0]?.ended_at > 0, sessions2.data[0]?.ended_at);

  // 14. 屏幕墙：两台被控设备并行接入
  async function openHost(name) {
    const p = await browser.newPage();
    // 同源页面会共享 localStorage 里的设备身份，测试前清掉以生成两台独立设备
    await p.evaluateOnNewDocument(() => {
      try {
        localStorage.removeItem('rd_device_identity');
      } catch {
        /* 忽略 */
      }
    });
    p.on('console', (m) => console.log('  [host2]', m.text()));
    p.on('pageerror', (e) => console.log('  [host2 error]', e.message));
    await p.evaluateOnNewDocument(INPUT_HOOK);
    await p.evaluateOnNewDocument(CAPTURE_STUB);
    await p.goto(`${BASE}/host`, { waitUntil: 'networkidle2' });
    await p.waitForFunction(
      () => {
        const b = document.querySelectorAll('.code-box');
        return b.length >= 2 && /^\d{9}$/.test(b[0].textContent.trim());
      },
      { timeout: 15000 }
    );
    await p.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('开始共享'));
      btn?.click();
    });
    await p.waitForFunction(() => !!window.__canvasStream, { timeout: 8000 });
    // 等 UI 进入"共享中"，说明轨道已 addTrack 完成，可安全接受 offer
    await p.waitForFunction(() => document.body.innerText.includes('共享中'), { timeout: 8000 });
    const v = await p.evaluate(() => {
      const b = document.querySelectorAll('.code-box');
      return { code: b[0].textContent.trim(), password: b[1].textContent.trim() };
    });
    return { page: p, ...v, name };
  }

  const h2 = await openHost('墙控A');
  const h3 = await openHost('墙控B');
  check('第二、三台设备注册成功', /^\d{9}$/.test(h2.code) && /^\d{9}$/.test(h3.code) && h2.code !== h3.code);

  const wallPage = await browser.newPage();
  wallPage.on('console', (m) => console.log('  [wall]', m.text()));
  wallPage.on('pageerror', (e) => console.log('  [wall error]', e.message));
  await wallPage.goto(`${BASE}/wall`, { waitUntil: 'networkidle2' });
  await wallPage.evaluate(
    ({ a, b }) => {
      const ta = document.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, `${a}\n${b}`);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    },
    { a: `${h2.code} ${h2.password}`, b: `${h3.code} ${h3.password}` }
  );
  await wallPage.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('开始墙控'));
    btn?.click();
  });

  await wallPage.waitForFunction(() => document.querySelectorAll('.tile').length === 2, { timeout: 20000 }).catch(async () => {
    const debug = await wallPage.evaluate(() => ({
      tiles: document.querySelectorAll('.tile').length,
      textarea: document.querySelector('textarea')?.value,
      alert: document.querySelector('.alert-error')?.textContent,
      body: document.body.innerText.slice(0, 400),
    }));
    console.log('  [wall debug]', JSON.stringify(debug));
  });
  check('屏幕墙生成两路画面', (await wallPage.evaluate(() => document.querySelectorAll('.tile').length)) === 2);

  await wallPage.waitForFunction(
    () => document.querySelectorAll('.tile .dot.connected').length === 2,
    { timeout: 25000 }
  );
  check('两路连接均已建立', true);

  // 真实使用中屏幕墙页面在前台；切到前台再等解码，避免后台标签页解码被节流
  await wallPage.bringToFront();
  await wallPage
    .waitForFunction(
      () => [...document.querySelectorAll('.tile-video')].every((v) => v.videoWidth > 0),
      { timeout: 20000 }
    )
    .catch(() => undefined);

  const wallVideos = await wallPage.evaluate(() =>
    [...document.querySelectorAll('.tile-video')].map((v) => ({
      id: v.id,
      w: v.videoWidth,
      h: v.videoHeight,
      rs: v.readyState,
      tracks: (v.srcObject && v.srcObject.getTracks().map((t) => `${t.kind}:${t.readyState}`)) || [],
    }))
  );
  console.log('  [wall videos]', JSON.stringify(wallVideos));
  check('两路画面均有真实视频帧', wallVideos.every((v) => v.w > 0 && v.h > 0), wallVideos);

  // 15. 后台 UI：登录并渲染设备表
  const adminPage = await browser.newPage();
  adminPage.on('pageerror', (e) => console.log('  [admin error]', e.message));
  await adminPage.goto(`${BASE}/admin`, { waitUntil: 'networkidle2' });
  await adminPage.evaluate(() => {
    const inputs = [...document.querySelectorAll('input')];
    const setVal = (el, v) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setVal(inputs[0], 'admin');
    setVal(inputs[1], 'test123');
  });
  await adminPage.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('登录'));
    btn?.click();
  });
  await adminPage.waitForFunction(() => document.querySelectorAll('.stat-value').length === 4, { timeout: 10000 });
  check('后台登录后渲染概览卡片', true);
  await adminPage.waitForFunction(() => document.querySelectorAll('tbody tr').length >= 3, { timeout: 10000 });
  const deviceRows = await adminPage.evaluate(() => document.querySelectorAll('tbody tr').length);
  check('后台设备表列出在线设备', deviceRows >= 3, deviceRows);

  await browser.close();
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 500));
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${DB_FILE}${suffix}`, { force: true });

  console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error('E2E 执行异常', err);
  process.exit(1);
});