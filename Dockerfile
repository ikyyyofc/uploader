FROM node:20-bookworm

ENV NODE_ENV=production \
    PORT=3000 \
    DISPLAY=:99

WORKDIR /usr/src/app

RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb xauth curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev \
    && npx playwright install --with-deps chromium \
    && npm cache clean --force

COPY . .
RUN chmod +x ./entrypoint.sh && mkdir -p ./undress-output ./undress-inbox

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/health || exit 1

ENTRYPOINT ["bash", "./entrypoint.sh"]
CMD ["node", "server.js"]
