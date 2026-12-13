<template>
  <div class="stage" ref="stageEl">
    <!-- 画面 -->
    <video ref="videoEl" class="screen" autoplay playsinline muted></video>

    <!-- 未连接遮罩 -->
    <div v-if="state !== 'connected'" class="overlay">
      <div class="overlay-card">
        <div class="spinner" v-if="state === 'connecting'"></div>
        <strong>{{ overlayTitle }}</strong>
        <p class="muted">{{ overlayDesc }}</p>
        <button class="btn" @click="backHome">返回首页</button>
      </div>
    </div>

    <!-- 顶部工具栏 -->
    <div class="toolbar">
      <div class="left">
        <span :class="['dot', state]"></span>
        <span class="peer-name">{{ peer?.name || '远端设备' }}</span>
        <span class="tag mono">{{ peer?.code }}</span>
        <span class="tag">{{ peer?.platform }}</span>
      </div>

      <div class="stats mono" v-if="state === 'connected'">
        <span>{{ stats.fps }} fps</span>
        <span>{{ stats.width }}×{{ stats.height }}</span>
        <span>{{ stats.bitrate }} kbps</span>
        <span>{{ stats.rtt }} ms</span>
      </div>

      <div class="right">
        <select class="select" v-model.number="quality" @change="applyQuality">
          <option v-for="q in qualities" :key="q.label" :value="q.bitrate">{{ q.label }}</option>
        </select>
        <button class="tool" @click="toggleFullscreen" title="全屏">全屏</button>
        <button class="tool" @click="syncClipboard" title="发送本机剪贴板">剪贴板</button>
        <button class="tool" @click="openText" title="向被控端输入一段文本（支持中文）">打字</button>
        <button class="tool" :class="{ on: hasAudio && !audioMuted }" v-if="hasAudio" @click="toggleAudio" title="远端声音">
          声音
        </button>
        <select class="select" v-model="hint" @change="applyHint" title="编码策略">
          <option value="detail">文字优先</option>
          <option value="motion">流畅优先</option>
        </select>
        <button class="tool" :class="{ on: recording }" @click="toggleRecord" title="录制本次远控">
          {{ recording ? '停止录制' : '录制' }}
        </button>
        <button class="tool" :class="{ on: privacy }" @click="togglePrivacy" title="让被控端黑屏">隐私屏</button>
        <button class="tool" @click="pickFile" title="发送文件">传文件</button>
        <button class="tool danger" @click="hangup" title="断开连接">断开</button>
      </div>
    </div>

    <!-- 文本输入面板 -->
    <div class="text-panel" v-if="textPanel">
      <div class="row between mb-8">
        <strong style="font-size: 13px">输入文本并发送到被控端</strong>
        <button class="tool" @click="textPanel = false">关闭</button>
      </div>
      <textarea v-model="textValue" rows="4" placeholder="支持中文，发送后被控端会粘贴到光标处"></textarea>
      <div class="row mt-8" style="justify-content: flex-end">
        <button class="btn btn-primary btn-sm" @click="sendText">发送</button>
      </div>
    </div>

    <!-- 传输进度 -->
    <div class="progress" v-if="transfer">
      <div class="progress-bar" :style="{ width: transfer.percent + '%' }"></div>
      <span class="progress-text">{{ transfer.dir === 'up' ? '发送' : '接收' }} {{ transfer.name }} · {{ transfer.percent }}%</span>
    </div>

    <!-- 提示 -->
    <transition name="fade">
      <div class="toast" v-if="toast">{{ toast }}</div>
    </transition>

    <input ref="fileEl" type="file" style="display: none" @change="onFilePicked" />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { getSocket } from '../socket';
import { sessionStore } from '../store';
import { MasterSession } from '../rtc/master';
import { InputCapture } from '../rtc/input';
import type { SignalPayload } from '../types';

const router = useRouter();
const stageEl = ref<HTMLDivElement>();
const videoEl = ref<HTMLVideoElement>();
const fileEl = ref<HTMLInputElement>();

const peer = computed(() => sessionStore.peer);
const state = ref<'connecting' | 'connected' | 'disconnected' | 'failed'>('connecting');
const stats = reactive({ fps: 0, bitrate: 0, width: 0, height: 0, rtt: 0 });
const transfer = ref<null | { name: string; percent: number; dir: 'up' | 'down' }>(null);
const recording = ref(false);
const privacy = ref(false);
const toast = ref('');
const hasAudio = ref(false);
const audioMuted = ref(false);
const textPanel = ref(false);
const textValue = ref('');
const hint = ref<'detail' | 'motion'>('detail');

