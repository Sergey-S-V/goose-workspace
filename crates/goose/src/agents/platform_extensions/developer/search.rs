use anyhow::{bail, Result};
use ignore::{gitignore::GitignoreBuilder, WalkBuilder};
use regex::RegexBuilder;
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

#[derive(Deserialize, JsonSchema)]
pub(super) struct SearchParams {
    /// Directory or file, relative to the current project. Defaults to the project root.
    pub path: Option<String>,
    /// File glob such as **/*.rs. Respects .gitignore.
    pub glob: Option<String>,
    /// Text or regular expression. Required for search_text.
    pub query: Option<String>,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    pub max_results: Option<usize>,
}

pub(super) fn resolve(path: &str, cwd: Option<&Path>) -> PathBuf {
    let path = PathBuf::from(path);
    if path.is_absolute() {
        path
    } else {
        cwd.unwrap_or(Path::new(".")).join(path)
    }
}

pub(super) fn search(
    params: SearchParams,
    cwd: Option<&Path>,
    text: bool,
    cancel: CancellationToken,
) -> Result<Value> {
    let root = resolve(params.path.as_deref().unwrap_or("."), cwd);
    if !root.exists() {
        bail!("Path does not exist: {}", root.display());
    }
    let mut builder = WalkBuilder::new(&root);
    builder
        .hidden(false)
        .filter_entry(|entry| entry.file_name() != ".git");
    if text {
        builder.max_filesize(Some(4 * 1024 * 1024));
    }
    let glob = if let Some(glob) = params.glob {
        let mut matcher = GitignoreBuilder::new(if root.is_dir() {
            &root
        } else {
            root.parent().unwrap_or(Path::new("."))
        });
        if glob.starts_with('!') {
            bail!("Use a positive file glob");
        }
        matcher.add_line(None, &glob)?;
        Some(matcher.build()?)
    } else {
        None
    };
    let pattern = if text {
        let query = params
            .query
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("query is required"))?;
        if query.is_empty() {
            bail!("query must not be empty");
        }
        Some(
            RegexBuilder::new(&if params.regex {
                query.to_owned()
            } else {
                regex::escape(query)
            })
            .case_insensitive(!params.case_sensitive)
            .size_limit(2 * 1024 * 1024)
            .build()?,
        )
    } else {
        None
    };
    let limit = params.max_results.unwrap_or(100).clamp(1, 1000);
    let mut matches = Vec::new();
    let mut truncated = false;
    let mut skipped = 0;
    'files: for entry in builder.build() {
        if cancel.is_cancelled() {
            bail!("Search cancelled");
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => {
                skipped += 1;
                continue;
            }
        };
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        let path = entry.path();
        if glob
            .as_ref()
            .is_some_and(|glob| !glob.matched(path, false).is_ignore())
        {
            continue;
        }
        let display = path
            .strip_prefix(cwd.unwrap_or(&root))
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/");
        if let Some(pattern) = &pattern {
            let file = match std::fs::File::open(path) {
                Ok(file) => file,
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            for (index, line) in BufReader::new(file).lines().enumerate() {
                if cancel.is_cancelled() {
                    bail!("Search cancelled");
                }
                let line = match line {
                    Ok(line) if !line.contains('\0') => line,
                    _ => {
                        skipped += 1;
                        break;
                    }
                };
                if pattern.is_match(&line) {
                    if matches.len() == limit {
                        truncated = true;
                        break 'files;
                    }
                    matches.push(json!({"path":display,"line":index+1,"text":line.chars().take(1000).collect::<String>()}));
                }
            }
        } else {
            if matches.len() == limit {
                truncated = true;
                break;
            }
            matches.push(json!({"path":display}));
        }
    }
    Ok(json!({"matches":matches,"truncated":truncated,"skipped":skipped}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn text_search_returns_path_and_line_and_respects_limit() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("one.rs"), "alpha\nbeta alpha\n").unwrap();
        fs::write(temp.path().join("two.txt"), "alpha\n").unwrap();
        let result = search(
            SearchParams {
                path: None,
                glob: Some("*.rs".into()),
                query: Some("alpha".into()),
                regex: false,
                case_sensitive: true,
                max_results: Some(1),
            },
            Some(temp.path()),
            true,
            CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(result["matches"].as_array().unwrap().len(), 1);
        assert_eq!(result["matches"][0]["line"], 1);
        assert_eq!(result["truncated"], true);
    }

    #[test]
    fn search_rejects_missing_query_and_honors_cancellation() {
        let temp = tempfile::tempdir().unwrap();
        let error = search(
            SearchParams {
                path: None,
                glob: None,
                query: None,
                regex: false,
                case_sensitive: false,
                max_results: None,
            },
            Some(temp.path()),
            true,
            CancellationToken::new(),
        )
        .unwrap_err();
        assert!(error.to_string().contains("query is required"));
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let error = search(
            SearchParams {
                path: None,
                glob: None,
                query: None,
                regex: false,
                case_sensitive: false,
                max_results: None,
            },
            Some(temp.path()),
            false,
            cancelled,
        )
        .unwrap_err();
        assert!(error.to_string().contains("cancelled"));
    }
}
