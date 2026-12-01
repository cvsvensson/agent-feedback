//! NDJSON JSON-RPC 2.0 stdio transport (`agent-feedback serve --stdio-rpc`).
//!
//! Speaks newline-delimited JSON-RPC 2.0 over `stdin`/`stdout` (all logs/diagnostics go
//! strictly to `stderr`), pushes live `host.event` notifications from `FeedbackService`,
//! and shuts down cleanly on `stdin` EOF.

use std::sync::Arc;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use feedback_app::{AppError, FeedbackService};
use feedback_domain::{
    ArtifactTarget, BlobUploadResponse, CreateFeedbackRequest, DeleteFeedbackRequest, DiffBasis,
    HostEvent, IncomingDecisionRequest, ListFeedbackQuery, ReopenFeedbackRequest,
    ReplyFeedbackRequest, ResolveFeedbackRequest, SafeRelativePath, Sha256Hex,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, Mutex};
use tracing::warn;

use crate::error::ApiError;
use crate::routes::ApiCapabilities;

/// Configuration for [`run_stdio_rpc`] and [`run_stdio_rpc_on`].
#[derive(Debug, Clone)]
pub struct StdioRpcConfig {
    pub initial_target: Option<String>,
    pub enable_watcher: bool,
}

impl Default for StdioRpcConfig {
    fn default() -> Self {
        Self {
            initial_target: None,
            enable_watcher: true,
        }
    }
}

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    #[serde(default)]
    jsonrpc: Option<String>,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
struct JsonRpcNotification<'a, T: Serialize> {
    jsonrpc: &'static str,
    method: &'a str,
    params: &'a T,
}

#[derive(Debug, Serialize)]
struct JsonRpcError {
    code: i64,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
}

impl JsonRpcError {
    fn parse_error(message: impl Into<String>) -> Self {
        Self {
            code: -32700,
            message: message.into(),
            data: None,
        }
    }

    fn invalid_request(message: impl Into<String>) -> Self {
        Self {
            code: -32600,
            message: message.into(),
            data: None,
        }
    }

    fn method_not_found(method: &str) -> Self {
        Self {
            code: -32601,
            message: format!("method not found: `{method}`"),
            data: Some(json!({ "code": "unsupported", "method": method })),
        }
    }

    fn invalid_params(message: impl Into<String>) -> Self {
        Self {
            code: -32602,
            message: message.into(),
            data: Some(json!({ "code": "validation_error" })),
        }
    }

    fn from_app_error(err: AppError) -> Self {
        let code_num = match &err {
            AppError::Domain(d) => match d.exit_code() {
                2 => -32602,
                3 => -32003,
                4 => -32004,
                _ => -32000,
            },
            AppError::PathEscape { .. } => -32002,
            AppError::NotFound { .. } => -32003,
            AppError::EtagConflict { .. } => -32004,
            AppError::LockTimeout(_) => -32006,
            AppError::Unsupported(_) => -32001,
            AppError::Store(_) | AppError::Internal(_) => -32000,
        };
        let api_err = ApiError::from(err);
        Self {
            code: code_num,
            message: api_err.message,
            data: Some(json!({
                "code": api_err.code,
                "details": api_err.details,
            })),
        }
    }
}

/// Runs the NDJSON JSON-RPC 2.0 stdio bridge over `tokio::io::stdin` and `tokio::io::stdout`.
pub async fn run_stdio_rpc(
    service: Arc<FeedbackService>,
    config: StdioRpcConfig,
) -> Result<(), AppError> {
    run_stdio_rpc_on(
        service,
        tokio::io::stdin(),
        tokio::io::stdout(),
        config,
    )
    .await
}

