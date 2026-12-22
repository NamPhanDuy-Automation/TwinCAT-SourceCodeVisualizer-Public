use crate::adapters::{LineRange, PlcSymbolIr, PlcVariable};
use crate::st::lexer::{tokenize, StToken, StTokenKind};

#[derive(Debug, Clone)]
pub struct DottedChainMatch {
    pub segments: Vec<String>,
    pub selected_segment_index: usize,
}

#[derive(Debug, Clone)]
pub struct ImplementationChainOccurrence {
    pub segments: Vec<String>,
    pub segment_tokens: Vec<StToken>,
    pub line: usize,
    pub is_write_target: bool,
    pub is_call: bool,
}

pub fn is_var_section_keyword(text: &str) -> bool {
    matches!(
        text.to_ascii_uppercase().as_str(),
        "VAR"
            | "VAR_INPUT"
            | "VAR_OUTPUT"
            | "VAR_IN_OUT"
            | "VAR_GLOBAL"
            | "VAR_EXTERNAL"
            | "VAR_TEMP"
            | "VAR_STAT"
            | "VAR_INST"
    )
}

fn is_var_section_modifier(text: &str) -> bool {
    matches!(
        text.to_ascii_uppercase().as_str(),
        "CONSTANT" | "RETAIN" | "PERSISTENT" | "PUBLIC" | "PRIVATE" | "PROTECTED" | "INTERNAL"
    )
}

pub fn analyze_symbol(sym: &mut PlcSymbolIr) {
    let tokens = tokenize(&sym.virtual_text);

    // 1. Collect comment tokens for variable doc comments
    let comment_tokens: Vec<StToken> = tokens
        .iter()
        .filter(|tok| tok.kind == StTokenKind::Comment)
        .cloned()
        .collect();

    // 2. Collect declaration tokens (before ImplementationStartLine)
    let mut decl_tokens = Vec::new();
    for tok in &tokens {
        if tok.kind == StTokenKind::Comment {
            continue;
        }
        if sym.implementation_start_line > sym.declaration_start_line
            && tok.start_line >= sym.implementation_start_line
        {
            break;
        }
        decl_tokens.push(tok.clone());
    }

    extract_header_info(sym, &decl_tokens);
    extract_var_ranges_and_variables(sym, &decl_tokens, &comment_tokens);
    sym.implementation_chains = extract_implementation_chains_from_tokens(sym, &tokens);
}

fn extract_header_info(sym: &mut PlcSymbolIr, tokens: &[StToken]) {
    sym.pragmas.clear();
    sym.implements_types.clear();
    sym.extends_type = None;
    sym.extends_types.clear();

    let mut i = 0;
    while i < tokens.len() {
        let tok = &tokens[i];
        if tok.kind == StTokenKind::Pragma && tok.start_line <= sym.header_end_line {
            sym.pragmas.push(tok.text.clone());
            i += 1;
            continue;
        }

        if tok.start_line > sym.header_end_line {
            break;
        }

        if tok.kind == StTokenKind::Keyword && tok.text.eq_ignore_ascii_case("EXTENDS") {
            let mut j = i + 1;
            while j < tokens.len() && tokens[j].start_line <= sym.header_end_line {
                if tokens[j].kind == StTokenKind::Keyword {
                    break;
                }
                if tokens[j].kind == StTokenKind::Identifier {
                    let mut k = j.saturating_sub(1);
                    let ext = read_dotted_identifier(tokens, &mut k);
                    if !ext.is_empty() {
                        sym.extends_types.push(ext);
                    }
                    j = k + 1;
                } else {
                    j += 1;
                }
            }
            sym.extends_type = sym.extends_types.first().cloned();
            i = j;
            continue;
        } else if tok.kind == StTokenKind::Keyword && tok.text.eq_ignore_ascii_case("IMPLEMENTS") {
            let mut j = i + 1;
            while j < tokens.len() && tokens[j].start_line <= sym.header_end_line {
                if tokens[j].kind == StTokenKind::Keyword {
                    break;
                }
                if tokens[j].kind == StTokenKind::Identifier {
                    let mut k = j.saturating_sub(1);
                    let iface = read_dotted_identifier(tokens, &mut k);
                    if !iface.is_empty() {
                        sym.implements_types.push(iface);
                    }
                    j = k + 1;
                } else {
                    j += 1;
                }
            }
            i = j;
            continue;
        }
        i += 1;
    }
}

