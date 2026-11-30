use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::{Path as AxumPath, State};
use axum::http::{StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

const INDEX_HTML: &str = include_str!("../static/index.html");
const STYLES_CSS: &str = include_str!("../static/styles.css");
const APP_JS: &str = include_str!("../static/app.js");

#[derive(Clone)]
struct AppState {
    root_dir: PathBuf,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

#[derive(Serialize)]
struct InfoResponse {
    root_dir: String,
    rustc_version: String,
    toolchains: Vec<String>,
    has_rustfmt: bool,
}

#[derive(Serialize)]
struct FileEntry {
    name: String,
    size: u64,
    modified_ms: u128,
    lines: usize,
    has_nightly_feature: bool,
}

#[derive(Serialize)]
struct FileContentResponse {
    name: String,
    content: String,
    modified_ms: u128,
}

#[derive(Deserialize)]
struct SaveFileRequest {
    content: String,
}

#[derive(Deserialize)]
struct CreateFileRequest {
    name: String,
    content: Option<String>,
}

#[derive(Deserialize)]
struct RunRequest {
    code: String,
    edition: Option<String>,
    toolchain: Option<String>,
    release: Option<bool>,
}

#[derive(Serialize)]
struct RunResponse {
    success: bool,
    stage: String,
    compile_ms: u128,
    run_ms: u128,
    stdout: String,
    stderr: String,
    compiler_warnings: String,
    exit_code: Option<i32>,
    timed_out: bool,
}

#[derive(Deserialize)]
struct FormatRequest {
    code: String,
    edition: Option<String>,
}

#[derive(Serialize)]
struct FormatResponse {
    formatted: String,
}

fn api_error(status: StatusCode, msg: impl Into<String>) -> (StatusCode, Json<ErrorResponse>) {
    (status, Json(ErrorResponse { error: msg.into() }))
}

fn validate_filename(name: &str) -> Result<String, (StatusCode, Json<ErrorResponse>)> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(api_error(StatusCode::BAD_REQUEST, "Filename cannot be empty"));
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..") || trimmed.contains('\0') {
        return Err(api_error(StatusCode::BAD_REQUEST, "Invalid filename"));
    }
    if !trimmed.ends_with(".rs") {
        return Err(api_error(StatusCode::BAD_REQUEST, "Filename must end with .rs"));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "Filename may only contain letters, numbers, '-', '_', and '.'",
        ));
    }
    Ok(trimmed.to_string())
}

fn modified_ms(path: &Path) -> u128 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn resolve_root_dir() -> PathBuf {
    if let Ok(env_dir) = std::env::var("PLAYGROUND_DIR") {
        let p = PathBuf::from(env_dir);
        if p.is_dir() {
            return p.canonicalize().unwrap_or(p);
        }
    }

    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let has_rs_in_cwd = std::fs::read_dir(&cwd)
        .ok()
        .map(|rd| {
            rd.filter_map(Result::ok)
                .any(|e| e.path().extension().and_then(|s| s.to_str()) == Some("rs"))
        })
        .unwrap_or(false);

    if has_rs_in_cwd {
        return cwd.canonicalize().unwrap_or(cwd);
    }

    if let Some(parent) = cwd.parent() {
        let has_rs_in_parent = std::fs::read_dir(parent)
            .ok()
            .map(|rd| {
                rd.filter_map(Result::ok)
                    .any(|e| e.path().extension().and_then(|s| s.to_str()) == Some("rs"))
            })
            .unwrap_or(false);
        if has_rs_in_parent {
            return parent.canonicalize().unwrap_or_else(|_| parent.to_path_buf());
        }
    }

    cwd.canonicalize().unwrap_or(cwd)
}

async fn serve_index() -> Html<&'static str> {
    Html(INDEX_HTML)
}

async fn serve_css() -> Response {
    (
        [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
        STYLES_CSS,
    )
        .into_response()
}

async fn serve_js() -> Response {
    (
        [(header::CONTENT_TYPE, "application/javascript; charset=utf-8")],
        APP_JS,
    )
        .into_response()
}

async fn get_info(State(state): State<Arc<AppState>>) -> Json<InfoResponse> {
    let rustc_version = Command::new("rustc")
        .arg("--version")
        .output()
        .await
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_else(|| "rustc (unknown)".to_string());

    let mut toolchains = vec!["default".to_string()];
    if let Ok(output) = Command::new("rustup")
        .args(["toolchain", "list"])
        .output()
        .await
    {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            for line in text.lines() {
                if let Some(name) = line.split_whitespace().next() {
                    if name.starts_with("stable") && !toolchains.contains(&"stable".to_string()) {
                        toolchains.push("stable".to_string());
                    } else if name.starts_with("nightly")
                        && !toolchains.contains(&"nightly".to_string())
                    {
                        toolchains.push("nightly".to_string());
                    } else if name.starts_with("beta") && !toolchains.contains(&"beta".to_string())
                    {
                        toolchains.push("beta".to_string());
                    }
                }
            }
        }
    }

    let has_rustfmt = Command::new("rustfmt")
        .arg("--version")
        .output()
        .await
        .map(|o| o.status.success())
        .unwrap_or(false);

    Json(InfoResponse {
        root_dir: state.root_dir.display().to_string(),
        rustc_version,
        toolchains,
        has_rustfmt,
    })
}

