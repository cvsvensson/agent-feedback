use axum::extract::{Request, State};
use axum::http::header::{AUTHORIZATION, HOST, ORIGIN};
use axum::http::HeaderMap;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::error::ApiError;
use crate::routes::AppState;

/// Generates a random 32-byte (64-char) lowercase hex session token.
pub fn generate_session_token() -> String {
    let bytes: [u8; 32] = rand::random();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Middleware enforcing loopback `Host`/`Origin` validation (403) and bearer/query token auth (401).
pub async fn api_security_middleware(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let headers = req.headers();
    if !validate_host_header(headers) {
        return ApiError::forbidden("invalid or non-loopback Host header").into_response();
    }
    if !validate_origin_header(headers) {
        return ApiError::forbidden("cross-origin or non-loopback Origin header rejected")
            .into_response();
    }

    let query_token = extract_query_param(req.uri().query(), "token");
    let provided = extract_bearer_token(headers).or(query_token);
    let Some(token) = provided else {
        return ApiError::unauthorized("missing session bearer token").into_response();
    };

    if !constant_time_eq(token.as_bytes(), state.session_token.as_bytes()) {
        return ApiError::unauthorized("invalid session bearer token").into_response();
    }

    next.run(req).await
}

pub fn validate_host_header(headers: &HeaderMap) -> bool {
    let Some(value) = headers.get(HOST) else {
        return false;
    };
    let Ok(raw) = value.to_str() else {
        return false;
    };
    is_loopback_authority(raw.trim())
}

pub fn validate_origin_header(headers: &HeaderMap) -> bool {
    let Some(value) = headers.get(ORIGIN) else {
        return true;
    };
    let Ok(raw) = value.to_str() else {
        return false;
    };
    let trimmed = raw.trim();
    let Some(rest) = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .or_else(|| trimmed.strip_prefix("ws://"))
        .or_else(|| trimmed.strip_prefix("wss://"))
    else {
        return false;
    };
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    if authority.contains('/') || authority.contains('?') || authority.contains('#') {
        return false;
    }
    is_loopback_authority(authority)
}

fn is_loopback_authority(authority: &str) -> bool {
    if authority.is_empty() || authority.contains('@') || authority.chars().any(char::is_whitespace) {
        return false;
    }
    let (host, port_opt) = if let Some(rest) = authority.strip_prefix('[') {
        let Some((ipv6, after)) = rest.split_once(']') else {
            return false;
        };
        if !ipv6.parse::<std::net::Ipv6Addr>().is_ok_and(|ip| ip.is_loopback()) {
            return false;
        }
        match after {
            "" => ("[::1]", None),
            _ => match after.strip_prefix(':') {
                Some(port) => ("[::1]", Some(port)),
                None => return false,
            },
        }
    } else {
        match authority.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        }
    };
    if let Some(port) = port_opt {
        if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) || port.parse::<u16>().is_err() {
            return false;
        }
    }
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "[::1]"
}

fn extract_bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(AUTHORIZATION)?.to_str().ok()?.trim();
    let (scheme, token) = raw.split_once(' ')?;
    if scheme.eq_ignore_ascii_case("bearer") {
        let t = token.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    None
}

pub fn extract_query_param(raw_query: Option<&str>, target_key: &str) -> Option<String> {
    let query = raw_query?;
    for (k, v) in parse_query_pairs(query) {
        if k == target_key && !v.is_empty() {
            return Some(v);
        }
    }
    None
}

pub fn parse_query_pairs(raw_query: &str) -> Vec<(String, String)> {
    if raw_query.is_empty() {
        return Vec::new();
    }
    raw_query
        .split('&')
        .filter(|part| !part.is_empty())
        .filter_map(|part| {
            let (k, v) = part.split_once('=').unwrap_or((part, ""));
            let key = percent_decode(k).ok()?;
            let val = percent_decode(v).ok()?;
            Some((key, val))
        })
        .collect()
}

fn percent_decode(input: &str) -> Result<String, ()> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return Err(());
                }
                let hi = from_hex(bytes[i + 1]).ok_or(())?;
                let lo = from_hex(bytes[i + 2]).ok_or(())?;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

const fn from_hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}
