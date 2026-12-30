import {
  isSupportedTwinCatProject,
  isSupportedTwinCatSource,
  normalizePathKey,
} from "./constants";

export interface DirtyStatePayload {
  dirtyFiles: string[];
  dirtyObjectIds: string[];
}

export interface ToPhysicalLineResult {
  filePath?: string;
  physicalLine?: number;
  physicalColumn?: number;
}

export interface ResolvedSourceTarget {
  filePath: string;
  line0: number;
  col0: number;
}

export interface ActiveEditorTarget {
  filePath: string;
  lineHint?: number;
}

interface SummaryObjectLike {
  uri?: unknown;
  filePath?: unknown;
}

interface SummaryLike {
  objects?: unknown;
}

interface OutlineLike {
  uri?: unknown;
  physicalFilePath?: unknown;
}

interface ObjectsUpdatedLike {
  removedUris?: unknown;
  outlines?: unknown;
}

export class FileObjectIndex {
  private readonly fileToUris = new Map<string, Set<string>>();

  clear(): void {
    this.fileToUris.clear();
  }

  updateFromSummary(summary: unknown): void {
    this.fileToUris.clear();
    const s = summary as SummaryLike | null | undefined;
    if (!s || !Array.isArray(s.objects)) {
      return;
    }

    for (const raw of s.objects) {
      const obj = raw as SummaryObjectLike | null | undefined;
      if (!obj || typeof obj.uri !== "string" || typeof obj.filePath !== "string") {
        continue;
      }
      if (!obj.uri.trim() || !obj.filePath.trim()) {
        continue;
      }
      this.addMapping(obj.filePath, obj.uri);
    }
  }

  updateFromObjectsUpdated(payload: unknown): void {
    const p = payload as ObjectsUpdatedLike | null | undefined;
    if (!p) {
      return;
    }

    if (Array.isArray(p.removedUris) && p.removedUris.length > 0) {
      const removed = new Set<string>();
      for (const uri of p.removedUris) {
        if (typeof uri === "string" && uri.trim()) {
          removed.add(uri.toLowerCase());
        }
      }

      if (removed.size > 0) {
        for (const [key, uris] of this.fileToUris) {
          for (const existing of Array.from(uris)) {
            if (removed.has(existing.toLowerCase())) {
              uris.delete(existing);
            }
          }
          if (uris.size === 0) {
            this.fileToUris.delete(key);
          }
        }
      }
    }

    if (Array.isArray(p.outlines)) {
      for (const raw of p.outlines) {
        const outline = raw as OutlineLike | null | undefined;
        if (
          !outline ||
          typeof outline.uri !== "string" ||
          typeof outline.physicalFilePath !== "string"
        ) {
          continue;
        }
        if (!outline.uri.trim() || !outline.physicalFilePath.trim()) {
          continue;
        }
        this.addMapping(outline.physicalFilePath, outline.uri);
      }
    }
  }

  getObjectIdsForFile(filePath: string): string[] {
    const key = normalizePathKey(filePath);
    if (!key) {
      return [];
    }
    const set = this.fileToUris.get(key);
    return set ? Array.from(set).sort() : [];
  }

  computeDirtyState(dirtyFilePaths: Iterable<string>): {
    payload: DirtyStatePayload;
    fingerprint: string;
  } {
    const fileMap = new Map<string, string>();
    const objectIdSet = new Set<string>();

    for (const rawPath of dirtyFilePaths) {
      if (!rawPath || !isSupportedTwinCatSource(rawPath)) {
        continue;
      }
      const key = normalizePathKey(rawPath);
      if (!key) {
        continue;
      }
      if (!fileMap.has(key)) {
        fileMap.set(key, rawPath);
      }
      const mappedUris = this.fileToUris.get(key);
      if (mappedUris) {
        for (const uri of mappedUris) {
          objectIdSet.add(uri);
        }
      }
    }

    const sortedKeys = Array.from(fileMap.keys()).sort();
    const dirtyFiles = sortedKeys.map((k) => fileMap.get(k) as string);
    const dirtyObjectIds = Array.from(objectIdSet).sort();
    const fingerprint = `${sortedKeys.join("|")}::${dirtyObjectIds.join("|")}`;

    return {
      payload: {
        dirtyFiles,
        dirtyObjectIds,
      },
      fingerprint,
    };
  }

