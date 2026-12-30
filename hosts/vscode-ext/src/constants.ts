import * as path from "node:path";

export const SUPPORTED_SOURCE_EXTENSIONS: readonly string[] = [
  ".tcpou",
  ".tcdut",
  ".tcgvl",
  ".tcio",
  ".tcmeth",
  ".tcact",
  ".tcprop",
  ".plc",
  ".st",
];

export const SUPPORTED_PROJECT_EXTENSIONS: readonly string[] = [
  ".sln",
  ".tsproj",
  ".plcproj",
  ".tpproj",
];

export const PLAIN_TEXT_SOURCE_EXTENSIONS: readonly string[] = [".plc", ".st"];

export const ALLOWED_SIDECAR_METHODS: ReadonlySet<string> = new Set([
  "workspace/getOverview",
  "symbol/getOutline",
  "symbol/resolveDefinition",
  "symbol/resolveParent",
  "symbol/inspectVariable",
  "graph/autoExpand",
  "graph/linkOpenWindows",
  "symbol/findReferences",
  "git/refresh",
  "symbol/toPhysicalLine",
]);

export const HOST_REQUEST_ID_PREFIX = "host_";
export const MAX_CANVAS_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_PENDING_WEBVIEW_MESSAGES = 64;
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;
export const WORKSPACE_LOAD_TIMEOUT_MS = 120_000;
export const WORKSPACE_UNLOAD_TIMEOUT_MS = 5_000;
export const RESTORE_FLUSH_TIMEOUT_MS = 2_000;
export const STDERR_TAIL_MAX_BYTES = 2048;

export function isSupportedTwinCatSource(filePath: string): boolean {
  if (!filePath || !filePath.trim()) {
    return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_SOURCE_EXTENSIONS.includes(ext);
}

export function isSupportedTwinCatProject(filePath: string): boolean {
  if (!filePath || !filePath.trim()) {
    return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_PROJECT_EXTENSIONS.includes(ext);
}

export function isPlainTextTwinCatSource(filePath: string): boolean {
  if (!filePath || !filePath.trim()) {
    return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  return PLAIN_TEXT_SOURCE_EXTENSIONS.includes(ext);
}

export function isAllowedWebviewMethod(method: string): boolean {
  return typeof method === "string" && ALLOWED_SIDECAR_METHODS.has(method);
}

export function isHostReservedId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(HOST_REQUEST_ID_PREFIX);
}

function stripWindowsVerbatimPrefix(rawPath: string): string {
  if (rawPath.length >= 8 && rawPath.slice(0, 8).toLowerCase() === "\\\\?\\unc\\") {
    return "\\\\" + rawPath.slice(8);
  }
  if (rawPath.startsWith("\\\\?\\")) {
    return rawPath.slice(4);
  }
  return rawPath;
}

export function normalizePathKey(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): string {
  const trimmed = filePath.trim();
  if (!trimmed) {
    return "";
  }

  let cleaned = stripWindowsVerbatimPrefix(trimmed);
  if (platform === "win32") {
    cleaned = cleaned.replace(/\//g, "\\");
    cleaned = path.win32.normalize(cleaned);
    // Avoid calling path.resolve on UNC/absolute Windows paths when testing cross-platform
    if (!path.win32.isAbsolute(cleaned) && process.platform === "win32") {
      cleaned = path.win32.resolve(cleaned);
    }
    const root = path.win32.parse(cleaned).root;
    while (cleaned.length > root.length && cleaned.endsWith("\\")) {
      cleaned = cleaned.slice(0, -1);
    }
    return cleaned.toLowerCase();
  }

  cleaned = path.posix.normalize(cleaned);
  if (!path.posix.isAbsolute(cleaned)) {
    cleaned = path.posix.resolve(cleaned);
  }
  while (cleaned.length > 1 && cleaned.endsWith("/")) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

export function resolveSidecarBinaryPath(
  extensionRoot: string,
  platform: NodeJS.Platform = process.platform
): string {
  const exeName = platform === "win32" ? "tc-visualizer-core.exe" : "tc-visualizer-core";
  return path.join(extensionRoot, "bin", exeName);
}
