// Parallel traversal from https://github.com/Byron/dua-cli (dua-core, MIT).
pub(crate) mod index;
use dua_core::{Entry, Options, Order};
use serde::Serialize;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    time::Instant,
};

#[derive(Serialize)]
struct Item {
    path: PathBuf,
    name: String,
    directory: bool,
    bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    entries: Vec<Item>,
    root_meta: Identity,
    dir_sizes: HashMap<PathBuf, DirectorySize>,
    total_bytes: u64,
    partial: bool,
    duration_ms: u128,
    engine: &'static str,
}

#[derive(Serialize)]
struct Identity {
    // Inodes may exceed JavaScript's safe integer range.
    dev: String,
    ino: String,
}

impl From<(u64, u64)> for Identity {
    fn from((dev, ino): (u64, u64)) -> Self {
        Self {
            dev: dev.to_string(),
            ino: ino.to_string(),
        }
    }
}

#[derive(Serialize)]
struct DirectorySize {
    bytes: u64,
    #[serde(flatten)]
    identity: Identity,
}

#[derive(Default, Clone, Copy)]
struct Directory {
    parent: usize,
    bytes: u64,
    shared: bool,
}

#[cfg(unix)]
fn identity(meta: &dua_core::Metadata) -> Option<(u64, u64)> {
    Some((meta.dev(), meta.ino()))
}

#[cfg(windows)]
fn identity(meta: &dua_core::Metadata) -> Option<(u64, u64)> {
    meta.hard_link_id()
}

fn same_filesystem(root_device: u64, entry: Option<(u64, u64)>) -> bool {
    entry.is_some_and(|(device, _)| device == root_device)
}

fn checked_path(path: PathBuf) -> io::Result<PathBuf> {
    // Components and absolute() can normalize away a dot before we see it.
    if !path.is_absolute()
        || path
            .as_os_str()
            .as_encoded_bytes()
            .split(|&b| b == b'/' || (cfg!(windows) && b == b'\\'))
            .any(|part| part == b"." || part == b"..")
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected an absolute path without dot components",
        ));
    }
    Ok(path)
}

struct Scan {
    root: PathBuf,
    ignore: HashSet<PathBuf>,
    stay: bool,
    apparent: bool,
    limit: usize,
    depth: usize,
}

fn key(path: &Path) -> PathBuf {
    if cfg!(any(windows, target_os = "macos")) {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    } else {
        path.to_owned()
    }
}

pub fn run() -> io::Result<()> {
    let mut args = std::env::args_os().skip(2).peekable();
    let index = if args.peek().is_some_and(|arg| arg == "--index") {
        args.next();
        let file = args
            .next()
            .ok_or_else(|| io::Error::other("missing index path"))?;
        Some(index::Index::create(Path::new(&file))?)
    } else {
        None
    };
    let report = measure_indexed(parse_args(args)?, index)?;
    serde_json::to_writer(io::BufWriter::new(io::stdout().lock()), &report)?;
    Ok(())
}

fn parse_args(mut args: impl Iterator<Item = std::ffi::OsString>) -> io::Result<Scan> {
    let mut scan = Scan {
        root: PathBuf::new(),
        ignore: HashSet::new(),
        stay: false,
        apparent: false,
        limit: 4096,
        depth: 4,
    };
    let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "invalid disk usage arguments");
    while let Some(arg) = args.next() {
        let mut value = || args.next().ok_or_else(invalid);
        match arg.to_str() {
            Some("--root") => scan.root = checked_path(value()?.into())?,
            Some("--ignore") => {
                scan.ignore.insert(key(&checked_path(value()?.into())?));
            }
            Some("--stay-on-filesystem") => scan.stay = true,
            Some("--apparent-size") => scan.apparent = true,
            Some("--max-entries") => {
                scan.limit = value()?.to_string_lossy().parse().map_err(|_| invalid())?
            }
            Some("--cache-depth") => {
                scan.depth = value()?.to_string_lossy().parse().map_err(|_| invalid())?
            }
            _ => return Err(invalid()),
        }
    }
    Ok(scan)
}

#[cfg(test)]
fn measure(scan: Scan) -> io::Result<Report> {
    measure_indexed(scan, None)
}

