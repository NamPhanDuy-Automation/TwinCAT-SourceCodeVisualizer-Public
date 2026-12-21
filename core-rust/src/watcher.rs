use crate::adapters::{has_supported_extension, normalize_path, normalize_path_key};
use crate::semantic::models::ObjectsUpdatedNotificationDto;
use crate::semantic::workspace::Workspace;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// Per-file coalescing window shared by `notify` file-system events and host `workspace/syncFiles`
/// (Visual Studio RDT `OnAfterSave`), so a single `Ctrl+S` triggers exactly one re-parse.
pub const DEBOUNCE_WINDOW: Duration = Duration::from_millis(180);

/// Upper bound from the first event in a batch so continuous writes cannot starve updates.
pub const MAX_DEBOUNCE_WAIT: Duration = Duration::from_millis(1000);

pub type NotificationCallback = Arc<dyn Fn(ObjectsUpdatedNotificationDto) + Send + Sync>;

enum WatcherCmd {
    Paths(Vec<PathBuf>),
    Stop,
}

pub struct WorkspaceWatcher {
    _watcher: RecommendedWatcher,
    cmd_tx: Sender<WatcherCmd>,
    supported_exts: &'static [&'static str],
    worker: Option<JoinHandle<()>>,
}

impl WorkspaceWatcher {
    pub fn start(
        roots: &[PathBuf],
        supported_exts: &'static [&'static str],
        workspace: Arc<Mutex<Workspace>>,
        on_change: NotificationCallback,
    ) -> Result<Self, notify::Error> {
        let (cmd_tx, cmd_rx) = mpsc::channel::<WatcherCmd>();
        let tx_events = cmd_tx.clone();

        let mut watcher =
            notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
                if let Ok(event) = res {
                    if is_relevant_event_kind(&event.kind) {
                        let filtered: Vec<PathBuf> = event
                            .paths
                            .into_iter()
                            .filter(|p| is_watched_file(p, supported_exts))
                            .collect();
                        if !filtered.is_empty() {
                            let _ = tx_events.send(WatcherCmd::Paths(filtered));
                        }
                    }
                }
            })?;

        for root in roots {
            if root.exists() {
                if let Err(err) = watcher.watch(root, RecursiveMode::Recursive) {
                    eprintln!(
                        "tc-visualizer-core: failed to watch '{}': {}",
                        root.display(),
                        err
                    );
                }
            }
        }

        let worker = thread::spawn(move || {
            let mut pending: HashMap<String, PathBuf> = HashMap::new();
            let mut deadline: Option<Instant> = None;
            let mut first_event_at: Option<Instant> = None;

            loop {
                let msg = if let Some(dl) = deadline {
                    let now = Instant::now();
                    if now >= dl {
                        flush_batch(&mut pending, &workspace, &on_change);
                        deadline = None;
                        first_event_at = None;
                        continue;
                    }
                    match cmd_rx.recv_timeout(dl - now) {
                        Ok(cmd) => Some(cmd),
                        Err(RecvTimeoutError::Timeout) => {
                            flush_batch(&mut pending, &workspace, &on_change);
                            deadline = None;
                            first_event_at = None;
                            continue;
                        }
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                } else {
                    match cmd_rx.recv() {
                        Ok(cmd) => Some(cmd),
                        Err(_) => break,
                    }
                };

                match msg {
                    Some(WatcherCmd::Paths(paths)) => {
                        for p in paths {
                            let norm = normalize_path(&p);
                            pending.insert(normalize_path_key(&norm), norm);
                        }
                        // Sliding per-batch window capped at MAX_DEBOUNCE_WAIT from the first event,
                        // so FS events and RDT saves coalesce without starving continuous writes.
                        let now = Instant::now();
                        let first = *first_event_at.get_or_insert(now);
                        deadline = Some((now + DEBOUNCE_WINDOW).min(first + MAX_DEBOUNCE_WAIT));
                    }
                    Some(WatcherCmd::Stop) | None => break,
                }
            }
        });

        Ok(Self {
            _watcher: watcher,
            cmd_tx,
            supported_exts,
            worker: Some(worker),
        })
    }

    /// Queues host-reported saved files (RDT `OnAfterSave`) into the same debounced batch as
    /// file-system events. Returns how many supported files were queued.
    pub fn enqueue(&self, paths: Vec<PathBuf>) -> usize {
        let filtered: Vec<PathBuf> = paths
            .into_iter()
            .filter(|p| is_watched_file(p, self.supported_exts))
            .collect();
        let count = filtered.len();
        if count > 0 {
            let _ = self.cmd_tx.send(WatcherCmd::Paths(filtered));
        }
        count
    }
}

