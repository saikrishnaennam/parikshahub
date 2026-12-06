FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/simulators/package.json services/simulators/
RUN npm install --workspace=@pariksha/shared --workspace=@pariksha/simulators --ignore-scripts
COPY packages/shared packages/shared
COPY services/simulators services/simulators
RUN npm run build --workspace=@pariksha/shared && npm run build --workspace=@pariksha/simulators

FROM node:22-alpine
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/services/simulators/dist ./services/simulators/dist
COPY --from=builder /app/services/simulators/package.json ./services/simulators/
CMD ["node", "services/simulators/dist/index.js"]
