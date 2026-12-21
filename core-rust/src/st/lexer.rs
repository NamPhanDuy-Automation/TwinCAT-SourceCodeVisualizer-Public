#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StTokenKind {
    Identifier,
    Keyword,
    StringLiteral,
    Comment,
    Pragma,
    Number,
    Dot,
    Caret,
    Colon,
    Assign,
    OutputAssign,
    Semicolon,
    Comma,
    LParen,
    RParen,
    LBracket,
    RBracket,
    Other,
}

#[derive(Debug, Clone)]
pub struct StToken {
    pub kind: StTokenKind,
    pub text: String,
    pub start_line: usize,
    pub start_col: usize,
    pub end_line: usize,
    pub end_col: usize,
    pub start_byte: usize,
    pub end_byte: usize,
}

pub fn is_keyword(word: &str) -> bool {
    matches!(
        word.to_ascii_uppercase().as_str(),
        "PROGRAM"
            | "END_PROGRAM"
            | "FUNCTION_BLOCK"
            | "END_FUNCTION_BLOCK"
            | "FUNCTION"
            | "END_FUNCTION"
            | "METHOD"
            | "END_METHOD"
            | "PROPERTY"
            | "END_PROPERTY"
            | "ACTION"
            | "END_ACTION"
            | "TRANSITION"
            | "END_TRANSITION"
            | "INTERFACE"
            | "END_INTERFACE"
            | "TYPE"
            | "END_TYPE"
            | "STRUCT"
            | "END_STRUCT"
            | "UNION"
            | "END_UNION"
            | "VAR"
            | "VAR_INPUT"
            | "VAR_OUTPUT"
            | "VAR_IN_OUT"
            | "VAR_GLOBAL"
            | "VAR_EXTERNAL"
            | "VAR_TEMP"
            | "VAR_STAT"
            | "VAR_INST"
            | "END_VAR"
            | "CONSTANT"
            | "RETAIN"
            | "PERSISTENT"
            | "AT"
            | "EXTENDS"
            | "IMPLEMENTS"
            | "PUBLIC"
            | "PRIVATE"
            | "PROTECTED"
            | "INTERNAL"
            | "FINAL"
            | "ABSTRACT"
            | "OVERRIDE"
            | "IF"
            | "THEN"
            | "ELSIF"
            | "ELSE"
            | "END_IF"
            | "CASE"
            | "OF"
            | "END_CASE"
            | "FOR"
            | "TO"
            | "BY"
            | "DO"
            | "END_FOR"
            | "WHILE"
            | "END_WHILE"
            | "REPEAT"
            | "UNTIL"
            | "END_REPEAT"
            | "RETURN"
            | "EXIT"
            | "CONTINUE"
            | "JMP"
            | "ARRAY"
            | "POINTER"
            | "REFERENCE"
            | "STRING"
            | "WSTRING"
            | "AND"
            | "OR"
            | "XOR"
            | "NOT"
            | "MOD"
            | "TRUE"
            | "FALSE"
            | "NULL"
            | "ADR"
            | "SIZEOF"
            | "REF"
            | "__QUERYINTERFACE"
            | "__QUERYPOINTER"
            | "__TRY"
            | "__CATCH"
            | "__FINALLY"
            | "__ENDTRY"
            | "THIS"
            | "SUPER"
    )
}

struct Cursor<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
    line: usize,
    col: usize, // UTF-16 code units on current line
}

impl<'a> Cursor<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
            line: 0,
            col: 0,
        }
    }

    fn is_eof(&self) -> bool {
        self.pos >= self.bytes.len()
    }

    fn peek_char(&self) -> Option<char> {
        self.src[self.pos..].chars().next()
    }

    fn peek_byte_at(&self, offset: usize) -> Option<u8> {
        self.bytes.get(self.pos + offset).copied()
    }

    fn advance_char(&mut self) -> Option<char> {
        let ch = self.src[self.pos..].chars().next()?;
        self.pos += ch.len_utf8();
        if ch == '\n' {
            self.line += 1;
            self.col = 0;
        } else {
            self.col += ch.len_utf16();
        }
        Some(ch)
    }

    fn advance_chars(&mut self, count: usize) {
        for _ in 0..count {
            if self.advance_char().is_none() {
                break;
            }
        }
    }
}

