// 主控端 WebRTC 会话：发 offer、收视频、下发键鼠、传文件、采统计
import { getSocket } from '../socket';
import type { InputEvent } from '../types';

export interface MasterOptions {
  roomId: string;
  iceServers: RTCIceServer[];
  video: HTMLVideoElement;
  onState?: (state: RTCPeerConnectionState) => void;
  onStats?: (s: { rtt: number; bitrate: number; width: number; height: number; fps: number }) => void;
  onTransfer?: (p: { name: string; percent: number; dir: 'up' | 'down' }) => void;
  // 被控端回传的剪贴板文本
  onClipboard?: (text: string) => void;
  // 是否收到音频轨（决定界面是否显示音量控制）
  onAudio?: (hasAudio: boolean) => void;
}

// 每片 16KB：SCTP 单条消息的安全尺寸，兼顾吞吐与内存
const CHUNK_SIZE = 16 * 1024;

export class MasterSession {
  // 暴露给调试与统计使用（只读语义）
  readonly pc: RTCPeerConnection;
  private inputDc?: RTCDataChannel;
  private fileDc?: RTCDataChannel;
  private pending: RTCIceCandidateInit[] = [];
  private remoteReady = false;
  private statsTimer?: number;
  private lastBytes = 0;
  private lastTs = 0;
  private closed = false;

