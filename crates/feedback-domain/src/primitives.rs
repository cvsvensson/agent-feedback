use std::fmt;
use std::str::FromStr;

use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};
use sha2::Digest;
use ts_rs::TS;
use uuid::Uuid;

use crate::anchor::TextQuote;
use crate::error::{DomainError, ValidationError};

/// Minimum number of hex digits required for Git-style short-ID prefix resolution.
pub const MIN_SHORT_ID_PREFIX_LEN: usize = 6;

/// Default number of context characters extracted before and after `TextQuote::exact`.
pub const DEFAULT_QUOTE_CONTEXT_CHARS: usize = 150;

/// Trait implemented by UUID-backed domain identifiers supporting Git-style short-ID lookup.
pub trait ShortUuid: Copy + Eq + fmt::Display {
    fn as_uuid(&self) -> Uuid;
    fn short_id(&self) -> String;
    fn entity_kind() -> &'static str;
}

impl<T: ShortUuid> ShortUuid for &T {
    fn as_uuid(&self) -> Uuid {
        (*self).as_uuid()
    }

    fn short_id(&self) -> String {
        (*self).short_id()
    }

    fn entity_kind() -> &'static str {
        T::entity_kind()
    }
}

/// Canonical identifier for a feedback thread (lowercase hyphenated UUID v4).
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema, TS,
)]
pub struct ThreadId(pub Uuid);

impl ThreadId {
    pub fn new() -> Self {
        Self(Uuid::new_v4())
    }

    pub const fn from_uuid(uuid: Uuid) -> Self {
        Self(uuid)
    }

    pub const fn as_uuid(&self) -> Uuid {
        self.0
    }

    pub fn parse_str(s: &str) -> Result<Self, DomainError> {
        let uuid = Uuid::parse_str(s.trim())
            .map_err(|err| DomainError::validation_field("id", format!("invalid UUID: {err}")))?;
        Ok(Self(uuid))
    }

    /// Returns the first 8 lowercase hexadecimal characters of the UUID.
    pub fn short_id(&self) -> String {
        format!("{:08x}", self.0.as_u128() >> 96)
    }

    /// Checks whether this ID matches a `>= 6`-character hex or hyphenated UUID prefix.
    pub fn matches_prefix(&self, prefix: &str) -> Result<bool, DomainError> {
        let hex_prefix = normalize_uuid_prefix(prefix)?;
        Ok(uuid_matches_hex_prefix(self.0, &hex_prefix))
    }
}

impl Default for ThreadId {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Display for ThreadId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0.hyphenated())
    }
}

impl FromStr for ThreadId {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse_str(s)
    }
}

impl From<Uuid> for ThreadId {
    fn from(value: Uuid) -> Self {
        Self(value)
    }
}

impl From<ThreadId> for Uuid {
    fn from(value: ThreadId) -> Self {
        value.0
    }
}

impl AsRef<Uuid> for ThreadId {
    fn as_ref(&self) -> &Uuid {
        &self.0
    }
}

impl ShortUuid for ThreadId {
    fn as_uuid(&self) -> Uuid {
        self.0
    }

    fn short_id(&self) -> String {
        ThreadId::short_id(self)
    }

    fn entity_kind() -> &'static str {
        "thread"
    }
}

/// Canonical identifier for a message inside a feedback thread (lowercase hyphenated UUID v4).
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema, TS,
)]
pub struct MessageId(pub Uuid);

impl MessageId {
    pub fn new() -> Self {
        Self(Uuid::new_v4())
    }

    pub const fn from_uuid(uuid: Uuid) -> Self {
        Self(uuid)
    }

    pub const fn as_uuid(&self) -> Uuid {
        self.0
    }

    pub fn parse_str(s: &str) -> Result<Self, DomainError> {
        let uuid = Uuid::parse_str(s.trim()).map_err(|err| {
            DomainError::validation_field("message_id", format!("invalid UUID: {err}"))
        })?;
        Ok(Self(uuid))
    }

    /// Returns the first 8 lowercase hexadecimal characters of the UUID.
    pub fn short_id(&self) -> String {
        format!("{:08x}", self.0.as_u128() >> 96)
    }