impl Drop for WorkspaceWatcher {
    fn drop(&mut self) {
        let _ = self.cmd_tx.send(WatcherCmd::Stop);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

fn flush_batch(
    pending: &mut HashMap<String, PathBuf>,
    workspace: &Arc<Mutex<Workspace>>,
    on_change: &NotificationCallback,
) {
    if pending.is_empty() {
        return;
    }
    let paths: Vec<PathBuf> = pending.drain().map(|(_, p)| p).collect();

    let payload = match workspace.lock() {
        Ok(mut ws) => sync_paths(&mut ws, &paths),
        Err(_) => None,
    };

    if let Some(payload) = payload {
        on_change(payload);
    }
}

/// Incrementally re-parses only the given files and builds the `workspace/objectsUpdated` payload.
///
/// Invalid / half-written XML never wipes existing symbols: the last good index entry is kept and the
/// file is reported in `failed_files` so the UI can show a short Status Bar message.
pub fn sync_paths(ws: &mut Workspace, paths: &[PathBuf]) -> Option<ObjectsUpdatedNotificationDto> {
    let mut changed_uris = Vec::new();
    let mut removed_uris = Vec::new();
    let mut changed_files = Vec::new();
    let mut failed_files = Vec::new();
    let mut seen_changed = HashSet::new();
    let mut seen_removed = HashSet::new();
    let mut seen_paths = HashSet::new();

    let has_plcproj = paths.iter().any(|path| {
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("plcproj"))
            .unwrap_or(false)
    });

    if has_plcproj {
        if let Some(last) = ws.last_loaded_path().map(|p| p.to_path_buf()) {
            let old_uris: HashMap<String, String> = ws
                .all_uris()
                .into_iter()
                .map(|u| (u.to_ascii_lowercase(), u))
                .collect();

            ws.load_path(&last);

            let new_uris = ws.all_uris();
            let mut new_uri_keys = HashSet::with_capacity(new_uris.len());
            for uri in new_uris {
                let key = uri.to_ascii_lowercase();
                new_uri_keys.insert(key.clone());
                if seen_changed.insert(key) {
                    changed_uris.push(uri);
                }
            }
            for (old_key, old_uri) in old_uris {
                if !new_uri_keys.contains(&old_key) && seen_removed.insert(old_key) {
                    removed_uris.push(old_uri);
                }
            }
            for path in paths {
                if path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.eq_ignore_ascii_case("plcproj"))
                    .unwrap_or(false)
                {
                    changed_files.push(path.to_string_lossy().into_owned());
                }
            }
        }
    } else {
        let mut needs_rebuild = false;
        for path in paths {
            let path_key = normalize_path_key(path);
            if !seen_paths.insert(path_key) {
                continue;
            }
            if path.is_file() {
                let previous = ws.uris_for_file(path);
                let reloaded = ws.reload_file_no_refresh(path);
                if reloaded.is_empty() {
                    if has_supported_extension(path, ws.supported_extensions()) {
                        failed_files.push(path.to_string_lossy().into_owned());
                    }
                    continue;
                }

                needs_rebuild = true;
                changed_files.push(path.to_string_lossy().into_owned());
                let fresh: HashSet<String> = reloaded.iter().map(|u| u.to_ascii_lowercase()).collect();
                for uri in reloaded {
                    if seen_changed.insert(uri.to_ascii_lowercase()) {
                        changed_uris.push(uri);
                    }
                }
                // Members (methods/properties/actions) renamed or deleted inside the saved file
                for old in previous {
                    let key = old.to_ascii_lowercase();
                    if !fresh.contains(&key) && seen_removed.insert(key) {
                        removed_uris.push(old);
                    }
                }
            } else {
                let removed = ws.remove_file_no_refresh(path);
                if !removed.is_empty() {
                    needs_rebuild = true;
                }
                for uri in removed {
                    if seen_removed.insert(uri.to_ascii_lowercase()) {
                        removed_uris.push(uri);
                    }
                }
            }
        }

        if needs_rebuild {
            ws.rebuild_index();
        }
    }

