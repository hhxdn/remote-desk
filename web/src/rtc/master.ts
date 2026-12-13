// 主控端 WebRTC 会话：发 offer、收视频、下发键鼠、传文件、采统计
import { getSocket } from '../socket';
import type { InputEvent } from '../types';
import { rtcConfig } from './config';

export interface MasterOptions {
  roomId: string;
  iceServers: RTCIceServer[];
  // 强制走中继（排障/中继链路验证），不传则按 URL 与 localStorage 判断
  forceRelay?: boolean;
  video: HTMLVideoElement;
  onState?: (state: RTCPeerConnectionState) => void;
  onStats?: (s: StatsSnapshot) => void;
  // 网络劣化时给出的降档建议（kbps），界面据此自动切档
  onSuggest?: (kbps: number, reason: string) => void;
  // ICE 重启的进展，界面用来提示"正在重连"
  onRecovering?: (attempt: number) => void;
  onTransfer?: (p: { name: string; percent: number; dir: 'up' | 'down' }) => void;
  // 被控端回传的剪贴板文本
  onClipboard?: (text: string) => void;
  // 是否收到音频轨（决定界面是否显示音量控制）
  onAudio?: (hasAudio: boolean) => void;
}

// 每片 16KB：SCTP 单条消息的安全尺寸，兼顾吞吐与内存
const CHUNK_SIZE = 16 * 1024;