// 码率档位：对应不同网络条件
const qualities = [
  { label: '流畅 · 1.5Mbps', bitrate: 1_500_000, fps: 30 },
  { label: '均衡 · 4Mbps', bitrate: 4_000_000, fps: 30 },
  { label: '高清 · 8Mbps', bitrate: 8_000_000, fps: 30 },
  { label: '极致 · 12Mbps/60fps', bitrate: 12_000_000, fps: 60 },
];
const quality = ref(4_000_000);

let session: MasterSession | null = null;
let capture: InputCapture | null = null;
let recorder: MediaRecorder | null = null;
let recChunks: Blob[] = [];
let toastTimer = 0;

const overlayTitle = computed(() => {
  if (state.value === 'connecting') return '正在建立连接…';
  if (state.value === 'disconnected') return '连接已断开';
  return '连接失败';
});
const overlayDesc = computed(() => {
  if (state.value === 'connecting') return '正在协商媒体通道，通常 1~3 秒完成';
  return '请确认被控端仍在共享屏幕，然后重新连接';
});

function showToast(text: string) {
  toast.value = text;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.value = ''), 2200);
}

onMounted(async () => {
  // 没有会话信息说明是直接访问，回首页
  if (!sessionStore.roomId) {
    router.replace('/');
    return;
  }

  const socket = getSocket();

  // 信令统一入口
  socket.on('rtc:signal', async (payload: SignalPayload) => {
    await session?.handleSignal(payload);
  });

  // 对端离开/被踢
  socket.on('peer:left', () => {
    state.value = 'disconnected';
    capture?.detach();
  });

  session = new MasterSession({
    roomId: sessionStore.roomId,
    iceServers: sessionStore.iceServers,
    video: videoEl.value!,
    onState: (s) => {
      if (s === 'connected') {
        state.value = 'connected';
        // 连上后再挂输入监听，避免无效事件堆积
        if (!capture) {
          capture = new InputCapture(videoEl.value!, (evt) => session?.sendInput(evt));
          capture.attach();
        }
        applyQuality();
      } else if (s === 'failed' || s === 'closed') {
        state.value = 'failed';
        capture?.detach();
      } else if (s === 'disconnected') {
        state.value = 'disconnected';
        capture?.detach();
      }
    },
    onStats: (s) => Object.assign(stats, s),
    onAudio: (yes) => {
      hasAudio.value = yes;
      // 默认静音：远控时突然出声容易惊到人，用户点了才播
      audioMuted.value = true;
      if (videoEl.value) videoEl.value.muted = true;
      if (yes) showToast('被控端有声音，点「声音」开启');
    },
    onClipboard: (text) => {
      // 被控端回传的剪贴板直接写入本机
      navigator.clipboard?.writeText(text).catch(() => undefined);
      showToast('已接收被控端剪贴板');
    },
    onTransfer: (p) => {
      transfer.value = p;
      if (p.percent >= 100) setTimeout(() => (transfer.value = null), 1200);
    },
  });

  await session.start();
});

// 切换码率档位
function applyQuality() {
  const q = qualities.find((x) => x.bitrate === quality.value) || qualities[1];
  session?.applyBandwidth(q.bitrate, q.fps);
}

function toggleFullscreen() {
  const el = stageEl.value!;
  if (document.fullscreenElement) document.exitFullscreen();
  else el.requestFullscreen?.();
}

// 把本机剪贴板推给被控端
async function syncClipboard() {
  try {
    const text = await navigator.clipboard.readText();
    session?.sendClipboard(text);
    showToast('剪贴板已发送');
  } catch {
    showToast('浏览器未授权读取剪贴板');
  }
}

// 隐私屏：让被控端显示遮罩，保护现场隐私
function togglePrivacy() {
  privacy.value = !privacy.value;
  session?.sendRaw({ t: 'privacy', on: privacy.value, text: '本机正在被远程控制' });
  showToast(privacy.value ? '已请求被控端开启隐私屏' : '已请求被控端关闭隐私屏');
}

// 远端声音开关
function toggleAudio() {
  audioMuted.value = !audioMuted.value;
  if (videoEl.value) videoEl.value.muted = audioMuted.value;
  showToast(audioMuted.value ? '已静音远端声音' : '已开启远端声音');
}

// 编码策略：文字优先保清晰，流畅优先保帧率
function applyHint() {
  session?.sendHint(hint.value);
  session?.applyBandwidth(quality.value, hint.value === 'motion' ? 60 : 30);
  showToast(hint.value === 'motion' ? '已切换为流畅优先' : '已切换为文字优先');
}

function openText() {
  textPanel.value = true;
  textValue.value = '';
}

function sendText() {
  const t = textValue.value;
  if (!t) return;
  session?.sendText(t);
  textPanel.value = false;
  showToast('文本已发送');
}

function pickFile() {
  fileEl.value?.click();
}

