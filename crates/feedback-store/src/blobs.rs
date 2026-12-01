//! Content-addressed PNG blob store (`blobs/<sha256>.png` in the workspace's store).

use std::collections::HashSet;
use std::fs;
use std::io::{self, Cursor};
use std::path::PathBuf;
use std::time::Duration;

use feedback_domain::{AnchorSelector, BlobRef, DomainError, Sha256Hex};
use image::{ImageFormat, ImageReader, Limits};

use crate::error::StoreError;
use crate::store::{write_file_atomic, DiskFeedbackStore, FeedbackStore};

/// Maximum accepted PNG blob payload size (2 MiB).
pub const MAX_BLOB_BYTES: usize = 2 * 1024 * 1024;

/// Maximum accepted PNG width or height in pixels (`1..=2048`).
pub const MAX_BLOB_DIMENSION: u32 = 2048;

/// Unreferenced blobs younger than this survive gc, so a blob uploaded for a thread that is
/// about to be created is not deleted in between.
pub const BLOB_GC_GRACE_PERIOD: Duration = Duration::from_secs(10 * 60);

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

/// Maximum size of a stored text file copy (`blobs/<sha256>.txt`).
pub const MAX_TEXT_BLOB_BYTES: usize = 2 * 1024 * 1024;

/// Content-addressed store of PNG crops and text file copies (`DESIGN.md §4.1`).
pub trait BlobStore: Send + Sync {
    fn blob_path(&self, sha256: &Sha256Hex) -> PathBuf;
    fn get_blob(&self, sha256: &Sha256Hex) -> Result<Vec<u8>, StoreError>;
    fn write_png_blob(&self, png_bytes: &[u8]) -> Result<BlobRef, StoreError>;
    fn write_text_blob(&self, text: &str) -> Result<Sha256Hex, StoreError>;
    /// The stored text whose SHA-256 is `sha256`.
    fn get_text_blob(&self, sha256: &Sha256Hex) -> Result<String, StoreError>;
    /// Removes PNG and text blobs that no thread references.
    fn gc_unreferenced_blobs(&self) -> Result<u32, StoreError>;
}


impl BlobStore for DiskFeedbackStore {
    fn blob_path(&self, sha256: &Sha256Hex) -> PathBuf {
        self.layout().blob_path(sha256)
    }

