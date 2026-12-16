FROM node:22-alpine AS build
WORKDIR /app/sdk
COPY sdk/package.json sdk/tsconfig.json ./
COPY sdk/src ./src
RUN npm install && npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app/sdk
COPY --from=build /app/sdk/package.json ./
COPY --from=build /app/sdk/node_modules ./node_modules
COPY --from=build /app/sdk/dist ./dist
USER node
ENTRYPOINT ["node", "dist/mcp-cli.js"]
