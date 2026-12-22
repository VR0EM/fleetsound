# FleetSound — lightweight headless image.
# No Chromium, no Electron, no Xvfb, no noVNC, no PulseAudio.

FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg python3 ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# Pinned yt-dlp release, verified against its published SHA2-256SUMS.
# To upgrade: change the version and the checksum together.
ARG YT_DLP_VERSION=2026.12.12
ARG YT_DLP_SHA256=64dc23fcd1838b1c085d20b4e60c63add7d8847f93348f58f28dc91ddf9a07cf
RUN curl -fsSL -o /usr/local/bin/yt-dlp \
      "https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}/yt-dlp" \
    && echo "${YT_DLP_SHA256}  /usr/local/bin/yt-dlp" | sha256sum -c - \
    && chmod 755 /usr/local/bin/yt-dlp

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public

# The image's built-in "node" user (uid 1000) owns /data, matching most host users.
RUN mkdir -p /data && chown node:node /data
USER node

ENV PORT=3080
EXPOSE 3080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "src/server.js"]
