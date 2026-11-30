# ==============================================================================
# Standalone Dockerfile for packages/solver
# ==============================================================================

FROM node:22-alpine AS runner

WORKDIR /app

RUN apk add --no-cache curl python3 make g++

COPY package.json package-lock.json* ./
RUN npm install

COPY . .

ENV NODE_ENV=production
ENV PORT=3000
ENV ROBINHOOD_RPC_URL=https://rpc.mainnet.chain.robinhood.com
ENV TAPE_ROUTER_ADDRESS=0xF166a96D948b3DaD962B3678b4aA821713364Ee5

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:3000/v1/health || exit 1

CMD ["npx", "tsx", "src/server.ts"]
