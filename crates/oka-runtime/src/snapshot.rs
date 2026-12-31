use std::{
    fs::{self, File, OpenOptions},
    io::{BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::UNIX_EPOCH,
};

use ignore::{WalkBuilder, WalkState};
use oka_store::{decode_envelope, encode_envelope};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

use crate::{error::RuntimeError, sandbox::canonical_clean};

const SNAPSHOT_ENVELOPE_VERSION: u8 = 1;
const PACK_FILE: &str = "objects.pack";
const PACK_INDEX_FILE: &str = "objects.idx";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotFileEntry {
    pub rel_path: String,
    pub size: u64,
    pub mtime_ns: i128,
    pub hash: [u8; 32],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotManifest {
    pub id: String,
    pub reason: String,
    pub created_at: i64,
    pub file_count: u32,
    pub total_bytes: u64,
    pub files: Vec<SnapshotFileEntry>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SnapshotStats {
    pub hashed_files: usize,
    pub cache_hit_files: usize,
    pub new_objects_written: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RestoreStats {
    pub restored_files: usize,
    pub deleted_extra_files: usize,
}

#[derive(Debug, Clone)]
struct WalkedFile {
    rel_path: String,
    full_path: PathBuf,
    size: u64,
    mtime_ns: i128,
}

/// Content-addressed incremental workspace snapshotter backed by a single
/// append-only `objects.pack` + `objects.idx` packfile and SIMD `blake3`
/// hashing with zero-syscall RAM stat-cache hits.
pub struct WorkspaceSnapshotter {
    workspace_root: PathBuf,
    store_dir: PathBuf,
    pack_index: FxHashMap<[u8; 32], (u64, u32)>,
    pack_end: u64,
    stat_cache: FxHashMap<String, (u64, i128, [u8; 32])>,
    scratch: Vec<u8>,
    next_seq: u64,
}

impl WorkspaceSnapshotter {
    pub fn new(workspace_root: &Path, store_dir: &Path) -> Result<Self, RuntimeError> {
        let canonical = canonical_clean(workspace_root)?;
        fs::create_dir_all(store_dir.join("manifests"))?;

        let idx_path = store_dir.join(PACK_INDEX_FILE);
        let pack_path = store_dir.join(PACK_FILE);
        let mut pack_index: FxHashMap<[u8; 32], (u64, u32)> = FxHashMap::default();
        if idx_path.exists() {
            let bytes = fs::read(&idx_path)?;
            if let Ok((_, entries)) = decode_envelope::<Vec<([u8; 32], u64, u32)>>(&bytes) {
                pack_index.reserve(entries.len());
                for (hash, offset, len) in entries {
                    pack_index.insert(hash, (offset, len));
                }
            }
        }
        let pack_end = fs::metadata(&pack_path).map(|m| m.len()).unwrap_or(0);

        Ok(Self {
            workspace_root: canonical,
            store_dir: store_dir.to_path_buf(),
            pack_index,
            pack_end,
            stat_cache: FxHashMap::default(),
            scratch: Vec::with_capacity(64 * 1024),
            next_seq: 0,
        })
    }

    pub fn create_snapshot(
        &mut self,
        reason: impl Into<String>,
        now_ms: i64,
    ) -> Result<(SnapshotManifest, SnapshotStats), RuntimeError> {
        self.next_seq += 1;
        let id = format!("snap-{now_ms}-{:04}", self.next_seq);
        let walked = walk_workspace_files(&self.workspace_root, &self.store_dir)?;

        let mut files = Vec::with_capacity(walked.len());
        let mut stats = SnapshotStats::default();
        let mut total_bytes = 0u64;
        let mut pack_writer: Option<BufWriter<File>> = None;

        for wf in walked {
            let hash = if let Some(&(c_size, c_mtime, c_hash)) = self.stat_cache.get(&wf.rel_path) {
                if c_size == wf.size && c_mtime == wf.mtime_ns && self.pack_index.contains_key(&c_hash) {
                    stats.cache_hit_files += 1;
                    c_hash
                } else {
                    let h = self.hash_and_pack(&wf.full_path, wf.size, &mut pack_writer, &mut stats)?;
                    self.stat_cache.insert(wf.rel_path.clone(), (wf.size, wf.mtime_ns, h));
                    h
                }
            } else {
                let h = self.hash_and_pack(&wf.full_path, wf.size, &mut pack_writer, &mut stats)?;
                self.stat_cache.insert(wf.rel_path.clone(), (wf.size, wf.mtime_ns, h));
                h
            };

            total_bytes = total_bytes.saturating_add(wf.size);
            files.push(SnapshotFileEntry {
                rel_path: wf.rel_path,
                size: wf.size,
                mtime_ns: wf.mtime_ns,
                hash,
            });
        }

        if let Some(mut w) = pack_writer {
            w.flush()?;
        }
        if stats.new_objects_written > 0 {
            self.write_pack_index()?;
        }

        files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        let manifest = SnapshotManifest {
            id: id.clone(),
            reason: reason.into(),
            created_at: now_ms,
            file_count: files.len() as u32,
            total_bytes,
            files,
        };
        let encoded = encode_envelope(SNAPSHOT_ENVELOPE_VERSION, &manifest)
            .map_err(|e| RuntimeError::Snapshot(e.to_string()))?;
        fs::write(self.manifest_path(&id), encoded)?;
        Ok((manifest, stats))
    }

    fn hash_and_pack(
        &mut self,
        path: &Path,
        size: u64,
        pack_writer: &mut Option<BufWriter<File>>,
        stats: &mut SnapshotStats,
    ) -> Result<[u8; 32], RuntimeError> {
        self.scratch.clear();
        if self.scratch.capacity() < size as usize && size <= 16 * 1024 * 1024 {
            self.scratch.reserve(size as usize - self.scratch.capacity());
        }
        let mut f = File::open(path)?;
        f.read_to_end(&mut self.scratch)?;
        let hash = *blake3::hash(&self.scratch).as_bytes();
        stats.hashed_files += 1;

        if !self.pack_index.contains_key(&hash) {
            let writer = match pack_writer {
                Some(w) => w,
                None => {
                    let pf = OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(self.store_dir.join(PACK_FILE))?;
                    pack_writer.insert(BufWriter::with_capacity(256 * 1024, pf))
                }
            };
            let len = self.scratch.len() as u32;
            let offset = self.pack_end;
            writer.write_all(&self.scratch)?;
            self.pack_end = self.pack_end.saturating_add(len as u64);
            self.pack_index.insert(hash, (offset, len));
            stats.new_objects_written += 1;
        }
        Ok(hash)
    }

    fn write_pack_index(&self) -> Result<(), RuntimeError> {
        let entries: Vec<([u8; 32], u64, u32)> = self
            .pack_index
            .iter()
            .map(|(&h, &(off, len))| (h, off, len))
            .collect();
        let encoded = encode_envelope(SNAPSHOT_ENVELOPE_VERSION, &entries)
            .map_err(|e| RuntimeError::Snapshot(e.to_string()))?;
        let tmp = self.store_dir.join("objects.idx.tmp");
        fs::write(&tmp, encoded)?;
        let dest = self.store_dir.join(PACK_INDEX_FILE);
        if fs::rename(&tmp, &dest).is_err() {
            let _ = fs::remove_file(&dest);
            fs::rename(&tmp, &dest)?;
        }
        Ok(())
    }

    pub fn load_manifest(&self, id: &str) -> Result<SnapshotManifest, RuntimeError> {
        let path = self.manifest_path(id);
        let bytes = fs::read(&path)
            .map_err(|_| RuntimeError::Snapshot(format!("snapshot `{id}` not found")))?;
        let (_, manifest): (u8, SnapshotManifest) =
            decode_envelope(&bytes).map_err(|e| RuntimeError::Snapshot(e.to_string()))?;
        Ok(manifest)
    }

    pub fn list_snapshots(&self) -> Result<Vec<SnapshotManifest>, RuntimeError> {
        let mut out = Vec::new();
        let dir = self.store_dir.join("manifests");
        if !dir.exists() {
            return Ok(out);
        }
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if entry.path().extension().and_then(|e| e.to_str()) != Some("bin") {
                continue;
            }
            let bytes = fs::read(entry.path())?;
            if let Ok((_, manifest)) = decode_envelope::<SnapshotManifest>(&bytes) {
                out.push(manifest);
            }
        }
        out.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.id.cmp(&a.id)));
        Ok(out)
    }

    /// Restores workspace files to snapshot `id`, verifying `blake3` hashes and
    /// removing extra files created after the snapshot.
    pub fn restore_snapshot(&mut self, id: &str) -> Result<RestoreStats, RuntimeError> {
        let manifest = self.load_manifest(id)?;
        let mut stats = RestoreStats::default();
        let mut expected_set: FxHashSet<String> = FxHashSet::default();
        let mut pack_reader: Option<File> = None;

        for file in &manifest.files {
            expected_set.insert(file.rel_path.clone());
            let target = self.workspace_root.join(&file.rel_path);
            let needs_restore = match fs::read(&target) {
                Ok(existing) => *blake3::hash(&existing).as_bytes() != file.hash,
                Err(_) => true,
            };
            if needs_restore {
                let &(offset, len) = self.pack_index.get(&file.hash).ok_or_else(|| {
                    RuntimeError::Snapshot(format!("missing packed object for `{}`", file.rel_path))
                })?;
                let reader = match pack_reader.as_mut() {
                    Some(r) => r,
                    None => pack_reader.insert(File::open(self.store_dir.join(PACK_FILE))?),
                };
                reader.seek(SeekFrom::Start(offset))?;
                self.scratch.clear();
                self.scratch.resize(len as usize, 0);
                reader.read_exact(&mut self.scratch)?;
                if *blake3::hash(&self.scratch).as_bytes() != file.hash {
                    return Err(RuntimeError::Snapshot(format!(
                        "corrupt packed object for `{}`",
                        file.rel_path
                    )));
                }
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::write(&target, &self.scratch)?;
                stats.restored_files += 1;
            }
        }

        let current_files = walk_workspace_files(&self.workspace_root, &self.store_dir)?;
        for wf in current_files {
            if !expected_set.contains(&wf.rel_path) {
                let _ = fs::remove_file(wf.full_path);
                stats.deleted_extra_files += 1;
            }
        }
        self.stat_cache.clear();
        Ok(stats)
    }

    pub fn gc_unreferenced_objects(&mut self) -> Result<usize, RuntimeError> {
        let mut live: FxHashSet<[u8; 32]> = FxHashSet::default();
        for snap in self.list_snapshots()? {
            for f in snap.files {
                live.insert(f.hash);
            }
        }
        let unreferenced = self.pack_index.len().saturating_sub(live.len());
        if unreferenced == 0 {
            return Ok(0);
        }

        let pack_path = self.store_dir.join(PACK_FILE);
        if !pack_path.exists() {
            self.pack_index.clear();
            self.pack_end = 0;
            self.write_pack_index()?;
            return Ok(unreferenced);
        }

        let mut reader = File::open(&pack_path)?;
        let tmp_pack = self.store_dir.join("objects.pack.tmp");
        let mut writer = BufWriter::with_capacity(256 * 1024, File::create(&tmp_pack)?);
        let mut new_index: FxHashMap<[u8; 32], (u64, u32)> = FxHashMap::default();
        let mut new_end = 0u64;

        for (&hash, &(offset, len)) in &self.pack_index {
            if !live.contains(&hash) {
                continue;
            }
            reader.seek(SeekFrom::Start(offset))?;
            self.scratch.clear();
            self.scratch.resize(len as usize, 0);
            reader.read_exact(&mut self.scratch)?;
            writer.write_all(&self.scratch)?;
            new_index.insert(hash, (new_end, len));
            new_end = new_end.saturating_add(len as u64);
        }
        writer.flush()?;
        drop(writer);
        drop(reader);

        if fs::rename(&tmp_pack, &pack_path).is_err() {
            let _ = fs::remove_file(&pack_path);
            fs::rename(&tmp_pack, &pack_path)?;
        }
        self.pack_index = new_index;
        self.pack_end = new_end;
        self.write_pack_index()?;
        Ok(unreferenced)
    }

    fn manifest_path(&self, id: &str) -> PathBuf {
        self.store_dir.join("manifests").join(format!("{id}.bin"))
    }
}

fn walk_workspace_files(root: &Path, store_dir: &Path) -> Result<Vec<WalkedFile>, RuntimeError> {
    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 8))
        .unwrap_or(4);
    let collected: Arc<Mutex<Vec<WalkedFile>>> = Arc::new(Mutex::new(Vec::with_capacity(1024)));
    let root_arc = Arc::new(root.to_path_buf());
    let store_arc = Arc::new(store_dir.to_path_buf());

    WalkBuilder::new(root)
        .hidden(false)
        .require_git(false)
        .git_ignore(true)
        .git_exclude(true)
        .threads(threads)
        .filter_entry(|ent| {
            let name = ent.file_name().to_string_lossy();
            !matches!(name.as_ref(), ".git" | "target" | "node_modules" | ".oka")
        })
        .build_parallel()
        .run(|| {
            struct LocalWalk {
                items: Vec<WalkedFile>,
                shared: Arc<Mutex<Vec<WalkedFile>>>,
            }
            impl Drop for LocalWalk {
                fn drop(&mut self) {
                    if !self.items.is_empty() {
                        self.shared.lock().expect("walk lock").append(&mut self.items);
                    }
                }
            }
            let root = Arc::clone(&root_arc);
            let store = Arc::clone(&store_arc);
            let mut local = LocalWalk {
                items: Vec::with_capacity(128),
                shared: Arc::clone(&collected),
            };
            Box::new(move |item| {
                let Ok(entry) = item else {
                    return WalkState::Continue;
                };
                if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                    return WalkState::Continue;
                }
                let path = entry.path();
                if path.starts_with(store.as_path()) {
                    return WalkState::Continue;
                }
                let Ok(meta) = entry.metadata() else {
                    return WalkState::Continue;
                };
                let size = meta.len();
                let mtime_ns = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos() as i128)
                    .unwrap_or(0);
                if let Ok(rel) = path.strip_prefix(root.as_path()) {
                    local.items.push(WalkedFile {
                        rel_path: rel.to_string_lossy().replace('\\', "/"),
                        full_path: path.to_path_buf(),
                        size,
                        mtime_ns,
                    });
                }
                if local.items.len() >= 128 {
                    local.shared.lock().expect("walk lock").append(&mut local.items);
                }
                WalkState::Continue
            })
        });

    let mut out = Arc::try_unwrap(collected).expect("walk arc").into_inner().expect("walk mutex");
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(out)
}
