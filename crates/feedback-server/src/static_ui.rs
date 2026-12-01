use std::fs;
use std::path::{Path, PathBuf};

use axum::extract::State;
use axum::http::header::{CONTENT_SECURITY_POLICY, CONTENT_TYPE};
use axum::http::{Method, StatusCode, Uri};
use axum::response::{Html, IntoResponse, Response};

use crate::error::ApiError;
use crate::routes::AppState;

/// The viewer loads only its own scripts, styles, images and workers and talks only to this
/// server, so content shown in it cannot fetch remote images or send data elsewhere.
const UI_CONTENT_SECURITY_POLICY: &str = "default-src 'self'; script-src 'self'; \
style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data: blob:; \
connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; \
form-action 'none'; frame-ancestors 'none'";

const FALLBACK_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AgentFeedback Studio</title>
</head>
<body>
  <main style="font-family: system-ui, sans-serif; max-width: 42rem; margin: 4rem auto; padding: 0 1rem;">
    <h1>AgentFeedback Studio</h1>
    <p>Backend HTTP/WebSocket API server is running.</p>
    <p>Build <code>packages/feedback-ui</code> with feature <code>embed-ui</code> or set <code>AGENT_FEEDBACK_DEV_UI_DIR</code> to serve the interactive UI.</p>
  </main>
</body>
</html>
"#;

#[cfg(feature = "embed-ui")]
#[derive(rust_embed::RustEmbed)]
#[folder = "../../packages/feedback-ui/dist/app"]
struct EmbeddedUiAssets;

pub async fn serve_root(State(state): State<AppState>) -> Response {
    serve_asset_or_fallback(&state, "index.html")
}

pub async fn serve_static_fallback(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
) -> Response {
    if uri.path() == "/api" || uri.path().starts_with("/api/") {
        return ApiError::not_found("API endpoint not found").into_response();
    }
    if method != Method::GET && method != Method::HEAD {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let trimmed = uri.path().trim_start_matches('/');
    let rel = if trimmed.is_empty() {
        "index.html"
    } else {
        trimmed
    };
    serve_asset_or_fallback(&state, rel)
}

fn serve_asset_or_fallback(state: &AppState, rel_path: &str) -> Response {
    let mut response = asset_or_fallback(state, rel_path);
    response.headers_mut().insert(
        CONTENT_SECURITY_POLICY,
        axum::http::HeaderValue::from_static(UI_CONTENT_SECURITY_POLICY),
    );
    response
}

fn asset_or_fallback(state: &AppState, rel_path: &str) -> Response {
    if let Some(dev_dir) = &state.dev_ui_dir {
        if let Some(resp) = try_serve_from_dev_dir(dev_dir, rel_path) {
            return resp;
        }
    }

    #[cfg(feature = "embed-ui")]
    {
        if let Some(resp) = try_serve_embedded(rel_path) {
            return resp;
        }
    }

    (StatusCode::OK, Html(FALLBACK_HTML)).into_response()
}

fn try_serve_from_dev_dir(dev_dir: &Path, rel_path: &str) -> Option<Response> {
    let canon_dir = fs::canonicalize(dev_dir).ok()?;
    let candidate = join_safe_rel(&canon_dir, rel_path);

    let target = match candidate.and_then(|p| fs::canonicalize(p).ok()) {
        Some(canon) if canon.starts_with(&canon_dir) && canon.is_file() => canon,
        _ => {
            let index = canon_dir.join("index.html");
            let canon_index = fs::canonicalize(index).ok()?;
            if !canon_index.starts_with(&canon_dir) || !canon_index.is_file() {
                return None;
            }
            canon_index
        }
    };

    let bytes = fs::read(&target).ok()?;
    let mime = mime_guess::from_path(&target)
        .first_or_octet_stream()
        .to_string();
    Some((StatusCode::OK, [(CONTENT_TYPE, mime)], bytes).into_response())
}

fn join_safe_rel(root: &Path, rel: &str) -> Option<PathBuf> {
    if rel.contains('\0') || rel.contains('\\') {
        return None;
    }
    let mut out = root.to_path_buf();
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return None;
        }
        out.push(seg);
    }
    Some(out)
}

#[cfg(feature = "embed-ui")]
fn try_serve_embedded(rel_path: &str) -> Option<Response> {
    let (asset_path, asset) = match EmbeddedUiAssets::get(rel_path) {
        Some(file) => (rel_path, file),
        None => ("index.html", EmbeddedUiAssets::get("index.html")?),
    };
    let mime = mime_guess::from_path(asset_path)
        .first_or_octet_stream()
        .to_string();
    Some((StatusCode::OK, [(CONTENT_TYPE, mime)], asset.data.into_owned()).into_response())
}
