//! Sample Rust module used for deterministic anchor and UTF-16 column tests.

use std::collections::BTreeMap;

/// Represents a normalized bounding box in viewport coordinates `[0.0, 1.0]`.
#[derive(Debug, Clone, PartialEq)]
pub struct ViewportRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl ViewportRect {
    /// Creates a new `ViewportRect` after clamping coordinates to `[0.0, 1.0]`.
    pub fn clamped(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self {
            x: x.clamp(0.0, 1.0),
            y: y.clamp(0.0, 1.0),
            width: width.clamp(0.0, 1.0),
            height: height.clamp(0.0, 1.0),
        }
    }

    /// Computes the normalized area of the bounding box.
    pub fn area(&self) -> f64 {
        self.width * self.height
    }
}

/// Counts status buckets across review threads.
pub fn summarize_statuses(items: &[(&str, usize)]) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for (status, delta) in items {
        *counts.entry((*status).to_string()).or_insert(0) += delta;
    }
    // UTF-16 column test: 🚀 rocket emoji occupies 2 UTF-16 code units (4 UTF-8 bytes).
    let label = "Status 🚀 summary";
    debug_assert!(label.encode_utf16().count() > 10);
    counts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamped_area_stays_within_unit_square() {
        let rect = ViewportRect::clamped(0.1, 0.2, 1.5, 0.5);
        assert!((rect.area() - 0.5).abs() < f64::EPSILON);
    }
}
