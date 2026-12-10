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
