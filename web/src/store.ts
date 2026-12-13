// 极简全局状态：页面之间传递会话信息，避免用 URL 传 ICE 配置
import { reactive } from 'vue';

export const sessionStore = reactive({
  roomId: '',
  iceServers: [] as RTCIceServer[],
  peer: null as null | { code: string; name: string; platform: string },
  // 被控端页面的设备信息
  deviceCode: '',
  devicePassword: '',
  deviceToken: '',
});

// 本地缓存被控端身份，刷新页面后仍是同一台设备
const DEVICE_CACHE = 'rd_device_identity';

export function loadDeviceIdentity(): { token: string; code: string } | null {
  try {
    const raw = localStorage.getItem(DEVICE_CACHE);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveDeviceIdentity(identity: { token: string; code: string }) {
  localStorage.setItem(DEVICE_CACHE, JSON.stringify(identity));
}