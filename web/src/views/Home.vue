<template>
  <div class="page">
    <h1 class="page-title">远程控制</h1>
    <p class="page-sub">输入被控设备的设备码与连接密码，即可开始远控。密码一次性有效，连接结束后自动轮换。</p>

    <div class="grid grid-2">
      <!-- 连接表单 -->
      <div class="card">
        <div class="field">
          <label class="label">设备码</label>
          <input
            v-model.trim="code"
            class="input code mono"
            maxlength="9"
            inputmode="numeric"
            placeholder="9 位数字"
            @keyup.enter="connect"
          />
        </div>
        <div class="field">
          <label class="label">连接密码</label>
          <input
            v-model.trim="password"
            class="input code mono"
            maxlength="6"
            inputmode="numeric"
            placeholder="6 位数字"
            @keyup.enter="connect"
          />
        </div>

        <div v-if="error" class="alert alert-error">{{ error }}</div>

        <button class="btn btn-primary btn-block" :disabled="loading || !code || !password" @click="connect">
          {{ loading ? '正在连接…' : '开始远控' }}
        </button>

        <p class="muted mt-16" style="font-size: 12px">
          被控端需先打开「本机被控」页面并共享屏幕，设备码与密码会显示在那里。
        </p>
      </div>

      <!-- 能力说明 -->
      <div class="card">
        <div class="row between mb-16">
          <strong>本次连接能力</strong>
          <span class="tag tag-on">P2P 优先</span>
        </div>
        <ul class="caps">
          <li><b>画面</b>：H264/VP8 自适应，默认 1080p / 30fps，可切码率档位</li>
          <li><b>键鼠</b>：归一化坐标映射，支持多屏与 DPI 缩放</li>
          <li><b>剪贴板</b>：文本双向同步</li>
          <li><b>文件</b>：DataChannel 分片传输，带背压控制</li>
          <li><b>录制</b>：主控端本地录制为 WebM</li>
          <li><b>降级</b>：P2P 失败时自动走 TURN 中继</li>
        </ul>
        <div class="alert alert-info" style="margin-top: 14px; margin-bottom: 0">
          浏览器被控端仅支持观看与控制指令下发；系统级键鼠注入需使用桌面客户端。
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { emitAsync, getSocket } from '../socket';
import { sessionStore } from '../store';
import type { ConnectResult } from '../types';

const router = useRouter();
const code = ref('');
const password = ref('');
const loading = ref(false);
const error = ref('');

// 连接被控设备：鉴权成功即拿到 roomId 与 ICE 配置
async function connect() {
  if (loading.value) return;
  error.value = '';
  loading.value = true;
  try {
    // 确保 socket 已连接
    const socket = getSocket();
    if (!socket.connected) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('无法连接信令服务器')), 6000);
        socket.once('connect', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    const res = await emitAsync<ConnectResult>('master:connect', {
      code: code.value,
      password: password.value,
    });

    if (!res.ok) {
      error.value = res.error || '连接失败';
      return;
    }

    // 会话信息交给控制页
    sessionStore.roomId = res.roomId!;
    sessionStore.iceServers = res.iceServers || [];
    sessionStore.peer = res.peer || null;
    router.push('/control');
  } catch (err: any) {
    error.value = err?.message || '连接异常';
  } finally {
    loading.value = false;
  }
}
</script>

<style scoped>
.caps {
  margin: 0;
  padding-left: 18px;
  color: var(--text-dim);
  font-size: 13px;
}

.caps li {
  margin-bottom: 8px;
}

.caps b {
  color: var(--text);
  font-weight: 500;
}
</style>