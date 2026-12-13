<template>
  <div class="page">
    <h1 class="page-title">本机被控</h1>
    <p class="page-sub">
      开启后本机可被远程控制。设备码与密码请只告知信任的人，密码在所有连接结束后自动更换。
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

        <div class="alert alert-warn" v-if="controllers.length">
          正在被 {{ controllers.length }} 个主控端控制中… 如非本人操作，请立即点击「停止共享」。
        </div>

        <!-- 桌面端：屏幕选择 -->
        <div class="field" v-if="isDesktop && displays.length > 1">
          <label class="label">共享屏幕</label>
          <select class="select" v-model="displayId" @change="switchDisplay">
            <option v-for="d in displays" :key="d.id" :value="d.id">
              {{ d.name }}{{ d.primary ? '（主屏）' : '' }}
            </option>
          </select>
        </div>

        <label class="check mt-16" v-if="!sharing">
          <input type="checkbox" v-model="shareAudio" />
          <span>同时传输系统声音（被控端播放的声音）</span>
        </label>

        <div class="row mt-16">
          <button v-if="!sharing" class="btn btn-primary" @click="startSharing">
            开始共享屏幕
          </button>
          <button v-else class="btn btn-danger" @click="stopSharing">停止共享</button>
          <button class="btn" :disabled="!isDesktop" @click="togglePrivacy">
            {{ privacyOn ? '关闭隐私屏' : '开启隐私屏' }}
          </button>
          <button class="btn" :disabled="!sessionCount" @click="shareClipboard" title="把本机剪贴板发给主控端">
            发送剪贴板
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
          浏览器环境请选择「整个屏幕」，仅共享窗口会导致部分操作不可见；桌面客户端默认共享主屏且可免点击开启。
        </p>
        <p class="muted" style="font-size: 12px" v-if="hintText">当前编码策略：{{ hintText }}</p>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { emitAsync, getSocket } from '../socket';
import { loadDeviceIdentity, saveDeviceIdentity } from '../store';
import { HostSession } from '../rtc/host';
import type { RegisterResult, SignalPayload } from '../types';

const code = ref('');
const password = ref('');
const connected = ref(false);
const sharing = ref(false);
const privacyOn = ref(false);
const shareAudio = ref(false);
const previewEl = ref<HTMLVideoElement>();
const isDesktop = ref(!!window.remoteDeskApi);
const displays = ref<Array<{ id: string; name: string; primary: boolean }>>([]);
const displayId = ref('');
const hintText = ref('文字优先（清晰）');
// 当前接入的主控端列表（支持一机多控）
const controllers = ref<Array<{ roomId: string; ip?: string }>>([]);
// Map 本身不是响应式的，模板里不能直接读 size，用计数器驱动按钮状态
const sessionCount = ref(0);

// 每个主控端一条独立的 PeerConnection，互不干扰
const sessions = new Map<string, HostSession>();
let stream: MediaStream | null = null;
let iceServers: RTCIceServer[] = [];
let heartbeatTimer = 0;
// 会话未就绪时按房间缓存信令，避免 offer 早到丢失
const pendingByRoom = new Map<string, SignalPayload[]>();

const inControl = computed(() => controllers.value.length > 0);

// 注册设备：带缓存 token 则恢复同一台设备身份
async function register() {
  const cached = loadDeviceIdentity();
  const res = await emitAsync<RegisterResult>('agent:register', {
    token: cached?.token,
    name: `被控-${window.remoteDeskApi?.platform || 'web'}`,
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

// 开始共享：申请屏幕采集（可选声音），为已有信令的房间建会话
async function startSharing() {
  try {
    // 桌面端可指定共享哪块屏
    if (window.remoteDeskApi?.setDisplay && displayId.value) {
      await window.remoteDeskApi.setDisplay(displayId.value);
    }
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 60 } },
      // 采集系统声音；部分平台不支持时浏览器会自动忽略该约束
      audio: shareAudio.value
        ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
        : false,
    });
    if (previewEl.value) previewEl.value.srcObject = stream;

    // 用户在系统弹窗里点「停止共享」时同步界面状态
    stream.getVideoTracks()[0]?.addEventListener('ended', () => stopSharing());

    sharing.value = true;

    // 把此前缓存的信令按房间补处理
    const pending = [...pendingByRoom.entries()];
    pendingByRoom.clear();
    for (const [roomId, sigs] of pending) {
      const session = ensureSession(roomId);
      for (const sig of sigs) await session.handleSignal(sig);
    }
  } catch (err) {
    console.warn('共享屏幕失败', err);
    alert('未能共享屏幕：' + (err as Error).message);
  }
}