    /// Checks whether this ID matches a `>= 6`-character hex or hyphenated UUID prefix.
    pub fn matches_prefix(&self, prefix: &str) -> Result<bool, DomainError> {
        let hex_prefix = normalize_uuid_prefix(prefix)?;
        Ok(uuid_matches_hex_prefix(self.0, &hex_prefix))
    }
}

impl Default for MessageId {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Display for MessageId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0.hyphenated())
    }
}

impl FromStr for MessageId {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse_str(s)
    }
}

impl From<Uuid> for MessageId {
    fn from(value: Uuid) -> Self {
        Self(value)
    }
}

impl From<MessageId> for Uuid {
    fn from(value: MessageId) -> Self {
        value.0
    }
}

impl AsRef<Uuid> for MessageId {
    fn as_ref(&self) -> &Uuid {
        &self.0
    }
}

impl ShortUuid for MessageId {
    fn as_uuid(&self) -> Uuid {
        self.0
    }

    fn short_id(&self) -> String {
        MessageId::short_id(self)
    }

    fn entity_kind() -> &'static str {
        "message"
    }
}

fn uuid_matches_hex_prefix(uuid: Uuid, lowercase_hex_prefix: &str) -> bool {
    let mut buf = Uuid::encode_buffer();
    let simple = uuid.simple().encode_lower(&mut buf);
    simple.starts_with(lowercase_hex_prefix)
}

/// Validates and normalizes a UUID / short-ID prefix into lowercase hex digits.
pub fn normalize_uuid_prefix(prefix: &str) -> Result<String, DomainError> {
    let trimmed = prefix.trim();
    if trimmed.is_empty() {
        return Err(DomainError::ShortIdTooShort {
            prefix: prefix.to_string(),
            min_len: MIN_SHORT_ID_PREFIX_LEN,
        });
    }

    let has_hyphen = trimmed.contains('-');
    let mut hex_only = String::with_capacity(trimmed.len());

    for (idx, ch) in trimmed.char_indices() {
        if ch == '-' {
            if !matches!(idx, 8 | 13 | 18 | 23) {
                return Err(DomainError::validation_field(
                    "id",
                    format!("invalid hyphen position in UUID prefix `{prefix}`"),
                ));
            }
            continue;
        }
        if has_hyphen && matches!(idx, 8 | 13 | 18 | 23) {
            return Err(DomainError::validation_field(
                "id",
                format!("malformed hyphenated UUID prefix `{prefix}`"),
            ));
        }
        if !ch.is_ascii_hexdigit() {
            return Err(DomainError::validation_field(
                "id",
                format!("invalid character in UUID or short ID prefix `{prefix}`"),
            ));
        }
        hex_only.push(ch.to_ascii_lowercase());
    }

    if hex_only.len() > 32 || trimmed.len() > 36 {
        return Err(DomainError::validation_field(
            "id",
            format!("UUID or short ID prefix `{prefix}` exceeds 32 hex characters"),
        ));
    }

    if hex_only.len() < MIN_SHORT_ID_PREFIX_LEN {
        return Err(DomainError::ShortIdTooShort {
            prefix: prefix.to_string(),
            min_len: MIN_SHORT_ID_PREFIX_LEN,
        });
    }

    Ok(hex_only)
}

/// Resolves an unambiguous `>= 6`-character hex/UUID prefix (or full UUID) against `ids`.
pub fn resolve_short_id<I, T>(prefix: &str, ids: I) -> Result<T, DomainError>
where
    I: IntoIterator<Item = T>,
    T: ShortUuid,
{
    let hex_prefix = normalize_uuid_prefix(prefix)?;
    let mut matches: Vec<T> = Vec::new();
    for id in ids {
        if uuid_matches_hex_prefix(id.as_uuid(), &hex_prefix) && !matches.contains(&id) {
            matches.push(id);
        }
    }

    match matches.len() {
        0 => Err(DomainError::NotFound {
            entity: T::entity_kind().to_string(),
            id: prefix.trim().to_string(),
        }),
        1 => Ok(matches[0]),
        _ => Err(DomainError::ShortIdAmbiguous {
            prefix: prefix.trim().to_string(),
            candidates: matches.into_iter().map(|id| id.to_string()).collect(),
        }),
    }
}

/// Directories never searched for workspace files, at any depth.
pub const IGNORED_WORKSPACE_DIRS: &[&str] = &[".git", "node_modules", "target"];

