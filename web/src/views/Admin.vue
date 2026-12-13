<template>
  <div class="page">
    <!-- 未登录 -->
    <div v-if="!token" class="login-wrap">
      <div class="card login-card">
        <h1 class="page-title">管理后台</h1>
        <p class="page-sub">设备、连接记录与黑名单管理</p>
        <div class="field">
          <label class="label">账号</label>
          <input v-model="username" class="input" placeholder="admin" />
        </div>
        <div class="field">
          <label class="label">密码</label>
          <input v-model="password" class="input" type="password" placeholder="默认 admin123" @keyup.enter="doLogin" />
        </div>
        <div v-if="error" class="alert alert-error">{{ error }}</div>
        <button class="btn btn-primary btn-block" :disabled="loading" @click="doLogin">
          {{ loading ? '登录中…' : '登录' }}
        </button>
      </div>
    </div>

    <!-- 已登录 -->
    <template v-else>
      <div class="row between mb-16">
        <div>
          <h1 class="page-title">管理后台</h1>
          <p class="page-sub" style="margin-bottom: 0">实时设备状态与连接审计</p>
        </div>
        <div class="row">
          <button class="btn btn-sm" @click="refreshAll">刷新</button>
          <button class="btn btn-sm" @click="logout">退出</button>
        </div>
      </div>

      <!-- 概览 -->
      <div class="grid grid-6 mb-16">
        <div class="card">
          <div class="stat-value">{{ overview.deviceOnline }}</div>
          <div class="stat-label">在线设备</div>
        </div>
        <div class="card">
          <div class="stat-value">{{ overview.deviceTotal }}</div>
          <div class="stat-label">设备总数</div>
        </div>
        <div class="card">
          <div class="stat-value">{{ overview.sessionTotal }}</div>
          <div class="stat-label">累计连接</div>
        </div>
        <div class="card">
          <div class="stat-value">{{ formatDuration(overview.sessionTotalDuration) }}</div>
          <div class="stat-label">累计时长</div>
        </div>
        <div class="card">
          <div class="stat-value" :class="{ warn: overview.relayRatio > 50 }">{{ overview.directRatio }}%</div>
          <div class="stat-label">P2P 直连率</div>
        </div>
        <div class="card">
          <div class="stat-value" :class="{ warn: overview.relayRatio > 50 }">{{ overview.relayRatio }}%</div>
          <div class="stat-label">中继占比（{{ overview.sessionRelayTotal }} 次）</div>
        </div>
      </div>

      <!-- tab -->
      <div class="tabs">
        <button v-for="t in tabs" :key="t.key" :class="['tab', { active: tab === t.key }]" @click="tab = t.key">
          {{ t.label }}
        </button>
      </div>

      <!-- 设备 -->
      <div class="card" v-if="tab === 'devices'">
        <table class="table">
          <thead>
            <tr>
              <th>设备码</th>
              <th>名称</th>
              <th>平台</th>
              <th>分组</th>
              <th>状态</th>
              <th>最后活跃</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="d in devices" :key="d.id">
              <td class="mono">{{ d.code }}</td>
              <td>{{ d.name }}</td>
              <td class="muted">{{ d.platform }}</td>
              <td class="muted">
                <!-- 直接改分组，失焦即保存 -->
                <input
                  class="group-input"
                  :value="d.groupName"
                  @change="(e) => saveGroup(d, (e.target as HTMLInputElement).value)"
                />
              </td>
              <td>
                <span :class="['tag', d.online ? 'tag-on' : 'tag-off']">{{ d.online ? '在线' : '离线' }}</span>
                <span v-if="d.controlling" class="tag tag-live" style="margin-left: 6px">远控中</span>
              </td>
              <td class="muted">{{ formatTime(d.lastSeenAt) }}</td>
              <td>
                <button class="btn btn-sm" :disabled="!d.controlling" @click="kick(d.code)">断开</button>
                <button class="btn btn-sm btn-danger" style="margin-left: 6px" @click="blockDevice(d)">拉黑</button>
              </td>
            </tr>
            <tr v-if="devices.length === 0">
              <td colspan="7" class="muted" style="text-align: center; padding: 24px">暂无设备</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 连接记录 -->
      <div class="card" v-if="tab === 'sessions'">
        <table class="table">
          <thead>
            <tr>
              <th>设备码</th>
              <th>主控 IP</th>
              <th>开始时间</th>
              <th>时长</th>
              <th>通道</th>
              <th>传输文件</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in sessions" :key="s.id">
              <td class="mono">{{ s.device_code }}</td>
              <td class="muted mono">{{ s.master_ip }}</td>
              <td class="muted">{{ formatTime(s.started_at) }}</td>
              <td>{{ s.duration != null ? formatDuration(s.duration) : '进行中' }}</td>
              <td>
                <span class="tag">{{ s.relay ? 'TURN 中继' : 'P2P' }}</span>
              </td>
              <td class="muted">{{ s.file_count || 0 }}</td>
            </tr>
            <tr v-if="sessions.length === 0">
              <td colspan="6" class="muted" style="text-align: center; padding: 24px">暂无记录</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 黑名单 -->
      <div class="card" v-if="tab === 'blacklist'">
        <div class="row mb-16">
          <input v-model.trim="newIp" class="input" style="max-width: 220px" placeholder="封禁 IP，如 1.2.3.4" />
          <input v-model.trim="newReason" class="input" style="max-width: 260px" placeholder="原因（可选）" />
          <button class="btn btn-sm" :disabled="!newIp" @click="addBlack">添加</button>
        </div>
        <table class="table">
          <thead>
            <tr>
              <th>类型</th>
              <th>值</th>
              <th>原因</th>
              <th>时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="b in blacklist" :key="b.id">
              <td class="muted">{{ b.ip ? 'IP' : '设备' }}</td>
              <td class="mono">{{ b.ip || b.device_id }}</td>
              <td class="muted">{{ b.reason }}</td>
              <td class="muted">{{ formatTime(b.created_at) }}</td>
              <td><button class="btn btn-sm" @click="removeBlack(b.id)">解除</button></td>
            </tr>
            <tr v-if="blacklist.length === 0">
              <td colspan="5" class="muted" style="text-align: center; padding: 24px">黑名单为空</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { adminApi, clearToken, getToken, setToken } from '../api';

