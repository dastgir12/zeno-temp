# Xeno API. No browser, no Chromium: all X traffic is plain HTTP through the
# cycletls sidecar, which npm installs as a prebuilt Go binary.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/api/package.json packages/api/
COPY packages/x-client/package.json packages/x-client/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-slim
ENV NODE_ENV=production
# The cycletls Go sidecar verifies TLS against the OS trust store, which the
# slim image omits. Without it every impersonated request fails the handshake
# ("x509: certificate signed by unknown authority") and silently falls back to
# undici, whose fingerprint Cloudflare blocks on x.com's login endpoints.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/api/package.json ./packages/api/
COPY --from=build /app/packages/api/dist ./packages/api/dist
COPY --from=build /app/packages/api/console ./packages/api/console
COPY --from=build /app/packages/x-client/package.json ./packages/x-client/
COPY --from=build /app/packages/x-client/dist ./packages/x-client/dist
EXPOSE 3002
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3002/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "packages/api/dist/index.js"]
