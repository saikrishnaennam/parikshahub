FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/allocation-admit/package.json services/allocation-admit/
RUN npm install --workspace=@pariksha/shared --workspace=@pariksha/allocation-admit --ignore-scripts
COPY packages/shared packages/shared
COPY services/allocation-admit services/allocation-admit
RUN npm run build --workspace=@pariksha/shared && npm run build --workspace=@pariksha/allocation-admit

FROM node:22-alpine
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/services/allocation-admit/dist ./services/allocation-admit/dist
COPY --from=builder /app/services/allocation-admit/migrations ./services/allocation-admit/migrations
COPY --from=builder /app/services/allocation-admit/package.json ./services/allocation-admit/
CMD ["node", "services/allocation-admit/dist/index.js"]