    if changed_uris.is_empty() && removed_uris.is_empty() && failed_files.is_empty() {
        return None;
    }

    let mut outlines = Vec::new();
    let mut root_names = Vec::new();
    for uri in &changed_uris {
        if let Some(sym) = ws.get_by_uri(uri) {
            if sym.parent_qualified_name.is_none() {
                root_names.push(sym.name.clone());
            }
            outlines.push(ws.build_symbol_outline(sym));
        }
    }
    let git_statuses = if has_plcproj {
        // `ws.load_path` already ran `refresh_git_status()` once.
        ws.current_git_statuses()
    } else {
        ws.refresh_git_status()
    };

    let summary = build_summary(&root_names, &removed_uris, &failed_files);

    Some(ObjectsUpdatedNotificationDto {
        changed_uris,
        removed_uris,
        outlines,
        git_statuses,
        changed_files,
        failed_files,
        summary,
    })
}

fn build_summary(root_names: &[String], removed_uris: &[String], failed_files: &[String]) -> String {
    if let Some(first_failed) = failed_files.first() {
        let name = Path::new(first_failed)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| first_failed.clone());
        let extra = if failed_files.len() > 1 {
            format!(" (+{} more)", failed_files.len() - 1)
        } else {
            String::new()
        };
        return format!("Sync skipped: {}{} is not valid TwinCAT XML yet (kept last parsed version).", name, extra);
    }
    match root_names.len() {
        0 if !removed_uris.is_empty() => format!("Synced: {} object(s) removed.", removed_uris.len()),
        0 => "Synced.".to_string(),
        1 => format!("Synced: {}", root_names[0]),
        2 | 3 => format!("Synced: {}", root_names.join(", ")),
        n => format!("Synced: {} objects", n),
    }
}

fn is_relevant_event_kind(kind: &EventKind) -> bool {
    !matches!(kind, EventKind::Access(_))
}

fn is_watched_file(path: &Path, supported_exts: &[&str]) -> bool {
    if has_supported_extension(path, supported_exts) {
        return true;
    }
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("plcproj"))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static WATCHER_TEST_ID: AtomicUsize = AtomicUsize::new(1);

    #[test]
    fn sync_paths_batch_refreshes_git_only_once() {
        let id = WATCHER_TEST_ID.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("TcVisBatchGit_{}_{}", std::process::id(), id));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("POUs")).unwrap();

        let plcproj = dir.join("Test.plcproj");
        fs::write(
            &plcproj,
            r#"<Project><ItemGroup>
  <Compile Include="POUs\A.TcPOU" />
  <Compile Include="POUs\B.TcPOU" />
  <Compile Include="POUs\C.TcPOU" />
</ItemGroup></Project>"#,
        )
        .unwrap();

        let paths: Vec<PathBuf> = ["A", "B", "C"]
            .iter()
            .map(|n| {
                let p = dir.join("POUs").join(format!("{}.TcPOU", n));
                fs::write(
                    &p,
                    format!(
                        r#"<TcPlcObject><POU Name="{n}"><Declaration><![CDATA[PROGRAM {n}]]></Declaration><Implementation><ST><![CDATA[]]></ST></Implementation></POU></TcPlcObject>"#
                    ),
                )
                .unwrap();
                p
            })
            .collect();

        let mut ws = Workspace::new();
        ws.load_path(&plcproj);
        assert_eq!(ws.git_refresh_count, 1);

        let payload = sync_paths(&mut ws, &paths).expect("batch payload");
        assert_eq!(payload.changed_uris.len(), 3);
        assert_eq!(
            ws.git_refresh_count, 2,
            "3-file batch must invoke refresh_git_status exactly once"
        );

        let plc_payload = sync_paths(&mut ws, std::slice::from_ref(&plcproj)).expect("plcproj payload");
        assert_eq!(plc_payload.changed_uris.len(), 3);
        assert_eq!(
            ws.git_refresh_count, 3,
            ".plcproj reload batch must invoke refresh_git_status exactly once"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
