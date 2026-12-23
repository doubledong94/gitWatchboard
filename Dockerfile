FROM node:22-alpine

RUN apk add --no-cache git openssh-client ripgrep tini

WORKDIR /app
COPY package.json server.js ./
COPY public ./public

ENV NODE_ENV=production
ENV PORT=4173
EXPOSE 4173

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
