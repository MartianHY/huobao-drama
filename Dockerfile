# syntax=docker/dockerfile:1

# ===== 前端构建：Nuxt generate 产出静态站点 =====
FROM node:22-bookworm-slim AS frontend-build
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG NPM_FETCH_TIMEOUT=60000
ENV npm_config_registry=${NPM_REGISTRY} \
    npm_config_fetch_timeout=${NPM_FETCH_TIMEOUT} \
    npm_config_fetch_retries=2 \
    npm_config_fetch_retry_mintimeout=1000 \
    npm_config_fetch_retry_maxtimeout=10000
WORKDIR /build/frontend
COPY frontend/package.json frontend/package-lock.json ./
COPY docker/prepare-dependencies.cjs /build/prepare-dependencies.cjs
RUN --mount=type=cache,id=huobao-frontend-npm,target=/root/.npm \
    node /build/prepare-dependencies.cjs frontend \
  && npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run generate

# ===== 后端构建：安装依赖（含原生模块编译） =====
FROM node:22-bookworm AS backend-build
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG NPM_FETCH_TIMEOUT=60000
ENV npm_config_registry=${NPM_REGISTRY} \
    npm_config_fetch_timeout=${NPM_FETCH_TIMEOUT} \
    npm_config_fetch_retries=2 \
    npm_config_fetch_retry_mintimeout=1000 \
    npm_config_fetch_retry_maxtimeout=10000
WORKDIR /build/backend
COPY backend/package.json backend/package-lock.json ./
COPY docker/prepare-dependencies.cjs /build/prepare-dependencies.cjs
RUN --mount=type=cache,id=huobao-backend-npm,target=/root/.npm \
    node /build/prepare-dependencies.cjs backend \
  && npm install --package-lock-only --ignore-scripts --no-audit --no-fund \
  && npm ci --omit=dev --no-audit --no-fund
# 源码变动不再触发依赖重装；保留上一步生成的容器专用 package.json。
COPY backend/src ./src
COPY backend/tsconfig.json ./tsconfig.json

# ===== 运行时 =====
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=5679 \
    FFMPEG_BIN=/usr/bin/ffmpeg \
    FFPROBE_BIN=/usr/bin/ffprobe \
    HUOBAO_DATA_DIR=/app/data \
    SQLITE_PATH=/app/data/huobao.sqlite3 \
    WORKSPACE_PATH=/app/data/workspace \
    FRONTEND_DIST=/app/frontend-dist

# ffprobe-static 不包含 Linux ARM64 二进制；两个架构统一使用系统媒体工具。
# 主源默认使用清华镜像；安全更新保留官方源，可通过 APT_MIRROR 覆盖主源。
ARG APT_MIRROR=http://mirrors.tuna.tsinghua.edu.cn
ARG TARGETARCH
RUN --mount=type=cache,id=huobao-apt-cache-${TARGETARCH},target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=huobao-apt-lists-${TARGETARCH},target=/var/lib/apt/lists,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean \
  && sed -i -E "s|https?://deb[.]debian[.]org/debian/?$|${APT_MIRROR}/debian|g" /etc/apt/sources.list.d/debian.sources \
  && printf 'Acquire::Retries "2";\nAcquire::http::Timeout "30";\nAcquire::https::Timeout "30";\n' > /etc/apt/apt.conf.d/80huobao-network \
  && apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates

WORKDIR /app
COPY --from=backend-build /build/backend/src ./backend/src
COPY --from=backend-build /build/backend/node_modules ./backend/node_modules
COPY --from=backend-build /build/backend/package.json ./backend/package.json
COPY --from=backend-build /build/backend/tsconfig.json ./backend/tsconfig.json
# workspace 模板（skills/prompts），entrypoint copy-once 到数据卷后可在线编辑
COPY backend/workspace ./workspace-template
COPY --from=frontend-build /build/frontend/.output/public ./frontend-dist
COPY docker/entrypoint.sh ./entrypoint.sh
RUN chmod +x ./entrypoint.sh && mkdir -p /app/data

# 数据卷：SQLite + 生成的静态文件 + 可编辑 workspace
VOLUME ["/app/data"]
EXPOSE 5679

# 版本只影响镜像元数据，避免每次发布重装 FFmpeg 或重新复制依赖。
ARG HUOBAO_VERSION=dev
ENV HUOBAO_VERSION=${HUOBAO_VERSION}

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||5679)+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["./entrypoint.sh"]
