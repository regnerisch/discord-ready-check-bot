FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY locales ./locales
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
RUN install -d -o node -g node /app/data && touch /app/data/.keep
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/locales ./locales
COPY assets ./assets
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/ready-check-entrypoint.sh
ENTRYPOINT ["/usr/local/bin/ready-check-entrypoint.sh"]
CMD ["node", "dist/index.js"]
