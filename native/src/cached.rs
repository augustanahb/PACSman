//! Lists studies the current PACSman has already downloaded. It only reads them.

use std::path::{Path, PathBuf};

use serde_json::Value;

#[derive(Clone, Debug, PartialEq)]
pub struct Study {
    pub folder: PathBuf,
    pub uid: String,
    pub patient: String,
    pub patient_id: String,
    pub description: String,
    pub date: String,
    pub time: String,
    pub modalities: String,
    pub images: u64,
    pub bytes: u64,
}

const SUMMARY: &str = "download-summary-v1.json";
/// The current app's identifier, which names its data folder.
const APP_FOLDER: &str = "io.github.augustanahb.pacsman.rust-preview";

/// Where the current app keeps its PACS settings.
pub fn settings_folder() -> Option<PathBuf> {
    let base = if cfg!(windows) {
        PathBuf::from(std::env::var_os("APPDATA")?)
    } else {
        std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).or_else(|| Some(PathBuf::from(std::env::var_os("HOME")?).join(".local/share")))?
    };
    Some(base.join(APP_FOLDER))
}

fn roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let settings = settings_folder();
    let location = settings.as_ref()
        .and_then(|folder| std::fs::read(folder.join("download-location.json")).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    if let Some(location) = location {
        roots.extend(location["current"].as_str().map(PathBuf::from));
        roots.extend(location["previous"].as_array().into_iter().flatten().filter_map(|path| path.as_str().map(PathBuf::from)));
    }
    if cfg!(windows) {
        if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            roots.push(local.join("PACSman").join("Studies"));
            roots.push(local.join("PACSman").join("Companion").join("Studies"));
        }
    } else {
        roots.extend(settings.map(|folder| folder.join("Companion").join("Studies")));
    }
    roots
}

fn folders(path: &Path) -> impl Iterator<Item = PathBuf> {
    path.read_dir().into_iter().flatten().flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
}

pub fn text(item: &Value, tag: &str) -> String {
    let value = &item[tag]["Value"][0];
    let text = value["Alphabetic"].as_str().or_else(|| value.as_str()).map(str::to_owned);
    text.or_else(|| value.is_number().then(|| value.to_string())).unwrap_or_default()
}

pub fn person(name: &str) -> String {
    name.split('=').next().unwrap_or("").replace('^', " ").trim().to_owned()
}

fn read(folder: PathBuf) -> Option<Study> {
    let summary: Value = serde_json::from_slice(&std::fs::read(folder.join(SUMMARY)).ok()?).ok()?;
    Some(Study {
        folder,
        uid: summary["study"].as_str()?.to_owned(),
        patient: person(&text(&summary, "00100010")),
        patient_id: text(&summary, "00100020"),
        description: text(&summary, "00081030"),
        date: text(&summary, "00080020"),
        time: text(&summary, "00080030"),
        modalities: summary["modalities"].as_array()?.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
        images: summary["instances"].as_u64()?,
        bytes: summary["size"].as_u64().unwrap_or(0),
    })
}

fn list_in(roots: &[PathBuf]) -> Vec<Study> {
    let mut studies: Vec<Study> = Vec::new();
    for root in roots {
        for folder in folders(root).flat_map(|group| folders(&group).collect::<Vec<_>>()) {
            let stage = folder.file_name().and_then(|name| name.to_str())
                .is_none_or(|name| ["incoming-", "promote-", "replaced-"].iter().any(|prefix| name.starts_with(prefix)));
            if !stage && let Some(study) = read(folder) && !studies.iter().any(|other| other.folder == study.folder) {
                studies.push(study);
            }
        }
    }
    studies.sort_by(|a, b| (&b.date, &b.time, &b.uid).cmp(&(&a.date, &a.time, &a.uid)));
    studies
}

/// Newest study first.
pub fn list() -> Vec<Study> {
    list_in(&roots())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_studies_by_date_and_skips_other_folders() {
        let root = tempfile::tempdir().unwrap();
        for (name, date) in [("a", "20260101"), ("b", "20260301")] {
            let folder = root.path().join("SYNTH").join(name);
            std::fs::create_dir_all(&folder).unwrap();
            let summary = serde_json::json!({
                "00100010": { "vr": "PN", "Value": [{ "Alphabetic": "SYNTHETIC^PHANTOM" }] },
                "00080020": { "vr": "DA", "Value": [date] },
                "study": "1.2.3", "cache": "0123456789abcdef", "instances": 4, "size": 2048, "modalities": ["CT", "SR"],
            });
            std::fs::write(folder.join(SUMMARY), summary.to_string()).unwrap();
        }
        std::fs::create_dir_all(root.path().join("SYNTH").join("unfinished")).unwrap();
        let stage = root.path().join("SYNTH").join("incoming-1");
        std::fs::create_dir_all(&stage).unwrap();
        std::fs::copy(root.path().join("SYNTH/a").join(SUMMARY), stage.join(SUMMARY)).unwrap();
        let studies = list_in(&[root.path().to_owned(), root.path().join("missing")]);
        assert_eq!(studies.iter().map(|study| study.date.as_str()).collect::<Vec<_>>(), ["20260301", "20260101"]);
        assert_eq!((studies[0].patient.as_str(), studies[0].modalities.as_str(), studies[0].images), ("SYNTHETIC PHANTOM", "CT, SR", 4));
    }
}
