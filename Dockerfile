##########################
##  Create build image  ##
##########################
FROM node:24-alpine AS build_image

# Set our working directory to /app
WORKDIR /app

# Install OpenSSL for Prisma and build tools for the native SQLite driver.
RUN apk add --no-cache openssl python3 make g++

# Copy only the package.json files to utilize layer cache
COPY package*.json /app/

# Install node dependencies. `npm ci` rather than `npm install` so the image is
# built from the same dependency tree CI tested against; `npm install` is free to
# resolve differently, which would let a green CI ship an image nobody has run.
#
# --ignore-scripts because only package*.json exists at this layer: the postinstall
# and prepare scripts live in scripts/ and .husky/, which are copied later (or, for
# .husky, not at all). Neither is wanted here anyway — `npm run build` below runs
# `prisma generate` explicitly, and git hooks are meaningless in an image.
RUN npm ci --ignore-scripts && npm rebuild better-sqlite3

# Copy over necessary source/configs
COPY tsconfig.json prisma.config.ts /app/
COPY src/ /app/src/

# Generate the prisma interface, then compile our code from TS to JS
RUN npm run build

# Remove development/buildtime modules
RUN npm prune --omit=dev

##########################
## Create runtime image ##
##########################
FROM node:24-alpine AS runtime_image

# Set our working directory to /app
WORKDIR /app

# Install openssl for prisma
RUN apk add --no-cache openssl

COPY --from=build_image /app/package*.json /app/
COPY --from=build_image /app/node_modules /app/node_modules
COPY --from=build_image /app/build /app/build
# `prisma migrate deploy` runs on every container start and reads exactly these
# configuration, URL helper, schema and migrations. The rest of src/prisma runs
# in its compiled form from /app/build.
COPY --from=build_image /app/prisma.config.ts /app/
COPY --from=build_image /app/src/prisma/schema.prisma /app/src/prisma/
COPY --from=build_image /app/src/prisma/sqlite-url.ts /app/src/prisma/
COPY --from=build_image /app/src/prisma/migrations /app/src/prisma/migrations

# src/lib/gameData/*.json is deliberately not copied. resolveJsonModule makes
# tsc emit those files into build/lib/gameData/ alongside the code that imports
# them, and the compiled `require("./items.json")` resolves there. Copying them
# under /app/src as well duplicated 600KB that nothing reads.

COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

# Declared in this stage because ARG does not cross FROM. Release builds pass
# the semver with no leading v. npm start overwrites npm_package_* from
# package.json, so /version reads TUNNELQUESTBOT_VERSION instead.
# TUNNELQUESTBOT_BUILD_DATE is the UTC Docker build time, stamped by CI or
# `npm run compose`. Plain compose builds leave it empty.
ARG TUNNELQUESTBOT_VERSION=dev
ARG TUNNELQUESTBOT_BUILD_DATE=
ENV TUNNELQUESTBOT_VERSION=${TUNNELQUESTBOT_VERSION}
ENV TUNNELQUESTBOT_BUILD_DATE=${TUNNELQUESTBOT_BUILD_DATE}
LABEL org.opencontainers.image.version=${TUNNELQUESTBOT_VERSION}
LABEL org.opencontainers.image.created=${TUNNELQUESTBOT_BUILD_DATE}

CMD ["/app/docker-entrypoint.sh"]