  constructor(private opts: MasterOptions) {
    this.pc = new RTCPeerConnection({ iceServers: opts.iceServers });

    // 收到远端轨道 → 挂到 video；音频轨单独告知界面
    this.pc.ontrack = (e) => {
      const [stream] = e.streams;
      if (stream) opts.video.srcObject = stream;
      if (e.track.kind === 'audio') opts.onAudio?.(true);
    };

    // 本端候选发给对端
    this.pc.onicecandidate = (e) => {
      if (!e.candidate) return;
      getSocket().emit('rtc:signal', {
        roomId: opts.roomId,
        type: 'candidate',
        data: e.candidate.toJSON(),
      });
    };

    // 连接状态回传，界面据此提示"连接中/已连接/已断开"
    this.pc.onconnectionstatechange = () => {
      opts.onState?.(this.pc.connectionState);
    };

    // 输入通道：不可靠传输，允许丢包（鼠标移动丢几帧无感）
    this.inputDc = this.pc.createDataChannel('input', { ordered: false, maxRetransmits: 0 });
    // 被控端会通过同一条通道回传剪贴板
    this.inputDc.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.t === 'clip' && msg.up) this.opts.onClipboard?.(msg.text || '');
      } catch {
        /* 忽略异常帧 */
      }
    };
    // 文件通道：可靠有序，保证完整性
    this.fileDc = this.pc.createDataChannel('file', { ordered: true });
  }

  // 发起连接：生成 offer 并发送
  async start() {
    const offer = await this.pc.createOffer({ offerToReceiveVideo: true, offerToReceiveAudio: true });
    await this.pc.setLocalDescription(offer);
    getSocket().emit('rtc:signal', {
      roomId: this.opts.roomId,
      type: 'offer',
      data: { sdp: offer.sdp, type: offer.type },
    });
  }

  // 处理来自服务端转发的信令
  async handleSignal(payload: { type: string; data: any }) {
    if (this.closed) return;
    try {
      if (payload.type === 'answer') {
        await this.pc.setRemoteDescription(new RTCSessionDescription(payload.data));
        this.remoteReady = true;
        // 补发在 answer 之前到达的候选
        for (const c of this.pending.splice(0)) {
          await this.pc.addIceCandidate(c).catch(() => undefined);
        }
        // 连接建立后立即应用一次默认码率策略
        this.applyBandwidth(6_000_000, 30);
        this.startStats();
      } else if (payload.type === 'candidate' && payload.data) {
        if (this.remoteReady) {
          await this.pc.addIceCandidate(payload.data).catch(() => undefined);
        } else {
          this.pending.push(payload.data);
        }
      }
    } catch (err) {
      console.warn('处理信令失败', err);
    }
  }

  // 动态调整码率与帧率（画质档位切换）
  async applyBandwidth(maxBitrate: number, maxFramerate: number) {
    const sender = this.pc.getSenders().find((s) => s.track?.kind === 'video');
    if (!sender) return;
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = maxBitrate;
    params.encodings[0].maxFramerate = maxFramerate;
    // 不缩放：保持采集时的原始分辨率
    params.encodings[0].scaleResolutionDownBy = 1;
    // 保持清晰度优先：带宽不足时降帧而不是降分辨率（远控场景看清文字更重要）
    params.degradationPreference = 'maintain-resolution';
    try {
      await sender.setParameters(params);
    } catch (err) {
      console.warn('码率设置失败', err);
    }
  }

  // 发送输入事件（不可靠通道）
  sendInput(evt: InputEvent) {
    if (this.inputDc?.readyState === 'open') {
      this.inputDc.send(JSON.stringify(evt));
    }
  }

  // 同步剪贴板到被控端
  sendClipboard(text: string) {
    if (this.inputDc?.readyState === 'open') {
      this.inputDc.send(JSON.stringify({ t: 'clip', text }));
    }
  }

  // 在主控端"打字"：整段文本发过去，被控端用剪贴板+粘贴实现，支持中文
  sendText(text: string) {
    if (this.inputDc?.readyState === 'open') {
      this.inputDc.send(JSON.stringify({ t: 'text', text }));
    }
  }

  // 切换被控端编码策略
  sendHint(hint: 'detail' | 'motion') {
    this.sendRaw({ t: 'hint', v: hint });
  }

  // 发送任意控制指令（隐私屏开关等），与输入事件共用不可靠通道
  sendRaw(payload: Record<string, any>) {
    if (this.inputDc?.readyState === 'open') {
      this.inputDc.send(JSON.stringify(payload));
    }
  }

  // 发送文件：meta → 分片 → done，带背压控制
  async sendFile(file: File) {
    const dc = this.fileDc;
    if (!dc || dc.readyState !== 'open') throw new Error('文件通道未就绪');

    // 低水位阈值：缓冲区降到 256KB 以下时恢复发送
    dc.bufferedAmountLowThreshold = 256 * 1024;
    dc.send(JSON.stringify({ kind: 'meta', name: file.name, size: file.size, type: file.type }));

    let offset = 0;
    while (offset < file.size) {
      // 背压：缓冲区过大时等一下，避免撑爆内存
      if (dc.bufferedAmount > 1024 * 1024) {
        await new Promise<void>((resolve) => {
          const onLow = () => {
            dc.removeEventListener('bufferedamountlow', onLow);
            resolve();
          };
          dc.addEventListener('bufferedamountlow', onLow);
        });
      }
      const chunk = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
      dc.send(chunk);
      offset += chunk.byteLength;
      this.opts.onTransfer?.({
        name: file.name,
        percent: Math.round((offset / file.size) * 100),
        dir: 'up',
      });
    }
    dc.send(JSON.stringify({ kind: 'done' }));

    // 通知服务端记录本次传输，用于审计
    getSocket().emit('file:transferred', { roomId: this.opts.roomId, count: 1 });
  }

  // 每秒采样一次：延迟、码率、分辨率、帧率
  private startStats() {
    if (this.statsTimer) return;
    this.statsTimer = window.setInterval(async () => {
      const report = await this.pc.getStats();
      let rtt = 0;
      let bitrate = 0;
      let width = 0;
      let height = 0;
      let fps = 0;
      report.forEach((s: any) => {
        if (s.type === 'candidate-pair' && s.state === 'succeeded') rtt = Math.round((s.currentRoundTripTime || 0) * 1000);
        if (s.type === 'inbound-rtp' && s.kind === 'video') {
          width = s.frameWidth || 0;
          height = s.frameHeight || 0;
          fps = Math.round(s.framesPerSecond || 0);
          const now = s.timestamp;
          if (this.lastTs) {
            const deltaBits = (s.bytesReceived - this.lastBytes) * 8;
            const deltaSec = (now - this.lastTs) / 1000;
            if (deltaSec > 0) bitrate = Math.round(deltaBits / deltaSec / 1000); // kbps
          }
          this.lastBytes = s.bytesReceived;
          this.lastTs = now;
        }
      });
      this.opts.onStats?.({ rtt, bitrate, width, height, fps });
    }, 1000);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.statsTimer) window.clearInterval(this.statsTimer);
    try {
      this.pc.close();
    } catch {
      /* 忽略重复关闭 */
    }
  }
}