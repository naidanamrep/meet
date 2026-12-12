# VCall: image kecil (Node 22 Alpine, satu dependensi). Cara pakai ada di README bagian Docker.
FROM node:22-alpine
LABEL org.opencontainers.image.title="VCall" \
      org.opencontainers.image.description="Video call ringan antar HP dengan login Google" \
      org.opencontainers.image.source="https://github.com/naidanamrep/meet" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js push.js ./
COPY public ./public
RUN mkdir -p /app/data && chown node:node /app/data
USER node
ENV PORT=3000 DATA_DIR=/app/data
EXPOSE 3000
VOLUME ["/app/data"]
HEALTHCHECK --interval=60s --timeout=5s --start-period=10s CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "server.js"]
