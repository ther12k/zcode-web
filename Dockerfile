# zcode-web server image.
#
# The ZCode CLI bundle (zcode.cjs) is NOT redistributable and is therefore NOT
# in this repo. Either:
#   a) copy it to ./cli/zcode.cjs before building (it gets baked in), or
#   b) mount it at runtime:  ./cli/zcode.cjs:/opt/zcode/zcode.cjs:ro
# Get it from a local ZCode Desktop install, e.g. /opt/ZCode/resources/glm/zcode.cjs

# ZWUI-003: build the modern UI into the image; the legacy vanilla UI ships
# alongside as the rollback surface (ZCODE_UI=legacy at runtime).
FROM node:24-slim AS webbuild
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:24-slim

# python3: ZWUI-105 project-shell PTY helper (stdlib pty, no native deps)
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep ca-certificates procps python3 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public
COPY --from=webbuild /web/dist ./web/dist

# CLI bundle staging (cli/ contains at least a README; zcode.cjs is optional)
# CLI >= 0.16.9 also REQUIRES the builtin provider config staged at
# /opt/zcode/provider/zcode-builtin.json (looked up next to the bundle) —
# without it every prompt job exits at boot ("无法定位 CLI ZCode Built-in
# Provider Config").
RUN mkdir -p /opt/zcode /data/zcode /data/workspace
COPY cli/ /opt/zcode-staging/
RUN if [ -f /opt/zcode-staging/zcode.cjs ]; then mv /opt/zcode-staging/zcode.cjs /opt/zcode/zcode.cjs; fi \
 && if [ -f /opt/zcode-staging/provider/zcode-builtin.json ]; then mkdir -p /opt/zcode/provider && mv /opt/zcode-staging/provider/zcode-builtin.json /opt/zcode/provider/zcode-builtin.json; fi \
# dynamic-workflows skill (Apache-2.0, committed in cli/skills): seeds the
# user scope for bare `docker run` (an EMPTY first volume inherits it; the
# compose setup bind-mounts it over instead). CreateWorkflow refuses to run
# until the skill is loadable.
 && if [ -d /opt/zcode-staging/skills ]; then mkdir -p /data/zcode/skills && cp -r /opt/zcode-staging/skills/. /data/zcode/skills/; fi \
 && rm -rf /opt/zcode-staging

# The CLI stores its state in ~/.zcode — point it at the data volume.
RUN ln -s /data/zcode /root/.zcode

ENV NODE_ENV=production \
    PORT=3000 \
    ZCODE_UI=modern \
    ZCODE_CLI_ENTRY=/opt/zcode/zcode.cjs \
    ZCODE_HOME=/data/zcode \
    ZCODE_WORKSPACE_ROOT=/data/workspace

VOLUME ["/data/zcode", "/data/workspace"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "const h={'authorization':'Bearer '+process.env.ZCODE_WEB_TOKEN};fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health',{headers:h}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
