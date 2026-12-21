const KEYWORDS = new Set([
  "PROGRAM", "END_PROGRAM", "FUNCTION_BLOCK", "END_FUNCTION_BLOCK",
  "FUNCTION", "END_FUNCTION", "METHOD", "END_METHOD",
  "PROPERTY", "END_PROPERTY", "ACTION", "END_ACTION",
  "TRANSITION", "END_TRANSITION", "INTERFACE", "END_INTERFACE",
  "TYPE", "END_TYPE", "STRUCT", "END_STRUCT", "UNION", "END_UNION",
  "VAR", "VAR_INPUT", "VAR_OUTPUT", "VAR_IN_OUT", "VAR_GLOBAL",
  "VAR_EXTERNAL", "VAR_TEMP", "VAR_STAT", "VAR_INST", "END_VAR",
  "CONSTANT", "RETAIN", "PERSISTENT", "AT", "EXTENDS", "IMPLEMENTS",
  "PUBLIC", "PRIVATE", "PROTECTED", "INTERNAL", "FINAL", "ABSTRACT", "OVERRIDE",
  "IF", "THEN", "ELSIF", "ELSE", "END_IF",
  "CASE", "OF", "END_CASE", "FOR", "TO", "BY", "DO", "END_FOR",
  "WHILE", "END_WHILE", "REPEAT", "UNTIL", "END_REPEAT",
  "RETURN", "EXIT", "CONTINUE", "JMP",
  "ARRAY", "POINTER", "REFERENCE", "AND", "OR", "XOR", "NOT", "MOD",
  "ADR", "SIZEOF", "REF", "__QUERYINTERFACE", "__QUERYPOINTER",
  "__TRY", "__CATCH", "__FINALLY", "__ENDTRY"
]);

const BUILTIN_TYPES = new Set([
  "BOOL", "BYTE", "WORD", "DWORD", "LWORD",
  "SINT", "USINT", "INT", "UINT", "DINT", "UDINT", "LINT", "ULINT",
  "REAL", "LREAL", "STRING", "WSTRING", "TIME", "LTIME",
  "DATE", "TIME_OF_DAY", "TOD", "DATE_AND_TIME", "DT", "ANY",
  "PVOID", "UXINT", "XINT", "XWORD"
]);

const LITERAL_WORDS = new Set(["TRUE", "FALSE", "NULL"]);
const SELF_WORDS = new Set(["THIS", "SUPER"]);

export interface HighlightedLine {
  virtualLine: number;
  html: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch);
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}

/**
 * Tokenizes a block of IEC 61131-3 ST code into per-line HTML spans.
 * Tracks UTF-16 character offsets per line and supports nested `(* (* ... *) *)` comments.
 */
