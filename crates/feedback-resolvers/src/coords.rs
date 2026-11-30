use feedback_domain::{Geometry2D, NormRect, ViewportInfo};

use crate::error::ResolverError;

/// TeX scaled points (`sp`) per PDF big point (`bp`): `(72.27 / 72.0) * 65536.0 = 65781.76`.
pub const TEX_SP_PER_BP: f64 = (72.27 / 72.0) * 65_536.0;

/// Canonical unrotated PDF page coordinate in big points (`bp`), top-left origin `(0, 0)`.
///
/// This matches SyncTeX's coordinate frame (`+x` right, `+y` down from page top).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PdfPointBp {
    pub x: f64,
    pub y: f64,
}

/// Canonical unrotated PDF bounding box in big points (`bp`), top-left origin.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PdfRectBp {
    pub x_min: f64,
    pub y_min: f64,
    pub x_max: f64,
    pub y_max: f64,
}

impl PdfRectBp {
    pub fn contains(&self, pt: PdfPointBp) -> bool {
        pt.x >= self.x_min && pt.x <= self.x_max && pt.y >= self.y_min && pt.y <= self.y_max
    }

    pub fn center(&self) -> PdfPointBp {
        PdfPointBp {
            x: 0.5 * (self.x_min + self.x_max),
            y: 0.5 * (self.y_min + self.y_max),
        }
    }
}

/// Converts PDF big points (`bp`) to TeX scaled points (`sp`).
pub fn bp_to_sp(bp: f64) -> f64 {
    bp * TEX_SP_PER_BP
}

/// Converts TeX scaled points (`sp`) to PDF big points (`bp`).
pub fn sp_to_bp(sp: f64) -> f64 {
    sp / TEX_SP_PER_BP
}

/// Returns the canonical unrotated `(width_bp, height_bp)` for a visual `ViewportInfo`.
pub const fn unrotated_page_size_bp(viewport: &ViewportInfo) -> (f64, f64) {
    match viewport.rotation_deg {
        90 | 270 => (viewport.height, viewport.width),
        _ => (viewport.width, viewport.height),
    }
}

/// Maps visual `[0.0, 1.0]` top-left normalized `(nx, ny)` coordinates and `ViewportInfo`
/// (`0°`, `90°`, `180°`, `270°`) to canonical unrotated page big points (`bp`, top-left origin).
pub fn unrotate_norm_point(
    nx: f64,
    ny: f64,
    viewport: &ViewportInfo,
) -> Result<PdfPointBp, ResolverError> {
    viewport.validate()?;
    let nx = nx.clamp(0.0, 1.0);
    let ny = ny.clamp(0.0, 1.0);
    let w = viewport.width;
    let h = viewport.height;

    let (x, y) = match viewport.rotation_deg {
        0 => (nx * w, ny * h),
        90 => (ny * h, (1.0 - nx) * w),
        180 => ((1.0 - nx) * w, (1.0 - ny) * h),
        270 => ((1.0 - ny) * h, nx * w),
        other => {
            return Err(feedback_domain::ValidationError::field(
                "viewport.rotation_deg",
                format!("unsupported rotation {other}"),
            )
            .into());
        }
    };

    Ok(PdfPointBp { x, y })
}

/// Maps a visual normalized [`NormRect`] to canonical unrotated page big points (`bp`).
pub fn unrotate_norm_rect(
    rect: &NormRect,
    viewport: &ViewportInfo,
) -> Result<PdfRectBp, ResolverError> {
    rect.validate()?;
    let p1 = unrotate_norm_point(rect.x, rect.y, viewport)?;
    let p2 = unrotate_norm_point(rect.x + rect.w, rect.y + rect.h, viewport)?;
    Ok(PdfRectBp {
        x_min: p1.x.min(p2.x),
        y_min: p1.y.min(p2.y),
        x_max: p1.x.max(p2.x),
        y_max: p1.y.max(p2.y),
    })
}

/// Produces canonical top-left `bp` sample points for a [`Geometry2D`] (1 point for `Point`,
/// 5-point center + inset-corners pattern for `Rect`).
pub fn sample_points_for_geometry(
    geometry: &Geometry2D,
    viewport: &ViewportInfo,
) -> Result<Vec<PdfPointBp>, ResolverError> {
    geometry.validate()?;
    match *geometry {
        Geometry2D::Point { x, y } => Ok(vec![unrotate_norm_point(x, y, viewport)?]),
        Geometry2D::Rect { x, y, w, h } => {
            let samples = [
                (x + 0.50 * w, y + 0.50 * h),
                (x + 0.15 * w, y + 0.15 * h),
                (x + 0.85 * w, y + 0.15 * h),
                (x + 0.15 * w, y + 0.85 * h),
                (x + 0.85 * w, y + 0.85 * h),
            ];
            samples
                .into_iter()
                .map(|(sx, sy)| unrotate_norm_point(sx, sy, viewport))
                .collect()
        }
    }
}
