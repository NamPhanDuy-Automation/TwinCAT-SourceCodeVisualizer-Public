use crate::adapters::{file_uri_to_path, strip_fragment};
use crate::semantic::inspector::inspect_variable;
use crate::semantic::models::ResolveDefinitionResultDto;
use crate::semantic::workspace::{ResolveDefinitionOutcome, ResolveParentOutcome, Workspace};
use crate::watcher::{reload_workspace_diff, sync_paths, NotificationCallback, WorkspaceWatcher};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsonRpcRequest {
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
struct JsonRpcError {
    code: i32,
    message: String,
}

#[derive(Debug, Serialize)]
pub struct JsonRpcNotification {
    pub jsonrpc: &'static str,
    pub method: &'static str,
    pub params: Value,
}

pub struct RpcDispatcher {
    workspace: Arc<Mutex<Workspace>>,
    watcher: Mutex<Option<WorkspaceWatcher>>,
    notifier: Option<NotificationCallback>,
}

impl RpcDispatcher {
    pub fn new(notifier: Option<NotificationCallback>) -> Self {
        Self {
            workspace: Arc::new(Mutex::new(Workspace::new())),
            watcher: Mutex::new(None),
            notifier,
        }
    }

    pub fn handle_line(&self, line: &str) -> Option<String> {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return None;
        }

        let req: JsonRpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(err) => {
                let resp = JsonRpcResponse {
                    jsonrpc: "2.0",
                    id: Value::Null,
                    result: None,
                    error: Some(JsonRpcError {
                        code: -32700,
                        message: format!("Parse error: {}", err),
                    }),
                };
                return serde_json::to_string(&resp).ok();
            }
        };

        let id = match req.id {
            Some(id) => id,
            None => {
                let _ = self.dispatch_method(&req.method, req.params);
                return None;
            }
        };

        let resp = match self.dispatch_method(&req.method, req.params) {
            Ok(val) => JsonRpcResponse {
                jsonrpc: "2.0",
                id,
                result: Some(val),
                error: None,
            },
            Err((code, message)) => JsonRpcResponse {
                jsonrpc: "2.0",
                id,
                result: None,
                error: Some(JsonRpcError { code, message }),
            },
        };

        serde_json::to_string(&resp).ok()
    }

    pub fn dispatch_method(&self, method: &str, params: Value) -> Result<Value, (i32, String)> {
        match method {
            "workspace/load" => self.handle_workspace_load(params),
            "workspace/reload" => self.handle_workspace_reload(),
            "workspace/getSummary" => self.handle_workspace_get_summary(),
            "workspace/unload" => self.handle_workspace_unload(),
            "workspace/getOverview" => self.handle_get_overview(),
            "workspace/syncFiles" => self.handle_sync_files(params),
            "symbol/getOutline" => self.handle_get_outline(params),
            "symbol/resolveDefinition" => self.handle_resolve_definition(params),
            "symbol/resolveParent" => self.handle_resolve_parent(params),
            "symbol/inspectVariable" => self.handle_inspect_variable(params),
            "graph/autoExpand" => self.handle_auto_expand(params),
            "graph/linkOpenWindows" => self.handle_link_open_windows(params),
            "symbol/findReferences" => self.handle_find_references(params),
            "git/refresh" => self.handle_git_refresh(),
            "symbol/toPhysicalLine" => self.handle_to_physical_line(params),
            _ => Err((-32601, format!("Method not found: {}", method))),
        }
    }

    fn handle_workspace_get_summary(&self) -> Result<Value, (i32, String)> {
        let ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;
        let summary = ws.load_summary();
        serde_json::to_value(summary).map_err(|e| (-32603, e.to_string()))
    }

    fn handle_workspace_reload(&self) -> Result<Value, (i32, String)> {
        {
            let mut guard = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
            *guard = None;
        }

        let (summary, objects_updated, git_statuses, watch_roots, supported_exts) = {
            let mut ws = self
                .workspace
                .lock()
                .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;
            let objects_updated = reload_workspace_diff(&mut ws);
            let summary = ws.load_summary();
            let git_statuses = ws.current_git_statuses();
            let roots = ws.watch_roots();
            let exts = ws.supported_extensions();
            (summary, objects_updated, git_statuses, roots, exts)
        };

        if let Some(notifier) = &self.notifier {
            let mut guard = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
            match WorkspaceWatcher::start(
                &watch_roots,
                supported_exts,
                Arc::clone(&self.workspace),
                Arc::clone(notifier),
            ) {
                Ok(w) => *guard = Some(w),
                Err(err) => {
                    eprintln!("tc-visualizer-core: failed to restart watcher: {}", err);
                }
            }
        }

        Ok(json!({
            "summary": summary,
            "objectsUpdated": objects_updated,
            "gitStatuses": git_statuses
        }))
    }

    fn handle_workspace_unload(&self) -> Result<Value, (i32, String)> {
        {
            let mut guard = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
            *guard = None;
        }
        let mut ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;
        *ws = Workspace::new();
        Ok(json!({ "unloaded": true }))
    }

    fn handle_workspace_load(&self, params: Value) -> Result<Value, (i32, String)> {
        let path_str = params
            .get("path")
            .and_then(|v| v.as_str())
            .ok_or_else(|| (-32602, "Missing required param 'path'".to_string()))?;

        // Stop the old watcher before locking workspace so stale FS events can never flush into the new workspace.
        {
            let mut guard = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
            *guard = None;
        }

        let (summary, watch_roots, supported_exts) = {
            let mut ws = self
                .workspace
                .lock()
                .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;
            let summary = ws.load_path(Path::new(path_str));
            let roots = ws.watch_roots();
            let exts = ws.supported_extensions();
            (summary, roots, exts)
        };

        if let Some(notifier) = &self.notifier {
            let mut guard = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
            match WorkspaceWatcher::start(
                &watch_roots,
                supported_exts,
                Arc::clone(&self.workspace),
                Arc::clone(notifier),
            ) {
                Ok(w) => *guard = Some(w),
                Err(err) => {
                    eprintln!("tc-visualizer-core: failed to start watcher: {}", err);
                }
            }
        }

        serde_json::to_value(summary).map_err(|e| (-32603, e.to_string()))
    }

    /// Host-reported saved files (VS RDT `OnAfterSave`). Paths join the watcher's debounced per-file
    /// queue so a save that also fires a file-system event is parsed exactly once. Without a running
    /// watcher (no notifier / no workspace loaded) the files are re-parsed synchronously and the
    /// `workspace/objectsUpdated` payload is returned directly.
    fn handle_sync_files(&self, params: Value) -> Result<Value, (i32, String)> {
        let paths: Vec<PathBuf> = params
            .get("paths")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| item.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| file_uri_to_path(s).unwrap_or_else(|| PathBuf::from(s)))
                    .collect()
            })
            .unwrap_or_default();

        if paths.is_empty() {
            return Ok(json!({ "queued": 0 }));
        }

        if let Ok(guard) = self.watcher.lock() {
            if let Some(watcher) = guard.as_ref() {
                let queued = watcher.enqueue(paths);
                return Ok(json!({ "queued": queued }));
            }
        }

        let mut ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;
        let payload = sync_paths(&mut ws, &paths);
        Ok(json!({ "queued": 0, "objectsUpdated": payload }))
    }

    fn handle_get_overview(&self) -> Result<Value, (i32, String)> {
        let ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;
        let overview = ws.build_project_overview();
        serde_json::to_value(overview).map_err(|e| (-32603, e.to_string()))
    }

    fn handle_get_outline(&self, params: Value) -> Result<Value, (i32, String)> {
        let uri_or_name = params
            .get("uriOrName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();

        let mut member_hints: Vec<String> = Vec::new();
        if let Some(arr) = params.get("memberHints").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if !member_hints.iter().any(|h| h.eq_ignore_ascii_case(s)) {
                        member_hints.push(s.to_string());
                    }
                }
            }
        }
        if let Some(single) = params
            .get("memberHint")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !member_hints.iter().any(|h| h.eq_ignore_ascii_case(single)) {
                member_hints.push(single.to_string());
            }
        }

        if uri_or_name.is_empty() && member_hints.is_empty() {
            return Err((-32602, "Missing required param 'uriOrName'".to_string()));
        }

        let mut ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;

        let raw_path_no_frag = split_raw_path_or_uri_fragment(uri_or_name);
        let resolved_file_path = if raw_path_no_frag.is_empty() {
            None
        } else {
            file_uri_to_path(uri_or_name).or_else(|| {
                let p = Path::new(raw_path_no_frag);
                if p.is_file() {
                    Some(p.to_path_buf())
                } else {
                    None
                }
            })
        };

        if !uri_or_name.is_empty()
            && ws.get_by_uri(uri_or_name).is_none()
            && ws.get_by_name(uri_or_name).is_none()
        {
            if let Some(ref path) = resolved_file_path {
                if path.is_file() {
                    ws.reload_file(path);
                }
            }
        }

        let mut target_sym = None;
        if !member_hints.is_empty() {
            let file_path_opt = resolved_file_path.as_deref().or_else(|| {
                if raw_path_no_frag.is_empty() {
                    None
                } else {
                    Some(Path::new(raw_path_no_frag))
                }
            });

            if let Some(file_path) = file_path_opt {
                for hint in &member_hints {
                    if let Some(sym) = ws.get_member_in_file(file_path, hint) {
                        target_sym = Some(sym);
                        break;
                    }
                }
            }

            if target_sym.is_none() {
                for hint in &member_hints {
                    if let Some(sym) = ws.get_by_name(hint) {
                        target_sym = Some(sym);
                        break;
                    }
                }
            }
        }

        if target_sym.is_none() && !uri_or_name.is_empty() {
            target_sym = ws
                .get_by_uri(uri_or_name)
                .or_else(|| ws.get_by_name(uri_or_name))
                .or_else(|| ws.get_by_file_path(Path::new(raw_path_no_frag)));
        }

        let outline = target_sym.map(|sym| ws.build_symbol_outline(sym));

        serde_json::to_value(outline).map_err(|e| (-32603, e.to_string()))
    }

    fn handle_resolve_definition(&self, params: Value) -> Result<Value, (i32, String)> {
        let uri = params
            .get("uri")
            .and_then(|v| v.as_str())
            .ok_or_else(|| (-32602, "Missing required param 'uri'".to_string()))?;
        let line = params.get("line").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let character = params
            .get("character")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as usize;
        let end_line = params
            .get("endLine")
            .and_then(|v| v.as_i64())
            .unwrap_or(-1) as isize;
        let end_char = params
            .get("endChar")
            .and_then(|v| v.as_i64())
            .unwrap_or(-1) as isize;

        let mut ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;

        let dto = match ws.resolve_definition_at(uri, line, character, end_line, end_char) {
            ResolveDefinitionOutcome::Found(outlines) => ResolveDefinitionResultDto {
                status: "ok".to_string(),
                outlines,
            },
            ResolveDefinitionOutcome::SelfReference => ResolveDefinitionResultDto {
                status: "cancelled".to_string(),
                outlines: Vec::new(),
            },
            ResolveDefinitionOutcome::NotFound => ResolveDefinitionResultDto {
                status: "not_found".to_string(),
                outlines: Vec::new(),
            },
        };

        serde_json::to_value(dto).map_err(|e| (-32603, e.to_string()))
    }

    fn handle_resolve_parent(&self, params: Value) -> Result<Value, (i32, String)> {
        let uri = params
            .get("uri")
            .and_then(|v| v.as_str())
            .ok_or_else(|| (-32602, "Missing required param 'uri'".to_string()))?;

        let ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;

        let val = match ws.resolve_parent_definer(uri) {
            ResolveParentOutcome::Symbol(sym) => json!({ "kind": "symbol", "outline": sym }),
            ResolveParentOutcome::Overview(ov) => json!({ "kind": "file", "outline": ov }),
            ResolveParentOutcome::NotFound => Value::Null,
        };
        Ok(val)
    }

    fn handle_inspect_variable(&self, params: Value) -> Result<Value, (i32, String)> {
        let uri = params
            .get("uri")
            .and_then(|v| v.as_str())
            .ok_or_else(|| (-32602, "Missing required param 'uri'".to_string()))?;
        let line = params
            .get("line")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| (-32602, "Missing required param 'line'".to_string()))?
            as usize;
        let character = params
            .get("character")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| (-32602, "Missing required param 'character'".to_string()))?
            as usize;

        let ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;
        let info = inspect_variable(&ws, uri, line, character);
        serde_json::to_value(info).map_err(|e| (-32603, e.to_string()))
    }

    fn handle_auto_expand(&self, params: Value) -> Result<Value, (i32, String)> {
        let uri_or_name = params
            .get("uriOrName")
            .and_then(|v| v.as_str())
            .ok_or_else(|| (-32602, "Missing required param 'uriOrName'".to_string()))?;
        let depth = params.get("depth").and_then(|v| v.as_u64()).unwrap_or(1) as usize;

        let ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;
        let graph = ws.build_auto_expand_graph(uri_or_name, depth);
        serde_json::to_value(graph).map_err(|e| (-32603, e.to_string()))
    }

    fn handle_link_open_windows(&self, params: Value) -> Result<Value, (i32, String)> {
        let open_uris: Vec<String> = params
            .get("openUris")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| item.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let focus_uri = params.get("focusUri").and_then(|v| v.as_str());
        let mode = params
            .get("mode")
            .and_then(|v| v.as_str())
            .unwrap_or("both");

        let ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;
        let links = ws.compute_links_between_open_windows(&open_uris, focus_uri, mode);
        serde_json::to_value(links).map_err(|e| (-32603, e.to_string()))
    }

    fn handle_find_references(&self, params: Value) -> Result<Value, (i32, String)> {
        let uri = params
            .get("uri")
            .and_then(|v| v.as_str())
            .ok_or_else(|| (-32602, "Missing required param 'uri'".to_string()))?;
        let line = params.get("line").and_then(|v| v.as_i64()).unwrap_or(-1) as isize;
        let character = params
            .get("character")
            .and_then(|v| v.as_i64())
            .unwrap_or(-1) as isize;

        let ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;
        let refs = ws.find_references(uri, line, character);
        serde_json::to_value(refs).map_err(|e| (-32603, e.to_string()))
    }

    fn handle_git_refresh(&self) -> Result<Value, (i32, String)> {
        let mut ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;
        let map = ws.refresh_git_status();
        serde_json::to_value(map).map_err(|e| (-32603, e.to_string()))
    }

    fn handle_to_physical_line(&self, params: Value) -> Result<Value, (i32, String)> {
        let uri = params
            .get("uri")
            .and_then(|v| v.as_str())
            .ok_or_else(|| (-32602, "Missing required param 'uri'".to_string()))?;
        let line = params.get("line").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let character = params
            .get("character")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as usize;

        let ws = self
            .workspace
            .lock()
            .map_err(|_| (-32603, "Workspace lock poisoned".to_string()))?;
        if let Some(sym) = ws.get_by_uri(uri) {
            let (phys_line, phys_col) = sym.line_map.to_physical(line, character);
            Ok(json!({
                "filePath": sym.file_path.to_string_lossy(),
                "physicalLine": phys_line + 1,
                "physicalColumn": phys_col + 1
            }))
        } else {
            Ok(Value::Null)
        }
    }
}

fn is_supported_twincat_ext(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [
        ".tcpou", ".tcio", ".tcdut", ".tcgvl", ".tcmeth", ".tcact", ".tcprop",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

fn split_raw_path_or_uri_fragment(raw: &str) -> &str {
    let trimmed = raw.trim();
    if trimmed
        .as_bytes()
        .get(..5)
        .map(|p| p.eq_ignore_ascii_case(b"file:"))
        .unwrap_or(false)
    {
        return strip_fragment(trimmed);
    }

    if Path::new(trimmed).is_file() {
        return trimmed;
    }

    // Raw Windows/UNC path or moniker: only strip `#` when the prefix is a supported TwinCAT file
    // so directories like `E:\Test\C#_Plc\MAIN.TcPOU` remain intact.
    let mut search_end = trimmed.len();
    while let Some(idx) = trimmed[..search_end].rfind('#') {
        let candidate = trimmed[..idx].trim();
        if is_supported_twincat_ext(candidate) {
            return candidate;
        }
        search_end = idx;
    }

    trimmed
}
