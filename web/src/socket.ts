// Socket.IO 客户端封装：单例连接，自动重连，统一事件订阅
import { io, Socket } from 'socket.io-client';

let socket: Socket | null = null;

// 获取（或创建）与信令服务的连接
export function getSocket(): Socket {
  if (socket) return socket;
  // 同源部署时无需指定地址；开发环境由 vite proxy 转发
  socket = io('/desk', {
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionDelay: 800,
    reconnectionAttempts: Infinity,
  });
  return socket;
}

// 断开并释放（切换角色时使用）
export function resetSocket() {
  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
    socket = null;
  }
}

// Promise 化的 ack 调用，带超时
export function emitAsync<T = any>(event: string, payload: any, timeout = 8000): Promise<T> {
  return new Promise((resolve, reject) => {
    const s = getSocket();
    const timer = setTimeout(() => reject(new Error('服务器响应超时')), timeout);
    s.emit(event, payload, (res: T) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}