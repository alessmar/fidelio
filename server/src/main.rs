// SPDX-License-Identifier: GPL-2.0-only
// fidelio: the cards API (axum) on SQLite, plus the built frontend as static files. One process, one thread.
// Request bodies are parsed by SQLite's JSON functions and validated by the table's CHECK constraints.
use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::middleware::map_response;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use rusqlite::{Connection, ErrorCode, ffi};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio::signal::unix::{SignalKind, signal};
use tower_http::services::ServeDir;

static DB: OnceLock<Mutex<Connection>> = OnceLock::new();

// Formats are bwip-js symbology ids: everything the frontend's scanner can read.
macro_rules! cards_columns {
    () => {
        "(id INTEGER PRIMARY KEY,
          name TEXT NOT NULL CHECK (typeof(name) = 'text' AND length(trim(name)) > 0),
          code TEXT NOT NULL CHECK (typeof(code) = 'text' AND length(trim(code)) > 0),
          format TEXT NOT NULL CHECK (format IN ('qrcode','code128','code39','code93','ean13','ean8','upca','upce',
            'interleaved2of5','rationalizedCodabar','pdf417','datamatrix','azteccode')),
          notes TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL DEFAULT (datetime('now')))"
    };
}
macro_rules! card_json {
    () => {
        "json_object('id',id,'name',name,'code',code,'format',format,'notes',notes)"
    };
}

// user_version 0 -> 1: rebuild the table to widen the format CHECK, keeping rows.
const MIGRATE_V1: &str = concat!(
    "BEGIN; CREATE TABLE cards_v1 ",
    cards_columns!(),
    "; INSERT INTO cards_v1 SELECT id, name, code, format, notes, created_at FROM cards;
    DROP TABLE cards; ALTER TABLE cards_v1 RENAME TO cards; PRAGMA user_version = 1; COMMIT;"
);
// ?1 = request body, ?2 = card id.
const SQL_LIST: &str = concat!(
    "SELECT coalesce(json_group_array(json(c)),'[]') FROM (SELECT ",
    card_json!(),
    " AS c FROM cards ORDER BY name COLLATE NOCASE)"
);
const SQL_CREATE: &str = concat!(
    "INSERT INTO cards (name, code, format, notes) VALUES (json_extract(?1,'$.name'), json_extract(?1,'$.code'),
      json_extract(?1,'$.format'), coalesce(json_extract(?1,'$.notes'),'')) RETURNING ",
    card_json!()
);
const SQL_UPDATE: &str = concat!(
    "UPDATE cards SET name = json_extract(?1,'$.name'), code = json_extract(?1,'$.code'),
      format = json_extract(?1,'$.format'), notes = coalesce(json_extract(?1,'$.notes'),'') WHERE id = ?2 RETURNING ",
    card_json!()
);
const SQL_DELETE: &str = "DELETE FROM cards WHERE id = ?2";

fn json(body: String) -> Response {
    ([(header::CONTENT_TYPE, "application/json")], body).into_response()
}

fn query(db: &Connection, sql: &str, body: Option<&str>, id: i64) -> rusqlite::Result<Option<String>> {
    let mut stmt = db.prepare_cached(sql)?;
    if let Some(body) = body {
        stmt.raw_bind_parameter(1, body)?;
    }
    if stmt.parameter_count() >= 2 {
        stmt.raw_bind_parameter(2, id)?;
    }
    let mut rows = stmt.raw_query();
    match rows.next()? {
        Some(row) => row.get(0).map(Some),
        None => Ok(None),
    }
}

