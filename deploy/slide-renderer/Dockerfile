FROM node:22-bookworm-slim
ARG ECHO_DEBIAN_MIRROR
RUN if [ -n "$ECHO_DEBIAN_MIRROR" ]; then \
      mirror="${ECHO_DEBIAN_MIRROR%/}"; \
      sed -i "s|http://deb.debian.org|${mirror%/debian}|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
    && apt-get update \
    && apt-get install -y --no-install-recommends libreoffice-impress libreoffice-writer fonts-noto-cjk fonts-liberation2 \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 0700 /run/echo-slides

COPY worker.mjs /app/worker.mjs
USER node
CMD ["node", "/app/worker.mjs"]