/// Runs the NDJSON JSON-RPC 2.0 bridge over arbitrary async `reader`/`writer` streams
/// (testable in-memory via `tokio::io::duplex`).
pub async fn run_stdio_rpc_on<R, W>(
    service: Arc<FeedbackService>,
    reader: R,
    writer: W,
    config: StdioRpcConfig,
) -> Result<(), AppError>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let watcher = if config.enable_watcher {
        Some(service.start_watcher()?)
    } else {
        None
    };

    let writer = Arc::new(Mutex::new(writer));
    let mut rx = service.subscribe();
    let event_writer = Arc::clone(&writer);

    let event_task = tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(event) => {
                    let notif = JsonRpcNotification {
                        jsonrpc: "2.0",
                        method: "host.event",
                        params: &event,
                    };
                    if write_json_line(&event_writer, &notif).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    warn!("stdio-rpc event subscriber lagged by {skipped} events");
                    let sync_hint = HostEvent::StoreUpdated {
                        thread_id: None,
                        etag: None,
                        action: Some("refreshed".to_string()),
                    };
                    let notif = JsonRpcNotification {
                        jsonrpc: "2.0",
                        method: "host.event",
                        params: &sync_hint,
                    };
                    if write_json_line(&event_writer, &notif).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    let mut lines = BufReader::new(reader).lines();
    let initial_target = config.initial_target;

    loop {
        let next_line = match lines.next_line().await {
            Ok(Some(line)) => line,
            Ok(None) => break, // clean stdin EOF
            Err(err) => {
                warn!("stdio-rpc stdin read error: {err}");
                break;
            }
        };

        if next_line.trim().is_empty() {
            continue;
        }

        let req: JsonRpcRequest = match serde_json::from_str(&next_line) {
            Ok(req) => req,
            Err(err) => {
                let resp = JsonRpcResponse {
                    jsonrpc: "2.0",
                    id: Value::Null,
                    result: None,
                    error: Some(JsonRpcError::parse_error(format!(
                        "invalid JSON-RPC payload: {err}"
                    ))),
                };
                if write_json_line(&writer, &resp).await.is_err() {
                    break;
                }
                continue;
            }
        };

        if let Some(version) = req.jsonrpc.as_deref() {
            if version != "2.0" {
                let resp = JsonRpcResponse {
                    jsonrpc: "2.0",
                    id: req.id.unwrap_or(Value::Null),
                    result: None,
                    error: Some(JsonRpcError::invalid_request(format!(
                        "unsupported jsonrpc version `{version}`; expected \"2.0\""
                    ))),
                };
                if write_json_line(&writer, &resp).await.is_err() {
                    break;
                }
                continue;
            }
        }

        let Some(id) = req.id else {
            // Notification without `id`: execute without emitting a response.
            let svc = Arc::clone(&service);
            let target = initial_target.clone();
            let method = req.method;
            let params = req.params;
            let _ = tokio::task::spawn_blocking(move || {
                dispatch_rpc(&svc, target.as_deref(), &method, params)
            })
            .await;
            continue;
        };

        let svc = Arc::clone(&service);
        let target = initial_target.clone();
        let method = req.method;
        let params = req.params;

        let outcome = tokio::task::spawn_blocking(move || {
            dispatch_rpc(&svc, target.as_deref(), &method, params)
        })
        .await;

        let resp = match outcome {
            Ok(Ok(value)) => JsonRpcResponse {
                jsonrpc: "2.0",
                id,
                result: Some(value),
                error: None,
            },
            Ok(Err(rpc_err)) => JsonRpcResponse {
                jsonrpc: "2.0",
                id,
                result: None,
                error: Some(rpc_err),
            },
            Err(join_err) => JsonRpcResponse {
                jsonrpc: "2.0",
                id,
                result: None,
                error: Some(JsonRpcError {
                    code: -32603,
                    message: format!("RPC worker panicked: {join_err}"),
                    data: Some(json!({ "code": "internal_error" })),
                }),
            },
        };

        if write_json_line(&writer, &resp).await.is_err() {
            break;
        }
    }

    event_task.abort();
    let _ = event_task.await;
    drop(watcher);
    let _ = writer.lock().await.flush().await;
    Ok(())
}

async fn write_json_line<W, T>(writer: &Arc<Mutex<W>>, payload: &T) -> std::io::Result<()>
where
    W: AsyncWrite + Unpin,
    T: Serialize,
{
    let mut line = serde_json::to_string(payload)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    line.push('\n');

    let mut guard = writer.lock().await;
    guard.write_all(line.as_bytes()).await?;
    guard.flush().await
}

