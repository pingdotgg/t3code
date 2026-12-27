// Parallel traversal from https://github.com/Byron/dua-cli (dua-core, MIT).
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
    dir_sizes: HashMap<PathBuf, u64>,
    total_bytes: u64,
    partial: bool,
    duration_ms: u128,
    engine: &'static str,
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
    let mut scan = Scan {
        root: PathBuf::new(),
        ignore: HashSet::new(),
        stay: false,
        apparent: false,
        limit: 4096,
        depth: 4,
    };
    let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "invalid disk usage arguments");
    let mut args = std::env::args_os().skip(2);
    while let Some(arg) = args.next() {
        let mut value = || args.next().ok_or_else(invalid);
        match arg.to_str() {
            Some("--root") => scan.root = std::path::absolute(value()?)?,
            Some("--ignore") => {
                scan.ignore.insert(key(&std::path::absolute(value()?)?));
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
    let report = measure(scan)?;
    serde_json::to_writer(io::BufWriter::new(io::stdout().lock()), &report)?;
    Ok(())
}

fn measure(scan: Scan) -> io::Result<Report> {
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
    let info = fs::symlink_metadata(&root)?;
    if !info.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected a directory",
        ));
    }
    #[cfg(unix)]
    let device = info.dev();
    #[cfg(unix)]
    let mut links = HashSet::new();
    #[cfg(windows)]
    let _ = (stay, apparent);
    let parents: HashSet<_> = ignore
        .iter()
        .filter_map(|p| p.parent().map(Path::to_owned))
        .collect();
    let allowed = move |entry: &Entry| {
        if entry.file_type.is_symlink() || !matches!(&entry.metadata, Some(Ok(_))) {
            return false;
        }
        #[cfg(unix)]
        if stay && !matches!(&entry.metadata, Some(Ok(m)) if m.dev() == device) {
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
    let mut sizes = vec![(0usize, 0u64)];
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
        if entry.file_type.is_dir() {
            let id = entry.directory_id.unwrap().index();
            if sizes.len() <= id {
                sizes.resize(id + 1, (0, 0));
            }
            sizes[id].0 = parent;
            if entry.depth <= depth || (entry.depth == 1 && limit > 0) {
                paths.push((entry.path(), id, entry.depth));
            }
        } else if entry.file_type.is_file() {
            #[cfg(windows)]
            let bytes = meta.len();
            #[cfg(unix)]
            let bytes = if meta.nlink() > 1 && !links.insert((meta.dev(), meta.ino())) {
                0
            } else if !apparent {
                meta.blocks().saturating_mul(512)
            } else {
                meta.len()
            };
            sizes[parent].1 = sizes[parent].1.saturating_add(bytes);
            if entry.depth == 1 && limit > 0 {
                add_item(&mut entries, entry.path(), false, bytes, &mut partial);
            }
        }
    }
    for i in (1..sizes.len()).rev() {
        let (parent, bytes) = sizes[i];
        sizes[parent].1 = sizes[parent].1.saturating_add(bytes);
    }
    let mut cached = Vec::new();
    for (path, id, level) in paths {
        let bytes = sizes[id].1;
        if level == 1 && limit > 0 {
            add_item(&mut entries, path.clone(), true, bytes, &mut partial);
        }
        if level <= depth && path.to_str().is_some() {
            cached.push((path, bytes));
        }
    }
    entries.sort_unstable_by_key(|item| std::cmp::Reverse(item.bytes));
    partial |= limit > 0 && entries.len() > limit;
    entries.truncate(limit);
    if cached.len() > 8000 {
        cached.select_nth_unstable_by_key(8000, |(_, bytes)| std::cmp::Reverse(*bytes));
        cached.truncate(8000);
    }
    Ok(Report {
        entries,
        dir_sizes: cached.into_iter().collect(),
        total_bytes: sizes[0].1,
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
        assert_eq!(report.dir_sizes[&root.join("project2/out")], 3);
        assert_eq!(report.dir_sizes[&root.join("project1")], 0);
        assert!(!report.dir_sizes.contains_key(&ignored));
        Ok(())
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