fn read_dotted_identifier(tokens: &[StToken], keyword_index: &mut usize) -> String {
    let mut j = *keyword_index + 1;
    if j >= tokens.len() {
        return String::new();
    }

    let mut parts = vec![tokens[j].text.clone()];
    while j + 2 < tokens.len()
        && tokens[j + 1].kind == StTokenKind::Dot
        && matches!(
            tokens[j + 2].kind,
            StTokenKind::Identifier | StTokenKind::Keyword
        )
    {
        parts.push(tokens[j + 2].text.clone());
        j += 2;
    }
    *keyword_index = j;
    parts.join(".")
}

fn extract_var_ranges_and_variables(
    sym: &mut PlcSymbolIr,
    tokens: &[StToken],
    comment_tokens: &[StToken],
) {
    sym.variables.clear();
    sym.var_ranges.clear();
    sym.declaration_chains.clear();

    let mut current_section: Option<String> = None;
    let mut current_var_start_line: Option<usize> = None;
    let mut in_struct_or_union = false;

    let mut i = 0;
    while i < tokens.len() {
        let tok = &tokens[i];

        if tok.kind == StTokenKind::Keyword {
            if is_var_section_keyword(&tok.text) {
                current_section = Some(tok.text.to_ascii_uppercase());
                current_var_start_line = Some(tok.start_line);
                i += 1;
                while i < tokens.len()
                    && tokens[i].kind == StTokenKind::Keyword
                    && is_var_section_modifier(&tokens[i].text)
                {
                    i += 1;
                }
                continue;
            }
            if tok.text.eq_ignore_ascii_case("END_VAR") {
                if let Some(start_line) = current_var_start_line.take() {
                    sym.var_ranges.push(LineRange {
                        start_line,
                        end_line: tok.end_line,
                    });
                }
                current_section = None;
                i += 1;
                continue;
            }
            if tok.text.eq_ignore_ascii_case("STRUCT") || tok.text.eq_ignore_ascii_case("UNION") {
                in_struct_or_union = true;
                i += 1;
                continue;
            }
            if tok.text.eq_ignore_ascii_case("END_STRUCT")
                || tok.text.eq_ignore_ascii_case("END_UNION")
            {
                in_struct_or_union = false;
                i += 1;
                continue;
            }
        }

        if current_section.is_none() && !in_struct_or_union {
            i += 1;
            continue;
        }

        // Look for: name1 [, name2 ...] : TypeSpec [:= InitialValue] ;
        if tok.kind == StTokenKind::Identifier {
            let mut var_candidates = vec![tok.clone()];
            let mut look = i + 1;

            if look < tokens.len()
                && tokens[look].kind == StTokenKind::Keyword
                && tokens[look].text.eq_ignore_ascii_case("AT")
            {
                look += 1;
                while look < tokens.len()
                    && tokens[look].kind != StTokenKind::Colon
                    && tokens[look].kind != StTokenKind::Semicolon
                {
                    look += 1;
                }
            } else {
                while look + 1 < tokens.len()
                    && tokens[look].kind == StTokenKind::Comma
                    && tokens[look + 1].kind == StTokenKind::Identifier
                {
                    var_candidates.push(tokens[look + 1].clone());
                    look += 2;
                }
            }

            if look < tokens.len() && tokens[look].kind == StTokenKind::Colon {
                let type_start = look + 1;
                let (type_name, raw_type_text, initial_value, stmt_end) =
                    extract_type_and_init(&sym.virtual_text, tokens, type_start);

                if type_start < stmt_end {
                    extract_declaration_chains_slice(
                        &tokens[type_start..stmt_end],
                        &mut sym.declaration_chains,
                    );
                }

                let stmt_end_line = tokens
                    .get(stmt_end)
                    .map(|t| t.end_line)
                    .unwrap_or(tok.end_line);
                let doc_comment =
                    find_variable_doc_comment(comment_tokens, tok.start_line, stmt_end_line);
                let section = current_section
                    .clone()
                    .unwrap_or_else(|| "FIELD".to_string());

                for v in var_candidates {
                    sym.variables.push(PlcVariable {
                        name: v.text,
                        type_name: type_name.clone(),
                        raw_type_text: raw_type_text.clone(),
                        initial_value: initial_value.clone(),
                        doc_comment: doc_comment.clone(),
                        section: section.clone(),
                        line: v.start_line,
                        start_col: v.start_col,
                        end_col: v.end_col,
                    });
                }

                i = stmt_end + 1;
                continue;
            }
        }

        i += 1;
    }
}

