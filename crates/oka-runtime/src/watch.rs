use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, TryRecvError},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, SystemTime},
};

use rustc_hash::FxHashMap;

use crate::{error::RuntimeError, sandbox::FsGuard};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchEventKind {
    Created,
    Modified,
    Removed,
    Renamed { from: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchEvent {
    pub rel_path: String,
    pub kind: WatchEventKind,
}

#[derive(Debug, Clone)]
pub struct WatchOptions {
    pub recursive: bool,
    pub poll_interval: Duration,
    pub abort: Option<Arc<AtomicBool>>,
}

impl Default for WatchOptions {
    fn default() -> Self {
        Self {
            recursive: true,
            poll_interval: Duration::from_millis(25),
            abort: None,
        }
    }
}

/// Active filesystem watch handle backed by a lightweight background poller.
/// Calling `stop()` or dropping the handle terminates monitoring cleanly and
/// ensures no further events are emitted.
pub struct WatchHandle {
    rx: Receiver<WatchEvent>,
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

impl WatchHandle {
    pub fn recv_timeout(&self, timeout: Duration) -> Option<WatchEvent> {
        match self.rx.recv_timeout(timeout) {
            Ok(ev) => Some(ev),
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => None,
        }
    }

    pub fn try_recv(&self) -> Option<WatchEvent> {
        match self.rx.try_recv() {
            Ok(ev) => Some(ev),
            Err(TryRecvError::Empty | TryRecvError::Disconnected) => None,
        }
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }

    pub fn is_stopped(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }
}

impl Drop for WatchHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileFingerprint {
    len: u64,
    mtime: Option<SystemTime>,
    hash: Option<[u8; 32]>,
}

const MAX_INLINE_HASH_BYTES: u64 = 1024 * 1024;

fn fingerprint_file(path: &Path) -> Option<FileFingerprint> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let len = meta.len();
    let mtime = meta.modified().ok();
    let hash = if len <= MAX_INLINE_HASH_BYTES {
        fs::read(path).ok().map(|b| *blake3::hash(&b).as_bytes())
    } else {
        None
    };
    Some(FileFingerprint { len, mtime, hash })
}

fn rel_to_root(root: &Path, abs: &Path) -> Option<String> {
    let rel = abs.strip_prefix(root).ok()?;
    Some(rel.to_string_lossy().replace('\\', "/"))
}

fn scan_directory(
    root: &Path,
    guard: &FsGuard,
    dir: &Path,
    recursive: bool,
    out: &mut FxHashMap<String, FileFingerprint>,
) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            // Never traverse symlinks outside workspace.
            continue;
        }
        let Some(rel) = rel_to_root(root, &path) else {
            continue;
        };
        if guard.is_denied_rel(&rel) {
            continue;
        }
        if ft.is_dir() {
            if recursive {
                scan_directory(root, guard, &path, true, out);
            }
        } else if ft.is_file() {
            if let Some(fp) = fingerprint_file(&path) {
                out.insert(rel, fp);
            }
        }
    }
}

fn scan_target(
    root: &Path,
    guard: &FsGuard,
    target: &Path,
    is_single_file: bool,
    single_rel: &str,
    recursive: bool,
) -> FxHashMap<String, FileFingerprint> {
    let mut map = FxHashMap::default();
    if is_single_file {
        if !guard.is_denied_rel(single_rel) {
            if let Some(fp) = fingerprint_file(target) {
                map.insert(single_rel.to_string(), fp);
            }
        }
    } else {
        scan_directory(root, guard, target, recursive, &mut map);
    }
    map
}

