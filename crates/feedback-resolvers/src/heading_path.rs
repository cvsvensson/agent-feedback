use std::fmt;
use std::sync::Arc;

use crate::util::normalize_heading_title;

/// Titles of the headings enclosing a point of a document, outermost first.
///
/// Paths that share a prefix share its storage, so a document's paths take memory linear in its
/// headings however deep they nest.
#[derive(Clone, Default)]
pub struct HeadingPath(Option<Arc<HeadingNode>>);

struct HeadingNode {
    title: String,
    len: usize,
    parent: HeadingPath,
}

impl HeadingPath {
    /// This path extended by a heading titled `title`.
    pub fn child(&self, title: String) -> Self {
        Self(Some(Arc::new(HeadingNode {
            title,
            len: self.len() + 1,
            parent: self.clone(),
        })))
    }

    pub fn len(&self) -> usize {
        self.0.as_ref().map_or(0, |n| n.len)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_none()
    }

    /// The innermost title.
    pub fn last(&self) -> Option<&String> {
        self.0.as_ref().map(|n| &n.title)
    }

    /// Titles innermost first.
    pub fn iter_rev(&self) -> impl Iterator<Item = &String> {
        std::iter::successors(self.0.as_deref(), |n| n.parent.0.as_deref()).map(|n| &n.title)
    }

    pub fn to_vec(&self) -> Vec<String> {
        let mut titles: Vec<String> = self.iter_rev().cloned().collect();
        titles.reverse();
        titles
    }

    /// Score in `[0, 1]` for how well this path agrees with a PDF outline path: 1 when the
    /// innermost titles agree, 0.75 when the outline's last title is an outer heading here, and
    /// 0.5 when the outline is empty.
    pub(crate) fn outline_match_bonus(&self, outline_path: &[String]) -> f64 {
        let Some(target) = outline_path.last() else {
            return 0.5;
        };
        let target = normalize_heading_title(target);
        let mut titles = self
            .iter_rev()
            .map(|t| normalize_heading_title(t) == target);
        if titles.next().unwrap_or(false) {
            1.0
        } else if titles.any(|m| m) {
            0.75
        } else {
            0.0
        }
    }
}

impl PartialEq<[String]> for HeadingPath {
    fn eq(&self, other: &[String]) -> bool {
        self.len() == other.len() && self.iter_rev().eq(other.iter().rev())
    }
}

impl PartialEq<&[String]> for HeadingPath {
    fn eq(&self, other: &&[String]) -> bool {
        *self == **other
    }
}

impl fmt::Debug for HeadingPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_list().entries(self.to_vec()).finish()
    }
}

// Dropping a long chain recursively could overflow the stack, so unlink it iteratively.
impl Drop for HeadingNode {
    fn drop(&mut self) {
        let mut next = self.parent.0.take();
        while let Some(node) = next {
            next = Arc::try_unwrap(node)
                .ok()
                .and_then(|mut n| n.parent.0.take());
        }
    }
}