async fn list_files(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<FileEntry>>, (StatusCode, Json<ErrorResponse>)> {
    let mut entries = Vec::new();
    let rd = std::fs::read_dir(&state.root_dir)
        .map_err(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Failed to read dir: {e}")))?;

    for item in rd.filter_map(Result::ok) {
        let path = item.path();
        if !path.is_file() {
            continue;
        }
        if path.extension().and_then(|e| e.to_str()) != Some("rs") {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(String::from) else {
            continue;
        };
        let meta = std::fs::metadata(&path).ok();
        let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let mod_ms = modified_ms(&path);
        let content = std::fs::read_to_string(&path).unwrap_or_default();
        let lines = content.lines().count();
        let has_nightly_feature = content.contains("#![feature(");

        entries.push(FileEntry {
            name,
            size,
            modified_ms: mod_ms,
            lines,
            has_nightly_feature,
        });
    }

    entries.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(Json(entries))
}

async fn read_file(
    State(state): State<Arc<AppState>>,
    AxumPath(name): AxumPath<String>,
) -> Result<Json<FileContentResponse>, (StatusCode, Json<ErrorResponse>)> {
    let valid_name = validate_filename(&name)?;
    let path = state.root_dir.join(&valid_name);
    if !path.is_file() {
        return Err(api_error(StatusCode::NOT_FOUND, "File not found"));
    }
    let content = std::fs::read_to_string(&path)
        .map_err(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Read error: {e}")))?;

    Ok(Json(FileContentResponse {
        name: valid_name,
        content,
        modified_ms: modified_ms(&path),
    }))
}

async fn save_file(
    State(state): State<Arc<AppState>>,
    AxumPath(name): AxumPath<String>,
    Json(payload): Json<SaveFileRequest>,
) -> Result<Json<FileContentResponse>, (StatusCode, Json<ErrorResponse>)> {
    let valid_name = validate_filename(&name)?;
    let path = state.root_dir.join(&valid_name);
    std::fs::write(&path, &payload.content)
        .map_err(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Write error: {e}")))?;

    Ok(Json(FileContentResponse {
        name: valid_name,
        content: payload.content,
        modified_ms: modified_ms(&path),
    }))
}

async fn create_file(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<CreateFileRequest>,
) -> Result<(StatusCode, Json<FileContentResponse>), (StatusCode, Json<ErrorResponse>)> {
    let raw_name = if payload.name.trim().ends_with(".rs") {
        payload.name.trim().to_string()
    } else {
        format!("{}.rs", payload.name.trim())
    };
    let valid_name = validate_filename(&raw_name)?;
    let path = state.root_dir.join(&valid_name);
    if path.exists() {
        return Err(api_error(StatusCode::CONFLICT, "File already exists"));
    }

    let content = payload.content.unwrap_or_else(|| {
        "fn main() {\n    println!(\"Hello from Rust Playground!\");\n}\n".to_string()
    });
    std::fs::write(&path, &content)
        .map_err(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Create error: {e}")))?;

    Ok((
        StatusCode::CREATED,
        Json(FileContentResponse {
            name: valid_name,
            content,
            modified_ms: modified_ms(&path),
        }),
    ))
}

async fn delete_file(
    State(state): State<Arc<AppState>>,
    AxumPath(name): AxumPath<String>,
) -> Result<StatusCode, (StatusCode, Json<ErrorResponse>)> {
    let valid_name = validate_filename(&name)?;
    let path = state.root_dir.join(&valid_name);
    if !path.is_file() {
        return Err(api_error(StatusCode::NOT_FOUND, "File not found"));
    }
    std::fs::remove_file(&path)
        .map_err(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Delete error: {e}")))?;
    Ok(StatusCode::NO_CONTENT)
}

async fn run_code(
    Json(payload): Json<RunRequest>,
) -> Result<Json<RunResponse>, (StatusCode, Json<ErrorResponse>)> {
    let edition = match payload.edition.as_deref().unwrap_or("2024") {
        "2015" => "2015",
        "2018" => "2018",
        "2021" => "2021",
        "2024" => "2024",
        other => {
            return Err(api_error(
                StatusCode::BAD_REQUEST,
                format!("Unsupported Rust edition: {other}"),
            ));
        }
    };

    let toolchain = payload.toolchain.as_deref().unwrap_or("default");
    if !matches!(toolchain, "default" | "stable" | "nightly" | "beta") {
        return Err(api_error(StatusCode::BAD_REQUEST, "Invalid toolchain"));
    }

    let unique_id = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let temp_dir = std::env::temp_dir().join(format!(
        "rust-playground-ui-{}-{unique_id}",
        std::process::id()
    ));
    tokio::fs::create_dir_all(&temp_dir)
        .await
        .map_err(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, format!("Temp dir error: {e}")))?;

    let src_path = temp_dir.join("main.rs");
    let bin_path = temp_dir.join("main_bin");

    if let Err(e) = tokio::fs::write(&src_path, &payload.code).await {
        let _ = tokio::fs::remove_dir_all(&temp_dir).await;
        return Err(api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to write temp source: {e}"),
        ));
    }

    let compile_start = Instant::now();
    let mut compile_cmd = if toolchain == "default" {
        Command::new("rustc")
    } else {
        let mut c = Command::new("rustup");
        c.args(["run", toolchain, "rustc"]);
        c
    };

    compile_cmd
        .arg("--edition")
        .arg(edition)
        .arg("--color=never")
        .arg(&src_path)
        .arg("-o")
        .arg(&bin_path);

    if payload.release.unwrap_or(false) {
        compile_cmd.arg("-O");
    }

    let compile_output = match compile_cmd.output().await {
        Ok(out) => out,
        Err(e) => {
            let _ = tokio::fs::remove_dir_all(&temp_dir).await;
            return Err(api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to invoke rustc: {e}"),
            ));
        }
    };
    let compile_ms = compile_start.elapsed().as_millis();

    if !compile_output.status.success() {
        let stderr = String::from_utf8_lossy(&compile_output.stderr).to_string();
        let _ = tokio::fs::remove_dir_all(&temp_dir).await;
        return Ok(Json(RunResponse {
            success: false,
            stage: "compile".to_string(),
            compile_ms,
            run_ms: 0,
            stdout: String::new(),
            stderr,
            compiler_warnings: String::new(),
            exit_code: compile_output.status.code(),
            timed_out: false,
        }));
    }

    let compiler_warnings = String::from_utf8_lossy(&compile_output.stderr).to_string();

    let run_start = Instant::now();
    let child = Command::new(&bin_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| {
            api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to run compiled binary: {e}"),
            )
        })?;

    let timeout_res = tokio::time::timeout(Duration::from_secs(15), child.wait_with_output()).await;
    let run_ms = run_start.elapsed().as_millis();
    let _ = tokio::fs::remove_dir_all(&temp_dir).await;

    match timeout_res {
        Ok(Ok(run_out)) => Ok(Json(RunResponse {
            success: run_out.status.success(),
            stage: "run".to_string(),
            compile_ms,
            run_ms,
            stdout: String::from_utf8_lossy(&run_out.stdout).to_string(),
            stderr: String::from_utf8_lossy(&run_out.stderr).to_string(),
            compiler_warnings,
            exit_code: run_out.status.code(),
            timed_out: false,
        })),
        Ok(Err(e)) => Err(api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Execution failed: {e}"),
        )),
        Err(_) => Ok(Json(RunResponse {
            success: false,
            stage: "run".to_string(),
            compile_ms,
            run_ms,
            stdout: String::new(),
            stderr: "Execution timed out after 15 seconds.".to_string(),
            compiler_warnings,
            exit_code: None,
            timed_out: true,
        })),
    }
}

async fn format_code(
    Json(payload): Json<FormatRequest>,
) -> Result<Json<FormatResponse>, (StatusCode, Json<ErrorResponse>)> {
    let edition = match payload.edition.as_deref().unwrap_or("2024") {
        "2015" => "2015",
        "2018" => "2018",
        "2021" => "2021",
        "2024" => "2024",
        _ => "2024",
    };

    let mut child = Command::new("rustfmt")
        .args(["--edition", edition])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, format!("rustfmt unavailable: {e}")))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(payload.code.as_bytes())
            .await
            .map_err(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, format!("stdin error: {e}")))?;
    }

    let output = child
        .wait_with_output()
        .await
        .map_err(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, format!("rustfmt error: {e}")))?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            if err.is_empty() {
                "rustfmt failed to format code (check syntax errors)".to_string()
            } else {
                err
            },
        ));
    }

    Ok(Json(FormatResponse {
        formatted: String::from_utf8_lossy(&output.stdout).to_string(),
    }))
}

#[tokio::main]
async fn main() {
    let root_dir = resolve_root_dir();
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(3737);

    let state = Arc::new(AppState {
        root_dir: root_dir.clone(),
    });

    let app = Router::new()
        .route("/", get(serve_index))
        .route("/assets/styles.css", get(serve_css))
        .route("/assets/app.js", get(serve_js))
        .route("/api/info", get(get_info))
        .route("/api/files", get(list_files).post(create_file))
        .route(
            "/api/files/{name}",
            get(read_file).put(save_file).delete(delete_file),
        )
        .route("/api/run", post(run_code))
        .route("/api/format", post(format_code))
        .with_state(state);

    let addr = format!("127.0.0.1:{port}");
    println!("Rust Playground Notebook running at http://{addr}");
    println!("Workspace: {}", root_dir.display());

    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .expect("failed to bind address");
    axum::serve(listener, app)
        .await
        .expect("server error");
}