/// Strictly validated lexical workspace-relative POSIX path (`/` separators, no traversal).
///
/// Filesystem symlink canonicalization lives in Layer 2 (`feedback-app`); Layer 0 remains pure.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, JsonSchema, TS)]
pub struct SafeRelativePath(String);

impl SafeRelativePath {
    /// Validates a clean relative POSIX path without `.` or `..` traversal, leading `/`,
    /// backslashes, Windows drive letters, UNC prefixes, or NUL/control characters.
    pub fn new(raw: impl Into<String>) -> Result<Self, DomainError> {
        let s = raw.into();
        validate_safe_relative_path(&s)?;
        Ok(Self(s))
    }

    /// Explicit helper that converts platform separators (`\` -> `/`) and strips leading `./`
    /// and trailing `/` before running strict `SafeRelativePath` validation.
    ///
    /// Still rejects `..` traversal, leading `/`, UNC prefixes, Windows drive letters, and NUL bytes.
    pub fn from_lossy_platform_path(raw: &str) -> Result<Self, DomainError> {
        if raw.contains('\0') || raw.chars().any(char::is_control) {
            return Err(DomainError::validation_field(
                "path",
                "path must not contain NUL or control characters",
            ));
        }
        if raw.starts_with("\\\\") || raw.starts_with("//") {
            return Err(DomainError::validation_field(
                "path",
                format!("UNC path is not allowed: `{raw}`"),
            ));
        }
        let mut normalized = raw.replace('\\', "/");
        if has_windows_drive_prefix(&normalized) {
            return Err(DomainError::validation_field(
                "path",
                format!("Windows drive prefix is not allowed: `{raw}`"),
            ));
        }
        while let Some(stripped) = normalized.strip_prefix("./") {
            normalized = stripped.to_owned();
        }
        while normalized.len() > 1 && normalized.ends_with('/') {
            normalized.pop();
        }
        Self::new(normalized)
    }

    /// A relative filesystem path, such as one with the workspace root stripped; `None` unless
    /// it consists of plain UTF-8 components that make a valid [`SafeRelativePath`].
    pub fn from_relative_path(rel: &std::path::Path) -> Option<Self> {
        let parts = rel
            .components()
            .map(|comp| match comp {
                std::path::Component::Normal(seg) => seg.to_str(),
                _ => None,
            })
            .collect::<Option<Vec<_>>>()?;
        Self::new(parts.join("/")).ok()
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_string(self) -> String {
        self.0
    }

    pub fn file_name(&self) -> &str {
        self.0.rsplit('/').next().unwrap_or(&self.0)
    }

    pub fn extension(&self) -> Option<&str> {
        let name = self.file_name();
        let (stem, ext) = name.rsplit_once('.')?;
        if stem.is_empty() || ext.is_empty() {
            None
        } else {
            Some(ext)
        }
    }

    pub fn parent(&self) -> Option<&str> {
        self.0.rsplit_once('/').map(|(parent, _)| parent)
    }
}

fn has_windows_drive_prefix(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn validate_safe_relative_path(s: &str) -> Result<(), ValidationError> {
    if s.is_empty() {
        return Err(ValidationError::field("path", "path must not be empty"));
    }
    if s.contains('\0') || s.chars().any(char::is_control) {
        return Err(ValidationError::field(
            "path",
            "path must not contain NUL or control characters",
        ));
    }
    if s.contains('\\') {
        return Err(ValidationError::field(
            "path",
            format!("path must use `/` separators, found backslash in `{s}`"),
        ));
    }
    if s.starts_with('/') {
        return Err(ValidationError::field(
            "path",
            format!("path must be workspace-relative without leading `/`: `{s}`"),
        ));
    }
    if s.ends_with('/') {
        return Err(ValidationError::field(
            "path",
            format!("path must not end with `/`: `{s}`"),
        ));
    }
    if has_windows_drive_prefix(s) {
        return Err(ValidationError::field(
            "path",
            format!("Windows drive letters are not allowed: `{s}`"),
        ));
    }

    for segment in s.split('/') {
        if segment.is_empty() {
            return Err(ValidationError::field(
                "path",
                format!("path contains empty segment `//`: `{s}`"),
            ));
        }
        if segment == "." || segment == ".." {
            return Err(ValidationError::field(
                "path",
                format!("path must not contain `.` or `..` segments: `{s}`"),
            ));
        }
        // On Windows `C:foo` would replace the root it is joined to, and `a.txt:s` names an
        // alternate data stream.
        let mut components = std::path::Path::new(segment).components();
        let single_normal = matches!(
            (components.next(), components.next()),
            (Some(std::path::Component::Normal(_)), None)
        );
        if !single_normal || (cfg!(windows) && segment.contains(':')) {
            return Err(ValidationError::field(
                "path",
                format!("path segment `{segment}` is not a plain file name: `{s}`"),
            ));
        }
    }

    Ok(())
}

impl<'de> Deserialize<'de> for SafeRelativePath {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(serde::de::Error::custom)
    }
}

impl fmt::Display for SafeRelativePath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl FromStr for SafeRelativePath {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::new(s)
    }
}

