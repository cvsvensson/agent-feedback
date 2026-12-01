use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, RawQuery, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_SECURITY_POLICY, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use feedback_app::{AppError, FeedbackService};
use feedback_domain::{
    ArtifactTarget, BlobUploadResponse, CreateFeedbackRequest, DeleteFeedbackRequest, DiffBasis,
    FeedbackStatus, HostEvent, IncomingDecisionRequest, ListFeedbackQuery, ReopenFeedbackRequest,
    ReplyFeedbackRequest, ResolveFeedbackRequest, SelectorKind, Sha256Hex,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use tokio::sync::broadcast;
use tracing::warn;

use crate::auth::{api_security_middleware, extract_query_param, parse_query_pairs};
use crate::error::{ApiError, ApiJson};
use crate::static_ui::{serve_root, serve_static_fallback};

const MAX_UPLOAD_BODY_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone)]
pub struct AppState {
    pub service: Arc<FeedbackService>,
    pub session_token: String,
    pub initial_target: Option<String>,
    pub dev_ui_dir: Option<PathBuf>,
}

#[derive(Debug, Serialize)]
pub struct ApiInfoResponse {
    pub workspace_root: String,
    pub workspace_name: String,
    pub initial_target: Option<String>,
    pub capabilities: ApiCapabilities,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiCapabilities {
    pub supports_git_diff: bool,
    pub supports_blob_upload: bool,
    pub supports_resolve: bool,
    pub supports_refresh: bool,
    pub is_read_only: bool,
}

#[derive(Debug, Default, Deserialize)]
struct RefreshBody {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    path: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UploadBlobJson {
    base64: String,
    #[allow(dead_code)]
    #[serde(default)]
    width: Option<u32>,
    #[allow(dead_code)]
    #[serde(default)]
    height: Option<u32>,
}

pub fn build_router(state: AppState) -> Router {
    let api_router = Router::new()
        .route("/info", get(get_info))
        .route("/files", get(list_files))
        .route("/artifact", get(get_artifact))
        .route("/raw", get(get_raw))
        .route("/diffs", get(list_diffs))
        .route("/blobs/{sha256}", get(get_blob))
        .route(
            "/blobs",
            post(upload_blob).layer(DefaultBodyLimit::max(MAX_UPLOAD_BODY_BYTES)),
        )
        .route("/feedback", get(list_feedback).post(create_feedback))
        .route("/feedback/refresh", post(refresh_feedback))
        .route("/feedback/adopt", post(adopt_feedback))
        .route("/feedback/dismiss", post(dismiss_feedback))
        .route("/feedback/{id}", get(get_feedback).delete(delete_feedback))
        .route("/feedback/{id}/reply", post(reply_feedback))
        .route("/feedback/{id}/resolve", post(resolve_feedback))
        .route("/feedback/{id}/reopen", post(reopen_feedback))
        .route("/events", get(ws_events))
        .fallback(api_not_found)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            api_security_middleware,
        ));

    Router::new()
        .nest("/api", api_router)
        .route("/", get(serve_root))
        .fallback(serve_static_fallback)
        .with_state(state)
}

async fn run_blocking<T, F>(service: Arc<FeedbackService>, f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce(&FeedbackService) -> Result<T, AppError> + Send + 'static,
{
    tokio::task::spawn_blocking(move || f(&service))
        .await
        .map_err(|err| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                err.to_string(),
            )
        })?
        .map_err(ApiError::from)
}

async fn get_info(State(state): State<AppState>) -> Json<ApiInfoResponse> {
    Json(ApiInfoResponse {
        workspace_root: state.service.workspace_root().to_string_lossy().into_owned(),
        workspace_name: state.service.workspace_name(),
        initial_target: state.initial_target.clone(),
        capabilities: ApiCapabilities {
            supports_git_diff: state.service.supports_git_diff(),
            supports_blob_upload: true,
            supports_resolve: true,
            supports_refresh: true,
            is_read_only: false,
        },
    })
}

async fn list_files(
    State(state): State<AppState>,
    RawQuery(raw_query): RawQuery,
) -> Result<Response, ApiError> {
    let prefix = extract_query_param(raw_query.as_deref(), "prefix");
    let entries = run_blocking(state.service, move |svc| {
        svc.list_workspace_files(prefix.as_deref())
    })
    .await?;
    Ok(Json(entries).into_response())
}

async fn get_artifact(
    State(state): State<AppState>,
    RawQuery(raw_query): RawQuery,
) -> Result<Response, ApiError> {
    if let Some(target_json) = extract_query_param(raw_query.as_deref(), "target") {
        let target: ArtifactTarget = serde_json::from_str(&target_json)
            .map_err(|err| ApiError::bad_request(format!("invalid `target` JSON: {err}")))?;
        let content = run_blocking(state.service, move |svc| svc.read_artifact(&target)).await?;
        return Ok(Json(content).into_response());
    }

    let path = extract_query_param(raw_query.as_deref(), "path")
        .ok_or_else(|| ApiError::bad_request("missing required `path` or `target` query parameter"))?;
    let content = run_blocking(state.service, move |svc| {
        svc.read_workspace_artifact_by_path(&path)
    })
    .await?;
    Ok(Json(content).into_response())
}

