// 输入采集：把浏览器里的鼠标键盘事件转成归一化坐标 + 语义事件
// 归一化是关键：被控端与主控端分辨率、DPI、多屏布局都不同，只能传比例
import type { InputEvent } from '../types';

export class InputCapture {
  private attached = false;
  private rafId = 0;
  private lastMove: { x: number; y: number } | null = null;

  constructor(
    private video: HTMLVideoElement,
    private send: (evt: InputEvent) => void
  ) {}

  attach() {
    if (this.attached) return;
    this.attached = true;
    this.video.addEventListener('mousemove', this.onMove);
    this.video.addEventListener('mousedown', this.onDown);
    this.video.addEventListener('mouseup', this.onUp);
    this.video.addEventListener('contextmenu', this.onContext);
    this.video.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
  }

  detach() {
    if (!this.attached) return;
    this.attached = false;
    this.video.removeEventListener('mousemove', this.onMove);
    this.video.removeEventListener('mousedown', this.onDown);
    this.video.removeEventListener('mouseup', this.onUp);
    this.video.removeEventListener('contextmenu', this.onContext);
    this.video.removeEventListener('wheel', this.onWheel);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    if (this.rafId) cancelAnimationFrame(this.rafId);
  }

  // 计算视频实际显示区域（object-fit: contain 会留黑边，必须排除）
  private toNormalized(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.video.getBoundingClientRect();
    const vw = this.video.videoWidth || 16;
    const vh = this.video.videoHeight || 9;
    const scale = Math.min(rect.width / vw, rect.height / vh);
    const contentW = vw * scale;
    const contentH = vh * scale;
    // 居中留白的偏移
    const offsetX = (rect.width - contentW) / 2;
    const offsetY = (rect.height - contentH) / 2;
    const x = (clientX - rect.left - offsetX) / contentW;
    const y = (clientY - rect.top - offsetY) / contentH;
    // 夹紧到 0~1，防止拖出画面产生越界坐标
    return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
  }

  // 移动事件用 rAF 合并，避免高频触发把 DataChannel 打爆
  private onMove = (e: MouseEvent) => {
    const p = this.toNormalized(e.clientX, e.clientY);
    this.lastMove = p;
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      if (this.lastMove) this.send({ t: 'm', x: this.lastMove.x, y: this.lastMove.y });
    });
  };

  private onDown = (e: MouseEvent) => {
    const p = this.toNormalized(e.clientX, e.clientY);
    const b = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
    this.send({ t: 'md', x: p.x, y: p.y, b });
    e.preventDefault();
  };

  private onUp = (e: MouseEvent) => {
    const p = this.toNormalized(e.clientX, e.clientY);
    const b = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
    this.send({ t: 'mu', x: p.x, y: p.y, b });
  };

  // 屏蔽右键菜单，右键要透传给被控端
  private onContext = (e: MouseEvent) => e.preventDefault();

  private onWheel = (e: WheelEvent) => {
    const p = this.toNormalized(e.clientX, e.clientY);
    // 归一化滚轮量：不同设备 delta 差异很大
    this.send({ t: 'w', x: p.x, y: p.y, dx: e.deltaX, dy: e.deltaY });
    e.preventDefault();
  };

  // 用 event.code（物理键位）而不是 event.key，避免输入法与键盘布局差异
  private onKeyDown = (e: KeyboardEvent) => {
    // 允许 F5/F12 等浏览器快捷键仍然可用
    if (e.key === 'F5' || e.key === 'F12') return;
    this.send({
      t: 'kd',
      code: e.code,
      key: e.key,
      ctrl: e.ctrlKey,
      alt: e.altKey,
      shift: e.shiftKey,
      meta: e.metaKey,
    });
    // 阻止浏览器默认行为（如空格滚动页面、Tab 切焦点）
    if (['Tab', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
    }
  };

  private onKeyUp = (e: KeyboardEvent) => {
    this.send({
      t: 'ku',
      code: e.code,
      key: e.key,
      ctrl: e.ctrlKey,
      alt: e.altKey,
      shift: e.shiftKey,
      meta: e.metaKey,
    });
  };
}