async function onFilePicked(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    transfer.value = { name: file.name, percent: 0, dir: 'up' };
    await session?.sendFile(file);
    showToast('文件已发送');
  } catch (err) {
    showToast('发送失败：' + (err as Error).message);
    transfer.value = null;
  } finally {
    input.value = '';
  }
}

// 录制：直接录 video 元素的合成流
function toggleRecord() {
  if (!recording.value) {
    try {
      const stream = (videoEl.value as any).captureStream?.() as MediaStream;
      if (!stream) return showToast('当前浏览器不支持录制');
      recChunks = [];
      recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) recChunks.push(ev.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(recChunks, { type: 'video/webm' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `remote-desk-${Date.now()}.webm`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      };
      recorder.start(1000);
      recording.value = true;
      showToast('开始录制');
    } catch (err) {
      showToast('录制失败：' + (err as Error).message);
    }
  } else {
    recorder?.stop();
    recording.value = false;
    showToast('录制已保存');
  }
}

function hangup() {
  getSocket().emit('room:leave', { roomId: sessionStore.roomId });
  cleanup();
  router.push('/');
}

function backHome() {
  hangup();
}

function cleanup() {
  capture?.detach();
  capture = null;
  session?.close();
  session = null;
  if (recording.value) {
    recorder?.stop();
    recording.value = false;
  }
  const socket = getSocket();
  socket.off('rtc:signal');
  socket.off('peer:left');
  sessionStore.roomId = '';
}

onBeforeUnmount(() => {
  cleanup();
});
</script>

<style scoped>
.stage {
  position: fixed;
  inset: 56px 0 0;
  background: #000;
  display: flex;
  align-items: center;
  justify-content: center;
}

.screen {
  width: 100%;
  height: 100%;
  object-fit: contain;
  outline: none;
  cursor: crosshair;
}

.overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
  z-index: 5;
}

.overlay-card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 28px 34px;
  text-align: center;
  max-width: 380px;
}

.overlay-card p {
  margin: 8px 0 18px;
  font-size: 13px;
}

.spinner {
  width: 26px;
  height: 26px;
  margin: 0 auto 14px;
  border: 3px solid rgba(255, 255, 255, 0.15);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.toolbar {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 14px;
  background: linear-gradient(180deg, rgba(14, 17, 22, 0.95), rgba(14, 17, 22, 0));
  z-index: 10;
  opacity: 0.35;
  transition: opacity 0.2s;
}

.toolbar:hover {
  opacity: 1;
}

.left,
.right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.peer-name {
  font-weight: 600;
  font-size: 13px;
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-dim);
}

.dot.connected {
  background: var(--success);
  box-shadow: 0 0 8px var(--success);
}

.dot.connecting {
  background: var(--warning);
}

.dot.disconnected,
.dot.failed {
  background: var(--danger);
}

.stats {
  display: flex;
  gap: 14px;
  font-size: 12px;
  color: var(--text-dim);
}

.select {
  background: rgba(27, 33, 43, 0.9);
  border: 1px solid var(--border);
  color: var(--text);
  border-radius: 8px;
  padding: 6px 8px;
  font-size: 12px;
  outline: none;
}

.tool {
  background: rgba(27, 33, 43, 0.9);
  border: 1px solid var(--border);
  color: var(--text);
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 12px;
  cursor: pointer;
}

.tool:hover {
  border-color: var(--primary);
}

.tool.on {
  border-color: var(--success);
  color: var(--success);
}

.tool.danger {
  color: #fca5a5;
  border-color: rgba(239, 68, 68, 0.4);
}

.progress {
  position: absolute;
  bottom: 18px;
  left: 50%;
  transform: translateX(-50%);
  width: min(420px, 80%);
  height: 26px;
  background: rgba(27, 33, 43, 0.95);
  border: 1px solid var(--border);
  border-radius: 999px;
  overflow: hidden;
  z-index: 10;
}

.progress-bar {
  height: 100%;
  background: linear-gradient(90deg, var(--primary), #4f9cff);
  transition: width 0.2s;
}

.progress-text {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
}

.text-panel {
  position: absolute;
  top: 60px;
  right: 14px;
  width: 320px;
  background: rgba(20, 24, 32, 0.97);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 12px;
  z-index: 15;
}

.text-panel textarea {
  width: 100%;
  background: var(--bg-soft);
  border: 1px solid var(--border);
  border-radius: 8px;
  color: var(--text);
  padding: 8px;
  font-size: 13px;
  resize: vertical;
  outline: none;
}

.mb-8 {
  margin-bottom: 8px;
}

.mt-8 {
  margin-top: 8px;
}

.toast {
  position: absolute;
  bottom: 64px;
  left: 50%;
  transform: translateX(-50%);
  background: rgba(27, 33, 43, 0.96);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 16px;
  font-size: 13px;
  z-index: 20;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>