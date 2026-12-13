<template>
  <div class="page">
    <h1 class="page-title">屏幕墙</h1>
    <p class="page-sub">
      每行一台设备，格式「设备码 空格 连接密码」。同时建立多路 P2P 连接，用于集中值守与巡检。
    </p>

    <div class="card mb-16">
      <textarea
        v-model="input"
        class="input area mono"
        rows="4"
        placeholder="123456789 123456&#10;987654321 654321"
      ></textarea>
      <div class="row mt-16">
        <button class="btn btn-primary" :disabled="starting || tiles.length > 0" @click="startAll">
          {{ starting ? '正在连接…' : '开始墙控' }}
        </button>
        <button v-if="tiles.length" class="btn btn-danger" @click="stopAll">全部断开</button>
        <span class="muted" style="font-size: 12px">建议不超过 9 路，超过后单机解码压力较大</span>
      </div>
      <div v-if="error" class="alert alert-error mt-16">{{ error }}</div>
    </div>

    <!-- 墙 -->
    <div v-if="tiles.length" class="wall">
      <div v-for="t in tiles" :key="t.roomId" class="tile" :id="`tile-${t.roomId}`" :class="{ active: activeRoom === t.roomId }">
        <video :id="`v-${t.roomId}`" class="tile-video" autoplay muted playsinline></video>
        <div class="tile-bar">
          <span :class="['dot', t.state]"></span>
          <span class="tile-name">{{ t.name }}</span>
          <span class="muted mono">{{ t.code }}</span>
          <span class="muted mono" style="margin-left: auto">{{ t.fps }}fps</span>
          <button class="btn btn-sm" @click.stop="takeover(t)">
            {{ activeRoom === t.roomId ? '退出单控' : '单控' }}
          </button>
        </div>
        <div v-if="t.state !== 'connected'" class="tile-mask">
          {{ t.state === 'error' ? t.error : '连接中…' }}
        </div>
      </div>
    </div>

    <div v-else class="empty muted">尚未建立连接</div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { emitAsync, getSocket } from '../socket';
import { MasterSession } from '../rtc/master';
import { InputCapture } from '../rtc/input';
import type { ConnectResult, SignalPayload } from '../types';

const input = ref('');
const starting = ref(false);
const error = ref('');
const activeRoom = ref('');
let capture: InputCapture | null = null;

interface Tile {
  roomId: string;
  code: string;
  name: string;
  state: 'connecting' | 'connected' | 'error';
  fps: number;
  error?: string;
}

const tiles = ref<Tile[]>([]);
// roomId -> 会话实例
const sessions = new Map<string, MasterSession>();

// 解析输入：容忍空行、多余空格、逗号分隔
function parsePairs(text: string) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split(/[\s,]+/))
    .filter((p) => p.length >= 2)
    .map((p) => ({ code: p[0], password: p[1] }));
}

async function startAll() {
  error.value = '';
  const pairs = parsePairs(input.value);
  if (pairs.length === 0) {
    error.value = '请至少输入一行「设备码 密码」';
    return;
  }
  starting.value = true;

  const socket = getSocket();
  // 统一信令分发：按 roomId 找到对应会话
  socket.on('rtc:signal', async (payload: SignalPayload) => {
    await sessions.get(payload.roomId)?.handleSignal(payload);
  });
  socket.on('peer:left', (p: { roomId: string }) => {
    const t = tiles.value.find((x) => x.roomId === p.roomId);
    if (t) t.state = 'error', (t.error = '连接已断开');
  });

  for (const pair of pairs) {
    try {
      const res = await emitAsync<ConnectResult>('master:connect', pair);
      if (!res.ok) {
        tiles.value.push({
          roomId: `err-${pair.code}-${Date.now()}`,
          code: pair.code,
          name: pair.code,
          state: 'error',
          fps: 0,
          error: res.error || '连接失败',
        });
        continue;
      }

      const tile: Tile = {
        roomId: res.roomId!,
        code: res.peer?.code || pair.code,
        name: res.peer?.name || pair.code,
        state: 'connecting',
        fps: 0,
      };
      tiles.value.push(tile);
      // 关键：push 进 ref 数组后必须用数组里的响应式代理，直接改原始对象不会触发视图更新
      const tileRef = tiles.value[tiles.value.length - 1];

      // 等 DOM 渲染出 video 再建会话
      await new Promise((r) => setTimeout(r, 50));
      const el = document.getElementById(`v-${tile.roomId}`) as HTMLVideoElement | null;
      if (!el) continue;

      const session = new MasterSession({
        roomId: tile.roomId,
        iceServers: res.iceServers || [],
        video: el,
        onState: (s) => {
          if (s === 'connected') tileRef.state = 'connected';
          else if (s === 'failed' || s === 'closed') tileRef.state = 'error';
        },
        onStats: (st) => {
          tileRef.fps = st.fps;
        },
      });
      sessions.set(tile.roomId, session);
      await session.start();
    } catch (e: any) {
      error.value = e.message;
    }
  }

  starting.value = false;
}

// 单控：把输入挂到某一路，并全屏该画面（不新建连接，避免二次协商）
async function takeover(t: Tile) {
  if (activeRoom.value === t.roomId) {
    exitTakeover();
    return;
  }
  exitTakeover();
  const session = sessions.get(t.roomId);
  const video = document.getElementById(`v-${t.roomId}`) as HTMLVideoElement | null;
  const tile = document.getElementById(`tile-${t.roomId}`);
  if (!session || !video) return;

  activeRoom.value = t.roomId;
  capture = new InputCapture(video, (evt) => session.sendInput(evt));
  capture.attach();
  video.muted = false;
  // 全屏该画面，键盘事件才能稳定落在视频元素上
  tile?.requestFullscreen?.().catch(() => undefined);
  document.addEventListener('fullscreenchange', onFullscreenChange);
}

function exitTakeover() {
  capture?.detach();
  capture = null;
  if (activeRoom.value) {
    const video = document.getElementById(`v-${activeRoom.value}`) as HTMLVideoElement | null;
    if (video) video.muted = true;
  }
  activeRoom.value = '';
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
}

// 用户按 ESC 退出全屏时同步退出单控
function onFullscreenChange() {
  if (!document.fullscreenElement && activeRoom.value) exitTakeover();
}

function stopAll() {
  exitTakeover();
  sessions.forEach((s) => s.close());
  sessions.clear();
  tiles.value = [];
  const socket = getSocket();
  socket.off('rtc:signal');
  socket.off('peer:left');
}

onBeforeUnmount(() => {
  exitTakeover();
  sessions.forEach((s) => s.close());
  sessions.clear();
});
</script>

<style scoped>
.area {
  resize: vertical;
  font-size: 13px;
  line-height: 1.8;
}

.wall {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 12px;
}

.tile {
  position: relative;
  aspect-ratio: 16 / 9;
  background: #000;
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
}

.tile-video {
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.tile-bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  background: linear-gradient(0deg, rgba(0, 0, 0, 0.85), transparent);
  font-size: 11px;
}

.tile-name {
  font-size: 12px;
  font-weight: 500;
}

.tile-mask {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-dim);
  font-size: 13px;
  background: rgba(0, 0, 0, 0.5);
}

.empty {
  text-align: center;
  padding: 60px 0;
  border: 1px dashed var(--border);
  border-radius: 12px;
  font-size: 13px;
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-dim);
  flex: none;
}

.dot.connected {
  background: var(--success);
}

.dot.connecting {
  background: var(--warning);
}

.dot.error {
  background: var(--danger);
}

.tile.active {
  outline: 2px solid var(--primary);
  outline-offset: -2px;
}
</style>