use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use feedback_app::{AppError, FeedbackService, WatcherHandle};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tracing::warn;

use crate::auth::generate_session_token;
use crate::routes::{build_router, AppState};

/// Configuration for starting [`FeedbackServer`].
#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub bind_addr: SocketAddr,
    pub session_token: Option<String>,
    pub initial_target: Option<String>,
    pub dev_ui_dir: Option<PathBuf>,
    pub enable_watcher: bool,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            bind_addr: SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            session_token: None,
            initial_target: None,
            dev_ui_dir: None,
            enable_watcher: true,
        }
    }
}

/// Handle to a running loopback HTTP + WebSocket Studio server.
pub struct RunningServer {
    local_addr: SocketAddr,
    session_token: String,
    shutdown_tx: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<()>>,
    _watcher: Option<WatcherHandle>,
}

impl RunningServer {
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn session_token(&self) -> &str {
        &self.session_token
    }

    pub fn base_url(&self) -> String {
        format!("http://{}", self.local_addr)
    }

    pub fn ws_url(&self) -> String {
        format!(
            "ws://{}/api/events?token={}",
            self.local_addr, self.session_token
        )
    }

    pub fn studio_url(&self) -> String {
        format!("http://{}/#token={}", self.local_addr, self.session_token)
    }

    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.task.take() {
            let _ = handle.await;
        }
        self._watcher.take();
    }
}

impl Drop for RunningServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

/// Starts the loopback `axum` HTTP + WebSocket Studio server over [`FeedbackService`].
pub struct FeedbackServer;

impl FeedbackServer {
    /// Builds the configured `axum::Router` and resolved session bearer token without binding a socket.
    pub fn router(service: Arc<FeedbackService>, config: &ServerConfig) -> (Router, String) {
        let session_token = config
            .session_token
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(generate_session_token);

        let dev_ui_dir = config.dev_ui_dir.clone().or_else(|| {
            std::env::var_os("AGENT_FEEDBACK_DEV_UI_DIR")
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        });

        let state = AppState {
            service,
            session_token: session_token.clone(),
            initial_target: config.initial_target.clone(),
            dev_ui_dir,
        };

        (build_router(state), session_token)
    }

    pub async fn start(
        service: Arc<FeedbackService>,
        config: ServerConfig,
    ) -> Result<RunningServer, AppError> {
        if !config.bind_addr.ip().is_loopback() {
            return Err(AppError::Internal(format!(
                "refusing to bind non-loopback address `{}`",
                config.bind_addr
            )));
        }

        let watcher = if config.enable_watcher {
            Some(service.start_watcher()?)
        } else {
            None
        };

        let (router, session_token) = Self::router(service, &config);
        let listener = TcpListener::bind(config.bind_addr).await.map_err(|err| {
            AppError::Internal(format!(
                "failed to bind HTTP server on `{}`: {err}",
                config.bind_addr
            ))
        })?;
        let local_addr = listener.local_addr().map_err(|err| {
            AppError::Internal(format!("failed to read bound socket address: {err}"))
        })?;

        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let task = tokio::spawn(async move {
            let server = axum::serve(listener, router).with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            });
            if let Err(err) = server.await {
                warn!("HTTP server exited with error: {err}");
            }
        });

        Ok(RunningServer {
            local_addr,
            session_token,
            shutdown_tx: Some(shutdown_tx),
            task: Some(task),
            _watcher: watcher,
        })
    }
}

/// Convenience helper returning `(axum::Router, session_token)` for a [`FeedbackService`] and [`ServerConfig`].
pub fn build_server_router(
    service: Arc<FeedbackService>,
    config: &ServerConfig,
) -> (Router, String) {
    FeedbackServer::router(service, config)
}
