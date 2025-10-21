# syntax=docker/dockerfile:1
FROM node:20-slim AS builder
WORKDIR /app
COPY package.json tsconfig.json vitest.config.ts ./
COPY .env.example ./
RUN npm install
COPY src ./src
COPY test ./test
RUN npm run build && npm prune --production

FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/mcp.json ./
CMD ["node", "--enable-source-maps", "dist/index.js"]
