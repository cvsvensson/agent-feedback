#![cfg(feature = "embed-ui")]

use std::sync::Arc;

use axum::body::Body;
use axum::http::header::CONTENT_TYPE;
use axum::http::{Method, Request, StatusCode};
use feedback_app::{FeedbackService, ServiceConfig};
use feedback_server::{build_server_router, ServerConfig};
use tempfile::TempDir;
use tower::ServiceExt;

#[tokio::test]
async fn embedded_ui_serves_compiled_studio_index_and_assets() {
    let ws = TempDir::new().expect("create temp workspace");
    let service = Arc::new(
        FeedbackService::open(ServiceConfig::new(ws.path())).expect("open feedback service"),
    );

    let (router, _token) = build_server_router(
        service,
        &ServerConfig {
            enable_watcher: false,
            dev_ui_dir: None,
            ..Default::default()
        },
    );

    let root_resp = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(root_resp.status(), StatusCode::OK);
    let root_bytes = axum::body::to_bytes(root_resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let root_html = String::from_utf8(root_bytes.to_vec()).unwrap();
    assert!(
        root_html.contains("main.js"),
        "expected compiled Studio index.html referencing main.js, got:\n{root_html}"
    );
    assert!(
        !root_html.contains("AGENT_FEEDBACK_DEV_UI_DIR"),
        "expected embedded Studio UI instead of fallback stub"
    );

    let js_resp = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/assets/main.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(js_resp.status(), StatusCode::OK);
    let js_ct = js_resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    assert!(
        js_ct.contains("javascript"),
        "expected javascript content-type for /assets/main.js, got `{js_ct}`"
    );

    let css_resp = router
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/assets/main.css")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(css_resp.status(), StatusCode::OK);
    let css_ct = css_resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    assert!(
        css_ct.contains("text/css"),
        "expected text/css content-type for /assets/main.css, got `{css_ct}`"
    );
}