    fn get_blob(&self, sha256: &Sha256Hex) -> Result<Vec<u8>, StoreError> {
        let path = self.layout().blob_path(sha256);
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return Err(DomainError::NotFound {
                    entity: "blob".to_string(),
                    id: sha256.to_string(),
                }
                .into())
            }
            Err(err) => return Err(StoreError::io("read", path, err)),
        };
        if !bytes.starts_with(PNG_SIGNATURE) {
            return Err(StoreError::io("read", path, io::Error::other("not a PNG file")));
        }
        Ok(bytes)
    }

    fn write_png_blob(&self, png_bytes: &[u8]) -> Result<BlobRef, StoreError> {
        let (width, height) = validate_png_bytes(png_bytes)?;
        let sha256 = Sha256Hex::hash_bytes(png_bytes);
        let byte_size = u64::try_from(png_bytes.len()).unwrap_or(u64::MAX);

        self.layout().ensure_initialized()?;
        let target_path = self.layout().blob_path(&sha256);
        // Rewriting an existing blob too restarts its gc grace period.
        if let Err(err) = write_file_atomic(&target_path, png_bytes) {
            if !target_path.is_file() {
                return Err(err);
            }
        }

        Ok(BlobRef {
            sha256,
            media_type: "image/png".to_string(),
            width,
            height,
            byte_size,
        })
    }

    fn write_text_blob(&self, text: &str) -> Result<Sha256Hex, StoreError> {
        if text.len() > MAX_TEXT_BLOB_BYTES {
            return Err(DomainError::validation_field(
                "text",
                format!("text exceeds the maximum of {MAX_TEXT_BLOB_BYTES} bytes"),
            )
            .into());
        }
        let sha256 = Sha256Hex::hash_bytes(text.as_bytes());
        self.layout().ensure_initialized()?;
        let target_path = self.layout().text_blob_path(&sha256);
        if let Err(err) = write_file_atomic(&target_path, text.as_bytes()) {
            if !target_path.is_file() {
                return Err(err);
            }
        }
        Ok(sha256)
    }

    fn get_text_blob(&self, sha256: &Sha256Hex) -> Result<String, StoreError> {
        let path = self.layout().text_blob_path(sha256);
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return Err(DomainError::NotFound {
                    entity: "text blob".to_string(),
                    id: sha256.to_string(),
                }
                .into())
            }
            Err(err) => return Err(StoreError::io("read", path, err)),
        };
        if Sha256Hex::hash_bytes(&bytes) != *sha256 {
            return Err(StoreError::io("read", path, io::Error::other("content does not match its hash")));
        }
        String::from_utf8(bytes)
            .map_err(|_| StoreError::io("read", path, io::Error::other("not UTF-8 text")))
    }

    fn gc_unreferenced_blobs(&self) -> Result<u32, StoreError> {
        let (threads, corrupt) = self.scan_threads()?;
        // A corrupt thread file may still reference blobs.
        if let Some((path, reason)) = corrupt.into_iter().next() {
            return Err(StoreError::CorruptThreadFile { path, reason });
        }
        let mut referenced: HashSet<Sha256Hex> = HashSet::new();
        for stored in &threads {
            if let Some(baseline) = &stored.item.baseline {
                referenced.insert(baseline.sha256.clone());
            }
            if let AnchorSelector::SpatialRegion {
                snapshot,
                context_snapshot,
                ..
            } = &stored.item.anchor.selector
            {
                if let Some(blob) = snapshot {
                    referenced.insert(blob.sha256.clone());
                }
                if let Some(blob) = context_snapshot {
                    referenced.insert(blob.sha256.clone());
                }
            }
        }

        let blobs_dir = self.layout().blobs_dir();
        let entries = match fs::read_dir(&blobs_dir) {
            Ok(entries) => entries,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(err) => return Err(StoreError::io("read directory", &blobs_dir, err)),
        };

        let mut removed = 0u32;
        for entry_res in entries {
            let entry = entry_res.map_err(|err| StoreError::io("read directory", &blobs_dir, err))?;
            let path = entry.path();
            let Some(file_name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if file_name.starts_with('.') || file_name.contains(".tmp") {
                continue;
            }
            let Some(stem) = file_name
                .strip_suffix(".png")
                .or_else(|| file_name.strip_suffix(".txt"))
            else {
                continue;
            };
            let Ok(sha) = Sha256Hex::parse(stem) else {
                continue;
            };
            let fresh = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .is_ok_and(|modified| {
                    modified.elapsed().map_or(true, |age| age < BLOB_GC_GRACE_PERIOD)
                });
            if !referenced.contains(&sha) && !fresh {
                fs::remove_file(&path).map_err(|err| StoreError::io("remove", &path, err))?;
                removed += 1;
            }
        }

        Ok(removed)
    }
}

fn validate_png_bytes(bytes: &[u8]) -> Result<(u32, u32), StoreError> {
    if bytes.is_empty() {
        return Err(DomainError::validation_field("blob", "PNG blob must not be empty").into());
    }
    if bytes.len() > MAX_BLOB_BYTES {
        return Err(DomainError::validation_field(
            "blob",
            format!(
                "PNG blob size ({} bytes) exceeds maximum of {MAX_BLOB_BYTES} bytes",
                bytes.len()
            ),
        )
        .into());
    }
    if bytes.len() < PNG_SIGNATURE.len() || &bytes[..PNG_SIGNATURE.len()] != PNG_SIGNATURE {
        return Err(DomainError::validation_field(
            "blob",
            "blob must be a valid PNG image",
        )
        .into());
    }

    let format = image::guess_format(bytes).map_err(|err| {
        DomainError::validation_field("blob", format!("failed to detect image format: {err}"))
    })?;
    if format != ImageFormat::Png {
        return Err(DomainError::validation_field(
            "blob",
            format!("blob format must be PNG, got {format:?}"),
        )
        .into());
    }

    let mut dim_reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
    dim_reader.set_format(ImageFormat::Png);
    let (width, height) = dim_reader.into_dimensions().map_err(|err| {
        DomainError::validation_field("blob", format!("invalid PNG header/dimensions: {err}"))
    })?;

    if width == 0 || height == 0 || width > MAX_BLOB_DIMENSION || height > MAX_BLOB_DIMENSION {
        return Err(DomainError::validation_field(
            "blob",
            format!(
                "PNG dimensions ({width}x{height}) must be within 1..={MAX_BLOB_DIMENSION} px"
            ),
        )
        .into());
    }

    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_BLOB_DIMENSION);
    limits.max_image_height = Some(MAX_BLOB_DIMENSION);
    limits.max_alloc = Some(64 * 1024 * 1024);

    let mut decode_reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
    decode_reader.limits(limits);
    decode_reader.decode().map_err(|err| {
        DomainError::validation_field("blob", format!("corrupt PNG image data: {err}"))
    })?;

    Ok((width, height))
}
