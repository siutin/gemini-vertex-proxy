# gemini-vertex-proxy — Vertex/Gemini REST facade over CommandCode /alpha/generate.
# Runs with tsx (no build step); deps are small so a plain npm ci is fine.
FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --include=dev && npm cache clean --force

COPY src/ src/
COPY tsconfig.json ./

ENV NODE_ENV=production \
    CMD_PROXY_PORT=3456

EXPOSE 3456

USER node

CMD ["npx", "tsx", "src/server.ts"]
