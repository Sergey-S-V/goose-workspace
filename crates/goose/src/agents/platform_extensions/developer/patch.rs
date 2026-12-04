use anyhow::{bail, Context, Result};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::path::{Component, Path, PathBuf};

#[derive(Deserialize, JsonSchema)]
pub(super) struct PatchParams {
    /// *** Begin Patch / *** End Patch format. Supports Add File, Delete File, Update File,
    /// optional Move to, and @@ hunks with context, -removed and +added lines.
    pub patch: String,
}

fn path(root: &Path, name: &str) -> Result<PathBuf> {
    let relative = Path::new(name.trim());
    if relative.as_os_str().is_empty()
        || relative
            .components()
            .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
    {
        bail!("Patch paths must be relative and cannot contain '..': {name}");
    }
    let target = root.join(relative);
    let mut ancestor = target.as_path();
    while !ancestor.exists() {
        ancestor = ancestor.parent().context("Invalid patch path")?;
    }
    if !ancestor.canonicalize()?.starts_with(root) {
        bail!("Patch path leaves the project: {name}");
    }
    Ok(target)
}

fn update(original: &str, body: &[&str]) -> Result<String> {
    let crlf = original.contains("\r\n");
    let normalized = original.replace("\r\n", "\n");
    let mut lines: Vec<String> = normalized.lines().map(str::to_owned).collect();
    let mut cursor = 0;
    let mut index = 0;
    while index < body.len() {
        let header = body[index];
        if !header.starts_with("@@") {
            bail!("Expected @@ hunk, got {header}");
        }
        let anchor = header.trim_start_matches("@@").trim();
        if !anchor.is_empty() && !anchor.starts_with('-') {
            let found = lines[cursor..]
                .iter()
                .position(|line| line == anchor)
                .context("Hunk anchor not found")?;
            cursor += found + 1;
        }
        index += 1;
        let mut before = Vec::new();
        let mut after = Vec::new();
        let mut at_end = false;
        while index < body.len() && !body[index].starts_with("@@") {
            let line = body[index];
            index += 1;
            if line == "*** End of File" {
                at_end = true;
                continue;
            }
            match line.as_bytes().first() {
                Some(b' ') => {
                    before.push(line[1..].to_owned());
                    after.push(line[1..].to_owned());
                }
                Some(b'-') => before.push(line[1..].to_owned()),
                Some(b'+') => after.push(line[1..].to_owned()),
                _ => bail!("Invalid patch line: {line}"),
            }
        }
        let candidates: Vec<_> = (cursor..=lines.len())
            .filter(|start| {
                let end = start + before.len();
                end <= lines.len()
                    && (!at_end || end == lines.len())
                    && lines[*start..end] == before
            })
            .collect();
        let start = if before.is_empty() {
            if lines.is_empty() || at_end {
                lines.len()
            } else {
                bail!("Insertion into a nonempty file needs context");
            }
        } else {
            if candidates.len() != 1 {
                bail!(
                    "Hunk must match uniquely; found {} matches",
                    candidates.len()
                );
            }
            candidates[0]
        };
        let count = after.len();
        lines.splice(start..start + before.len(), after);
        cursor = start + count;
    }
    let mut result = lines.join("\n");
    if !lines.is_empty() {
        result.push('\n');
    }
    Ok(if crlf {
        result.replace('\n', "\r\n")
    } else {
        result
    })
}