// 取（或创建）某路主控对应的会话
function ensureSession(roomId: string): HostSession {
  const exists = sessions.get(roomId);
  if (exists) return exists;

  const session = new HostSession({
    iceServers,
    onState: (state) => {
      if (state === 'failed' || state === 'closed') {
        // 连接彻底失败时释放该路，避免占着轨道
        dropSession(roomId);
      }
    },
    onClipboard: (text) => {
      navigator.clipboard?.writeText(text).catch(() => undefined);
    },
    onHint: (hint) => {
      hintText.value = hint === 'motion' ? '流畅优先（动作）' : '文字优先（清晰）';
    },
    onFile: (name, buffer) => {
      // 桌面端交给主进程落盘到下载目录，浏览器端已自动下载
      if (window.remoteDeskApi) window.remoteDeskApi.saveFile(name, buffer);
    },
  });

  sessions.set(roomId, session);
  sessionCount.value = sessions.size;
  if (stream) session.start(stream);
  return session;
}

// 回收单路会话
function dropSession(roomId: string) {
  controllers.value = controllers.value.filter((c) => c.roomId !== roomId);
  const session = sessions.get(roomId);
  if (!session) return;
  session.close();
  sessions.delete(roomId);
  sessionCount.value = sessions.size;
  if (sessions.size === 0) refreshShareState();
}

// 全部主控都断开后，重建采集流供下一轮使用
function refreshShareState() {
  if (sessions.size === 0 && stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
    sharing.value = false;
    if (previewEl.value) previewEl.value.srcObject = null;
  }
}

// 停止共享并释放资源
function stopSharing() {
  for (const s of sessions.values()) s.close();
  sessions.clear();
  sessionCount.value = 0;
  controllers.value = [];
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  sharing.value = false;
  if (previewEl.value) previewEl.value.srcObject = null;
}

// 桌面端切换共享屏幕：重启采集，已有连接由主控端重连
function switchDisplay() {
  if (!sharing.value) return;
  stopSharing();
  startSharing();
}

function togglePrivacy() {
  privacyOn.value = !privacyOn.value;
  window.remoteDeskApi?.setPrivacyScreen(privacyOn.value, '本机正在被远程控制');
}

// 把被控端剪贴板广播给所有主控
async function shareClipboard() {
  try {
    const text = await navigator.clipboard.readText();
    for (const s of sessions.values()) s.sendClipboard(text);
  } catch {
    alert('浏览器未授权读取剪贴板');
  }
}

onMounted(async () => {
  const socket = getSocket();

  // 桌面端枚举屏幕
  if (window.remoteDeskApi?.listDisplays) {
    try {
      displays.value = await window.remoteDeskApi.listDisplays();
      displayId.value = displays.value.find((d) => d.primary)?.id || displays.value[0]?.id || '';
    } catch (e) {
      console.warn('枚举屏幕失败', e);
    }
  }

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
    // 断网时停掉所有会话，恢复后自动重开
    if (sharing.value) stopSharing();
  });

  // 密码轮换通知
  socket.on('agent:password', (p: { password: string }) => {
    password.value = p.password;
  });

  // 有主控端连入
  socket.on('room:start', (p: { roomId: string; master?: { ip?: string } }) => {
    if (!p?.roomId) return;
    if (!controllers.value.some((c) => c.roomId === p.roomId)) {
      controllers.value.push({ roomId: p.roomId, ip: p.master?.ip });
    }
  });

  // 某一路主控端离开
  socket.on('peer:left', (p: { roomId?: string }) => {
    if (p?.roomId) dropSession(p.roomId);
    else {
      for (const roomId of [...sessions.keys()]) dropSession(roomId);
      controllers.value = [];
    }
  });

  // 信令：未共享时先按房间缓存
  socket.on('rtc:signal', async (payload: SignalPayload) => {
    if (!sharing.value) {
      const list = pendingByRoom.get(payload.roomId) || [];
      list.push(payload);
      pendingByRoom.set(payload.roomId, list);
      return;
    }
    const session = ensureSession(payload.roomId);
    await session.handleSignal(payload);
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

.select {
  width: 100%;
  background: var(--bg-soft);
  border: 1px solid var(--border);
  color: var(--text);
  border-radius: 10px;
  padding: 10px 12px;
  font-size: 13px;
  outline: none;
}

.check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-dim);
  cursor: pointer;
}
</style>