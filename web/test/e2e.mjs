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
// RD_RELAY=1 时全链路强制走 TURN 中继（要求先起 coturn 并传 TURN_URLS/TURN_SECRET）
const RELAY = process.env.RD_RELAY === '1';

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

// 给页面种下强制中继开关：走 localStorage，页面脚本初始化时就能读到
async function forceRelay(page) {
  await page.evaluateOnNewDocument(() => {
    try {
      localStorage.setItem('rd:force_relay', '1');
    } catch {
      /* 忽略 */
    }
  });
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
  window.__files = [];
  window.__texts = [];
  window.__clip = { read: 'clip-from-host', writes: [] };
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      readText: async () => window.__clip.read,
      writeText: async (t) => { window.__clip.writes.push(t); },
    },
  });
  window.remoteDeskApi = {
    platform: 'e2e',
    input: (evt) => window.__inputs.push(evt),
    typeText: (t) => window.__texts.push(t),
    saveFile: async (name, buf) => { window.__files.push({ name, size: buf.byteLength }); return 'ok'; },
    setPrivacyScreen: () => {},
    quit: () => {},
  };
`;

// 主控页注入：只替换剪贴板，避免无头环境权限弹窗
const CLIP_HOOK = `
  window.__clip = { read: 'clip-from-master', writes: [] };
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      readText: async () => window.__clip.read,
      writeText: async (t) => { window.__clip.writes.push(t); },
    },
  });
`;

// 用 canvas 流替换 getDisplayMedia（Chrome headless 无法真正采集桌面）
const CAPTURE_STUB = `
  // 用 Chrome 的假摄像头代替桌面采集：它不受标签页可见性影响，能稳定产帧
  navigator.mediaDevices.getDisplayMedia = async () => {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      // 同时采一条音轨，用于验证音频传输链路
      audio: true,
    });
    window.__canvasStream = stream;
    return stream;
  };
