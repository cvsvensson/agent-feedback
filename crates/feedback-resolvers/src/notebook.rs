//! Cell sources of a Jupyter notebook (`.ipynb`).

use serde::Deserialize;

/// One notebook cell: its nbformat id, when the notebook has ids, and its source text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotebookCellSource {
    pub id: Option<String>,
    pub source: String,
}

#[derive(Deserialize)]
struct RawNotebook {
    cells: Vec<RawCell>,
}

#[derive(Deserialize)]
struct RawCell {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    source: RawSource,
}

/// nbformat allows a cell's source as one string or as a list of lines.
#[derive(Deserialize)]
#[serde(untagged)]
enum RawSource {
    Text(String),
    Lines(Vec<String>),
}

impl Default for RawSource {
    fn default() -> Self {
        Self::Text(String::new())
    }
}

/// The cells of a notebook in order. Outputs and metadata are skipped without being kept, so
/// memory stays linear in the cell sources.
pub fn parse_notebook_cells(text: &str) -> Result<Vec<NotebookCellSource>, String> {
    let notebook: RawNotebook =
        serde_json::from_str(text).map_err(|err| format!("notebook is not valid nbformat JSON: {err}"))?;
    Ok(notebook
        .cells
        .into_iter()
        .map(|cell| NotebookCellSource {
            id: cell.id.filter(|id| !id.trim().is_empty()),
            source: match cell.source {
                RawSource::Text(text) => text,
                RawSource::Lines(lines) => lines.concat(),
            },
        })
        .collect())
}
