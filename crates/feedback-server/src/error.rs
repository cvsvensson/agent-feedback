use axum::extract::rejection::JsonRejection;
use axum::extract::{FromRequest, Request};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use feedback_app::AppError;
use feedback_domain::DomainError;
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct ApiErrorEnvelope {
    pub error: ApiErrorBody,
}

#[derive(Debug, Serialize)]
pub struct ApiErrorBody {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

/// Structured HTTP error serialized as `{ "error": { "code", "message", "details?" } }`.
#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
    pub details: Option<serde_json::Value>,
}

impl ApiError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(mut self, details: serde_json::Value) -> Self {
        self.details = Some(details);
        self
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "validation_error", message)
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "unauthorized_actor", message)
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, "unauthorized_actor", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", message)
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_IMPLEMENTED, "unsupported", message)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = ApiErrorEnvelope {
            error: ApiErrorBody {
                code: self.code,
                message: self.message,
                details: self.details,
            },
        };
        (self.status, Json(body)).into_response()
    }
}

impl From<DomainError> for ApiError {
    fn from(err: DomainError) -> Self {
        let message = err.to_string();
        match &err {
            DomainError::Validation(_) => Self::new(StatusCode::BAD_REQUEST, "validation_error", message),
            DomainError::ShortIdTooShort { .. } => {
                Self::new(StatusCode::BAD_REQUEST, "short_id_too_short", message)
            }
            DomainError::NotFound { .. } => Self::new(StatusCode::NOT_FOUND, "not_found", message),
            DomainError::ShortIdAmbiguous { candidates, .. } => {
                Self::new(StatusCode::CONFLICT, "short_id_ambiguous", message)
                    .with_details(serde_json::json!({ "candidates": candidates }))
            }
            DomainError::EtagConflict { .. } => {
                Self::new(StatusCode::CONFLICT, "etag_conflict", message)
            }
            DomainError::InvalidStateTransition { .. } => {
                Self::new(StatusCode::CONFLICT, "invalid_state_transition", message)
            }
            DomainError::UnauthorizedActor { .. } => {
                Self::new(StatusCode::FORBIDDEN, "unauthorized_actor", message)
            }
        }
    }
}

impl From<AppError> for ApiError {
    fn from(err: AppError) -> Self {
        let message = err.to_string();
        match err {
            AppError::Domain(d) => d.into(),
            AppError::PathEscape { .. } => {
                Self::new(StatusCode::FORBIDDEN, "unauthorized_actor", message)
            }
            AppError::NotFound { .. } => Self::new(StatusCode::NOT_FOUND, "not_found", message),
            AppError::EtagConflict { detail } => {
                let mut api_err = Self::new(StatusCode::CONFLICT, "etag_conflict", message);
                if let Ok(details) = serde_json::to_value(detail) {
                    api_err = api_err.with_details(details);
                }
                api_err
            }
            AppError::LockTimeout(_) => {
                Self::new(StatusCode::SERVICE_UNAVAILABLE, "lock_timeout", message)
            }
            AppError::Unsupported(_) => Self::new(StatusCode::NOT_IMPLEMENTED, "unsupported", message),
            AppError::Store(_) | AppError::Internal(_) => {
                Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", message)
            }
        }
    }
}

/// JSON body extractor mapping deserialization errors to structured `400 validation_error`.
pub struct ApiJson<T>(pub T);

impl<S, T> FromRequest<S> for ApiJson<T>
where
    Json<T>: FromRequest<S, Rejection = JsonRejection>,
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        match Json::<T>::from_request(req, state).await {
            Ok(Json(value)) => Ok(Self(value)),
            Err(rejection) => Err(ApiError::bad_request(rejection.body_text())),
        }
    }
}
