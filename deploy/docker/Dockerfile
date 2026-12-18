# Nova Agent Container (Rich Tool Image)
# Persistent per-bot execution environment: Node 24, Python 3, Chromium (CDP),
# LibreOffice headless, pandoc, poppler, ffmpeg, imagemagick, ripgrep, fd.

FROM node:24-slim

ARG NOVA_UID=1000
ARG NOVA_GID=1000

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    # Browser & fonts
    chromium \
    fonts-liberation \
    fonts-noto-color-emoji \
    fonts-noto-cjk \
    libgbm1 \
    libnss3 \
    libatk-bridge2.0-0 \
    libgtk-3-0 \
    libx11-xcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxrandr2 \
    libasound2 \
    libpangocairo-1.0-0 \
    libcups2 \
    libdrm2 \
    libxshmfence1 \
    # Python & build essentials
    python3 \
    python3-pip \
    python3-venv \
    build-essential \
    # Core CLI
    ca-certificates \
    curl \
    wget \
    git \
    jq \
    tree \
    file \
    less \
    patch \
    rsync \
    zip \
    unzip \
    procps \
    ripgrep \
    fd-find \
    # Multimedia & documents
    ffmpeg \
    imagemagick \
    poppler-utils \
    pandoc \
    libreoffice-writer \
    libreoffice-calc \
    libreoffice-impress \
    locales \
    && rm -rf /var/lib/apt/lists/* \
    && sed -i '/en_US.UTF-8/s/^# //' /etc/locale.gen && locale-gen \
    && ln -sf /usr/bin/fdfind /usr/local/bin/fd

ENV LANG=en_US.UTF-8
ENV LC_ALL=en_US.UTF-8
ENV PIP_BREAK_SYSTEM_PACKAGES=1
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV NOVA_CHROMIUM_CDP_HOST=127.0.0.1
ENV NOVA_CHROMIUM_CDP_PORT=9222
ENV PATH="/home/node/.local/bin:${PATH}"

RUN pip3 install --no-cache-dir python-docx openpyxl python-pptx pypdf

COPY entrypoint.sh /usr/local/bin/nova-entrypoint.sh
RUN groupmod -o -g "${NOVA_GID}" node \
    && usermod -o -u "${NOVA_UID}" node \
    && chmod +x /usr/local/bin/nova-entrypoint.sh \
    && mkdir -p /workspace /home/node/.cache /home/node/.local/bin \
    && chown -R node:node /workspace /home/node

USER node
WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/nova-entrypoint.sh"]