/// Runs one statement: a returned row goes out as JSON, `empty` is sent when a change returns none.
fn run(sql: &str, body: Option<&[u8]>, id: i64, empty: Option<&str>) -> Response {
    let body = match body.map(std::str::from_utf8) {
        Some(Ok("") | Err(_)) => return StatusCode::BAD_REQUEST.into_response(),
        Some(Ok(b)) => Some(b),
        None => None,
    };
    let db = DB.get().expect("database is open").lock().unwrap_or_else(|e| e.into_inner());
    match query(&db, sql, body, id) {
        Ok(Some(row)) => json(row),
        // No row back: DELETE succeeded, or UPDATE matched nothing.
        Ok(None) if db.changes() > 0 => empty.map_or_else(|| StatusCode::OK.into_response(), |e| json(e.into())),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        // 422 tells the client the card number is already saved.
        Err(rusqlite::Error::SqliteFailure(e, _)) if e.code == ErrorCode::ConstraintViolation => {
            if e.extended_code.get() == ffi::SQLITE_CONSTRAINT_UNIQUE {
                StatusCode::UNPROCESSABLE_ENTITY.into_response()
            } else {
                StatusCode::BAD_REQUEST.into_response()
            }
        }
        // Malformed JSON surfaces as a plain SQLITE_ERROR.
        Err(rusqlite::Error::SqliteFailure(e, _)) if e.extended_code.get() == ffi::SQLITE_ERROR => {
            StatusCode::BAD_REQUEST.into_response()
        }
        Err(e) => {
            eprintln!("fidelio: {e}");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn by_id(method: Method, Path(id): Path<String>, body: Bytes) -> Response {
    let id = match id.parse::<i64>() {
        Ok(id) if id > 0 => id,
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    match method {
        Method::PUT => run(SQL_UPDATE, Some(&body), id, None),
        Method::DELETE => run(SQL_DELETE, None, id, Some("{}")),
        _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
    }
}

async fn no_store(mut r: Response) -> Response {
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

fn app(web_root: &str) -> Router {
    Router::new()
        .route("/api/cards", get(|| async { run(SQL_LIST, None, 0, None) }).post(|b: Bytes| async move { run(SQL_CREATE, Some(&b), 0, None) }))
        .route("/api/cards/{id}", any(by_id))
        .route_layer(map_response(no_store))
        .layer(DefaultBodyLimit::max(64 * 1024))
        .fallback_service(ServeDir::new(web_root))
}

fn env_or(name: &str, fallback: &str) -> String {
    std::env::var(name).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| fallback.into())
}

fn die(msg: String) -> ! {
    eprintln!("fidelio: {msg}");
    std::process::exit(1)
}

fn open(path: &str) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.query_row("PRAGMA journal_mode=WAL", [], |_| Ok(()))?;
    db.execute_batch(concat!("CREATE TABLE IF NOT EXISTS cards ", cards_columns!()))?;
    if db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))? == 0 {
        if let Err(e) = db.execute_batch(MIGRATE_V1) {
            let _ = db.execute_batch("ROLLBACK");
            return Err(e);
        }
    }
    Ok(db)
}

/// `fidelio --health`, the Docker HEALTHCHECK: asks the running server for the card list, as the app does, so a
/// server that is up but stuck (no answer) or failing (database errors) is reported. Exit status 0 means healthy.
fn health() -> i32 {
    let addr = env_or("LISTEN", "localhost:8080").replace("0.0.0.0", "127.0.0.1").replace("[::]", "[::1]");
    let check = || -> std::io::Result<String> {
        let mut s = TcpStream::connect(&addr)?;
        s.set_read_timeout(Some(Duration::from_secs(4)))?;
        s.write_all(b"GET /api/cards HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
        let mut status = [0u8; 12]; // "HTTP/1.1 200"
        s.read_exact(&mut status)?;
        Ok(String::from_utf8_lossy(&status).into_owned())
    };
    match check() {
        Ok(status) if status.ends_with(" 200") => 0,
        Ok(status) => {
            eprintln!("fidelio: unhealthy: {addr} answered {status}");
            1
        }
        Err(e) => {
            eprintln!("fidelio: unhealthy: no answer from {addr}: {e}");
            1
        }
    }
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--health") {
        std::process::exit(health());
    }
    let path = env_or("DB_PATH", "loyalty.db");
    let db = open(&path).unwrap_or_else(|e| die(format!("cannot open or migrate database {path}: {e}")));
    // After the migration, which rebuilds the table. Fails only if duplicates already exist.
    db.execute_batch("CREATE UNIQUE INDEX IF NOT EXISTS cards_code ON cards(trim(code))")
        .unwrap_or_else(|e| die(format!("database {path} has two cards with the same number; delete one: {e}")));
    let _ = DB.set(Mutex::new(db));

    let web_root = env_or("WEB_ROOT", "../web/dist");
    if !std::path::Path::new(&web_root).is_dir() {
        die(format!("cannot find the frontend in {web_root}"));
    }
    let listen = env_or("LISTEN", "localhost:8080");

    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("tokio runtime");
    rt.block_on(async {
        let listener = tokio::net::TcpListener::bind(&listen).await.unwrap_or_else(|e| die(format!("cannot listen on {listen}: {e}")));
        // As PID 1 in a container SIGTERM is otherwise ignored, and `docker stop` waits 10 s. SQLite is crash-safe.
        let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
        tokio::spawn(async move {
            term.recv().await;
            std::process::exit(0)
        });
        eprintln!("fidelio: listening on {listen}");
        axum::serve(listener, app(&web_root)).await.expect("server");
    });
}
