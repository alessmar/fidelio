# fidelio

Stores personal loyalty cards and shows their barcode at the till. Add a card by scanning it with the phone camera; the barcode type is detected for you. It installs as a PWA and keeps working offline: it shows the last loaded cards, and cards added or changed offline are synced when the server is reachable again. A C server built on [lwan](https://lwan.ws) keeps the cards in SQLite and serves a React frontend built with the [Astryx](https://astryx.atmeta.com/) design system.

There is no authentication: run it only behind your tailnet.

## Requirements

- gcc, cmake, git, pkg-config
- `libsqlite3-dev`, `zlib1g-dev` (lwan also picks up `libbrotli-dev` / `libdeflate-dev` when present)
- Node.js 20.19+ for the frontend (the Astryx CLI itself needs Node 22.13+, only for adding themes or reading component docs)

## Build and run

```sh
cd web && npm install && npm run build && cd ..
cd server && make && ./loyalty-server
```

`make` clones lwan v0.7 into `server/vendor/` and links it statically. The app is then at http://localhost:8080.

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

GPL-2.0, like lwan.
