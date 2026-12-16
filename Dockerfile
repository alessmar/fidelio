# Base images are pinned by sha256 digest (the tag is kept for readability), as in tinycron.
# Runtime image: distroless static (CA bundle, time zone data, /etc/passwd with nobody) plus glibc and exactly
# the shared libraries the server links to, copied from the Debian release it is built on (both bookworm).

# Frontend. web/public/logos/ is not in Git: logos present in the build context are included, otherwise
# the app shows each store's initials.
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
# The outbox tests run here, so CI fails when they do (Node 22.18+ runs TypeScript directly).
RUN npm test && npm run build

# Server: Rust, with SQLite compiled in (no TLS); the API self-check must pass. curl is only for the self-check.
FROM rust:1-slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc AS build
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
COPY server/ /src/server/
RUN cd /src/server && cargo build --release --locked && ./test.sh

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS rootfs
COPY --from=build /src/server/target/release/fidelio /out/usr/local/bin/fidelio
COPY --from=web /web/dist/ /out/usr/local/share/fidelio/web/
RUN set -e; L=/out/lib/x86_64-linux-gnu; mkdir -p $L /out/lib64 /out/data; \
    # glibc and every library the server links to, plus libgcc_s that Rust and glibc need for unwinding \
    { ldd /out/usr/local/bin/fidelio | awk '/=> \//{print $3}'; ls /lib/x86_64-linux-gnu/libgcc_s.so.1; } \
      | sort -u | while read l; do cp -L "$l" $L/; done; \
    cp -L /lib64/ld-linux-x86-64.so.2 $L/; ln -s ../lib/x86_64-linux-gnu/ld-linux-x86-64.so.2 /out/lib64/ld-linux-x86-64.so.2; \
    chown 65534:65534 /out/data

FROM gcr.io/distroless/static-debian12@sha256:d75cdd72874d4790092fcb1b058493ecf6bb5bf2b2b897045b00ff01d91843f2
COPY --from=rootfs /out/ /
ENV LISTEN=0.0.0.0:8080 DB_PATH=/data/fidelio.db WEB_ROOT=/usr/local/share/fidelio/web
VOLUME /data
USER 65534:65534
EXPOSE 8080
# Shows the container as unhealthy in Portainer when the server stops answering (Docker alone does not restart it).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["fidelio", "--health"]
CMD ["fidelio"]