/// Tokenizes normalized (`\n`) IEC 61131-3 + TwinCAT Structured Text.
/// Columns are tracked in UTF-16 code units to align with JS/WebView2.
pub fn tokenize(source: &str) -> Vec<StToken> {
    let mut tokens = Vec::new();
    if source.is_empty() {
        return tokens;
    }

    let normalized;
    let text: &str = if source.contains('\r') {
        normalized = source.replace("\r\n", "\n").replace('\r', "\n");
        &normalized
    } else {
        source
    };

    let mut cur = Cursor::new(text);

    while !cur.is_eof() {
        let c = match cur.peek_char() {
            Some(ch) => ch,
            None => break,
        };

        if c.is_whitespace() {
            cur.advance_char();
            continue;
        }

        // Single-line comment // or ///
        if c == '/' && cur.peek_byte_at(1) == Some(b'/') {
            let s_line = cur.line;
            let s_col = cur.col;
            let s_byte = cur.pos;
            while let Some(ch) = cur.peek_char() {
                if ch == '\n' {
                    break;
                }
                cur.advance_char();
            }
            let e_byte = cur.pos;
            tokens.push(StToken {
                kind: StTokenKind::Comment,
                text: text[s_byte..e_byte].to_string(),
                start_line: s_line,
                start_col: s_col,
                end_line: cur.line,
                end_col: cur.col,
                start_byte: s_byte,
                end_byte: e_byte,
            });
            continue;
        }

        // Block comment (* ... *) with nesting support
        if c == '(' && cur.peek_byte_at(1) == Some(b'*') {
            let s_line = cur.line;
            let s_col = cur.col;
            let s_byte = cur.pos;
            let mut depth = 1usize;
            cur.advance_chars(2);
            while !cur.is_eof() && depth > 0 {
                if cur.peek_byte_at(0) == Some(b'(') && cur.peek_byte_at(1) == Some(b'*') {
                    depth += 1;
                    cur.advance_chars(2);
                } else if cur.peek_byte_at(0) == Some(b'*') && cur.peek_byte_at(1) == Some(b')') {
                    depth -= 1;
                    cur.advance_chars(2);
                } else {
                    cur.advance_char();
                }
            }
            let e_byte = cur.pos;
            tokens.push(StToken {
                kind: StTokenKind::Comment,
                text: text[s_byte..e_byte].to_string(),
                start_line: s_line,
                start_col: s_col,
                end_line: cur.line,
                end_col: cur.col,
                start_byte: s_byte,
                end_byte: e_byte,
            });
            continue;
        }

        // TwinCAT pragma { ... }
        if c == '{' {
            let s_line = cur.line;
            let s_col = cur.col;
            let s_byte = cur.pos;
            cur.advance_char();
            while let Some(ch) = cur.peek_char() {
                if ch == '}' || ch == '\n' {
                    break;
                }
                cur.advance_char();
            }
            if cur.peek_char() == Some('}') {
                cur.advance_char();
            }
            let e_byte = cur.pos;
            tokens.push(StToken {
                kind: StTokenKind::Pragma,
                text: text[s_byte..e_byte].to_string(),
                start_line: s_line,
                start_col: s_col,
                end_line: cur.line,
                end_col: cur.col,
                start_byte: s_byte,
                end_byte: e_byte,
            });
            continue;
        }

        // Single-quoted STRING or double-quoted WSTRING ($ escape)
        if c == '\'' || c == '"' {
            let quote = c;
            let s_line = cur.line;
            let s_col = cur.col;
            let s_byte = cur.pos;
            cur.advance_char();
            while let Some(ch) = cur.peek_char() {
                if ch == '\n' {
                    break;
                }
                if ch == '$' && matches!(cur.peek_byte_at(1), Some(b) if b != b'\n') {
                    cur.advance_chars(2);
                    continue;
                }
                cur.advance_char();
                if ch == quote {
                    break;
                }
            }
            let e_byte = cur.pos;
            tokens.push(StToken {
                kind: StTokenKind::StringLiteral,
                text: text[s_byte..e_byte].to_string(),
                start_line: s_line,
                start_col: s_col,
                end_line: cur.line,
                end_col: cur.col,
                start_byte: s_byte,
                end_byte: e_byte,
            });
            continue;
        }

        // Identifier, Keyword, or typed/time literal (e.g., T#500ms, BYTE#16#FF)
        if c.is_alphabetic() || c == '_' {
            let s_line = cur.line;
            let s_col = cur.col;
            let s_byte = cur.pos;
            while let Some(ch) = cur.peek_char() {
                if ch.is_alphanumeric() || ch == '_' {
                    cur.advance_char();
                } else {
                    break;
                }
            }

            if cur.peek_char() == Some('#') {
                cur.advance_char();
                while let Some(ch) = cur.peek_char() {
                    if ch.is_alphanumeric() || ch == '_' || ch == '#' || ch == '.' {
                        cur.advance_char();
                    } else {
                        break;
                    }
                }
                let e_byte = cur.pos;
                tokens.push(StToken {
                    kind: StTokenKind::Number,
                    text: text[s_byte..e_byte].to_string(),
                    start_line: s_line,
                    start_col: s_col,
                    end_line: cur.line,
                    end_col: cur.col,
                    start_byte: s_byte,
                    end_byte: e_byte,
                });
                continue;
            }

            let e_byte = cur.pos;
            let word = &text[s_byte..e_byte];
            let kind = if is_keyword(word) {
                StTokenKind::Keyword
            } else {
                StTokenKind::Identifier
            };
            tokens.push(StToken {
                kind,
                text: word.to_string(),
                start_line: s_line,
                start_col: s_col,
                end_line: cur.line,
                end_col: cur.col,
                start_byte: s_byte,
                end_byte: e_byte,
            });
            continue;
        }

        // Number
        if c.is_ascii_digit() {
            let s_line = cur.line;
            let s_col = cur.col;
            let s_byte = cur.pos;
            while let Some(ch) = cur.peek_char() {
                if ch.is_alphanumeric()
                    || ch == '_'
                    || ch == '#'
                    || (ch == '.' && cur.peek_byte_at(1) != Some(b'.'))
                {
                    cur.advance_char();
                } else {
                    break;
                }
            }
            let e_byte = cur.pos;
            tokens.push(StToken {
                kind: StTokenKind::Number,
                text: text[s_byte..e_byte].to_string(),
                start_line: s_line,
                start_col: s_col,
                end_line: cur.line,
                end_col: cur.col,
                start_byte: s_byte,
                end_byte: e_byte,
            });
            continue;
        }

        // Multi-char :=
        if c == ':' && cur.peek_byte_at(1) == Some(b'=') {
            let s_line = cur.line;
            let s_col = cur.col;
            let s_byte = cur.pos;
            cur.advance_chars(2);
            let e_byte = cur.pos;
            tokens.push(StToken {
                kind: StTokenKind::Assign,
                text: ":=".to_string(),
                start_line: s_line,
                start_col: s_col,
                end_line: cur.line,
                end_col: cur.col,
                start_byte: s_byte,
                end_byte: e_byte,
            });
            continue;
        }

        // Multi-char => (FB output binding arrow)
        if c == '=' && cur.peek_byte_at(1) == Some(b'>') {
            let s_line = cur.line;
            let s_col = cur.col;
            let s_byte = cur.pos;
            cur.advance_chars(2);
            let e_byte = cur.pos;
            tokens.push(StToken {
                kind: StTokenKind::OutputAssign,
                text: "=>".to_string(),
                start_line: s_line,
                start_col: s_col,
                end_line: cur.line,
                end_col: cur.col,
                start_byte: s_byte,
                end_byte: e_byte,
            });
            continue;
        }

        // Single-char tokens
        let s_line = cur.line;
        let s_col = cur.col;
        let s_byte = cur.pos;
        cur.advance_char();
        let e_byte = cur.pos;
        let kind = match c {
            '.' => StTokenKind::Dot,
            '^' => StTokenKind::Caret,
            ':' => StTokenKind::Colon,
            ';' => StTokenKind::Semicolon,
            ',' => StTokenKind::Comma,
            '(' => StTokenKind::LParen,
            ')' => StTokenKind::RParen,
            '[' => StTokenKind::LBracket,
            ']' => StTokenKind::RBracket,
            _ => StTokenKind::Other,
        };
        tokens.push(StToken {
            kind,
            text: c.to_string(),
            start_line: s_line,
            start_col: s_col,
            end_line: cur.line,
            end_col: cur.col,
            start_byte: s_byte,
            end_byte: e_byte,
        });
    }

    tokens
}
