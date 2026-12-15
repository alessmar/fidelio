# fidelio

[![CI](https://github.com/alessmar/fidelio/actions/workflows/ci.yml/badge.svg)](https://github.com/alessmar/fidelio/actions/workflows/ci.yml)

Stores personal loyalty cards and shows their barcode at the till. Add a card by scanning it with the phone camera; the barcode type is detected for you. It installs as a PWA and keeps working offline: it shows the last loaded cards, and cards added or changed offline are synced when the server is reachable again. A C server built on [Kore](https://kore.io) keeps the cards in SQLite and serves a React frontend built with the [Astryx](https://astryx.atmeta.com/) design system.

There is no authentication: run it only behind your tailnet.

## Requirements

- gcc, make, git
- `libsqlite3-dev`
- Node.js 20.19+ for the frontend (the Astryx CLI itself needs Node 22.13+, only for adding themes or reading component docs)

## Run with Docker

```sh
docker compose up -d --build
```

Or use the published image, built by CI and pushed to GitHub Container Registry on every push to `main` (`latest`) and on version tags (`v1.2.3`):

```sh
docker run -d --name fidelio --restart unless-stopped -p 127.0.0.1:8080:8080 -v fidelio-data:/data ghcr.io/alessmar/fidelio:latest
```

CI builds the image (running the API self-check), then runs `tests/smoke.sh` against it before publishing.

The app is then at http://localhost:8080, with the cards in the `fidelio-data` volume. There is no login, so the port is published on the loopback address; set `BIND_ADDRESS` (e.g. `BIND_ADDRESS="$(tailscale ip -4)"`) to bind another address, and `PORT` to use another host port. Store logos in `web/public/logos/` at build time are included in the image.

To move an existing database into the volume: take a consistent copy (a plain `cp` can miss changes still in the `-wal` file), then copy it in as `fidelio.db`, owned by the container's user (`nobody`, 65534):

```sh
sqlite3 server/loyalty.db ".backup /tmp/fidelio.db"
docker compose down
docker volume create fidelio-data
docker run --rm -v fidelio-data:/data -v /tmp/fidelio.db:/in.db:ro busybox \
  sh -c 'cp /in.db /data/fidelio.db && chown -R 65534:65534 /data'
docker compose up -d
```

## Build and run

```sh
cd web && npm install && npm run build && cd ..
cd server && make && ./loyalty-server
```

`make` clones Kore 4.3.0 into `server/vendor/` and builds it into the binary, without TLS (`tailscale serve` provides HTTPS). The server runs two worker processes; if one dies, Kore starts a new one. The app is then at http://localhost:8080.

Settings come from environment variables:

| Variable   | Default           | Meaning                                    |
|------------|-------------------|--------------------------------------------|
| `LISTEN`   | `localhost:8080`  | Address to bind, e.g. your tailnet IP:8080 |
| `DB_PATH`  | `loyalty.db`      | SQLite database file, created on start     |
| `WEB_ROOT` | `../web/dist`     | Built frontend to serve                    |

To use it from your phone, keep the default address and run `tailscale serve 8080`. The camera and app installation need HTTPS, which `tailscale serve` provides; a plain `http://100.x.y.z:8080` address will show the cards but cannot scan or install.

To install: open the `https://<machine>.<tailnet>.ts.net` address, then use Add to Home Screen (iOS Safari) or Install app (Android Chrome).

## Development

```sh
cd server && make run          # API on :8080
cd web && npm run dev          # Vite on :5173, proxies /api to :8080
cd server && make test         # API self-check on a throwaway database
cd web && npm test             # offline sync tests (Node 22.18+)
```

## Store list

The store picker offers the chains in `web/src/stores.json` (name and website). Each store's logo is `web/public/logos/<website>.png` (a square PNG, 128 px or larger), for example `esselunga.it.png`. The logos are the brands' own icons, so they are not part of this repository: add your own, then rebuild. A store without a logo shows its initials.

## API

All bodies are JSON: `{"name", "code", "format", "notes"}`. `format` is a bwip-js symbology id, set by the frontend from the scan: one of `qrcode`, `code128`, `code39`, `code93`, `ean13`, `ean8`, `upca`, `upce`, `interleaved2of5`, `rationalizedCodabar`, `pdf417`, `datamatrix`, `azteccode`.

| Method   | Path              | Result                               |
|----------|-------------------|--------------------------------------|
| `GET`    | `/api/cards`      | All cards, sorted by name            |
| `POST`   | `/api/cards`      | Creates a card, returns it           |
| `PUT`    | `/api/cards/<id>` | Replaces a card, returns it (404 if missing) |
| `DELETE` | `/api/cards/<id>` | Deletes a card (404 if missing)      |

Invalid input (empty name or code, unknown format, malformed JSON) returns 400. Validation lives in the table's `CHECK` constraints.

## Backup

The whole state is the SQLite file. With the server running, copy it safely with:

```sh
sqlite3 loyalty.db ".backup loyalty-backup.db"
```

## License

GPL-2.0.