fn extract_type_and_init(
    virtual_text: &str,
    tokens: &[StToken],
    idx: usize,
) -> (String, String, Option<String>, usize) {
    let mut paren_depth = 0usize;
    let mut bracket_depth = 0usize;
    let mut end = idx;

    while end < tokens.len() {
        let t = &tokens[end];
        if t.kind == StTokenKind::LParen {
            paren_depth += 1;
        } else if t.kind == StTokenKind::RParen && paren_depth > 0 {
            paren_depth -= 1;
        } else if t.kind == StTokenKind::LBracket {
            bracket_depth += 1;
        } else if t.kind == StTokenKind::RBracket && bracket_depth > 0 {
            bracket_depth -= 1;
        } else if paren_depth == 0
            && bracket_depth == 0
            && matches!(t.kind, StTokenKind::Semicolon | StTokenKind::Assign)
        {
            break;
        }
        end += 1;
    }

    let mut stmt_end = end;
    while stmt_end < tokens.len() && tokens[stmt_end].kind != StTokenKind::Semicolon {
        stmt_end += 1;
    }

    let raw_type_text = if idx < end {
        let start_b = tokens[idx].start_byte;
        let end_b = tokens[end - 1].end_byte;
        virtual_text
            .get(start_b..end_b)
            .map(collapse_whitespace)
            .unwrap_or_default()
    } else {
        String::new()
    };

    let initial_value = if end < stmt_end && tokens[end].kind == StTokenKind::Assign {
        let init_start = end + 1;
        if init_start < stmt_end {
            let start_b = tokens[init_start].start_byte;
            let end_b = tokens[stmt_end - 1].end_byte;
            virtual_text
                .get(start_b..end_b)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        } else {
            None
        }
    } else {
        None
    };

    if idx >= end {
        return (String::new(), raw_type_text, initial_value, stmt_end);
    }

    // Unwrap ARRAY[...] OF TypeName, POINTER TO TypeName, REFERENCE TO TypeName
    let mut cur = idx;
    while cur < end {
        if tokens[cur].kind == StTokenKind::Keyword && tokens[cur].text.eq_ignore_ascii_case("ARRAY")
        {
            while cur < end
                && !(tokens[cur].kind == StTokenKind::Keyword
                    && tokens[cur].text.eq_ignore_ascii_case("OF"))
            {
                cur += 1;
            }
            if cur < end {
                cur += 1;
            }
            continue;
        }
        if tokens[cur].kind == StTokenKind::Keyword
            && (tokens[cur].text.eq_ignore_ascii_case("POINTER")
                || tokens[cur].text.eq_ignore_ascii_case("REFERENCE"))
        {
            cur += 1;
            if cur < end && tokens[cur].text.eq_ignore_ascii_case("TO") {
                cur += 1;
            }
            continue;
        }
        break;
    }

    if cur >= end {
        return (String::new(), raw_type_text, initial_value, stmt_end);
    }

    let mut parts = Vec::new();
    if matches!(
        tokens[cur].kind,
        StTokenKind::Identifier | StTokenKind::Keyword
    ) {
        parts.push(tokens[cur].text.clone());
        while cur + 2 < end
            && tokens[cur + 1].kind == StTokenKind::Dot
            && tokens[cur + 2].kind == StTokenKind::Identifier
        {
            parts.push(tokens[cur + 2].text.clone());
            cur += 2;
        }
    }

    (parts.join("."), raw_type_text, initial_value, stmt_end)
}

