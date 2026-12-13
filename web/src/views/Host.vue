<template>
  <div class="page">
    <h1 class="page-title">本机被控</h1>
    <p class="page-sub">
      开启后本机可被远程控制。设备码与密码请只告知信任的人，密码在每次连接结束后自动更换。
    </p>

    <div class="grid grid-2">
      <!-- 设备身份 -->
      <div class="card">
        <div class="row between mb-16">
          <strong>设备身份</strong>
          <span :class="['tag', connected ? 'tag-on' : 'tag-off']">
            {{ connected ? '信令已连接' : '未连接' }}
          </span>
        </div>

        <div class="field">
          <label class="label">设备码</label>
          <div class="code-box mono">{{ code || '······' }}</div>
        </div>

        <div class="field">
          <label class="label">连接密码（一次性）</label>
          <div class="row">
            <div class="code-box mono">{{ password || '······' }}</div>
            <button class="btn btn-sm" :disabled="!code" @click="rotate">刷新</button>
          </div>
        </div>

        <div class="alert alert-warn" v-if="inControl">
          正在被远程控制中… 如非本人操作，请立即点击「停止共享」。
        </div>

        <div class="row mt-16">
          <button v-if="!sharing" class="btn btn-primary" @click="startSharing">
            开始共享屏幕
          </button>
          <button v-else class="btn btn-danger" @click="stopSharing">停止共享</button>
          <button class="btn" :disabled="!isDesktop" @click="togglePrivacy">
            {{ privacyOn ? '关闭隐私屏' : '开启隐私屏' }}
          </button>
        </div>

        <p class="muted mt-16" style="font-size: 12px">
          {{ isDesktop ? '桌面客户端已启用系统级键鼠注入。' : '浏览器环境仅共享画面与接收控制指令，无法注入系统键鼠。' }}
        </p>
      </div>

      <!-- 共享预览 -->
      <div class="card">
        <div class="row between mb-16">
          <strong>共享预览</strong>
          <span :class="['tag', sharing ? 'tag-live' : 'tag-off']">{{ sharing ? '共享中' : '未共享' }}</span>
        </div>
        <div class="preview">
          <video ref="previewEl" muted autoplay playsinline></video>
          <div v-if="!sharing" class="preview-empty">尚未共享屏幕</div>
        </div>
        <p class="muted mt-16" style="font-size: 12px">
          共享时请在浏览器弹窗中选择「整个屏幕」，仅共享窗口会导致部分操作不可见。
        </p>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { emitAsync, getSocket } from '../socket';
import { loadDeviceIdentity, saveDeviceIdentity } from '../store';
import { HostSession } from '../rtc/host';
import type { RegisterResult, SignalPayload } from '../types';

const code = ref('');
const password = ref('');
const connected = ref(false);
const sharing = ref(false);
const inControl = ref(false);
const privacyOn = ref(false);
const previewEl = ref<HTMLVideoElement>();
const isDesktop = ref(!!window.remoteDeskApi);

let hostSession: HostSession | null = null;
let stream: MediaStream | null = null;
let iceServers: RTCIceServer[] = [];
let heartbeatTimer = 0;
// 会话未就绪时先缓存信令，避免 offer 早到丢失
const pendingSignals: SignalPayload[] = [];

// 注册设备：带缓存 token 则恢复同一台设备身份
async function register() {
  const cached = loadDeviceIdentity();
  const res = await emitAsync<RegisterResult>('agent:register', {
    token: cached?.token,
    name: `浏览器被控-${navigator.platform || 'web'}`,
    platform: window.remoteDeskApi?.platform || 'web',
  });
  if (!res.ok) throw new Error(res.error || '注册失败');
  code.value = res.code!;
  password.value = res.password!;
  iceServers = res.iceServers || [];
  saveDeviceIdentity({ token: res.token!, code: res.code! });
}

// 刷新一次性密码
async function rotate() {
  const res = await emitAsync<{ ok: boolean; password?: string }>('agent:rotate-password', {});
  if (res.ok && res.password) password.value = res.password;
}

