# 最小生产镜像：先构建前端，再由 Node 单进程托管 dist + 信令
FROM node:22-alpine AS web
WORKDIR /app/web
COPY web/package*.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:22-alpine
WORKDIR /app
# 服务端依赖（不含 devDependencies）
COPY server/package*.json ./server/
RUN cd server && npm ci --omit=dev
COPY server/ ./server/
# 构建好的前端产物
COPY --from=web /app/web/dist ./web/dist

ENV PORT=7100
EXPOSE 7100
WORKDIR /app/server
CMD ["node", "src/index.js"]