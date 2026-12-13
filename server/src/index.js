// 服务入口：初始化数据库 → 装配 HTTP → 挂载 Socket.IO → 监听端口
import http from 'node:http';
import { Server } from 'socket.io';
import { config } from './config.js';
import { initDb, deviceRepo } from './db.js';
import { createApp } from './http/app.js';
import { registerSocket } from './socket/hub.js';
import { logger } from './utils/logger.js';

// 1. 初始化数据库（建表 + 清理上次进程留下的在线状态）
initDb();
deviceRepo.resetOnlineState();

// 2. 装配 HTTP 应用
const app = createApp();
const server = http.createServer(app.callback());

// 3. 挂载 Socket.IO（与 HTTP 共用端口，部署简单）
const io = new Server(server, {
  // 信令消息很小，限制 1MB 防止被塞大包
  maxHttpBufferSize: 1e6,
  cors: { origin: '*', methods: ['GET', 'POST'] },
  // 心跳参数：25s 探测、20s 未响应判定断开
  pingInterval: 25000,
  pingTimeout: 20000,
});
registerSocket(io);

// 4. 启动监听
server.listen(config.port, config.host, () => {
  logger.info(`remote-desk-server 已启动 http://${config.host}:${config.port}`);
  logger.info(`数据库文件：${config.dbFile}`);
  logger.info(`管理端账号：${config.adminUser}`);
});

// 5. 优雅退出：关闭连接后释放端口
function shutdown(signal) {
  logger.warn(`收到 ${signal}，正在关闭服务...`);
  io.close();
  server.close(() => process.exit(0));
  // 兜底：5 秒内没关完就强退，避免部署脚本卡死
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

export { server, io };