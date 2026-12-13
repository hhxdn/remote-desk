// HTTP 客户端：统一处理 baseURL、鉴权头、错误
const TOKEN_KEY = 'rd_admin_token';

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) || '';
}
export function setToken(token: string) {
  localStorage.setItem(TOKEN_KEY, token);
}
export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

// 简单封装的请求函数：失败时抛出带后端错误信息的 Error
export async function request<T = any>(
  url: string,
  options: RequestInit = {}
): Promise<T> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(options.headers as Record<string, string>),
  };
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetch(url, { ...options, headers });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    /* 非 JSON 响应 */
  }
  if (!res.ok || (body && body.ok === false)) {
    const msg = body?.error || `请求失败(${res.status})`;
    if (res.status === 401) clearToken();
    throw new Error(msg);
  }
  return body as T;
}

// ---------- 管理端接口 ----------
export const adminApi = {
  login: (username: string, password: string) =>
    request<{ ok: boolean; token: string }>('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  overview: () => request<{ ok: boolean; data: any }>('/api/admin/overview'),
  devices: () => request<{ ok: boolean; data: any[] }>('/api/admin/devices'),
  sessions: () => request<{ ok: boolean; data: any[] }>('/api/admin/sessions'),
  blacklist: () => request<{ ok: boolean; data: any[] }>('/api/admin/blacklist'),
  addBlacklist: (payload: { ip?: string; deviceId?: number; reason?: string }) =>
    request('/api/admin/blacklist', { method: 'POST', body: JSON.stringify(payload) }),
  removeBlacklist: (id: number) => request(`/api/admin/blacklist/${id}`, { method: 'DELETE' }),
  updateDevice: (id: number, payload: { name?: string; groupName?: string }) =>
    request(`/api/admin/devices/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  kick: (code: string) => request(`/api/admin/devices/${code}/kick`, { method: 'POST' }),
};