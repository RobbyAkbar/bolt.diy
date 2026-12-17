FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# Mount points of the guards' socket volumes; a fresh named volume takes this ownership.
RUN mkdir /guard /deploy-guard && chown node:node /guard /deploy-guard
USER node
EXPOSE 7070
CMD ["node", "dist/server.js"]
