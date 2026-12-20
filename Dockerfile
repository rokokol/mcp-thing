FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS base
WORKDIR /app
COPY package.json package-lock.json VERSION ./
RUN chmod 0644 package.json package-lock.json VERSION

FROM base AS build
RUN npm ci --ignore-scripts
COPY src/ src/
COPY scripts/ scripts/
RUN npm run build

FROM build AS verify
COPY tsconfig.json eslint.config.mjs SETUP.md compose.yaml ./
COPY adapters/ adapters/
COPY tests/ tests/
RUN npm run check

FROM base AS runtime
RUN npm ci --omit=dev --ignore-scripts && mkdir /data && chown node:node /data
COPY --from=build /app/src/server/ src/server/
COPY --from=build /app/src/domain/ src/domain/
COPY --from=build /app/src/storage/ src/storage/
COPY --from=build /app/dist/ dist/
RUN chmod -R a+rX src dist
USER node
ENV HOST=0.0.0.0 DATABASE_PATH=/data/state.sqlite
EXPOSE 8787
VOLUME ["/data"]
CMD ["node", "src/server/main.ts"]
