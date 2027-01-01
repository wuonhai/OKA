# Stage 1: Build React/Vite/Tailwind frontend + offline PDF.js assets
FROM node:22-bookworm-slim AS web-builder
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
COPY web/scripts ./scripts
RUN npm ci
COPY web ./
RUN npm run build

# Stage 2: Build pure-Go oka-server and stage the exact Go toolchain for runtime
FROM golang:bookworm AS go-builder
ENV GOTOOLCHAIN=auto CGO_ENABLED=0 GOOS=linux GOARCH=amd64
WORKDIR /src/backend
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend ./
RUN go build -ldflags="-s -w" -o /out/oka-server ./cmd/oka-server \
    && cp -a "$(go env GOROOT)" /out/go-toolchain

# Stage 3: Full runtime image (Bubblewrap + Python 3 + Node.js 22 + Go + SQLite + psql)
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
        bubblewrap \
        python3 \
        python3-pip \
        python3-venv \
        sqlite3 \
        postgresql-client \
        git \
        curl \
        jq \
        ca-certificates \
        tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 1000 oka \
    && useradd -u 1000 -g 1000 -m -s /bin/bash oka \
    && mkdir -p /app/web/dist /data /config \
    && chown -R 1000:1000 /app /data /config

# Copy Node.js 22 LTS runtime (node + npm + npx)
COPY --from=web-builder /usr/local/bin/node /usr/local/bin/node
COPY --from=web-builder /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# Copy Go toolchain matching backend/go.mod
COPY --from=go-builder /out/go-toolchain /usr/local/go

# Copy compiled oka-server binary and built static frontend
COPY --from=go-builder /out/oka-server /usr/local/bin/oka-server
COPY --from=web-builder /src/web/dist /app/web/dist
RUN chown -R 1000:1000 /app/web/dist

ENV PATH="/usr/local/go/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

USER 1000:1000
WORKDIR /data
EXPOSE 7788

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS http://127.0.0.1:7788/health || exit 1

ENTRYPOINT ["/usr/local/bin/oka-server"]
CMD ["--release", "--config", "/config/config.toml"]