fn collapse_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn find_variable_doc_comment(
    comment_tokens: &[StToken],
    decl_start_line: usize,
    stmt_end_line: usize,
) -> Option<String> {
    // 1. Prefer inline comment on the declaration / semicolon line
    let inline: Vec<String> = comment_tokens
        .iter()
        .filter(|c| c.start_line >= decl_start_line && c.start_line <= stmt_end_line)
        .map(|c| clean_comment_text(&c.text))
        .filter(|s| !s.is_empty())
        .collect();
    if !inline.is_empty() {
        return Some(inline.join("\n"));
    }

    // 2. Otherwise collect contiguous preceding comment lines directly above decl_start_line
    if decl_start_line == 0 {
        return None;
    }
    let mut expected_line = decl_start_line - 1;
    let mut lines = Vec::new();
    for c in comment_tokens.iter().rev() {
        if c.end_line > expected_line {
            continue;
        }
        if c.end_line == expected_line {
            let cleaned = clean_comment_text(&c.text);
            if !cleaned.is_empty() {
                lines.push(cleaned);
            }
            if c.start_line == 0 {
                break;
            }
            expected_line = c.start_line - 1;
        } else {
            break;
        }
    }

    if lines.is_empty() {
        None
    } else {
        lines.reverse();
        Some(lines.join("\n"))
    }
}