impl TryFrom<String> for SafeRelativePath {
    type Error = DomainError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl TryFrom<&str> for SafeRelativePath {
    type Error = DomainError;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl AsRef<str> for SafeRelativePath {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

/// Validated 64-character lowercase hexadecimal SHA-256 digest.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, JsonSchema, TS)]
pub struct Sha256Hex(String);

impl Sha256Hex {
    pub fn parse(raw: impl Into<String>) -> Result<Self, DomainError> {
        let s = raw.into();
        if s.len() != 64 || !s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(DomainError::validation_field(
                "sha256",
                format!("expected 64 lowercase hex characters for SHA-256 digest, got `{s}`"),
            ));
        }
        Ok(Self(s))
    }

    pub fn hash_bytes(bytes: &[u8]) -> Self {
        let digest = sha2::Sha256::digest(bytes);
        Self(hex::encode(digest))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_string(self) -> String {
        self.0
    }
}

impl<'de> Deserialize<'de> for Sha256Hex {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Self::parse(raw).map_err(serde::de::Error::custom)
    }
}

impl fmt::Display for Sha256Hex {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl FromStr for Sha256Hex {
    type Err = DomainError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl TryFrom<String> for Sha256Hex {
    type Error = DomainError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(value)
    }
}

impl TryFrom<&str> for Sha256Hex {
    type Error = DomainError;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        Self::parse(value)
    }
}

impl AsRef<str> for Sha256Hex {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

/// 1-based inclusive line span with optional 0-based UTF-16 code-unit columns.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct LineSpan {
    pub start_line: u32,
    pub end_line: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_col: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_col: Option<u32>,
}

impl LineSpan {
    pub const fn new(start_line: u32, end_line: u32) -> Self {
        Self {
            start_line,
            end_line,
            start_col: None,
            end_col: None,
        }
    }

    pub const fn with_cols(
        start_line: u32,
        start_col: Option<u32>,
        end_line: u32,
        end_col: Option<u32>,
    ) -> Self {
        Self {
            start_line,
            end_line,
            start_col,
            end_col,
        }
    }

    pub fn validate(&self) -> Result<(), ValidationError> {
        if self.start_line == 0 {
            return Err(ValidationError::field(
                "start_line",
                "start_line must be >= 1",
            ));
        }
        if self.end_line < self.start_line {
            return Err(ValidationError::field(
                "end_line",
                format!(
                    "end_line ({}) must be >= start_line ({})",
                    self.end_line, self.start_line
                ),
            ));
        }
        if self.start_line == self.end_line {
            if let (Some(sc), Some(ec)) = (self.start_col, self.end_col) {
                if ec < sc {
                    return Err(ValidationError::field(
                        "end_col",
                        format!("end_col ({ec}) must be >= start_col ({sc}) on a single-line span"),
                    ));
                }
            }
        }
        Ok(())
    }
}

/// Converts a UTF-8 byte index within a single line slice to a 0-based UTF-16 code-unit column.
pub fn utf8_byte_to_utf16_col(line: &str, byte_idx: usize) -> Result<u32, DomainError> {
    if byte_idx > line.len() {
        return Err(DomainError::validation_field(
            "col",
            format!(
                "UTF-8 byte index {byte_idx} exceeds line length {}",
                line.len()
            ),
        ));
    }
    if !line.is_char_boundary(byte_idx) {
        return Err(DomainError::validation_field(
            "col",
            format!("byte index {byte_idx} is not a valid UTF-8 character boundary"),
        ));
    }
    let utf16_units = line[..byte_idx].encode_utf16().count();
    u32::try_from(utf16_units).map_err(|_| {
        DomainError::validation_field("col", "line exceeds u32 UTF-16 code unit length")
    })
}

/// Converts a 0-based UTF-16 code-unit column within a single line slice to a UTF-8 byte index.
///
/// Rejects columns that exceed the line's UTF-16 length or split a UTF-16 surrogate pair.
pub fn utf16_col_to_utf8_byte(line: &str, utf16_col: u32) -> Result<usize, DomainError> {
    let mut acc: u32 = 0;
    for (byte_idx, ch) in line.char_indices() {
        if acc == utf16_col {
            return Ok(byte_idx);
        }
        let step = ch.len_utf16() as u32;
        if acc + step > utf16_col {
            return Err(DomainError::validation_field(
                "col",
                format!("UTF-16 column {utf16_col} splits a surrogate pair at byte {byte_idx}"),
            ));
        }
        acc += step;
    }
    if acc == utf16_col {
        Ok(line.len())
    } else {
        Err(DomainError::validation_field(
            "col",
            format!("UTF-16 column {utf16_col} exceeds line UTF-16 length {acc}"),
        ))
    }
}

fn line_byte_ranges(source: &str) -> Vec<(usize, usize)> {
    let mut lines = Vec::new();
    let bytes = source.as_bytes();
    let mut pos = 0;
    while pos < bytes.len() {
        match memchr_newline(bytes, pos) {
            Some(nl) => {
                let content_end = if nl > pos && bytes[nl - 1] == b'\r' {
                    nl - 1
                } else {
                    nl
                };
                lines.push((pos, content_end));
                pos = nl + 1;
            }
            None => {
                lines.push((pos, bytes.len()));
                pos = bytes.len();
            }
        }
    }
    lines
}

fn memchr_newline(bytes: &[u8], start: usize) -> Option<usize> {
    bytes[start..]
        .iter()
        .position(|&b| b == b'\n')
        .map(|offset| start + offset)
}

/// Extracts `TextQuote { exact, prefix, suffix }` for a `LineSpan` from `source`.
///
/// `context_chars` specifies the maximum number of Unicode scalar values (`char`s) included in
/// `prefix` and `suffix` (use [`DEFAULT_QUOTE_CONTEXT_CHARS`] = 150 by default).
pub fn extract_text_quote(
    source: &str,
    span: &LineSpan,
    context_chars: usize,
) -> Result<TextQuote, DomainError> {
    span.validate()?;
    let lines = line_byte_ranges(source);
    if (span.end_line as usize) > lines.len() {
        return Err(DomainError::validation_field(
            "end_line",
            format!(
                "line span {}..={} exceeds document line count ({})",
                span.start_line,
                span.end_line,
                lines.len()
            ),
        ));
    }

    let (s_start, s_end) = lines[span.start_line as usize - 1];
    let s_line = &source[s_start..s_end];
    let start_byte = match span.start_col {
        Some(col) => s_start + utf16_col_to_utf8_byte(s_line, col)?,
        None => s_start,
    };

    let (e_start, e_end) = lines[span.end_line as usize - 1];
    let e_line = &source[e_start..e_end];
    let end_byte = match span.end_col {
        Some(col) => e_start + utf16_col_to_utf8_byte(e_line, col)?,
        None => e_end,
    };

    if end_byte < start_byte {
        return Err(DomainError::validation_field(
            "end_col",
            "resolved end offset precedes start offset",
        ));
    }

    let prefix_start = if context_chars == 0 {
        start_byte
    } else {
        source[..start_byte]
            .char_indices()
            .rev()
            .take(context_chars)
            .last()
            .map(|(idx, _)| idx)
            .unwrap_or(start_byte)
    };

    let suffix_end = if context_chars == 0 {
        end_byte
    } else {
        source[end_byte..]
            .char_indices()
            .nth(context_chars)
            .map(|(idx, _)| end_byte + idx)
            .unwrap_or(source.len())
    };

    Ok(TextQuote {
        exact: source[start_byte..end_byte].to_string(),
        prefix: source[prefix_start..start_byte].to_string(),
        suffix: source[end_byte..suffix_end].to_string(),
    })
}

/// Normalized rectangle in `[0.0, 1.0]` visual top-left coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct NormRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl NormRect {
    pub fn validate(&self) -> Result<(), ValidationError> {
        if !self.x.is_finite() || !self.y.is_finite() || !self.w.is_finite() || !self.h.is_finite()
        {
            return Err(ValidationError::field(
                "rect",
                "rectangle coordinates must be finite numbers",
            ));
        }
        if !(0.0..=1.0).contains(&self.x) || !(0.0..=1.0).contains(&self.y) {
            return Err(ValidationError::field(
                "rect",
                "rectangle origin (x, y) must lie within [0.0, 1.0]",
            ));
        }
        if self.w <= 0.0 || self.h <= 0.0 || self.w > 1.0 || self.h > 1.0 {
            return Err(ValidationError::field(
                "rect",
                "rectangle dimensions (w, h) must lie within (0.0, 1.0]",
            ));
        }
        if self.x + self.w > 1.0 + 1e-12 || self.y + self.h > 1.0 + 1e-12 {
            return Err(ValidationError::field(
                "rect",
                "rectangle extends past [0.0, 1.0] bounds",
            ));
        }
        Ok(())
    }
}

/// 2D pin or rectangular region in `[0.0, 1.0]` visual coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Geometry2D {
    Point { x: f64, y: f64 },
    Rect { x: f64, y: f64, w: f64, h: f64 },
}