const token = ref(getToken());
const username = ref('admin');
const password = ref('');
const loading = ref(false);
const error = ref('');

const tabs = [
  { key: 'devices', label: '设备' },
  { key: 'sessions', label: '连接记录' },
  { key: 'blacklist', label: '黑名单' },
];
const tab = ref('devices');

const overview = reactive({
  deviceOnline: 0,
  deviceTotal: 0,
  sessionTotal: 0,
  sessionTotalDuration: 0,
  sessionRelayTotal: 0,
  relayRatio: 0,
  directRatio: 0,
});
const devices = ref<any[]>([]);
const sessions = ref<any[]>([]);
const blacklist = ref<any[]>([]);
const newIp = ref('');
const newReason = ref('');

let timer = 0;

async function doLogin() {
  loading.value = true;
  error.value = '';
  try {
    const res = await adminApi.login(username.value, password.value);
    setToken(res.token);
    token.value = res.token;
    await refreshAll();
    startPolling();
  } catch (e: any) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

function logout() {
  clearToken();
  token.value = '';
  stopPolling();
}

async function refreshAll() {
  try {
    const [o, d, s, b] = await Promise.all([
      adminApi.overview(),
      adminApi.devices(),
      adminApi.sessions(),
      adminApi.blacklist(),
    ]);
    Object.assign(overview, o.data);
    devices.value = d.data;
    sessions.value = s.data;
    blacklist.value = b.data;
  } catch (e: any) {
    error.value = e.message;
    if (e.message.includes('登录')) logout();
  }
}

async function kick(code: string) {
  await adminApi.kick(code);
  await refreshAll();
}

// 修改设备分组
async function saveGroup(d: any, groupName: string) {
  if (!groupName || groupName === d.groupName) return;
  await adminApi.updateDevice(d.id, { groupName });
  await refreshAll();
}

async function blockDevice(d: any) {
  await adminApi.addBlacklist({ deviceId: d.id, reason: '后台手动拉黑' });
  await refreshAll();
}

async function addBlack() {
  await adminApi.addBlacklist({ ip: newIp.value, reason: newReason.value });
  newIp.value = '';
  newReason.value = '';
  await refreshAll();
}

async function removeBlack(id: number) {
  await adminApi.removeBlacklist(id);
  await refreshAll();
}

function formatTime(ts?: number) {
  if (!ts) return '-';
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatDuration(sec?: number) {
  if (!sec) return '0 分';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h} 时 ${m} 分` : `${m} 分`;
}

function startPolling() {
  stopPolling();
  // 10 秒轮询一次，够用且不给服务端压力
  timer = window.setInterval(refreshAll, 10_000);
}

function stopPolling() {
  if (timer) clearInterval(timer);
  timer = 0;
}

onMounted(() => {
  if (token.value) {
    refreshAll();
    startPolling();
  }
});

onBeforeUnmount(stopPolling);
</script>

<style scoped>
.login-wrap {
  display: flex;
  justify-content: center;
  padding-top: 40px;
}

.login-card {
  width: 100%;
  max-width: 380px;
}

.tabs {
  display: flex;
  gap: 6px;
  margin-bottom: 14px;
}

.tab {
  background: transparent;
  border: 1px solid var(--border);
  color: var(--text-dim);
  border-radius: 8px;
  padding: 7px 16px;
  font-size: 13px;
  cursor: pointer;
}

.tab.active {
  background: var(--bg-card);
  color: var(--text);
  border-color: var(--primary);
}

.group-input {
  background: transparent;
  border: 1px solid transparent;
  color: var(--text-dim);
  border-radius: 6px;
  padding: 3px 6px;
  font-size: 12px;
  width: 110px;
  outline: none;
}

.group-input:hover {
  border-color: var(--border);
}

.group-input:focus {
  border-color: var(--primary);
  color: var(--text);
}
</style>