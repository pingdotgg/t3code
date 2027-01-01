# Answers CabriCode's signed sandbox requests with containers on this host's Docker.
FROM node:26-alpine
RUN apk add --no-cache docker-cli
WORKDIR /app
COPY server.ts ./
# Root, because only root and the host's `docker` group may open the mounted Docker socket.
CMD ["node", "server.ts"]