fn diff_snapshots(
    prev: &FxHashMap<String, FileFingerprint>,
    curr: &FxHashMap<String, FileFingerprint>,
) -> Vec<WatchEvent> {
    let mut created: Vec<(&String, &FileFingerprint)> = Vec::new();
    let mut removed: Vec<(&String, &FileFingerprint)> = Vec::new();
    let mut modified: Vec<String> = Vec::new();

    for (path, fp) in curr {
        match prev.get(path) {
            None => created.push((path, fp)),
            Some(old_fp) => {
                if old_fp != fp {
                    modified.push(path.clone());
                }
            }
        }
    }
    for (path, fp) in prev {
        if !curr.contains_key(path) {
            removed.push((path, fp));
        }
    }

    created.sort_by(|a, b| a.0.cmp(b.0));
    removed.sort_by(|a, b| a.0.cmp(b.0));
    modified.sort();

    // Detect deterministic renames:
    // - Empty files (`len == 0`) require exact preserved `mtime` AND unambiguous single candidate
    //   so deleting an unrelated empty file while creating a new empty file is never misattributed.
    // - Small/medium files (`hash.is_some()`) prefer exact `(len, hash, mtime)` match, falling back
    //   to `(len, hash)`.
    // - Large files (`len > MAX_INLINE_HASH_BYTES`, `hash.is_none()`) match on `(len, mtime)`.
    let mut matched_removed = vec![false; removed.len()];
    let mut events = Vec::new();

    for (c_path, c_fp) in created {
        let mut rename_from: Option<String> = None;
        if c_fp.len == 0 {
            if c_fp.mtime.is_some() {
                let mut candidates = removed
                    .iter()
                    .enumerate()
                    .filter(|(idx, (_, r_fp))| {
                        !matched_removed[*idx] && r_fp.len == 0 && r_fp.mtime == c_fp.mtime
                    });
                if let Some((first_idx, (r_path, _))) = candidates.next() {
                    if candidates.next().is_none() {
                        matched_removed[first_idx] = true;
                        rename_from = Some((*r_path).clone());
                    }
                }
            }
        } else if let Some(c_hash) = c_fp.hash {
            let exact = removed.iter().enumerate().find(|(idx, (_, r_fp))| {
                !matched_removed[*idx]
                    && r_fp.len == c_fp.len
                    && r_fp.hash == Some(c_hash)
                    && r_fp.mtime == c_fp.mtime
            });
            let chosen = exact.or_else(|| {
                removed.iter().enumerate().find(|(idx, (_, r_fp))| {
                    !matched_removed[*idx] && r_fp.len == c_fp.len && r_fp.hash == Some(c_hash)
                })
            });
            if let Some((idx, (r_path, _))) = chosen {
                matched_removed[idx] = true;
                rename_from = Some((*r_path).clone());
            }
        } else if c_fp.mtime.is_some() {
            if let Some((idx, (r_path, _))) = removed.iter().enumerate().find(|(idx, (_, r_fp))| {
                !matched_removed[*idx] && r_fp.len == c_fp.len && r_fp.mtime == c_fp.mtime
            }) {
                matched_removed[idx] = true;
                rename_from = Some((*r_path).clone());
            }
        }
        if let Some(from) = rename_from {
            events.push(WatchEvent {
                rel_path: c_path.clone(),
                kind: WatchEventKind::Renamed { from },
            });
        } else {
            events.push(WatchEvent {
                rel_path: c_path.clone(),
                kind: WatchEventKind::Created,
            });
        }
    }

    for (idx, (r_path, _)) in removed.into_iter().enumerate() {
        if !matched_removed[idx] {
            events.push(WatchEvent {
                rel_path: r_path.clone(),
                kind: WatchEventKind::Removed,
            });
        }
    }

    for m_path in modified {
        events.push(WatchEvent {
            rel_path: m_path,
            kind: WatchEventKind::Modified,
        });
    }

    events
}

/// Starts watching a validated path (directory or single file) inside `guard`.
pub fn watch_path(
    guard: &FsGuard,
    rel_path: &str,
    opts: WatchOptions,
) -> Result<WatchHandle, RuntimeError> {
    let target: PathBuf = if rel_path.is_empty() || rel_path == "." {
        guard.root().to_path_buf()
    } else {
        guard.validate_path(rel_path, false)?
    };
    let meta = fs::metadata(&target)?;
    let is_single_file = meta.is_file();
    if !is_single_file && !meta.is_dir() {
        return Err(RuntimeError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "watch target must be a file or directory",
        )));
    }
    let root = guard.root().to_path_buf();
    let single_rel = rel_to_root(&root, &target).unwrap_or_default();
    let guard_clone = guard.clone();
    let initial = scan_target(&root, &guard_clone, &target, is_single_file, &single_rel, opts.recursive);

    let (tx, rx) = mpsc::channel::<WatchEvent>();
    if opts.abort.as_ref().is_some_and(|a| a.load(Ordering::Acquire)) {
        return Ok(WatchHandle {
            rx,
            stop: Arc::new(AtomicBool::new(true)),
            join: None,
        });
    }
    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = Arc::clone(&stop);
    let abort_bg = opts.abort;
    let poll_interval = opts.poll_interval.max(Duration::from_millis(5));

    let join = thread::Builder::new()
        .name("oka-fs-watch".into())
        .spawn(move || {
            let mut prev = initial;
            loop {
                let mut slept = Duration::ZERO;
                while slept < poll_interval {
                    if stop_bg.load(Ordering::Acquire)
                        || abort_bg.as_ref().is_some_and(|a| a.load(Ordering::Acquire))
                    {
                        stop_bg.store(true, Ordering::Release);
                        return;
                    }
                    let step = Duration::from_millis(5).min(poll_interval - slept);
                    thread::sleep(step);
                    slept += step;
                }
                if stop_bg.load(Ordering::Acquire)
                    || abort_bg.as_ref().is_some_and(|a| a.load(Ordering::Acquire))
                {
                    stop_bg.store(true, Ordering::Release);
                    return;
                }
                let curr = scan_target(
                    &root,
                    &guard_clone,
                    &target,
                    is_single_file,
                    &single_rel,
                    opts.recursive,
                );
                let events = diff_snapshots(&prev, &curr);
                prev = curr;
                for ev in events {
                    if stop_bg.load(Ordering::Acquire)
                        || abort_bg.as_ref().is_some_and(|a| a.load(Ordering::Acquire))
                    {
                        stop_bg.store(true, Ordering::Release);
                        return;
                    }
                    if tx.send(ev).is_err() {
                        stop_bg.store(true, Ordering::Release);
                        return;
                    }
                }
            }
        })
        .map_err(RuntimeError::Io)?;

    Ok(WatchHandle {
        rx,
        stop,
        join: Some(join),
    })
}