fn clean_comment_text(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("///") {
        return rest.trim().to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("//") {
        return rest.trim().to_string();
    }
    if let Some(inner) = trimmed
        .strip_prefix("(*")
        .and_then(|s| s.strip_suffix("*)"))
    {
        return inner.trim().to_string();
    }
    trimmed.to_string()
}

pub fn find_dotted_chain_at(
    virtual_text: &str,
    line: usize,
    character: usize,
) -> Option<DottedChainMatch> {
    let tokens = tokenize(virtual_text);
    let mut target_idx: Option<usize> = None;

    for (i, t) in tokens.iter().enumerate() {
        if t.start_line == line
            && character >= t.start_col
            && character <= t.end_col
            && matches!(t.kind, StTokenKind::Identifier | StTokenKind::Keyword)
        {
            target_idx = Some(i);
            break;
        }
    }

    let target_idx = target_idx?;

    // Walk backwards across `.`, `^.`, `[...]`
    let mut start_idx = target_idx;
    while start_idx > 0 {
        let prev = start_idx - 1;
        if tokens[prev].kind == StTokenKind::Dot && prev > 0 {
            let mut before_dot = prev - 1;
            if tokens[before_dot].kind == StTokenKind::Caret {
                if before_dot == 0 {
                    break;
                }
                before_dot -= 1;
            }
            if tokens[before_dot].kind == StTokenKind::RBracket {
                let mut depth = 1usize;
                if before_dot == 0 {
                    break;
                }
                before_dot -= 1;
                while depth > 0 {
                    if tokens[before_dot].kind == StTokenKind::RBracket {
                        depth += 1;
                    } else if tokens[before_dot].kind == StTokenKind::LBracket {
                        depth -= 1;
                        if depth == 0 {
                            if before_dot == 0 {
                                before_dot = usize::MAX;
                                break;
                            }
                            before_dot -= 1;
                            break;
                        }
                    }
                    if before_dot == 0 {
                        before_dot = usize::MAX;
                        break;
                    }
                    before_dot -= 1;
                }
                if before_dot == usize::MAX {
                    break;
                }
            }

            if matches!(
                tokens[before_dot].kind,
                StTokenKind::Identifier | StTokenKind::Keyword
            ) {
                start_idx = before_dot;
                continue;
            }
        }
        break;
    }

    // Walk forwards from start_idx collecting segments
    let mut segments = Vec::new();
    let mut selected_segment_index = 0usize;
    let mut cur = start_idx;

    while cur < tokens.len() {
        let t = &tokens[cur];
        if !matches!(t.kind, StTokenKind::Identifier | StTokenKind::Keyword) {
            break;
        }
        if cur == target_idx {
            selected_segment_index = segments.len();
        }
        segments.push(t.text.clone());

        let mut next = cur + 1;
        if next < tokens.len() && tokens[next].kind == StTokenKind::Caret {
            next += 1;
        }
        if next < tokens.len() && tokens[next].kind == StTokenKind::LBracket {
            let mut depth = 1usize;
            next += 1;
            while next < tokens.len() && depth > 0 {
                if tokens[next].kind == StTokenKind::LBracket {
                    depth += 1;
                } else if tokens[next].kind == StTokenKind::RBracket {
                    depth -= 1;
                }
                next += 1;
            }
        }

        if next + 1 < tokens.len()
            && tokens[next].kind == StTokenKind::Dot
            && matches!(
                tokens[next + 1].kind,
                StTokenKind::Identifier | StTokenKind::Keyword
            )
        {
            cur = next + 1;
            continue;
        }
        break;
    }

    if segments.is_empty() {
        None
    } else {
        Some(DottedChainMatch {
            segments,
            selected_segment_index,
        })
    }
}

fn extract_declaration_chains_slice(
    tokens: &[StToken],
    results: &mut Vec<ImplementationChainOccurrence>,
) {
    let mut i = 0usize;
    while i < tokens.len() {
        let t = &tokens[i];
        if matches!(t.kind, StTokenKind::Comment | StTokenKind::Pragma) {
            i += 1;
            continue;
        }
        if t.kind == StTokenKind::Identifier
            || (t.kind == StTokenKind::Keyword
                && (t.text.eq_ignore_ascii_case("THIS") || t.text.eq_ignore_ascii_case("SUPER")))
        {
            let mut occ = ImplementationChainOccurrence {
                segments: vec![t.text.clone()],
                segment_tokens: vec![t.clone()],
                line: t.start_line,
                is_write_target: false,
                is_call: false,
            };

            let mut cur = i;
            let mut advanced_to = i + 1;
            while cur + 1 < tokens.len() {
                let mut next = cur + 1;
                if tokens[next].kind == StTokenKind::Caret {
                    next += 1;
                }
                if next < tokens.len() && tokens[next].kind == StTokenKind::LBracket {
                    let inner_start = next + 1;
                    let mut depth = 1usize;
                    next += 1;
                    while next < tokens.len() && depth > 0 {
                        if tokens[next].kind == StTokenKind::LBracket {
                            depth += 1;
                        } else if tokens[next].kind == StTokenKind::RBracket {
                            depth -= 1;
                        }
                        next += 1;
                    }
                    let inner_end = if depth == 0 { next.saturating_sub(1) } else { next };
                    if inner_start < inner_end {
                        extract_declaration_chains_slice(&tokens[inner_start..inner_end], results);
                    }
                }

                if next + 1 < tokens.len()
                    && tokens[next].kind == StTokenKind::Dot
                    && matches!(
                        tokens[next + 1].kind,
                        StTokenKind::Identifier | StTokenKind::Keyword
                    )
                {
                    occ.segments.push(tokens[next + 1].text.clone());
                    occ.segment_tokens.push(tokens[next + 1].clone());
                    cur = next + 1;
                    advanced_to = cur + 1;
                    continue;
                }

                advanced_to = next;
                break;
            }

            if !occ.segments.is_empty() {
                results.push(occ);
            }
            i = if advanced_to <= i { i + 1 } else { advanced_to };
            continue;
        }
        i += 1;
    }
}

fn extract_implementation_chains_from_tokens(
    sym: &PlcSymbolIr,
    tokens: &[StToken],
) -> Vec<ImplementationChainOccurrence> {
    let mut results = Vec::new();
    if sym.implementation_text.trim().is_empty() {
        return results;
    }

    let mut i = 0usize;
    let mut paren_depth = 0usize;
    let mut pending_output_write = false;
    while i < tokens.len() {
        let t = &tokens[i];
        if t.start_line < sym.implementation_start_line
            || matches!(t.kind, StTokenKind::Comment | StTokenKind::Pragma)
        {
            i += 1;
            continue;
        }

        match t.kind {
            StTokenKind::LParen => {
                paren_depth += 1;
                i += 1;
                continue;
            }
            StTokenKind::RParen => {
                paren_depth = paren_depth.saturating_sub(1);
                pending_output_write = false;
                i += 1;
                continue;
            }
            StTokenKind::Comma | StTokenKind::Semicolon => {
                pending_output_write = false;
                i += 1;
                continue;
            }
            StTokenKind::OutputAssign => {
                pending_output_write = true;
                i += 1;
                continue;
            }
            _ => {}
        }

        if t.kind == StTokenKind::Identifier
            || (t.kind == StTokenKind::Keyword
                && (t.text.eq_ignore_ascii_case("THIS") || t.text.eq_ignore_ascii_case("SUPER")))
        {
            let mut occ = ImplementationChainOccurrence {
                segments: vec![t.text.clone()],
                segment_tokens: vec![t.clone()],
                line: t.start_line,
                is_write_target: pending_output_write,
                is_call: false,
            };
            pending_output_write = false;

            let mut cur = i;
            let mut advanced_to = i + 1;
            let mut is_named_call_param = false;
            while cur + 1 < tokens.len() {
                let mut next = cur + 1;
                if tokens[next].kind == StTokenKind::Caret {
                    next += 1;
                }
                if next < tokens.len() && tokens[next].kind == StTokenKind::LBracket {
                    let mut depth = 1usize;
                    next += 1;
                    while next < tokens.len() && depth > 0 {
                        if tokens[next].kind == StTokenKind::LBracket {
                            depth += 1;
                        } else if tokens[next].kind == StTokenKind::RBracket {
                            depth -= 1;
                        }
                        next += 1;
                    }
                }

                if next + 1 < tokens.len()
                    && tokens[next].kind == StTokenKind::Dot
                    && matches!(
                        tokens[next + 1].kind,
                        StTokenKind::Identifier | StTokenKind::Keyword
                    )
                {
                    occ.segments.push(tokens[next + 1].text.clone());
                    occ.segment_tokens.push(tokens[next + 1].clone());
                    cur = next + 1;
                    advanced_to = cur + 1;
                    continue;
                }

                if next < tokens.len() {
                    if tokens[next].kind == StTokenKind::Assign {
                        if paren_depth > 0 && occ.segments.len() == 1 {
                            // Named input parameter in a call: `fb(bIn := expr)` is NOT a write to `bIn`.
                            is_named_call_param = true;
                        } else {
                            occ.is_write_target = true;
                        }
                    } else if tokens[next].kind == StTokenKind::OutputAssign
                        && paren_depth > 0
                        && occ.segments.len() == 1
                    {
                        // Formal output parameter in a call: `fb(bOut => target)`.
                        is_named_call_param = true;
                    } else if tokens[next].kind == StTokenKind::LParen {
                        occ.is_call = true;
                    }
                }

                advanced_to = next;
                break;
            }

            i = if advanced_to <= i { i + 1 } else { advanced_to };
            if !is_named_call_param && !occ.segments.is_empty() {
                results.push(occ);
            }
            continue;
        }

        i += 1;
    }

    results
}
