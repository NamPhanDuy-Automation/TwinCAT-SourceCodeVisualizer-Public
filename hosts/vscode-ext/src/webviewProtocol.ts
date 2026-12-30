import * as path from "node:path";
import {
  isAllowedWebviewMethod,
  isHostReservedId,
  normalizePathKey,
} from "./constants";

export type WebviewMessageClassification =
  | { kind: "invalid" }
  | { kind: "host"; method: string; params: Record<string, unknown> }
  | { kind: "reject_reserved_id" }
  | { kind: "reject_method"; id: unknown; method: string }
  | { kind: "forward"; id: unknown; method: string; rawJson: string };

export function buildWebviewCsp(cspSource: string): string {
  return (
    `default-src 'none'; ` +
    `script-src ${cspSource}; ` +
    `style-src ${cspSource} 'unsafe-inline'; ` +
    `img-src ${cspSource} data: blob:; ` +
    `connect-src 'none'; ` +
    `font-src ${cspSource}; ` +
    `base-uri 'none'; ` +
    `form-action 'none';`
  );
}

export function buildWebviewHtml(
  rawIndexHtml: string,
  cspSource: string,
  resolveAssetUri: (relPath: string) => string
): string {
  const csp = buildWebviewCsp(cspSource);
  const cspMetaTag = `<meta http-equiv="Content-Security-Policy" content="${csp}" />`;

  let html = rawIndexHtml;
  const cspMetaRegex = /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/i;
  if (cspMetaRegex.test(html)) {
    html = html.replace(cspMetaRegex, cspMetaTag);
  } else if (/<head[^>]*>/i.test(html)) {
    html = html.replace(/<head[^>]*>/i, (match) => `${match}\n    ${cspMetaTag}`);
  } else {
    html = `${cspMetaTag}\n${html}`;
  }

  html = html.replace(/\b(src|href)=["']\.\/([^"']+)["']/gi, (_match, attr, relPath) => {
    const resolved = resolveAssetUri(relPath);
    return `${attr}="${resolved}"`;
  });

  return html;
}

export function classifyWebviewMessage(raw: unknown): WebviewMessageClassification {
  let msg: Record<string, unknown> | null = null;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        msg = parsed as Record<string, unknown>;
      }
    } catch {
      return { kind: "invalid" };
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    msg = raw as Record<string, unknown>;
  }

  if (!msg) {
    return { kind: "invalid" };
  }

  const method = typeof msg.method === "string" ? msg.method : "";
  if (!method) {
    return { kind: "invalid" };
  }

  if (method.startsWith("host/")) {
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};
    return { kind: "host", method, params };
  }

  const id = msg.id;
  if (isHostReservedId(id)) {
    return { kind: "reject_reserved_id" };
  }

  if (!isAllowedWebviewMethod(method)) {
    return { kind: "reject_method", id, method };
  }

  try {
    return {
      kind: "forward",
      id,
      method,
      rawJson: JSON.stringify(msg),
    };
  } catch {
    return { kind: "invalid" };
  }
}

export function getSnapshotStorageKey(workspacePath: string): string {
  const key = normalizePathKey(workspacePath) || "__empty__";
  return `tcVisualizer.snapshot.${key}`;
}

export function resolveThemeClass(isLight: boolean): "theme-light" | "theme-dark" {
  return isLight ? "theme-light" : "theme-dark";
}

const PROJECT_PRIORITY_EXTS = [".sln", ".tsproj", ".tpproj", ".plcproj"] as const;

export function pickPreferredProjectInFolder(
  folderPath: string,
  entries: readonly string[]
): string {
  const sorted = [...entries].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  for (const ext of PROJECT_PRIORITY_EXTS) {
    const match = sorted.find((name) => path.extname(name).toLowerCase() === ext);
    if (match) {
      return path.join(folderPath, match);
    }
  }
  return folderPath;
}
