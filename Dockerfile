FROM node:22-alpine

WORKDIR /app

COPY --chown=node:node package.json bot.js ./

RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund

RUN mkdir -p /data && chown node:node /data

USER node

ENV NODE_ENV=production STATE_FILE=/data/state.json

CMD ["node", "bot.js"]