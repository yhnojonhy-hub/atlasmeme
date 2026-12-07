# syntax=docker/dockerfile:1.7
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# GHSA-3gc7-fjrx-p6mg: o SPL ainda depende de bigint-buffer sem patch.
# Exclui só o addon nativo antes de montar a imagem; o pacote oferece fallback JS.
RUN npm ci --no-fund \
    && find node_modules -name bigint_buffer.node -delete \
    && node -e "const b = require('bigint-buffer'); require('node:assert/strict').equal(b.toBigIntLE(b.toBufferLE(42n, 8)), 42n)"

FROM node:24-alpine AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json next.config.ts tsconfig.json ./
COPY src/ ./src/
COPY public/ ./public/
RUN npm run build

FROM node:24-alpine AS run
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3040 HOSTNAME=0.0.0.0 FAROL_DATA_DIR=/data
RUN addgroup -S farol && adduser -S farol -G farol && mkdir -p /data && chown farol:farol /data
COPY --from=build --chown=farol:farol /app/.next/standalone ./
COPY --from=build --chown=farol:farol /app/.next/static ./.next/static
COPY --from=build --chown=farol:farol /app/public ./public
COPY --chown=farol:farol deploy/seed/projects.json /seed/projects.json
COPY --chmod=0555 deploy/entrypoint.sh /entrypoint.sh
USER farol
EXPOSE 3040
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:3040/api/health?quick=1').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["sh", "/entrypoint.sh"]
CMD ["node", "server.js"]
