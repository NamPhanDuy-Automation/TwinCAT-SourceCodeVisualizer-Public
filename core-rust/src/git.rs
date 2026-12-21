use crate::adapters::{normalize_path, normalize_path_key, GitChangeKind};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const GIT_TIMEOUT: Duration = Duration::from_secs(3);

pub fn get_changed_files(start_path: Option<&Path>) -> HashMap<String, GitChangeKind> {
    let mut result = HashMap::new();
    let Some(start) = start_path else {
        return result;
    };

    let dir: PathBuf = if start.is_file() {
        match start.parent() {
            Some(p) => p.to_path_buf(),
            None => return result,
        }
    } else {
        start.to_path_buf()
    };

    if !dir.is_dir() {
        return result;
    }

    let Some(repo_root_bytes) =
        try_run_git(&dir, &["--no-optional-locks", "rev-parse", "--show-toplevel"])
    else {
        return result;
    };
    let repo_root_str = String::from_utf8_lossy(&repo_root_bytes);
    let repo_root = normalize_path(Path::new(repo_root_str.trim()));
    if !repo_root.is_dir() {
        return result;
    }

    let Some(status_bytes) = try_run_git(
        &repo_root,
        &["--no-optional-locks", "status", "--porcelain", "-z", "-u"],
    ) else {
        return result;
    };

    parse_porcelain_z(&repo_root, &status_bytes, &mut result);
    result
}

pub fn parse_porcelain_z(
    repo_root: &Path,
    status_bytes: &[u8],
    out: &mut HashMap<String, GitChangeKind>,
) {
    let mut records = status_bytes.split(|&b| b == 0);
    while let Some(rec) = records.next() {
        if rec.len() < 4 || rec.get(2) != Some(&b' ') {
            continue;
        }
        let Some(code_bytes) = rec.get(..2) else {
            continue;
        };
        let Some(path_bytes) = rec.get(3..) else {
            continue;
        };

        let is_rename_or_copy = code_bytes.contains(&b'R') || code_bytes.contains(&b'C');
        if is_rename_or_copy {
            // In porcelain v1 `-z`, R/C emits `XY <dest>\0<orig>\0`; skip the original source path.
            let _ = records.next();
        }

        let rel_path = String::from_utf8_lossy(path_bytes);
        if rel_path.is_empty() {
            continue;
        }
        let code = String::from_utf8_lossy(code_bytes);
        let kind = parse_status_code(&code);
        if kind != GitChangeKind::None {
            let full_path = normalize_path(&repo_root.join(rel_path.as_ref()));
            out.insert(normalize_path_key(&full_path), kind);
        }
    }
}

fn parse_status_code(code: &str) -> GitChangeKind {
    if code == "??" {
        GitChangeKind::Untracked
    } else if code.contains('A') {
        GitChangeKind::Added
    } else if code.contains('R') {
        GitChangeKind::Renamed
    } else if code.contains('M') {
        GitChangeKind::Modified
    } else {
        GitChangeKind::None
    }
}

fn try_run_git(working_dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(working_dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        stdout.read_to_end(&mut buf).ok().map(|_| buf)
    });

    let deadline = Instant::now() + GIT_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                thread::sleep(Duration::from_millis(5));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    let Some(status) = status else {
        drop(reader_handle);
        return None;
    };

    let stdout_bytes = reader_handle.join().ok().flatten()?;
    if status.success() {
        Some(stdout_bytes)
    } else {
        None
    }
}