export function renderHighlightedLines(
  text: string,
  startVirtualLine: number,
  opts?: { skipComments?: boolean }
): HighlightedLine[] {
  const skipComments = Boolean(opts?.skipComments);
  const rawLines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: HighlightedLine[] = [];
  let blockCommentDepth = 0;
  let pendingBlank: HighlightedLine | null = null;

  for (let lineOffset = 0; lineOffset < rawLines.length; lineOffset++) {
    const line = rawLines[lineOffset];
    const vLine = startVirtualLine + lineOffset;
    const startedInBlockComment = blockCommentDepth > 0;
    let i = 0;
    const n = line.length;
    let html = "";
    let hasNonCommentContent = false;

    while (i < n) {
      if (blockCommentDepth > 0) {
        const start = i;
        while (i < n && blockCommentDepth > 0) {
          if (line[i] === "(" && i + 1 < n && line[i + 1] === "*") {
            blockCommentDepth++;
            i += 2;
          } else if (line[i] === "*" && i + 1 < n && line[i + 1] === ")") {
            blockCommentDepth--;
            i += 2;
          } else {
            i++;
          }
        }
        if (!skipComments) {
          html += `<span class="tc-tok-comment">${escapeHtml(line.slice(start, i))}</span>`;
        }
        continue;
      }

      const ch = line[i];

      // Whitespace
      if (ch === " " || ch === "\t") {
        const start = i;
        while (i < n && (line[i] === " " || line[i] === "\t")) i++;
        html += line.slice(start, i);
        continue;
      }

      // Single-line comment // or ///
      if (ch === "/" && i + 1 < n && line[i + 1] === "/") {
        if (!skipComments) {
          const rawComment = line.slice(i);
          const cls = rawComment.startsWith("///") ? "tc-tok-docstring" : "tc-tok-comment";
          html += `<span class="${cls}">${escapeHtml(rawComment)}</span>`;
        }
        i = n;
        continue;
      }

      // Start of nested block comment (* ... *)
      if (ch === "(" && i + 1 < n && line[i + 1] === "*") {
        const start = i;
        blockCommentDepth = 1;
        i += 2;
        while (i < n && blockCommentDepth > 0) {
          if (line[i] === "(" && i + 1 < n && line[i + 1] === "*") {
            blockCommentDepth++;
            i += 2;
          } else if (line[i] === "*" && i + 1 < n && line[i + 1] === ")") {
            blockCommentDepth--;
            i += 2;
          } else {
            i++;
          }
        }
        if (!skipComments) {
          html += `<span class="tc-tok-comment">${escapeHtml(line.slice(start, i))}</span>`;
        }
        continue;
      }

      hasNonCommentContent = true;

      // TwinCAT pragma { ... }
      if (ch === "{") {
        const start = i;
        i++;
        while (i < n && line[i] !== "}") i++;
        if (i < n && line[i] === "}") i++;
        html += `<span class="tc-tok-pragma">${escapeHtml(line.slice(start, i))}</span>`;
        continue;
      }

      // String literal '...' or "..." with $ escape
      if (ch === "'" || ch === '"') {
        const quote = ch;
        const start = i;
        i++;
        while (i < n) {
          if (line[i] === "$" && i + 1 < n) {
            i += 2;
            continue;
          }
          const cur = line[i];
          i++;
          if (cur === quote) break;
        }
        html += `<span class="tc-tok-string">${escapeHtml(line.slice(start, i))}</span>`;
        continue;
      }

      // Identifier, Keyword, Type, Self, or typed/time literal (T#500ms, BYTE#16#FF)
      if (isIdentStart(ch)) {
        const start = i;
        while (i < n && isIdentPart(line[i])) i++;
        if (i < n && line[i] === "#") {
          i++;
          while (i < n && /[A-Za-z0-9_#.]/.test(line[i])) i++;
          html += `<span class="tc-tok-number">${escapeHtml(line.slice(start, i))}</span>`;
          continue;
        }

        const word = line.slice(start, i);
        const upper = word.toUpperCase();
        const safe = escapeHtml(word);
        if (SELF_WORDS.has(upper)) {
          html += `<span class="tc-tok-builtin" data-ident="1" data-line="${vLine}" data-col="${start}" data-end-col="${i}">${safe}</span>`;
        } else if (LITERAL_WORDS.has(upper)) {
          html += `<span class="tc-tok-literal">${safe}</span>`;
        } else if (BUILTIN_TYPES.has(upper)) {
          html += `<span class="tc-tok-type">${safe}</span>`;
        } else if (KEYWORDS.has(upper)) {
          html += `<span class="tc-tok-keyword">${safe}</span>`;
        } else {
          html += `<span class="tc-tok-ident" data-ident="1" data-line="${vLine}" data-col="${start}" data-end-col="${i}">${safe}</span>`;
        }
        continue;
      }

      // Numbers (including 16#FF, 2#1010, floats, without eating `..`)
      if (/[0-9]/.test(ch)) {
        const start = i;
        while (
          i < n &&
          (/[A-Za-z0-9_#]/.test(line[i]) || (line[i] === "." && i + 1 < n && line[i + 1] !== "."))
        ) {
          i++;
        }
        html += `<span class="tc-tok-number">${escapeHtml(line.slice(start, i))}</span>`;
        continue;
      }

      // Operators :=, =>, <=, >=, <>
      if (
        (ch === ":" && i + 1 < n && line[i + 1] === "=") ||
        (ch === "=" && i + 1 < n && line[i + 1] === ">") ||
        (ch === "<" && i + 1 < n && (line[i + 1] === "=" || line[i + 1] === ">")) ||
        (ch === ">" && i + 1 < n && line[i + 1] === "=")
      ) {
        html += `<span class="tc-tok-op">${escapeHtml(line.slice(i, i + 2))}</span>`;
        i += 2;
        continue;
      }

      // Punctuation / single-char operator
      const opCls = /[.^:;()[\],+\-*/=<>]/.test(ch) ? "tc-tok-op" : "";
      html += opCls
        ? `<span class="${opCls}">${escapeHtml(ch)}</span>`
        : escapeHtml(ch);
      i++;
    }

    const isCommentOnly =
      !hasNonCommentContent && (line.trim().length > 0 || startedInBlockComment);
    if (skipComments) {
      if (isCommentOnly) {
        continue;
      }
      const isBlank = !hasNonCommentContent && line.trim().length === 0;
      if (isBlank) {
        // Trim leading blanks and collapse blank runs separated only by hidden comments to at most 1.
        if (out.length === 0 || pendingBlank !== null) {
          continue;
        }
        pendingBlank = {
          virtualLine: vLine,
          html: "&nbsp;"
        };
        continue;
      }
      if (pendingBlank !== null) {
        out.push(pendingBlank);
        pendingBlank = null;
      }
    }

    out.push({
      virtualLine: vLine,
      html: html || "&nbsp;"
    });
  }

  return out;
}
