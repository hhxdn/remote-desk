// Electron 环境冒烟测试：确认 ABI、原生模块与主进程能力可用
// 运行：npx electron test/smoke.js
const { app, screen, desktopCapturer, clipboard } = require('electron');

app.whenReady().then(async () => {
  console.log('[smoke] electron', process.versions.electron, 'node', process.versions.node, 'abi', process.versions.modules);

  // 1. 原生键鼠模块
  try {
    const nut = require('@nut-tree-fork/nut-js');
    console.log('[smoke] nut-js 在 Electron 中可用，Key.A =', nut.Key.A);
    // 文本输入依赖粘贴快捷键，这里只验证枚举存在
    console.log('[smoke] 粘贴快捷键枚举 Key.V =', nut.Key.V);
  } catch (e) {
    console.log('[smoke] nut-js 不可用：', e.message.split('\n')[0]);
  }

  // 2. 屏幕信息与多屏枚举
  const d = screen.getPrimaryDisplay();
  console.log('[smoke] 主屏尺寸', d.size.width + 'x' + d.size.height, '倍率', d.scaleFactor);
  const all = screen.getAllDisplays();
  console.log('[smoke] 显示器数量', all.length, all.map((x) => `${x.id}:${x.bounds.width}x${x.bounds.height}`).join(' | '));

  // 3. 屏幕源枚举
  try {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    console.log('[smoke] 可采集屏幕源数量', sources.length, sources.map((s) => `${s.display_id}:${s.name}`).join(' | '));
  } catch (e) {
    console.log('[smoke] 枚举屏幕源失败：', e.message);
  }

  // 4. 剪贴板读写（文本输入方案依赖它）
  try {
    const prev = clipboard.readText();
    clipboard.writeText('remote-desk-smoke');
    const ok = clipboard.readText() === 'remote-desk-smoke';
    clipboard.writeText(prev);
    console.log('[smoke] 剪贴板读写', ok ? '正常' : '异常');
  } catch (e) {
    console.log('[smoke] 剪贴板不可用：', e.message);
  }

  app.quit();
});