// 开始共享：申请屏幕采集，创建被控会话
async function startSharing() {
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 60 } },
      audio: false,
    });
    if (previewEl.value) previewEl.value.srcObject = stream;

    // 用户点浏览器自带的「停止共享」时同步界面状态
    stream.getVideoTracks()[0]?.addEventListener('ended', () => stopSharing());

    // 先构造到局部变量：addTrack 完成前不对外暴露，避免 offer 早到导致 answer 里没有视频轨
    const pendingHost = new HostSession({
      iceServers,
      onState: (state) => {
        if (state === 'connected') inControl.value = true;
        if (state === 'disconnected' || state === 'failed' || state === 'closed') {
          inControl.value = false;
        }
      },
      onClipboard: (text) => {
        navigator.clipboard?.writeText(text).catch(() => undefined);
      },
      onFile: (name, buffer) => {
        // 桌面端交给主进程落盘到下载目录，浏览器端已自动下载
        if (window.remoteDeskApi) window.remoteDeskApi.saveFile(name, buffer);
      },
    });
    await pendingHost.start(stream);
    hostSession = pendingHost;
    sharing.value = true;

    // 补处理早到的信令
    for (const sig of pendingSignals.splice(0)) {
      await hostSession.handleSignal(sig);
    }
  } catch (err) {
    console.warn('共享屏幕失败', err);
    alert('未能共享屏幕：' + (err as Error).message);
  }
}

// 停止共享并释放资源
function stopSharing() {
  hostSession?.close();
  hostSession = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  sharing.value = false;
  inControl.value = false;
  if (previewEl.value) previewEl.value.srcObject = null;
}

function togglePrivacy() {
  privacyOn.value = !privacyOn.value;
  window.remoteDeskApi?.setPrivacyScreen(privacyOn.value, '本机正在被远程控制');
}

onMounted(async () => {
  const socket = getSocket();
  socket.on('connect', () => {
    connected.value = true;
    register()
      .then(() => {
        // 桌面端支持无人值守：连上就自动开始共享，无需人工点击
        if (window.remoteDeskApi && !sharing.value) startSharing();
      })
      .catch((e) => console.error(e));
  });
  socket.on('disconnect', () => {
    connected.value = false;
    // 断网时停掉采集，恢复后自动重开
    if (window.remoteDeskApi && sharing.value) stopSharing();
  });

  // 密码轮换通知
  socket.on('agent:password', (p: { password: string }) => {
    password.value = p.password;
  });

  // 主控端连入
  socket.on('room:start', () => {
    inControl.value = true;
  });

  // 主控端离开
  socket.on('peer:left', () => {
    inControl.value = false;
    hostSession?.close();
    hostSession = null;
  });

  // 信令：会话未就绪先缓存
  socket.on('rtc:signal', async (payload: SignalPayload) => {
    if (hostSession) await hostSession.handleSignal(payload);
    else pendingSignals.push(payload);
  });

  if (socket.connected) {
    connected.value = true;
    await register().catch((e) => console.error(e));
    if (window.remoteDeskApi && !sharing.value) startSharing();
  }

  // 心跳：让服务端知道我还在线
  heartbeatTimer = window.setInterval(() => {
    if (socket.connected && code.value) socket.emit('agent:heartbeat', {});
  }, 25 * 1000);
});

onBeforeUnmount(() => {
  clearInterval(heartbeatTimer);
  const socket = getSocket();
  socket.off('agent:password');
  socket.off('room:start');
  socket.off('peer:left');
  socket.off('rtc:signal');
  stopSharing();
});
</script>

<style scoped>
.code-box {
  flex: 1;
  background: var(--bg-soft);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px 16px;
  font-size: 24px;
  font-weight: 650;
  letter-spacing: 6px;
  text-align: center;
}

.preview {
  position: relative;
  aspect-ratio: 16 / 9;
  background: #000;
  border-radius: 10px;
  overflow: hidden;
}

.preview video {
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.preview-empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-dim);
  font-size: 13px;
}
</style>