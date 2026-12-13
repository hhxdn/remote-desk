// 前后端共用的协议类型定义，与 server/src/socket/hub.js 保持一致
export type Role = 'agent' | 'master';

// 被控端注册返回
export interface RegisterResult {
  ok: boolean;
  deviceId?: number;
  code?: string;
  password?: string;
  passwordExpiresAt?: number;
  token?: string;
  iceServers?: RTCIceServer[];
  error?: string;
}

// 主控端连接返回
export interface ConnectResult {
  ok: boolean;
  roomId?: string;
  sessionId?: number;
  iceServers?: RTCIceServer[];
  peer?: { code: string; name: string; platform: string };
  error?: string;
}

// 信令包
export interface SignalPayload {
  roomId: string;
  type: 'offer' | 'answer' | 'candidate';
  data: any;
  from?: string;
}

// 输入事件（走 DataChannel，不经服务器）
export type InputEvent =
  | { t: 'm'; x: number; y: number } // 移动
  | { t: 'md'; x: number; y: number; b: 'left' | 'right' | 'middle' } // 按下
  | { t: 'mu'; x: number; y: number; b: 'left' | 'right' | 'middle' } // 抬起
  | { t: 'w'; x: number; y: number; dx: number; dy: number } // 滚轮
  | { t: 'kd'; code: string; key: string; ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }
  | { t: 'ku'; code: string; key: string; ctrl: boolean; alt: boolean; shift: boolean; meta: boolean };

// 文件传输控制帧
export interface FileMeta {
  kind: 'meta';
  name: string;
  size: number;
  type: string;
}
export interface FileChunk {
  kind: 'chunk';
  data: ArrayBuffer;
}
export interface FileDone {
  kind: 'done';
}
export type FileFrame = FileMeta | FileChunk | FileDone;

declare global {
  interface Window {
    // Electron preload 注入的桥，浏览器环境为 undefined
    remoteDeskApi?: {
      platform: string;
      input: (evt: InputEvent) => void;
      saveFile: (name: string, buffer: ArrayBuffer) => Promise<string>;
      setPrivacyScreen: (on: boolean, text?: string) => void;
      // 整段文本输入（桌面端用剪贴板+粘贴实现，支持中文）
      typeText?: (text: string) => void;
      // 枚举可共享的屏幕，返回 id + 名称
      listDisplays?: () => Promise<Array<{ id: string; name: string; primary: boolean }>>;
      // 切换被共享的屏幕
      setDisplay?: (id: string) => Promise<boolean>;
      quit: () => void;
    };
  }
}