pub(super) fn apply(params: PatchParams, cwd: Option<&Path>) -> Result<Value> {
    if params.patch.len() > 4 * 1024 * 1024 {
        bail!("Patch exceeds 4 MiB");
    }
    let root = cwd.unwrap_or(Path::new(".")).canonicalize()?;
    let normalized = params.patch.replace("\r\n", "\n");
    let lines: Vec<_> = normalized.trim_end_matches('\n').split('\n').collect();
    if lines.first() != Some(&"*** Begin Patch") || lines.last() != Some(&"*** End Patch") {
        bail!("Expected *** Begin Patch and *** End Patch");
    }
    let mut changes: BTreeMap<PathBuf, Option<Vec<u8>>> = BTreeMap::new();
    let mut originals = BTreeMap::new();
    let mut touched = HashSet::new();
    let mut index = 1;
    while index + 1 < lines.len() {
        let header = lines[index];
        index += 1;
        let (operation, name) = if let Some(name) = header.strip_prefix("*** Add File: ") {
            ("add", name)
        } else if let Some(name) = header.strip_prefix("*** Update File: ") {
            ("update", name)
        } else if let Some(name) = header.strip_prefix("*** Delete File: ") {
            ("delete", name)
        } else {
            bail!("Unknown patch operation: {header}");
        };
        let target = path(&root, name)?;
        if !touched.insert(target.clone()) {
            bail!("File appears more than once: {name}");
        }
        let original = match std::fs::read(&target) {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        originals.insert(target.clone(), original.clone());
        let destination = if operation == "update" && lines[index].starts_with("*** Move to: ") {
            let value = path(&root, lines[index].trim_start_matches("*** Move to: "))?;
            index += 1;
            if value.exists() || !touched.insert(value.clone()) {
                bail!("Move destination already exists or is duplicated");
            }
            originals.insert(value.clone(), None);
            value
        } else {
            target.clone()
        };
        let begin = index;
        while index + 1 < lines.len()
            && (!lines[index].starts_with("*** ") || lines[index] == "*** End of File")
        {
            index += 1;
        }
        let content = match operation {
            "add" => {
                if original.is_some() {
                    bail!("Cannot add existing file: {name}");
                }
                let mut text = String::new();
                for line in &lines[begin..index] {
                    text.push_str(
                        line.strip_prefix('+')
                            .context("Added lines must start with +")?,
                    );
                    text.push('\n');
                }
                Some(text.into_bytes())
            }
            "delete" => {
                if original.is_none() {
                    bail!("Cannot delete missing file: {name}");
                }
                None
            }
            _ => Some(
                update(
                    std::str::from_utf8(
                        original
                            .as_deref()
                            .context("Update target does not exist")?,
                    )?,
                    &lines[begin..index],
                )?
                .into_bytes(),
            ),
        };
        if destination != target {
            changes.insert(target, None);
        }
        changes.insert(destination, content);
    }
    if changes.is_empty() {
        bail!("Empty patch");
    }
    for (path, original) in &originals {
        if std::fs::read(path).ok().as_ref() != original.as_ref() {
            bail!("File changed while preparing patch: {}", path.display());
        }
    }
    let mut committed = Vec::<PathBuf>::new();
    for (path, content) in &changes {
        let result = (|| -> Result<()> {
            if let Some(bytes) = content {
                std::fs::create_dir_all(path.parent().context("Missing parent")?)?;
                std::fs::write(path, bytes)?;
            } else {
                std::fs::remove_file(path)?;
            }
            Ok(())
        })();
        if let Err(error) = result {
            for path in committed.iter().rev() {
                if std::fs::read(path).ok().as_ref() == changes[path].as_ref() {
                    if let Some(bytes) = &originals[path] {
                        let _ = std::fs::write(path, bytes);
                    } else {
                        let _ = std::fs::remove_file(path);
                    }
                }
            }
            return Err(error);
        }
        committed.push(path.clone());
    }
    Ok(
        json!({"changed":changes.keys().map(|path| path.strip_prefix(&root).unwrap_or(path).to_string_lossy().to_string()).collect::<Vec<_>>()}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn updates_a_file_with_unique_context_and_preserves_crlf() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("file.txt");
        fs::write(&file, "first\r\nold\r\nlast\r\n").unwrap();
        apply(PatchParams { patch: "*** Begin Patch\n*** Update File: file.txt\n@@ first\n-old\n+new\n last\n*** End Patch".into() }, Some(temp.path())).unwrap();
        assert_eq!(
            fs::read_to_string(file).unwrap(),
            "first\r\nnew\r\nlast\r\n"
        );
    }

    #[test]
    fn rejects_ambiguous_hunks_without_writing() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("file.txt");
        fs::write(&file, "same\nsame\n").unwrap();
        let result = apply(
            PatchParams {
                patch:
                    "*** Begin Patch\n*** Update File: file.txt\n@@\n-same\n+changed\n*** End Patch"
                        .into(),
            },
            Some(temp.path()),
        );
        assert!(result.unwrap_err().to_string().contains("match uniquely"));
        assert_eq!(fs::read_to_string(file).unwrap(), "same\nsame\n");
    }

    #[test]
    fn rejects_paths_outside_the_project() {
        let temp = tempfile::tempdir().unwrap();
        let result = apply(
            PatchParams {
                patch: "*** Begin Patch\n*** Add File: ../outside.txt\n+unsafe\n*** End Patch"
                    .into(),
            },
            Some(temp.path()),
        );
        assert!(result.unwrap_err().to_string().contains("relative"));
    }
}