fn measure_indexed(scan: Scan, index: Option<index::Index>) -> io::Result<Report> {
    let start = Instant::now();
    let Scan {
        root,
        ignore,
        stay,
        apparent,
        limit,
        depth,
    } = scan;
    if root.as_os_str().is_empty() || root.ancestors().any(|p| ignore.contains(&key(p))) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "excluded root"));
    }
    let mut prefix = PathBuf::new();
    for part in root.components() {
        prefix.push(part);
        if matches!(part, std::path::Component::ParentDir)
            || (matches!(part, std::path::Component::Normal(_))
                && fs::symlink_metadata(&prefix)?.is_symlink())
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "expected a real directory",
            ));
        }
    }
    let entry = Entry::from_path(&root, Options::default()).map_err(io::Error::other)?;
    if !entry.file_type.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected a directory",
        ));
    }
    let root_id = identity(&entry.metadata.unwrap()?)
        .ok_or_else(|| io::Error::other("missing root filesystem identity"))?;
    let mut links = HashMap::new();
    let parents: HashSet<_> = ignore
        .iter()
        .filter_map(|p| p.parent().map(Path::to_owned))
        .collect();
    let allowed = move |entry: &Entry| {
        let Some(Ok(meta)) = &entry.metadata else {
            return false;
        };
        if entry.file_type.is_symlink() || (stay && !same_filesystem(root_id.0, identity(meta))) {
            return false;
        }
        parents.is_empty()
            || !parents.contains(entry.parent_path.as_ref())
                && !cfg!(any(windows, target_os = "macos"))
            || !ignore.contains(&key(&entry.path()))
    };
    let threads = std::thread::available_parallelism().map_or(1, usize::from);
    let threads = if cfg!(target_os = "macos") {
        threads.min(8)
    } else {
        threads
    };
    let mut partial = false;
    let mut entries = Vec::new();
    // Directory IDs are assigned before scheduling children. Fold each directory into
    // its parent once, retaining paths only for the shallow cache and listing.
    let mut sizes = vec![Directory::default()];
    let mut paths = Vec::new();
    for result in dua_core::walk(
        &root,
        threads,
        Order::ParentFirst,
        Options::default(),
        allowed.clone(),
    ) {
        let Ok(entry) = result else {
            partial = true;
            continue;
        };
        if entry.depth == 0 || entry.file_type.is_symlink() {
            continue;
        }
        let Some(Ok(meta)) = &entry.metadata else {
            partial = true;
            continue;
        };
        if !allowed(&entry) {
            continue;
        }
        let parent = entry.parent_directory_id.unwrap().index();
        let mut record = |child, bytes| -> io::Result<()> {
            if let Some(index) = &index {
                let path = entry.path();
                if path.to_str().is_none() {
                    partial = true;
                    return Ok(());
                }
                index
                    .add(
                        &path,
                        parent,
                        child,
                        bytes,
                        identity(meta).map_or(0, |(_, ino)| ino),
                    )
                    .map_err(io::Error::other)?;
            }
            Ok(())
        };
        if entry.file_type.is_dir() {
            let id = entry.directory_id.unwrap().index();
            if sizes.len() <= id {
                sizes.resize(id + 1, Directory::default());
            }
            sizes[id].parent = parent;
            record(Some(id), 0)?;
            if entry.depth <= depth || (entry.depth == 1 && limit > 0) {
                paths.push((entry.path(), id, entry.depth, identity(meta)));
            }
        } else if entry.file_type.is_file() {
            #[cfg(unix)]
            let link = identity(meta).filter(|_| meta.nlink() > 1);
            #[cfg(windows)]
            let link = identity(meta);
            #[cfg(unix)]
            let allocated = meta.blocks().saturating_mul(512);
            #[cfg(windows)]
            let allocated = meta.allocated_size();
            let bytes = if let Some(first) = link.and_then(|id| links.insert(id, parent)) {
                if first != parent {
                    sizes[first].shared = true;
                    sizes[parent].shared = true;
                }
                0
            } else if apparent {
                meta.len()
            } else {
                allocated
            };
            record(None, bytes)?;
            sizes[parent].bytes = sizes[parent].bytes.saturating_add(bytes);
            if entry.depth == 1 && limit > 0 {
                add_item(&mut entries, entry.path(), false, bytes, &mut partial);
            }
        }
    }
    for i in (1..sizes.len()).rev() {
        let Directory {
            parent,
            bytes,
            shared,
        } = sizes[i];
        sizes[parent].bytes = sizes[parent].bytes.saturating_add(bytes);
        sizes[parent].shared |= shared;
    }
    if let Some(index) = index {
        index
            .finish(&root, &sizes, partial)
            .map_err(io::Error::other)?;
    }
    let mut cached = Vec::new();
    for (path, id, level, file_id) in paths {
        let Directory { bytes, shared, .. } = sizes[id];
        if level == 1 && limit > 0 {
            add_item(&mut entries, path.clone(), true, bytes, &mut partial);
        }
        if !shared
            && level <= depth
            && path.to_str().is_some()
            && let Some(id) = file_id
        {
            cached.push((
                path,
                DirectorySize {
                    bytes,
                    identity: id.into(),
                },
            ));
        }
    }
    entries.sort_unstable_by_key(|item| std::cmp::Reverse(item.bytes));
    partial |= limit > 0 && entries.len() > limit;
    entries.truncate(limit);
    if cached.len() > 8000 {
        cached.select_nth_unstable_by_key(8000, |(_, item)| std::cmp::Reverse(item.bytes));
        cached.truncate(8000);
    }
    Ok(Report {
        entries,
        dir_sizes: cached.into_iter().collect(),
        root_meta: root_id.into(),
        total_bytes: sizes[0].bytes,
        partial,
        duration_ms: start.elapsed().as_millis(),
        engine: "dua-core",
    })
}

