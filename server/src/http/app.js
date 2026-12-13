// HTTP 应用装配：中间件、路由、静态资源、统一错误处理
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Koa from 'koa';
import cors from '@koa/cors';
import bodyParser from 'koa-bodyparser';
import Router from '@koa/router';
import { config } from '../config.js';
import { adminRouter } from './routes/admin.js';
import { logger } from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 构建 Koa 应用
export function createApp() {
  const app = new Koa();

  // 跨域：开发阶段 Web 端跑在 5173，需要允许
  app.use(cors({ origin: (ctx) => ctx.get('origin') || '*', credentials: true }));

  // 请求体解析
  app.use(bodyParser({ jsonLimit: '2mb' }));

  // 访问日志（错误单独打）
  app.use(async (ctx, next) => {
    const start = Date.now();
    try {
      await next();
      if (ctx.status >= 400) {
        logger.warn(`${ctx.method} ${ctx.url} -> ${ctx.status} ${Date.now() - start}ms`);
      }
    } catch (err) {
      logger.error(`${ctx.method} ${ctx.url} 异常`, err);
      ctx.status = err.status || 500;
      ctx.body = { ok: false, error: err.message || '服务器内部错误' };
    }
  });

  // 健康检查
  const root = new Router();
  root.get('/api/ping', (ctx) => {
    ctx.body = { ok: true, service: 'remote-desk-server', ts: Date.now(), version: '1.0.0' };
  });
  app.use(root.routes()).use(root.allowedMethods());

  // 管理端路由
  app.use(adminRouter.routes()).use(adminRouter.allowedMethods());

  // 生产模式：若已构建 Web 产物则顺手托管，实现单进程部署
  const webDist = path.resolve(__dirname, '../../../web/dist');
  if (fs.existsSync(webDist)) {
    app.use(async (ctx, next) => {
      if (ctx.method !== 'GET' || ctx.path.startsWith('/api') || ctx.path.startsWith('/socket.io')) {
        return next();
      }
      // 静态文件命中则直接返回，否则回落到 index.html（前端路由）
      const rel = ctx.path === '/' ? 'index.html' : ctx.path.replace(/^\//, '');
      const file = path.join(webDist, rel);
      const target = fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(webDist, 'index.html');
      ctx.type = path.extname(target);
      ctx.body = fs.createReadStream(target);
    });
  }

  return app;
}