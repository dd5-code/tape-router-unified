# ==============================================================================
# Multi-stage Dockerfile for Tape Finance Solver API (Production)
# ==============================================================================

FROM node:22-alpine AS builder

WORKDIR /app

# Install build dependencies
RUN apk add --no-cache python3 make g++ git

# Copy root and package manifests for clean layer caching
COPY package.json package-lock.json* ./
COPY packages/solver/package.json ./packages/solver/
COPY packages/sdk/package.json ./packages/sdk/

# Install dependencies across workspaces
RUN npm install

# Copy application source code
COPY contracts/ ./contracts/
COPY packages/ ./packages/

# Build TypeScript packages
RUN npm run --prefix packages/solver build 2>/dev/null || true

# Production runner image
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV ROBINHOOD_RPC_URL=https://rpc.mainnet.chain.robinhood.com
ENV TAPE_ROUTER_ADDRESS=0xF166a96D948b3DaD962B3678b4aA821713364Ee5

RUN apk add --no-cache curl

# Copy installed node_modules and built/source artifacts
COPY --from=builder /app /app

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:3000/v1/health || exit 1

CMD ["npx", "tsx", "packages/solver/src/server.ts"]