async fn get_raw(
    State(state): State<AppState>,
    RawQuery(raw_query): RawQuery,
) -> Result<Response, ApiError> {
    let path = extract_query_param(raw_query.as_deref(), "path")
        .ok_or_else(|| ApiError::bad_request("missing required `path` query parameter"))?;
    let (bytes, mime) = run_blocking(state.service, move |svc| {
        svc.read_raw_workspace_file_untrusted(&path)
    })
    .await?;

    Ok((
        StatusCode::OK,
        [
            (CONTENT_TYPE, mime),
            (
                CONTENT_SECURITY_POLICY,
                "default-src 'none'; style-src 'unsafe-inline'",
            ),
            (X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        bytes,
    )
        .into_response())
}

async fn list_diffs(
    State(state): State<AppState>,
    RawQuery(raw_query): RawQuery,
) -> Result<Response, ApiError> {
    let basis = match extract_query_param(raw_query.as_deref(), "basis") {
        Some(raw) => {
            let parsed: DiffBasis = serde_json::from_str(&raw)
                .map_err(|err| ApiError::bad_request(format!("invalid `basis` JSON: {err}")))?;
            Some(parsed)
        }
        None => None,
    };
    let diffs = run_blocking(state.service, move |svc| svc.list_diffs(basis.as_ref())).await?;
    Ok(Json(diffs).into_response())
}

async fn get_blob(
    State(state): State<AppState>,
    AxumPath(sha256): AxumPath<String>,
) -> Result<Response, ApiError> {
    let digest = Sha256Hex::parse(sha256)?;
    let bytes = run_blocking(state.service, move |svc| svc.get_blob(&digest)).await?;
    Ok((
        StatusCode::OK,
        [
            (CONTENT_TYPE, "image/png"),
            (X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (CACHE_CONTROL, "public, max-age=31536000, immutable"),
        ],
        bytes,
    )
        .into_response())
}

async fn upload_blob(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ApiError> {
    let is_json_ct = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("application/json"));

    let looks_like_json = body
        .iter()
        .find(|b| !b.is_ascii_whitespace())
        .is_some_and(|&b| b == b'{');

    let png_bytes = if is_json_ct || looks_like_json {
        let payload: UploadBlobJson = serde_json::from_slice(&body)
            .map_err(|err| ApiError::bad_request(format!("invalid blob upload JSON: {err}")))?;
        BASE64_STANDARD
            .decode(payload.base64.trim())
            .map_err(|err| ApiError::bad_request(format!("invalid base64 blob payload: {err}")))?
    } else {
        body.to_vec()
    };

    let blob = run_blocking(state.service, move |svc| svc.upload_blob(&png_bytes)).await?;
    Ok((StatusCode::CREATED, Json(BlobUploadResponse { blob })).into_response())
}

async fn list_feedback(
    State(state): State<AppState>,
    RawQuery(raw_query): RawQuery,
) -> Result<Response, ApiError> {
    let query = parse_list_feedback_query(raw_query.as_deref())?;
    let resp = run_blocking(state.service, move |svc| svc.list_feedback(&query)).await?;
    Ok(Json(resp).into_response())
}

async fn create_feedback(
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateFeedbackRequest>,
) -> Result<Response, ApiError> {
    let detail = run_blocking(state.service, move |svc| svc.create_feedback(req)).await?;
    Ok((StatusCode::CREATED, Json(detail)).into_response())
}

async fn get_feedback(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Response, ApiError> {
    let detail = run_blocking(state.service, move |svc| svc.get_feedback(&id)).await?;
    Ok(Json(detail).into_response())
}

async fn reply_feedback(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    ApiJson(req): ApiJson<ReplyFeedbackRequest>,
) -> Result<Response, ApiError> {
    let detail = run_blocking(state.service, move |svc| svc.reply_feedback(&id, req)).await?;
    Ok(Json(detail).into_response())
}

async fn resolve_feedback(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let req: ResolveFeedbackRequest = parse_optional_json(&body, "resolve")?;
    let detail = run_blocking(state.service, move |svc| svc.resolve_feedback(&id, req)).await?;
    Ok(Json(detail).into_response())
}

async fn reopen_feedback(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    let req: ReopenFeedbackRequest = parse_optional_json(&body, "reopen")?;
    let detail = run_blocking(state.service, move |svc| svc.reopen_feedback(&id, req)).await?;
    Ok(Json(detail).into_response())
}

async fn delete_feedback(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    RawQuery(raw_query): RawQuery,
    body: Bytes,
) -> Result<StatusCode, ApiError> {
    let query_etag = match extract_query_param(raw_query.as_deref(), "expected_etag") {
        Some(raw) => Some(Sha256Hex::parse(raw)?),
        None => None,
    };

    let body_req: DeleteFeedbackRequest = parse_optional_json(&body, "delete")?;
    let req = DeleteFeedbackRequest {
        expected_etag: query_etag.or(body_req.expected_etag),
    };

    run_blocking(state.service, move |svc| svc.delete_feedback(&id, req)).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn refresh_feedback(
    State(state): State<AppState>,
    body: Bytes,
) -> Result<StatusCode, ApiError> {
    let refresh_body: RefreshBody = parse_optional_json(&body, "refresh")?;
    run_blocking(state.service, move |svc| {
        svc.refresh_feedback(refresh_body.id.as_deref(), refresh_body.path.as_deref())
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn adopt_feedback(
    State(state): State<AppState>,
    ApiJson(req): ApiJson<IncomingDecisionRequest>,
) -> Result<Response, ApiError> {
    let details = run_blocking(state.service, move |svc| svc.adopt_feedback(&req)).await?;
    Ok(Json(details).into_response())
}

async fn dismiss_feedback(
    State(state): State<AppState>,
    ApiJson(req): ApiJson<IncomingDecisionRequest>,
) -> Result<Response, ApiError> {
    let dismissed = run_blocking(state.service, move |svc| svc.dismiss_feedback(&req)).await?;
    Ok(Json(serde_json::json!({ "dismissed": dismissed })).into_response())
}

async fn ws_events(State(state): State<AppState>, ws: WebSocketUpgrade) -> Response {
    let rx = state.service.subscribe();
    ws.on_upgrade(move |socket| handle_ws_socket(socket, rx))
}

async fn handle_ws_socket(mut socket: WebSocket, mut rx: broadcast::Receiver<HostEvent>) {
    loop {
        tokio::select! {
            recv_res = rx.recv() => {
                match recv_res {
                    Ok(event) => {
                        if let Ok(json) = serde_json::to_string(&event) {
                            if socket.send(Message::Text(json.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        warn!("websocket client lagged behind by {skipped} events");
                        let sync_hint = HostEvent::StoreUpdated {
                            thread_id: None,
                            etag: None,
                            action: Some("refreshed".to_string()),
                        };
                        if let Ok(json) = serde_json::to_string(&sync_hint) {
                            if socket.send(Message::Text(json.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            ws_msg = socket.recv() => {
                match ws_msg {
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
}

async fn api_not_found() -> ApiError {
    ApiError::not_found("API endpoint not found")
}

fn parse_optional_json<T: Default + DeserializeOwned>(
    body: &Bytes,
    label: &str,
) -> Result<T, ApiError> {
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        Ok(T::default())
    } else {
        serde_json::from_slice::<T>(body)
            .map_err(|err| ApiError::bad_request(format!("invalid {label} request JSON: {err}")))
    }
}

fn parse_list_feedback_query(raw_query: Option<&str>) -> Result<ListFeedbackQuery, ApiError> {
    let mut out = ListFeedbackQuery::default();
    let Some(raw) = raw_query else {
        return Ok(out);
    };

    let mut statuses = Vec::new();
    for (key, val) in parse_query_pairs(raw) {
        if val.is_empty() {
            continue;
        }
        match key.as_str() {
            "status" => {
                for item in val.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    let parsed: FeedbackStatus =
                        serde_json::from_value(serde_json::Value::String(item.to_string()))
                            .map_err(|_| {
                                ApiError::bad_request(format!("invalid feedback status `{item}`"))
                            })?;
                    statuses.push(parsed);
                }
            }
            "path" => out.path = Some(val),
            "kind" => {
                let parsed: SelectorKind =
                    serde_json::from_value(serde_json::Value::String(val.clone())).map_err(
                        |_| ApiError::bad_request(format!("invalid selector kind `{val}`")),
                    )?;
                out.kind = Some(parsed);
            }
            "search" => out.search = Some(val),
            "include_incoming" => out.include_incoming = matches!(val.as_str(), "true" | "1"),
            "limit" => {
                let parsed = val
                    .parse::<u32>()
                    .map_err(|_| ApiError::bad_request(format!("invalid limit `{val}`")))?;
                out.limit = Some(parsed);
            }
            "offset" => {
                let parsed = val
                    .parse::<u32>()
                    .map_err(|_| ApiError::bad_request(format!("invalid offset `{val}`")))?;
                out.offset = Some(parsed);
            }
            _ => {}
        }
    }

    if !statuses.is_empty() {
        out.status = Some(statuses);
    }
    Ok(out)
}