  private addMapping(filePath: string, uri: string): void {
    const key = normalizePathKey(filePath);
    if (!key) {
      return;
    }
    let set = this.fileToUris.get(key);
    if (!set) {
      set = new Set<string>();
      this.fileToUris.set(key, set);
    }
    set.add(uri);
  }
}

export function stripUriFragment(uri: string): string {
  const idx = uri.indexOf("#");
  return idx === -1 ? uri : uri.slice(0, idx);
}

function safePercentDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function fileUriToFsPath(
  uriOrPath: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  const trimmed = uriOrPath.trim();
  if (!trimmed) {
    return null;
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("file:")) {
    const withoutFrag = stripUriFragment(trimmed);
    const withoutQuery = (() => {
      const qIdx = withoutFrag.indexOf("?");
      return qIdx === -1 ? withoutFrag : withoutFrag.slice(0, qIdx);
    })();
    const lowerNoFrag = withoutQuery.toLowerCase();

    if (lowerNoFrag.startsWith("file:////")) {
      const decoded = safePercentDecode(withoutQuery.slice(9));
      return platform === "win32"
        ? `\\\\${decoded.replace(/\//g, "\\")}`
        : `//${decoded}`;
    }

    if (lowerNoFrag.startsWith("file:///")) {
      const decoded = safePercentDecode(withoutQuery.slice(8));
      if (platform === "win32") {
        return decoded.replace(/\//g, "\\");
      }
      return decoded.startsWith("/") ? decoded : `/${decoded}`;
    }

    if (lowerNoFrag.startsWith("file://")) {
      const rest = withoutQuery.slice(7);
      const isWinDrive =
        rest.length >= 2 &&
        /[a-zA-Z]/.test(rest[0]) &&
        rest[1] === ":";
      const decoded = safePercentDecode(rest);
      if (isWinDrive && platform === "win32") {
        return decoded.replace(/\//g, "\\");
      }
      return platform === "win32"
        ? `\\\\${decoded.replace(/\//g, "\\")}`
        : `//${decoded}`;
    }

    return null;
  }

  // Raw OS path: only strip `#Member` when prefix ends with a supported TwinCAT extension,
  // preserving `#` characters inside directory names such as `C:\Dev\C#_Plc\MAIN.TcPOU`.
  let searchEnd = trimmed.length;
  while (searchEnd > 0) {
    const hashIdx = trimmed.lastIndexOf("#", searchEnd - 1);
    if (hashIdx === -1) {
      break;
    }
    const candidate = trimmed.slice(0, hashIdx).trim();
    if (isSupportedTwinCatSource(candidate) || isSupportedTwinCatProject(candidate)) {
      return candidate;
    }
    searchEnd = hashIdx;
  }

  return trimmed;
}

export function resolveTargetPhysicalPosition(
  toPhysical: ToPhysicalLineResult | null,
  fallbackUri: string,
  fallbackLine0: number,
  platform: NodeJS.Platform = process.platform
): ResolvedSourceTarget | null {
  const filePath =
    toPhysical && typeof toPhysical.filePath === "string" && toPhysical.filePath.trim()
      ? toPhysical.filePath.trim()
      : fileUriToFsPath(fallbackUri, platform);

  if (!filePath) {
    return null;
  }

  const safeFallback = Number.isFinite(fallbackLine0) && fallbackLine0 > 0
    ? Math.floor(fallbackLine0)
    : 0;

  if (safeFallback > 0) {
    return { filePath, line0: safeFallback, col0: 0 };
  }

  const physLine =
    toPhysical && typeof toPhysical.physicalLine === "number" && Number.isFinite(toPhysical.physicalLine)
      ? Math.floor(toPhysical.physicalLine)
      : 0;
  const physCol =
    toPhysical && typeof toPhysical.physicalColumn === "number" && Number.isFinite(toPhysical.physicalColumn)
      ? Math.floor(toPhysical.physicalColumn)
      : 0;

  return {
    filePath,
    line0: physLine >= 1 ? physLine - 1 : 0,
    col0: physCol >= 1 ? physCol - 1 : 0,
  };
}

export function filterSyncablePaths(paths: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of paths) {
    if (!raw || !raw.trim()) {
      continue;
    }
    if (!isSupportedTwinCatSource(raw) && !isSupportedTwinCatProject(raw)) {
      continue;
    }
    const key = normalizePathKey(raw);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(raw);
  }

  return out;
}
