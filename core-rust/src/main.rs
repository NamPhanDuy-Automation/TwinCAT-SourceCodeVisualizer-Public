use std::io::{self, BufRead, BufWriter, Read, Write};
use std::sync::{Arc, Mutex};
use tc_visualizer_core::rpc::{JsonRpcNotification, RpcDispatcher};
use tc_visualizer_core::watcher::NotificationCallback;

const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

enum BoundedLine {
    Line(String),
    TooLong,
    InvalidUtf8,
    Eof,
}

fn discard_until_newline<R: BufRead>(reader: &mut R) -> io::Result<()> {
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(());
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            reader.consume(pos + 1);
            return Ok(());
        }
        let len = available.len();
        reader.consume(len);
    }
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<BoundedLine> {
    let mut buf = Vec::new();
    let limit = (max_bytes as u64).saturating_add(1);
    let bytes_read = reader.by_ref().take(limit).read_until(b'\n', &mut buf)?;
    if bytes_read == 0 {
        return Ok(BoundedLine::Eof);
    }

    let ended_with_nl = buf.last() == Some(&b'\n');
    if buf.len() > max_bytes && !ended_with_nl {
        discard_until_newline(reader)?;
        return Ok(BoundedLine::TooLong);
    }

    if ended_with_nl {
        buf.pop();
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }

    match String::from_utf8(buf) {
        Ok(line) => Ok(BoundedLine::Line(line)),
        Err(_) => Ok(BoundedLine::InvalidUtf8),
    }
}

fn write_line(stdout: &Mutex<BufWriter<io::Stdout>>, line: &str) -> bool {
    let mut out = stdout.lock().unwrap_or_else(|e| e.into_inner());
    out.write_all(line.as_bytes()).is_ok()
        && out.write_all(b"\n").is_ok()
        && out.flush().is_ok()
}

fn main() {
    let stdout = Arc::new(Mutex::new(BufWriter::new(io::stdout())));
    let stdout_for_watcher = Arc::clone(&stdout);

    let notifier: NotificationCallback = Arc::new(move |payload| {
        if let Ok(params) = serde_json::to_value(payload) {
            let notif = JsonRpcNotification {
                jsonrpc: "2.0",
                method: "workspace/objectsUpdated",
                params,
            };
            if let Ok(json_line) = serde_json::to_string(&notif) {
                let _ = write_line(&stdout_for_watcher, &json_line);
            }
        }
    });

    let dispatcher = RpcDispatcher::new(Some(notifier));
    let stdin = io::stdin();
    let mut reader = io::BufReader::new(stdin.lock());

    loop {
        let line = match read_bounded_line(&mut reader, MAX_LINE_BYTES) {
            Ok(BoundedLine::Line(s)) => s,
            Ok(BoundedLine::TooLong) => {
                let err_json = r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid Request: line exceeds 16 MB"}}"#;
                if !write_line(&stdout, err_json) {
                    break;
                }
                continue;
            }
            Ok(BoundedLine::InvalidUtf8) => {
                let err_json = r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error: invalid UTF-8 input"}}"#;
                if !write_line(&stdout, err_json) {
                    break;
                }
                continue;
            }
            Ok(BoundedLine::Eof) | Err(_) => break,
        };

        if let Some(resp_json) = dispatcher.handle_line(&line) {
            if !write_line(&stdout, &resp_json) {
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn bounded_line_accepts_within_limit_and_rejects_oversized_then_recovers() {
        let mut cursor = Cursor::new(b"1234\n1234567890\nok\n".to_vec());
        match read_bounded_line(&mut cursor, 4).unwrap() {
            BoundedLine::Line(s) => assert_eq!(s, "1234"),
            _ => panic!("expected exact-limit line to succeed"),
        }
        match read_bounded_line(&mut cursor, 4).unwrap() {
            BoundedLine::TooLong => {}
            _ => panic!("expected oversized line to return TooLong"),
        }
        match read_bounded_line(&mut cursor, 4).unwrap() {
            BoundedLine::Line(s) => assert_eq!(s, "ok"),
            _ => panic!("expected reader to recover cleanly at next line"),
        }
        assert!(matches!(read_bounded_line(&mut cursor, 4).unwrap(), BoundedLine::Eof));
    }

    #[test]
    fn bounded_line_handles_oversized_without_trailing_newline() {
        let mut cursor = Cursor::new(b"abcdefg".to_vec());
        assert!(matches!(read_bounded_line(&mut cursor, 4).unwrap(), BoundedLine::TooLong));
        assert!(matches!(read_bounded_line(&mut cursor, 4).unwrap(), BoundedLine::Eof));
    }

    #[test]
    fn bounded_line_handles_invalid_utf8_without_exiting() {
        let mut cursor = Cursor::new(vec![0xFF, 0xFE, b'\n', b'h', b'i', b'\n']);
        assert!(matches!(read_bounded_line(&mut cursor, 16).unwrap(), BoundedLine::InvalidUtf8));
        match read_bounded_line(&mut cursor, 16).unwrap() {
            BoundedLine::Line(s) => assert_eq!(s, "hi"),
            _ => panic!("expected next valid line"),
        }
    }
}
