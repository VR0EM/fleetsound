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

# Pinned go-librespot (Spotify Connect, GPL-3.0, unmodified release binary; source:
# github.com/devgianlu/go-librespot). Its libraries are linked in, so nothing else is needed.
ARG GO_LIBRESPOT_VERSION=0.10.8
RUN set -e; \
    case "$(dpkg --print-architecture)" in \
      amd64) file=x86_64; sum=e6998d8b8f37d759f649677f67559988e6a1bef858b7ed16a1efb9cb2e6c817e ;; \
      arm64) file=arm64;  sum=eb479598e2fc42654c10541621bb4762d20f3af751d9fe528836b63faa0a6444 ;; \
      *) echo "go-librespot has no release for this architecture"; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/go-librespot.tgz \
      "https://github.com/devgianlu/go-librespot/releases/download/v${GO_LIBRESPOT_VERSION}/go-librespot_linux_${file}.tar.gz"; \
    echo "${sum}  /tmp/go-librespot.tgz" | sha256sum -c -; \
    tar --no-same-owner -xzf /tmp/go-librespot.tgz -C /usr/local/bin go-librespot; \
    rm /tmp/go-librespot.tgz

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
