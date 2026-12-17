FROM python:3.12-slim AS base

ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/* \
    && git config --system --add safe.directory '*'

WORKDIR /workspace

FROM base AS dev

RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev lua5.4 \
    && rm -rf /var/lib/apt/lists/*

COPY pyproject.toml README.md LICENSE ./
COPY src ./src

RUN pip install --no-cache-dir -e ".[dev]"

CMD ["bash"]

FROM base AS runtime

COPY pyproject.toml README.md LICENSE ./
COPY src/arction ./src/arction

RUN pip install --no-cache-dir .

ENTRYPOINT ["arction"]

FROM node:22-slim AS web

WORKDIR /workspace/src/web-explorer

CMD ["bash"]

FROM node:22-slim AS web-builder

WORKDIR /build/web-explorer

COPY src/web-explorer/package.json src/web-explorer/package-lock.json ./
RUN npm ci

COPY src/web-explorer ./
ENV VITE_BASE_PATH=./
RUN npm run build && test -s dist/index.html

FROM runtime AS pages

COPY --from=web-builder /build/web-explorer/dist /opt/arction/web-explorer-dist
COPY scripts/build-pages-site.sh /usr/local/bin/arction-build-pages
RUN chmod +x /usr/local/bin/arction-build-pages

ENTRYPOINT ["arction-build-pages"]