#[derive(Debug, Default, Deserialize)]
struct FilesListParams {
    #[serde(default)]
    prefix: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ArtifactReadParams {
    #[serde(default)]
    target: Option<ArtifactTarget>,
    #[serde(default)]
    path: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ArtifactReadBytesParams {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    target: Option<ArtifactTarget>,
}

#[derive(Debug, Default, Deserialize)]
struct DiffsListParams {
    #[serde(default)]
    basis: Option<DiffBasis>,
}

#[derive(Debug, Deserialize)]
struct BlobsUploadParams {
    base64: String,
}

#[derive(Debug, Deserialize)]
struct BlobsGetParams {
    sha256: Sha256Hex,
}

#[derive(Debug, Deserialize)]
struct IdParams {
    id: String,
}

#[derive(Debug, Deserialize)]
struct ReplyParams {
    id: String,
    request: ReplyFeedbackRequest,
}

#[derive(Debug, Deserialize)]
struct ResolveParams {
    id: String,
    #[serde(default)]
    request: ResolveFeedbackRequest,
}

#[derive(Debug, Deserialize)]
struct ReopenParams {
    id: String,
    #[serde(default)]
    request: ReopenFeedbackRequest,
}

#[derive(Debug, Deserialize)]
struct DeleteParams {
    id: String,
    #[serde(default)]
    request: DeleteFeedbackRequest,
}

#[derive(Debug, Default, Deserialize)]
struct RefreshParams {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    path: Option<SafeRelativePath>,
}

fn dispatch_rpc(
    service: &FeedbackService,
    initial_target: Option<&str>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "server.info" => {
            let caps = ApiCapabilities {
                supports_git_diff: service.supports_git_diff(),
                supports_blob_upload: true,
                supports_resolve: true,
                supports_refresh: true,
                is_read_only: false,
            };
            to_value(json!({
                "workspace_root": service.workspace_root().to_string_lossy(),
                "workspace_name": service.workspace_name(),
                "initial_target": initial_target,
                "capabilities": caps,
            }))
        }
        "files.list" => {
            let args: FilesListParams = parse_optional_params(params)?;
            let files = service
                .list_workspace_files(args.prefix.as_deref())
                .map_err(JsonRpcError::from_app_error)?;
            to_value(files)
        }
        "artifact.read" => {
            let args: ArtifactReadParams = parse_params(params)?;
            let content = if let Some(target) = args.target {
                service
                    .read_artifact(&target)
                    .map_err(JsonRpcError::from_app_error)?
            } else if let Some(path) = args.path {
                service
                    .read_workspace_artifact_by_path(&path)
                    .map_err(JsonRpcError::from_app_error)?
            } else {
                return Err(JsonRpcError::invalid_params(
                    "artifact.read requires `target` or `path`",
                ));
            };
            to_value(content)
        }
        "artifact.readBytes" => {
            let args: ArtifactReadBytesParams = parse_params(params)?;
            let (bytes, mime) = if let Some(path) = args.path {
                service
                    .read_raw_workspace_file_untrusted(&path)
                    .map_err(JsonRpcError::from_app_error)?
            } else if let Some(target) = args.target {
                let rel = target.path().ok_or_else(|| {
                    JsonRpcError::invalid_params(
                        "artifact.readBytes `target` must have a workspace path",
                    )
                })?;
                service
                    .read_raw_workspace_file(rel)
                    .map_err(JsonRpcError::from_app_error)?
            } else {
                return Err(JsonRpcError::invalid_params(
                    "artifact.readBytes requires `path`",
                ));
            };
            to_value(json!({
                "base64": BASE64_STANDARD.encode(&bytes),
                "mime_type": mime,
            }))
        }
        "diffs.list" => {
            let args: DiffsListParams = parse_optional_params(params)?;
            let diffs = service
                .list_diffs(args.basis.as_ref())
                .map_err(JsonRpcError::from_app_error)?;
            to_value(diffs)
        }
        "blobs.upload" => {
            let args: BlobsUploadParams = parse_params(params)?;
            let bytes = BASE64_STANDARD
                .decode(args.base64.trim())
                .map_err(|err| JsonRpcError::invalid_params(format!("invalid base64: {err}")))?;
            let blob = service
                .upload_blob(&bytes)
                .map_err(JsonRpcError::from_app_error)?;
            to_value(BlobUploadResponse { blob })
        }
        "blobs.get" => {
            let args: BlobsGetParams = parse_params(params)?;
            let bytes = service
                .get_blob(&args.sha256)
                .map_err(JsonRpcError::from_app_error)?;
            to_value(json!({
                "base64": BASE64_STANDARD.encode(&bytes),
                "media_type": "image/png",
            }))
        }
        "feedback.list" => {
            let query: ListFeedbackQuery = parse_optional_params(params)?;
            let resp = service
                .list_feedback(&query)
                .map_err(JsonRpcError::from_app_error)?;
            to_value(resp)
        }
        "feedback.get" => {
            let args: IdParams = parse_params(params)?;
            let detail = service
                .get_feedback(&args.id)
                .map_err(JsonRpcError::from_app_error)?;
            to_value(detail)
        }
        "feedback.showChange" => {
            let args: IdParams = parse_params(params)?;
            let change = service
                .show_change(&args.id)
                .map_err(JsonRpcError::from_app_error)?;
            to_value(change)
        }
        "feedback.create" => {
            let req: CreateFeedbackRequest = parse_params(params)?;
            let detail = service
                .create_feedback(req)
                .map_err(JsonRpcError::from_app_error)?;
            to_value(detail)
        }
        "feedback.reply" => {
            let args: ReplyParams = parse_params(params)?;
            let detail = service
                .reply_feedback(&args.id, args.request)
                .map_err(JsonRpcError::from_app_error)?;
            to_value(detail)
        }
        "feedback.resolve" => {
            let args: ResolveParams = parse_params(params)?;
            let detail = service
                .resolve_feedback(&args.id, args.request)
                .map_err(JsonRpcError::from_app_error)?;
            to_value(detail)
        }
        "feedback.reopen" => {
            let args: ReopenParams = parse_params(params)?;
            let detail = service
                .reopen_feedback(&args.id, args.request)
                .map_err(JsonRpcError::from_app_error)?;
            to_value(detail)
        }
        "feedback.delete" => {
            let args: DeleteParams = parse_params(params)?;
            service
                .delete_feedback(&args.id, args.request)
                .map_err(JsonRpcError::from_app_error)?;
            Ok(json!({ "deleted": true }))
        }
        "feedback.adopt" => {
            let req: IncomingDecisionRequest = parse_params(params)?;
            let details = service
                .adopt_feedback(&req)
                .map_err(JsonRpcError::from_app_error)?;
            to_value(details)
        }
        "feedback.dismiss" => {
            let req: IncomingDecisionRequest = parse_params(params)?;
            let dismissed = service
                .dismiss_feedback(&req)
                .map_err(JsonRpcError::from_app_error)?;
            Ok(json!({ "dismissed": dismissed }))
        }
        "feedback.refresh" => {
            let args: RefreshParams = parse_optional_params(params)?;
            service
                .refresh_feedback(
                    args.id.as_deref(),
                    args.path.as_ref().map(|p| p.as_str()),
                )
                .map_err(JsonRpcError::from_app_error)?;
            Ok(json!({ "ok": true }))
        }
        other => Err(JsonRpcError::method_not_found(other)),
    }
}

fn parse_params<T: DeserializeOwned>(params: Value) -> Result<T, JsonRpcError> {
    serde_json::from_value(params)
        .map_err(|err| JsonRpcError::invalid_params(format!("invalid params: {err}")))
}

fn parse_optional_params<T: Default + DeserializeOwned>(params: Value) -> Result<T, JsonRpcError> {
    if params.is_null() {
        Ok(T::default())
    } else {
        parse_params(params)
    }
}

fn to_value<T: Serialize>(value: T) -> Result<Value, JsonRpcError> {
    serde_json::to_value(value).map_err(|err| JsonRpcError {
        code: -32603,
        message: format!("failed to serialize RPC result: {err}"),
        data: Some(json!({ "code": "internal_error" })),
    })
}
