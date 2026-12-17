FROM node:26.14-bookworm-slim AS build

WORKDIR /build

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

RUN node -e "const { readFileSync, writeFileSync } = require('node:fs'); const { join } = require('node:path'); const manifest = require('node:module').findPackageJSON('@opencode/server', join(process.cwd(), 'server.js')); if (manifest === undefined) throw new Error('cannot locate @opencode/server'); writeFileSync('version.json', JSON.stringify({ opencodeVersion: JSON.parse(readFileSync(manifest, 'utf8')).version }));" \
  && node -e "const { readFileSync } = require('node:fs'); const { opencodeVersion } = JSON.parse(readFileSync('version.json', 'utf8')); if (typeof opencodeVersion !== 'string' || !/^\d+\.\d+\.\d+/.test(opencodeVersion)) throw new Error('invalid opencodeVersion: ' + opencodeVersion);"

COPY tsconfig.json ./
COPY src ./src
RUN npm run build \
  && test -f dist/guard/index.js \
  && test -f dist/guard/package.json \
  && test -f dist/plugins/guard/index.js \
  && test -f dist/plugins/guard/package.json \
  && test -f dist/plugins/git-tools/index.js \
  && test -f dist/plugins/git-tools/package.json \
  && test -f dist/broker/client.js \
  && test -f dist/broker/sidecar.js \
  && test -f dist/broker/worker.js \
  && test -f dist/plugins/broker/index.js \
  && test -f dist/plugins/broker/package.json \
  && test -f dist/server.js \
  && test -f dist/proxy.js \
  && test -f dist/control.js \
  && test -f dist/capabilityState.js \
  && test -f dist/handshake.js \
  && test -f dist/repoCapture.js
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:26.14-bookworm-slim

ARG FOUNDRY_UID=1000
ARG FOUNDRY_GID=1000

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates ripgrep \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g pnpm@9.15.9 --ignore-scripts --no-audit --no-fund \
  && npm cache clean --force \
  && (getent group "${FOUNDRY_GID}" >/dev/null || groupadd --gid "${FOUNDRY_GID}" foundry) \
  && useradd --uid "${FOUNDRY_UID}" --gid "${FOUNDRY_GID}" --non-unique --create-home --home-dir /home/foundry --shell /usr/sbin/nologin foundry

WORKDIR /opt/foundry

COPY --from=build /build/dist/guard /opt/foundry/guard
COPY --from=build /build/dist/plugins/guard /opt/foundry/plugins/guard
COPY --from=build /build/dist/git-tools /opt/foundry/git-tools
COPY --from=build /build/dist/plugins/git-tools /opt/foundry/plugins/git-tools
COPY --from=build /build/dist/broker /opt/foundry/broker
COPY --from=build /build/dist/plugins/broker /opt/foundry/plugins/broker
COPY --from=build /build/dist/server.js /opt/foundry/server.js
COPY --from=build /build/dist/proxy.js /opt/foundry/proxy.js
COPY --from=build /build/dist/control.js /opt/foundry/control.js
COPY --from=build /build/dist/capabilityState.js /opt/foundry/capabilityState.js
COPY --from=build /build/dist/handshake.js /opt/foundry/handshake.js
COPY --from=build /build/dist/repoCapture.js /opt/foundry/repoCapture.js
COPY --from=build /build/dist/captureCli.js /opt/foundry/captureCli.js
COPY --from=build /build/node_modules /opt/foundry/node_modules
COPY --from=build /build/package.json /opt/foundry/package.json
COPY --from=build /build/version.json /opt/foundry/version.json
COPY config/curated /opt/foundry/config/curated

RUN test -f /opt/foundry/plugins/guard/index.js \
  && test -f /opt/foundry/guard/index.js \
  && test -f /opt/foundry/plugins/git-tools/index.js \
  && test -f /opt/foundry/plugins/git-tools/package.json \
  && test -f /opt/foundry/git-tools/index.js \
  && test -f /opt/foundry/broker/client.js \
  && test -f /opt/foundry/broker/sidecar.js \
  && test -f /opt/foundry/broker/worker.js \
  && test -f /opt/foundry/plugins/broker/index.js \
  && test -f /opt/foundry/plugins/broker/package.json \
  && test -f /opt/foundry/server.js \
  && test -f /opt/foundry/control.js \
  && test -f /opt/foundry/capabilityState.js \
  && test -f /opt/foundry/handshake.js \
  && test -f /opt/foundry/repoCapture.js \
  && test -f /opt/foundry/captureCli.js \
  && test -r /opt/foundry/version.json \
  && command -v rg \
  && command -v pnpm

ENV FOUNDRY_ROLE=agent \
    HOME=/home/foundry \
    XDG_CONFIG_HOME=/home/foundry/.config \
    XDG_DATA_HOME=/home/foundry/.local/share \
    XDG_CACHE_HOME=/home/foundry/.cache \
    XDG_STATE_HOME=/home/foundry/.local/state

USER foundry

ENTRYPOINT ["node", "/opt/foundry/server.js"]
