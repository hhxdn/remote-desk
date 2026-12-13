// 被控端 WebRTC 会话：采集屏幕、应答 offer、执行键鼠、接收文件
import { getSocket } from '../socket';
import type { InputEvent } from '../types';
import { rtcConfig } from './config';

export interface HostOptions {
  iceServers: RTCIceServer[];
  // 强制走中继（排障/中继链路验证），不传则按 URL 与 localStorage 判断
  forceRelay?: boolean;
  onState?: (state: RTCPeerConnectionState) => void;
  // 收到主控端传来的文件
  onFile?: (name: string, buffer: ArrayBuffer) => void;
  // 收到剪贴板文本
  onClipboard?: (text: string) => void;
  // 主控端请求切换编码策略（detail=文字优先 / motion=流畅优先）
  onHint?: (hint: 'detail' | 'motion') => void;
}

export class HostSession {
  private pc: RTCPeerConnection;
  private stream?: MediaStream;
  private pending: RTCIceCandidateInit[] = [];
  private remoteReady = false;
  private fileChunks: ArrayBuffer[] = [];
  private fileMeta: { name: string; size: number } | null = null;
  private inputDc?: RTCDataChannel;

  constructor(private opts: HostOptions) {
    this.pc = new RTCPeerConnection(rtcConfig(opts.iceServers, opts.forceRelay));

    this.pc.onicecandidate = (e) => {
      if (!e.candidate) return;
      getSocket().emit('rtc:signal', {
        // 房间号由最后一次收到的信令带入，见 handleSignal
        roomId: this.roomId,
        type: 'candidate',
        data: e.candidate.toJSON(),
      });
    };

    this.pc.onconnectionstatechange = () => {
      this.opts.onState?.(this.pc.connectionState);
    };

    // 主控端创建的两条通道会在这里出现
    this.pc.ondatachannel = (e) => {
      const dc = e.channel;
      if (dc.label === 'input') {
        this.inputDc = dc;
        this.bindInputChannel(dc);
      }
      if (dc.label === 'file') this.bindFileChannel(dc);
    };
  }

  private roomId = '';

  // 开始共享：把屏幕轨道加入连接（此时还等主控端发 offer）
  async start(stream: MediaStream) {
    this.stream = stream;
    for (const track of stream.getTracks()) {
      // 屏幕内容标记为 detail：编码器优先保清晰度（文字可读），而不是保帧率
      if (track.kind === 'video') track.contentHint = 'detail';
      this.pc.addTrack(track, stream);
    }
  }

  // 处理主控端/服务端转发的信令
  async handleSignal(payload: { roomId: string; type: string; data: any }) {
    try {
      if (payload.roomId) this.roomId = payload.roomId;

      if (payload.type === 'offer') {
        await this.pc.setRemoteDescription(new RTCSessionDescription(payload.data));
        this.remoteReady = true;
        for (const c of this.pending.splice(0)) {
          await this.pc.addIceCandidate(c).catch(() => undefined);
        }
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        getSocket().emit('rtc:signal', {
          roomId: this.roomId,
          type: 'answer',
          data: { sdp: answer.sdp, type: answer.type },
        });
      } else if (payload.type === 'candidate' && payload.data) {
        if (this.remoteReady) {
          await this.pc.addIceCandidate(payload.data).catch(() => undefined);
        } else {
          this.pending.push(payload.data);
        }
      }
    } catch (err) {
      console.warn('被控端处理信令失败', err);
    }
  }

  // 输入通道：解析后交给桌面端注入（浏览器内只能记录，无注入权限）
  private bindInputChannel(dc: RTCDataChannel) {
    dc.onmessage = (e) => {
      let evt: any;
      try {
        evt = JSON.parse(e.data);
      } catch {
        return;
      }
      // 剪贴板单独处理
      if (evt.t === 'clip') {
        this.opts.onClipboard?.(evt.text || '');
        // 浏览器内尝试写入剪贴板（需要用户已授权，失败静默）
        navigator.clipboard?.writeText(evt.text || '').catch(() => undefined);
        return;
      }
      // 主控端把一段文本"打字"进来：桌面端走剪贴板+粘贴，最快且支持中文
      if (evt.t === 'text') {
        window.remoteDeskApi?.typeText?.(evt.text || '');
        return;
      }
      // 编码策略切换：文字优先 / 流畅优先
      if (evt.t === 'hint') {
        this.applyHint(evt.v === 'motion' ? 'motion' : 'detail');
        return;
      }
      // 隐私屏开关：仅桌面端支持
      if (evt.t === 'privacy') {
        window.remoteDeskApi?.setPrivacyScreen(!!evt.on, evt.text);
        return;
      }
      // Electron 环境交给主进程做系统级注入
      if (window.remoteDeskApi) {
        window.remoteDeskApi.input(evt as InputEvent);
      }
    };
  }

  // 切换屏幕轨道的编码策略：detail 保清晰、motion 保帧率
  async applyHint(hint: 'detail' | 'motion') {
    for (const t of this.stream?.getVideoTracks() || []) {
      try {
        t.contentHint = hint;
      } catch {
        /* 部分浏览器只读，忽略 */
      }
      // 流畅优先时把采集帧率顶到 60；采集源本身不支持时静默失败，不影响现有画面
      try {
        await t.applyConstraints({
          frameRate: hint === 'motion' ? { ideal: 60, max: 60 } : { ideal: 30, max: 30 },
        });
      } catch {
        /* 采集源不支持该帧率，忽略 */
      }
    }
    this.opts.onHint?.(hint);
  }

  // 回传剪贴板到主控端（被控端 → 主控端）
  sendClipboard(text: string) {
    if (this.inputDc?.readyState === 'open') {
      this.inputDc.send(JSON.stringify({ t: 'clip', text, up: true }));
    }
  }

  // 文件通道：字符串帧是控制帧，二进制帧是数据分片
  private bindFileChannel(dc: RTCDataChannel) {
    dc.binaryType = 'arraybuffer';
    dc.onmessage = async (e) => {
      if (typeof e.data === 'string') {
        const frame = JSON.parse(e.data);
        if (frame.kind === 'meta') {
          this.fileMeta = { name: frame.name, size: frame.size };
          this.fileChunks = [];
        } else if (frame.kind === 'done' && this.fileMeta) {
          const blob = new Blob(this.fileChunks, { type: 'application/octet-stream' });
          const buffer = await blob.arrayBuffer();
          this.opts.onFile?.(this.fileMeta.name, buffer);
          // 浏览器被控端：直接触发下载；Electron 由外层接管保存
          if (!window.remoteDeskApi) {
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = this.fileMeta.name;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 5000);
          }
          this.fileChunks = [];
          this.fileMeta = null;
        }
        return;
      }
      // 二进制分片
      this.fileChunks.push(e.data as ArrayBuffer);
    };
  }

  close() {
    this.stream?.getTracks().forEach((t) => t.stop());
    try {
      this.pc.close();
    } catch {
      /* 忽略 */
    }
  }
}