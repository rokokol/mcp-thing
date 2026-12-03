FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
COPY package.json package-lock.json ./
RUN chmod 0644 package.json package-lock.json \
    && npm ci --omit=dev --ignore-scripts \
    && mkdir /data && chown node:node /data
COPY server.mjs store.mjs watcher.mjs dashboard.html dashboard.js dashboard.css ./
RUN chmod 0644 server.mjs store.mjs watcher.mjs dashboard.html dashboard.js dashboard.css
USER node
ENV HOST=0.0.0.0 DATABASE_PATH=/data/state.sqlite
EXPOSE 8787
VOLUME ["/data"]
CMD ["node", "server.mjs"]
