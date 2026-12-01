FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS frontend
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src/web ./src/web
COPY tsconfig.json ./
RUN npm run build:web

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
RUN apt-get update && apt-get install --yes --no-install-recommends git ca-certificates lsof \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY src ./src
COPY --from=frontend /app/dist/web ./dist/web
RUN install -d -m 0700 -o node -g node /var/lib/harness
USER node
ENV NODE_ENV=production
CMD ["node", "src/main.ts"]