fn add_item(
    entries: &mut Vec<Item>,
    path: PathBuf,
    directory: bool,
    bytes: u64,
    partial: &mut bool,
) {
    if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
        entries.push(Item {
            name: name.to_owned(),
            path,
            directory,
            bytes,
        });
    } else {
        *partial = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parallel_totals_prune_ignored_trees_and_cache_subdirectories() -> io::Result<()> {
        let root = std::env::temp_dir()
            .canonicalize()?
            .join(format!("ak-dua-{}", std::process::id()));
        fs::create_dir(&root)?;
        for i in 0..64 {
            let dir = root.join(format!("project{i}/out"));
            fs::create_dir_all(&dir)?;
            fs::write(dir.join("test"), b"123")?;
        }
        let ignored = root.join("project1/out");
        let report = measure(Scan {
            root: root.clone(),
            ignore: HashSet::from([key(&ignored)]),
            stay: true,
            apparent: true,
            limit: 100,
            depth: 2,
        })?;
        fs::remove_dir_all(&root)?;
        assert!(!report.partial);
        assert_eq!(report.total_bytes, 63 * 3);
        assert_eq!(report.entries.len(), 64);
        assert_eq!(report.dir_sizes[&root.join("project2/out")].bytes, 3);
        assert_eq!(report.dir_sizes[&root.join("project1")].bytes, 0);
        assert!(!report.dir_sizes.contains_key(&ignored));
        Ok(())
    }

    #[test]
    fn filesystem_boundary_uses_the_volume_even_for_matching_file_ids() {
        assert!(same_filesystem(7, Some((7, 100))));
        assert!(!same_filesystem(7, Some((8, 100))));
        assert!(!same_filesystem(7, None));
    }

    #[test]
    fn rejects_unresolved_ignore_paths() {
        let root = std::env::temp_dir();
        for path in [
            root.join("dir/../.t3"),
            root.join("dir/./.t3"),
            PathBuf::from(".t3"),
            PathBuf::new(),
        ] {
            let args = [
                "--root".into(),
                root.clone().into_os_string(),
                "--ignore".into(),
                path.into_os_string(),
            ];
            assert!(
                matches!(parse_args(args.into_iter()), Err(e) if e.kind() == io::ErrorKind::InvalidInput)
            );
        }
    }

    #[test]
    fn excludes_both_hard_link_subtrees_from_cache() -> io::Result<()> {
        let root = std::env::temp_dir()
            .canonicalize()?
            .join(format!("ak-dua-shared-{}", std::process::id()));
        for dir in ["a/data", "b/data", "other"] {
            fs::create_dir_all(root.join(dir))?;
        }
        fs::write(root.join("a/data/file"), b"1234567890")?;
        fs::hard_link(root.join("a/data/file"), root.join("b/data/file"))?;
        let scan = |path: &Path| {
            measure(Scan {
                root: path.to_owned(),
                ignore: HashSet::new(),
                stay: true,
                apparent: true,
                limit: 100,
                depth: 2,
            })
        };
        let report = scan(&root)?;
        assert_eq!(report.total_bytes, 10);
        assert_eq!(report.dir_sizes.len(), 1);
        assert!(report.dir_sizes.contains_key(&root.join("other")));
        for dir in ["a", "b"] {
            assert_eq!(scan(&root.join(dir))?.total_bytes, 10);
        }
        fs::remove_dir_all(root)
    }

    #[cfg(unix)]
    #[test]
    fn skips_links_and_counts_hardlinked_content_once() -> io::Result<()> {
        let root = std::env::temp_dir()
            .canonicalize()?
            .join(format!("ak-dua-links-{}", std::process::id()));
        fs::create_dir(&root)?;
        fs::write(root.join("a"), b"data")?;
        fs::hard_link(root.join("a"), root.join("b"))?;
        std::os::unix::fs::symlink(&root, root.join("cycle"))?;
        let report = measure(Scan {
            root: root.clone(),
            ignore: HashSet::new(),
            stay: true,
            apparent: true,
            limit: 100,
            depth: 2,
        })?;
        fs::remove_dir_all(&root)?;
        assert_eq!(report.total_bytes, 4);
        assert_eq!(report.entries.len(), 2);
        assert!(!report.partial);
        Ok(())
    }
}