impl Geometry2D {
    pub fn validate(&self) -> Result<(), ValidationError> {
        match *self {
            Self::Point { x, y } => {
                if !x.is_finite() || !y.is_finite() {
                    return Err(ValidationError::field(
                        "geometry",
                        "point coordinates must be finite numbers",
                    ));
                }
                if !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
                    return Err(ValidationError::field(
                        "geometry",
                        "point coordinates (x, y) must lie within [0.0, 1.0]",
                    ));
                }
                Ok(())
            }
            Self::Rect { x, y, w, h } => NormRect { x, y, w, h }.validate(),
        }
    }
}

/// Rendered page/canvas viewport metadata (points for PDFs, pixels for raster/SVG images).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ViewportInfo {
    pub width: f64,
    pub height: f64,
    pub rotation_deg: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_box: Option<[f64; 4]>,
}

impl ViewportInfo {
    pub fn validate(&self) -> Result<(), ValidationError> {
        if !self.width.is_finite() || self.width <= 0.0 {
            return Err(ValidationError::field(
                "viewport.width",
                "viewport width must be finite and > 0",
            ));
        }
        if !self.height.is_finite() || self.height <= 0.0 {
            return Err(ValidationError::field(
                "viewport.height",
                "viewport height must be finite and > 0",
            ));
        }
        if !matches!(self.rotation_deg, 0 | 90 | 180 | 270) {
            return Err(ValidationError::field(
                "viewport.rotation_deg",
                format!(
                    "rotation_deg must be one of 0, 90, 180, 270; got {}",
                    self.rotation_deg
                ),
            ));
        }
        if let Some(vb) = self.view_box {
            if vb.iter().any(|v| !v.is_finite()) {
                return Err(ValidationError::field(
                    "viewport.view_box",
                    "view_box coordinates must be finite numbers",
                ));
            }
        }
        Ok(())
    }
}

/// Reference to a content-addressed PNG blob in the workspace's store (`blobs/<sha256>.png`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct BlobRef {
    pub sha256: Sha256Hex,
    pub media_type: String,
    pub width: u32,
    pub height: u32,
    #[ts(type = "number")]
    pub byte_size: u64,
}

impl BlobRef {
    pub fn validate(&self) -> Result<(), ValidationError> {
        if self.media_type.trim().is_empty() {
            return Err(ValidationError::field(
                "blob.media_type",
                "blob media_type must not be empty",
            ));
        }
        if self.width == 0 || self.height == 0 {
            return Err(ValidationError::field(
                "blob",
                "blob width and height must be > 0",
            ));
        }
        if self.byte_size == 0 {
            return Err(ValidationError::field(
                "blob.byte_size",
                "blob byte_size must be > 0",
            ));
        }
        Ok(())
    }
}
