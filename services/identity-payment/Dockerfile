FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/identity-payment/package.json services/identity-payment/
RUN npm install --workspace=@pariksha/shared --workspace=@pariksha/identity-payment --ignore-scripts
COPY packages/shared packages/shared
COPY services/identity-payment services/identity-payment
RUN npm run build --workspace=@pariksha/shared && npm run build --workspace=@pariksha/identity-payment

FROM node:22-alpine
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/services/identity-payment/dist ./services/identity-payment/dist
COPY --from=builder /app/services/identity-payment/migrations ./services/identity-payment/migrations
COPY --from=builder /app/services/identity-payment/package.json ./services/identity-payment/
CMD ["node", "services/identity-payment/dist/index.js"]
