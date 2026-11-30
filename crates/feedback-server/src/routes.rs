use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, RawQuery, State};
use axum::http::header::{CONTENT_SECURITY_POLICY, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS};
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use feedback_app::{AppError, FeedbackService};
use feedback_domain::{
    AddressFeedbackRequest, BulkResolveRequest, CreateFeedbackRequest, DeleteFeedbackRequest,
    FeedbackStatus, GitDiffFileSummary, HostEvent, ListFeedbackQuery, ReopenFeedbackRequest,
    ReplyFeedbackRequest, ResolveFeedbackRequest, SelectorKind, Severity, Sha256Hex,
};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use tracing::warn;

use crate::auth::{api_security_middleware, extract_query_param, parse_query_pairs};
use crate::error::{ApiError, ApiJson};
use crate::static_ui::{serve_root, serve_static_fallback};

#[derive(Clone)]
pub struct AppState {
    pub service: Arc<FeedbackService>,
    pub session_token: String,
    pub initial_target: Option<String>,
    pub dev_ui_dir: Option<PathBuf>,
}

#[derive(Debug, Serialize)]
pub struct ApiInfoResponse {
    pub workspace_name: String,
    pub initial_target: Option<String>,
    pub capabilities: ApiCapabilities,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiCapabilities {
    pub supports_git_diff: bool,
    pub supports_blob_upload: bool,
    pub supports_offline_patch_export: bool,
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

pub fn build_router(state: AppState) -> Router {
    let api_router = Router::new()
        .route("/info", get(get_info))
        .route("/files", get(list_files))
        .route("/artifact", get(get_artifact))
        .route("/raw", get(get_raw))
        .route("/diffs", get(list_diffs))
        .route("/blobs/{sha256}", get(get_blob_stub))
        .route("/blobs", post(upload_blob_stub))
        .route("/feedback", get(list_feedback).post(create_feedback))
        .route("/feedback/bulk-resolve", post(bulk_resolve_feedback))
        .route("/feedback/refresh", post(refresh_feedback))
        .route(
            "/feedback/{id}",
            get(get_feedback).delete(delete_feedback),
        )
        .route("/feedback/{id}/reply", post(reply_feedback))
        .route("/feedback/{id}/address", post(address_feedback))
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
        .map_err(|err| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", err.to_string()))?
        .map_err(ApiError::from)
}

async fn get_info(State(state): State<AppState>) -> Json<ApiInfoResponse> {
    Json(ApiInfoResponse {
        workspace_name: state.service.workspace_name(),
        initial_target: state.initial_target.clone(),
        capabilities: ApiCapabilities {
            supports_git_diff: false,
            supports_blob_upload: false,
            supports_offline_patch_export: false,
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
    let path = extract_query_param(raw_query.as_deref(), "path")
        .ok_or_else(|| ApiError::bad_request("missing required `path` query parameter"))?;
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

async fn list_diffs() -> Json<Vec<GitDiffFileSummary>> {
    Json(Vec::new())
}

async fn get_blob_stub(AxumPath(sha256): AxumPath<String>) -> ApiError {
    ApiError::not_found(format!("blob `{sha256}` was not found"))
}

async fn upload_blob_stub() -> ApiError {
    ApiError::unsupported("blob upload is not enabled in Wave 1")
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

async fn address_feedback(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    ApiJson(req): ApiJson<AddressFeedbackRequest>,
) -> Result<Response, ApiError> {
    let detail = run_blocking(state.service, move |svc| svc.address_feedback(&id, req)).await?;
    Ok(Json(detail).into_response())
}

async fn resolve_feedback(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    ApiJson(req): ApiJson<ResolveFeedbackRequest>,
) -> Result<Response, ApiError> {
    let detail = run_blocking(state.service, move |svc| svc.resolve_feedback(&id, req)).await?;
    Ok(Json(detail).into_response())
}

async fn bulk_resolve_feedback(
    State(state): State<AppState>,
    ApiJson(req): ApiJson<BulkResolveRequest>,
) -> Result<Response, ApiError> {
    let resp = run_blocking(state.service, move |svc| svc.bulk_resolve_feedback(req)).await?;
    Ok(Json(resp).into_response())
}

async fn reopen_feedback(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    ApiJson(req): ApiJson<ReopenFeedbackRequest>,
) -> Result<Response, ApiError> {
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

    let body_req = if body.iter().all(|b| b.is_ascii_whitespace()) {
        DeleteFeedbackRequest::default()
    } else {
        serde_json::from_slice::<DeleteFeedbackRequest>(&body)
            .map_err(|err| ApiError::bad_request(format!("invalid delete request JSON: {err}")))?
    };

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
    let refresh_body = if body.iter().all(|b| b.is_ascii_whitespace()) {
        RefreshBody::default()
    } else {
        serde_json::from_slice::<RefreshBody>(&body)
            .map_err(|err| ApiError::bad_request(format!("invalid refresh request JSON: {err}")))?
    };

    run_blocking(state.service, move |svc| {
        svc.refresh_feedback(refresh_body.id.as_deref(), refresh_body.path.as_deref())
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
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
            "severity" => {
                let parsed: Severity =
                    serde_json::from_value(serde_json::Value::String(val.clone()))
                        .map_err(|_| ApiError::bad_request(format!("invalid severity `{val}`")))?;
                out.severity = Some(parsed);
            }
            "tag" => out.tag = Some(val),
            "search" => out.search = Some(val),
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