`;

async function main() {
  // 1. 启动服务（会自动托管 web/dist）
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_FILE,
      ADMIN_PASSWORD: 'test123',
      JWT_SECRET: 'e2e',
      // 端到端要验证一机多控，服务端需开启
      ALLOW_MULTI_CONTROL: '1',
    },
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
  // 中继模式下两端都只保留 relay 候选，否则会悄悄退回直连，测不出 TURN
  if (RELAY) await forceRelay(hostPage);
  await hostPage.evaluateOnNewDocument(INPUT_HOOK);
  await hostPage.evaluateOnNewDocument(CAPTURE_STUB);
  hostPage.on('console', (m) => process.env.VERBOSE && console.log('  [host]', m.text()));
  hostPage.on('pageerror', (e) => console.log('  [host error]', e.message));
  hostPage.on('dialog', async (d) => {
    console.log('  [host dialog]', d.message());
    await d.accept();
  });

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
  if (RELAY) await forceRelay(masterPage);
  await masterPage.evaluateOnNewDocument(CLIP_HOOK);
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

  // 7.1 链路标记：E2E 里两端都在 127.0.0.1，必然是直连（host 候选）
  // 统计 1 秒采一次，先等它离开"探测中"再断言，否则读到的是首帧空值
  await masterPage.waitForFunction(
    () => (document.querySelector('.stats .route')?.textContent || '').trim() !== '探测中',
    { timeout: 10000 }
  );
  const routeInfo = await masterPage.evaluate(() => {
    const el = document.querySelector('.stats .route');
    return { text: el?.textContent?.trim() || '', cls: el?.className || '' };
  });
  check('统计栏给出链路类型', ['直连', '中继'].includes(routeInfo.text), routeInfo);
  if (RELAY) {
    check('强制中继下判定为中继', routeInfo.text === '中继' && routeInfo.cls.includes('relay'), routeInfo);
    const tagText = await masterPage.evaluate(() => document.body.innerText);
    check('界面标记"强制中继"', tagText.includes('强制中继'));
  } else {
    check('本机互连判定为直连', routeInfo.text === '直连' && routeInfo.cls.includes('direct'), routeInfo);
  }

  // 7.2 诊断面板：打开后应出现候选类型与编码
  await masterPage.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '诊断');
    btn?.click();
  });
  await masterPage.waitForFunction(() => !!document.querySelector('.diag'), { timeout: 5000 });
  const diag = await masterPage.evaluate(() => {
    const rows = [...document.querySelectorAll('.diag .diag-row')].map((r) => r.textContent.replace(/\s+/g, ' ').trim());
    return rows;
  });
  check('诊断面板列出 9 项指标', diag.length === 9, diag.length);
  check('诊断面板带候选类型', diag.some((r) => r.includes('候选类型')), diag);
  check('诊断面板带丢包率', diag.some((r) => r.includes('丢包率')), diag);
  const candidateRow = diag.find((r) => r.includes('候选类型')) || '';
  check('候选类型已取到具体值（非探测中）', !candidateRow.includes('探测中'), candidateRow);
  // 关掉面板，避免遮挡后续鼠标注入
  await masterPage.evaluate(() => {
    const btn = [...document.querySelectorAll('.diag button')].find((b) => b.textContent.includes('关闭'));
    btn?.click();
  });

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

  // 10.1 双向剪贴板：主控 → 被控
  await masterPage.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('剪贴板'));
    btn?.click();
  });
  await new Promise((r) => setTimeout(r, 600));
  const hostWrites = await hostPage.evaluate(() => window.__clip.writes);
  check('被控端收到主控剪贴板内容', hostWrites.includes('clip-from-master'), hostWrites);

  // 10.2 双向剪贴板：被控 → 主控
  await hostPage.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('发送剪贴板'));
    btn?.click();
  });
  await new Promise((r) => setTimeout(r, 800));
  const masterWrites = await masterPage.evaluate(() => window.__clip.writes);
  check('主控端收到被控端剪贴板', masterWrites.includes('clip-from-host'), masterWrites);

  // 10.3 整段文本输入（中文走剪贴板+粘贴）
  await masterPage.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('打字'));
    btn?.click();
  });
  await masterPage.waitForFunction(() => !!document.querySelector('.text-panel textarea'), { timeout: 5000 });
  await masterPage.evaluate(() => {
    const ta = document.querySelector('.text-panel textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '中文输入测试');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await masterPage.evaluate(() => {
    const btn = [...document.querySelectorAll('.text-panel button')].find((b) => b.textContent.includes('发送'));
    btn?.click();
  });
  await new Promise((r) => setTimeout(r, 600));
  const typed = await hostPage.evaluate(() => window.__texts);
  check('被控端收到整段文本', typed.includes('中文输入测试'), typed);

  // 10.4 文件传输
  const tmpFile = path.join('/tmp', `rd-e2e-upload-${Date.now()}.txt`);
  fs.writeFileSync(tmpFile, 'remote-desk e2e file content');
  const fileInput = await masterPage.$('input[type=file]');
  await fileInput.uploadFile(tmpFile);
  let received = [];
  for (let i = 0; i < 30; i += 1) {
    received = await hostPage.evaluate(() => window.__files);
    if (received.length) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  check('文件已传送到被控端', received.length === 1 && received[0].size > 0, received);
  fs.rmSync(tmpFile, { force: true });

  // 10.5 音频链路：被控端带了音轨，主控端应出现「声音」按钮
  let soundBtn = null;
  for (let i = 0; i < 20; i += 1) {
    soundBtn = await masterPage.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '声音');
      return b ? b.textContent.trim() : null;
    });
    if (soundBtn) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  check('主控端识别到远端音频并显示声音开关', soundBtn === '声音', soundBtn);

  // 10.6 编码策略切换
  await masterPage.select('select[title="编码策略"]', 'motion');
  await new Promise((r) => setTimeout(r, 400));
  const hintLabel = await hostPage.evaluate(() => document.body.innerText.includes('流畅优先'));
  check('被控端收到编码策略切换', hintLabel, hintLabel);

  // 10.6b 录制开关：点击后进入录制态，再点结束
  await masterPage.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '录制');
    btn?.click();
  });
  let recText = null;
  for (let i = 0; i < 15; i += 1) {
    recText = await masterPage.evaluate(
      () => [...document.querySelectorAll('button')].map((b) => b.textContent.trim()).find((t) => t.includes('录制')) || null
    );
    if (recText === '停止录制') break;
    await new Promise((r) => setTimeout(r, 200));
  }
  check('录制已启动', recText === '停止录制', recText);
  await masterPage.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '停止录制');
    btn?.click();
  });
  await new Promise((r) => setTimeout(r, 600));
  const recStopped = await masterPage.evaluate(
    () => [...document.querySelectorAll('button')].map((b) => b.textContent.trim()).includes('录制')
  );
  check('录制可正常结束', recStopped === true);

  // 10.7 一机多控：第二主控同时接入同一台设备
  async function connectSecondMaster() {
    const p = await browser.newPage();
    if (RELAY) await forceRelay(p);
    await p.evaluateOnNewDocument(CLIP_HOOK);
    p.on('pageerror', (e) => console.log('  [master2 error]', e.message));
    await p.goto(BASE, { waitUntil: 'networkidle2' });
    await p.evaluate(
      ({ code, password }) => {
        const inputs = [...document.querySelectorAll('input')];
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(inputs[0], code);
        inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
        setter.call(inputs[1], password);
        inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
      },
      { code, password }
    );
    await p.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('开始远控'));
      btn?.click();
    });
    await p.waitForFunction(() => location.pathname === '/control', { timeout: 15000 });
    await p.waitForFunction(() => document.querySelector('.dot.connected') !== null, { timeout: 20000 });
    return p;
  }

  const master2Page = await connectSecondMaster();
  check('第二主控同时接入成功', true);

  // 第一路必须仍然连着，不被踢
  const firstStillConnected = await masterPage.evaluate(() => !!document.querySelector('.dot.connected'));
  check('第一主控未被第二路挤掉', firstStillConnected);

  // 被控端应显示两路主控在控
  const hostBadge = await hostPage.evaluate(() => document.body.innerText);
  check('被控端显示两路主控', /2 个主控端/.test(hostBadge), hostBadge.slice(0, 120));

  // 第二路断开后第一路仍在
  await master2Page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('断开'));
    btn?.click();
  });
  await new Promise((r) => setTimeout(r, 1200));
  const firstAfterSecondLeft = await masterPage.evaluate(() => !!document.querySelector('.dot.connected'));
  check('第二路断开后第一路仍在线', firstAfterSecondLeft);
  await master2Page.close();

  // 11. 服务端会话审计
  const login = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'test123' }),
  }).then((r) => r.json());
  const sessions = await fetch(`${BASE}/api/admin/sessions`, {
    headers: { authorization: `Bearer ${login.token}` },
  }).then((r) => r.json());
  // 只统计本台设备这次的记录：MySQL 模式下库是复用的，历史会话会把总数顶大
  const mySessions = sessions.data.filter((x) => x.device_code === code);
  check('服务端记录了两路并发会话', mySessions.length === 2, mySessions.length);
  check('已断开的第二路有结束时间', mySessions.some((x) => x.ended_at > 0), mySessions.map((x) => x.ended_at));
  check('会话设备码正确', mySessions[0]?.device_code === code, mySessions[0]?.device_code);
  check('会话记录主控 IP', !!mySessions[0]?.master_ip, mySessions[0]?.master_ip);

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
  const mySessions2 = sessions2.data.filter((x) => x.device_code === code);
  check('会话已写入结束时间', mySessions2.every((x) => x.ended_at > 0), mySessions2.map((x) => x.ended_at));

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
    if (RELAY) await forceRelay(p);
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
  await adminPage.waitForFunction(() => document.querySelectorAll('.stat-value').length === 6, { timeout: 10000 });
  check('后台登录后渲染概览卡片', true);
  // 概览新增 P2P 直连率与中继占比，两者互补应为 100%
  // 卡片先渲染骨架再填数，等数值到位再断言，否则读到初始的 0/0
  await adminPage.waitForFunction(
    () => {
      const vals = [...document.querySelectorAll('.stat-value')].slice(4, 6);
      if (vals.length !== 2) return false;
      const sum = vals.reduce((a, el) => a + parseFloat(el.textContent || '0'), 0);
      return Math.abs(sum - 100) < 0.2;
    },
    { timeout: 15000 }
  );
  const ratios = await adminPage.evaluate(() =>
    [...document.querySelectorAll('.stat-value')].slice(4, 6).map((el) => parseFloat(el.textContent))
  );
  check('概览展示直连率与中继占比', ratios.length === 2 && Math.abs(ratios[0] + ratios[1] - 100) < 0.2, ratios);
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