// 统计快照：除基础指标外补上候选类型与丢包，用于判断"是否走中继/网络是否烂"
export interface StatsSnapshot {
  rtt: number;
  bitrate: number;
  width: number;
  height: number;
  fps: number;
  // 实际生效的候选对类型：host / srflx / prflx / relay
  candidateType: string;
  // 视频入方向丢包率（百分比，保留一位小数）
  packetLoss: number;
  // 协商下来的视频编码，如 VP8 / VP9 / H264
  codec: string;
}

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
  private lastLost = 0;
  private lastRecv = 0;
  private closed = false;
  // 断线重连：最多重启 3 次 ICE，避免网络真断了还在无脑重试
  private restartCount = 0;
  private disconnectTimer?: number;
  // 连续低帧计数，用来判断"该降档了"
  private lowFpsTicks = 0;
  private lastSuggestAt = 0;

  constructor(private opts: MasterOptions) {
    this.pc = new RTCPeerConnection(rtcConfig(opts.iceServers, opts.forceRelay));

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
    // disconnected 不立刻判死：先等 3 秒，网络抖动自己会恢复，真断了再重启 ICE
    this.pc.onconnectionstatechange = () => {
      const st = this.pc.connectionState;
      opts.onState?.(st);
      if (st === 'connected') {
        this.restartCount = 0;
        this.lowFpsTicks = 0;
        if (this.disconnectTimer) {
          window.clearTimeout(this.disconnectTimer);
          this.disconnectTimer = undefined;
        }
      } else if (st === 'disconnected') {
        if (this.disconnectTimer) window.clearTimeout(this.disconnectTimer);
        this.disconnectTimer = window.setTimeout(() => this.restartIce('网络中断'), 3000);
      } else if (st === 'failed') {
        this.restartIce('连接失败');
      }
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
  // hint 决定带宽不够时牺牲谁：detail 降帧保清晰（看代码文字），motion 降分辨率保流畅
  async applyBandwidth(maxBitrate: number, maxFramerate: number, hint: 'detail' | 'motion' = 'detail') {
    const sender = this.pc.getSenders().find((s) => s.track?.kind === 'video');
    if (!sender) return;
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = maxBitrate;
    params.encodings[0].maxFramerate = maxFramerate;
    // 不缩放：保持采集时的原始分辨率
    params.encodings[0].scaleResolutionDownBy = 1;
    // 远控场景默认保清晰度：带宽不足时降帧而不是降分辨率，否则文字会糊成一片
    params.degradationPreference = hint === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
    try {
      await sender.setParameters(params);
    } catch (err) {
      console.warn('码率设置失败', err);
    }
  }

  // 断线自愈：对端还在，只是路径废了，用 ICE 重启重新打洞（不重建连接、不重开会话）
  async restartIce(reason: string) {
    if (this.closed) return;
    if (this.restartCount >= 3) {
      console.warn('ICE 重启已达上限，停止重试', reason);
      return;
    }
    this.restartCount += 1;
    this.opts.onRecovering?.(this.restartCount);
    try {
      // 复用同一条通道：重新发一个带 iceRestart 的 offer，被控端按普通 offer 处理并回 answer
      const offer = await this.pc.createOffer({ iceRestart: true });
      await this.pc.setLocalDescription(offer);
      this.remoteReady = false;
      this.pending = [];
      getSocket().emit('rtc:signal', {
        roomId: this.opts.roomId,
        type: 'offer',
        data: { sdp: offer.sdp, type: offer.type },
      });
      console.info(`ICE 重启第 ${this.restartCount} 次，原因：${reason}`);
    } catch (err) {
      console.warn('ICE 重启失败', err);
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

      // 先按 id 建索引：候选对要反查两端候选，单遍遍历顺序不保证先有 pair 后有 candidate
      const byId = new Map<string, any>();
      report.forEach((s: any) => byId.set(s.id, s));

      let rtt = 0;
      let bitrate = 0;
      let width = 0;
      let height = 0;
      let fps = 0;
      let packetLoss = 0;
      let candidateType = '';
      let codec = '';

      report.forEach((s: any) => {
        if (s.type === 'candidate-pair' && s.state === 'succeeded') {
          rtt = Math.round((s.currentRoundTripTime || 0) * 1000);
          // 用远端候选类型判定是否走中继：relay 才是经 TURN 转发
          const remote = byId.get(s.remoteCandidateId);
          const local = byId.get(s.localCandidateId);
          if (remote?.candidateType) candidateType = remote.candidateType;
          else if (local?.candidateType) candidateType = local.candidateType;
        }
        if (s.type === 'inbound-rtp' && s.kind === 'video') {
          width = s.frameWidth || 0;
          height = s.frameHeight || 0;
          fps = Math.round(s.framesPerSecond || 0);
          const now = s.timestamp;
          if (this.lastTs) {
            const deltaBits = (s.bytesReceived - this.lastBytes) * 8;
            const deltaSec = (now - this.lastTs) / 1000;
            if (deltaSec > 0) bitrate = Math.round(deltaBits / deltaSec / 1000); // kbps
            // 丢包率按增量算，避免累计值把历史抖动一直算在里面
            const recvDelta = (s.packetsReceived || 0) - this.lastRecv;
            const lostDelta = (s.packetsLost || 0) - this.lastLost;
            const total = recvDelta + Math.max(0, lostDelta);
            if (total > 0) packetLoss = Math.round((Math.max(0, lostDelta) / total) * 1000) / 10;
          }
          this.lastBytes = s.bytesReceived;
          this.lastRecv = s.packetsReceived || 0;
          this.lastLost = s.packetsLost || 0;
          this.lastTs = now;
          // 编码信息挂在 codecId 上，二次查表拿 mimeType
          const c = s.codecId ? byId.get(s.codecId) : null;
          if (c?.mimeType) codec = String(c.mimeType).replace('video/', '');
        }
      });

      const snapshot: StatsSnapshot = { rtt, bitrate, width, height, fps, candidateType, packetLoss, codec };
      this.opts.onStats?.(snapshot);
      this.maybeSuggestDowngrade(snapshot);
    }, 1000);
  }

  // 自动降档：画面掉到 10fps 以下连续 3 秒，说明带宽撑不住当前档位，
  // 建议降到下一档；只在非最低档时提示，且 20 秒内不重复提示，避免来回跳
  private maybeSuggestDowngrade(s: StatsSnapshot) {
    if (!this.opts.onSuggest) return;
    if (s.fps > 0 && s.fps < 10) this.lowFpsTicks += 1;
    else this.lowFpsTicks = 0;

    if (this.lowFpsTicks < 3) return;
    const now = Date.now();
    if (now - this.lastSuggestAt < 20_000) return;

    // 以当前实际码率为基准，砍到 60% 作为建议值
    const target = Math.max(1_500_000, Math.floor((s.bitrate * 1000 || 4_000_000) * 0.6));
    this.lastSuggestAt = now;
    this.lowFpsTicks = 0;
    this.opts.onSuggest(target, `帧率降到 ${s.fps}fps，建议降档`);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.disconnectTimer) window.clearTimeout(this.disconnectTimer);
    if (this.statsTimer) window.clearInterval(this.statsTimer);
    try {
      this.pc.close();
    } catch {
      /* 忽略重复关闭 */
    }
  }
}