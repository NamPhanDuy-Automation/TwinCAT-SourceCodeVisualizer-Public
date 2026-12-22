import { renderHighlightedLines } from "../syntax/iecst.ts";
import type { OutlineFileDto, OutlineSymbolDto } from "../types.ts";

export interface GvlAccessClickInfo {
  sourceUri: string;
  targetUri: string;
  qualifiedVar: string;
  usageLine?: number;
  definitionLine?: number;
  isWrite: boolean;
}

interface MergedGvlBadge {
  key: string;
  uri: string;
  qualifiedVar: string;
  hasRead: boolean;
  hasWrite: boolean;
  usageLines: number[];
  definitionLine?: number;
  hasDefinition: boolean;
}

export interface CardCallbacks {
  getZoom: () => number;
  onSelect: (uri: string) => void;
  onToggleSelect: (uri: string) => void;
  isInMultiSelection: (uri: string) => boolean;
  onGroupDragStart: (uri: string) => void;
  onGroupDragMove: (dxWorld: number, dyWorld: number) => void;
  onGroupDragEnd: () => void;
  onResizeStart?: (uri: string) => void;
  onResizeEnd?: (uri: string) => void;
  onCodeScroll?: (uri: string) => void;
  onSelectDownstream: (uri: string) => void;
  onHoverChange: (uri: string | null) => void;
  onClose: (uri: string) => void;
  onGeometryChange: (uri: string) => void;
  onNavigateIdent: (uri: string, line: number, col: number, identText?: string) => void;
  onOpenMember: (uri: string) => void;
  onOpenGvlAccess?: (info: GvlAccessClickInfo) => void;
  onOpenParent: (uri: string) => void;
  onShowInCode: (uri: string, line: number, qualifiedName?: string, kind?: string) => void;
  onHeaderContextMenu: (ev: MouseEvent, uri: string) => void;
  onIdentContextMenu: (
    ev: MouseEvent,
    uri: string,
    line: number,
    col: number,
    identText?: string
  ) => void;
}

function getParentMemberUriKey(uriLower: string): string | null {
  const hashIdx = uriLower.indexOf("#");
  if (hashIdx < 0) return null;
  const lastDot = uriLower.lastIndexOf(".");
  return lastDot > hashIdx ? uriLower.slice(0, lastDot) : null;
}

export function getKindMeta(kind: string): { short: string } {
  switch (kind) {
    case "Program":
      return { short: "PRG" };
    case "Function Block":
    case "Function":
      return { short: kind === "Function" ? "FC" : "FB" };
    case "Method":
    case "Property":
    case "Get":
    case "Set":
    case "Action":
    case "Transition":
      return { short: kind.toUpperCase() };
    case "Struct":
    case "Enum":
    case "Union":
    case "Type":
      return { short: kind.toUpperCase() };
    case "GVL":
      return { short: "GVL" };
    case "Interface":
      return { short: "ITF" };
    case "File":
      return { short: "PROJ" };
    default:
      return { short: "POU" };
  }
}

export class CodeCard {
  readonly el: HTMLElement;
  readonly uri: string;
  readonly kindType: "symbol" | "file";
  outline: OutlineSymbolDto | OutlineFileDto;
  x: number;
  y: number;
  width: number;
  height: number;
  varCollapsed = false;
  commentsHidden = true;
  showGvl = false;
  private isDirty = false;

  private readonly bodyEl: HTMLElement;
  private readonly lineEls = new Map<number, HTMLElement>();
  private readonly memberRowEls = new Map<string, HTMLElement>();
  private readonly flashTimers = new Map<HTMLElement, number>();
  private readonly gvlCycleIndex = new Map<string, number>();
  private secondaryRefLines = new Set<number>();
  private mergedGvlBadges: MergedGvlBadge[] = [];
  private readonly callbacks: CardCallbacks;
  private headerEl: HTMLElement | null = null;
  private kindPillEl: HTMLElement | null = null;
  private titleEl: HTMLElement | null = null;
  private actionsEl: HTMLElement | null = null;
  private badgesEl: HTMLElement | null = null;
  private gvlBadgesEl: HTMLElement | null = null;
  private dirtyEl: HTMLElement | null = null;
  private gvlBtn: HTMLButtonElement | null = null;
  private varCollapseBtn: HTMLButtonElement | null = null;
  private commentBtn: HTMLButtonElement | null = null;
  private cancelActiveDrag: (() => void) | null = null;
  private lastSelectedIdent: { line: number; col: number; text?: string } | null = null;

  constructor(
    outline: OutlineSymbolDto | OutlineFileDto,
    x: number,
    y: number,
    callbacks: CardCallbacks,
    opts?: {
      width?: number;
      height?: number;
      varCollapsed?: boolean;
      commentsHidden?: boolean;
      showGvl?: boolean;
    }
  ) {
    this.outline = outline;
    this.uri = outline.uri;
    this.kindType = outline.CLASS_TYPE === "File" ? "file" : "symbol";
    this.x = x;
    this.y = y;
    this.width = opts?.width ?? (this.kindType === "file" ? 360 : 470);
    this.height = opts?.height ?? (this.kindType === "file" ? 420 : 340);
    this.varCollapsed = opts?.varCollapsed ?? false;
    this.commentsHidden = opts?.commentsHidden ?? true;
    this.showGvl = opts?.showGvl ?? false;
    this.callbacks = callbacks;

    this.el = document.createElement("div");
    this.el.className = "tc-card";
    this.el.tabIndex = 0;
    this.el.dataset.uri = this.uri;

    this.bodyEl = document.createElement("div");
    this.bodyEl.className = "tc-card-body tc-scrollable";

    this.render();
    this.applyPositionAndSize();
    this.bindInteractions();
  }

  get title(): string {
    return this.outline.displayText;
  }

  get physicalFilePath(): string {
    return this.outline.CLASS_TYPE === "Symbol" ? this.outline.physicalFilePath : "";
  }

  getDirty(): boolean {
    return this.isDirty;
  }

  getScrollPosition(): { top: number; left: number } {
    return { top: this.bodyEl.scrollTop, left: this.bodyEl.scrollLeft };
  }

  setScrollPosition(top: number, left: number): void {
    if (this.bodyEl.scrollTop !== top) this.bodyEl.scrollTop = top;
    if (this.bodyEl.scrollLeft !== left) this.bodyEl.scrollLeft = left;
  }

  setDirty(dirty: boolean): void {
    if (this.isDirty === dirty) return;
    this.isDirty = dirty;
    this.el.classList.toggle("is-dirty", dirty);
    if (this.dirtyEl) {
      this.dirtyEl.hidden = !dirty;
    }
  }

  getLastSelectedIdent(): { line: number; col: number; text?: string } | null {
    return this.lastSelectedIdent;
  }

  clearLastSelectedIdent(): void {
    this.lastSelectedIdent = null;
  }

  updateOutline(next: OutlineSymbolDto | OutlineFileDto): void {
    this.updateOutlineInPlace(next);
    this.callbacks.onGeometryChange(this.uri);
  }

  dispose(): void {
    this.cancelActiveDrag?.();
    this.cancelActiveDrag = null;
    this.clearFlashTimers();
  }

  private clearFlashTimers(): void {
    for (const timerId of this.flashTimers.values()) {
      window.clearTimeout(timerId);
    }
    this.flashTimers.clear();
  }

  /**
   * Surgical in-place content update used on Ctrl+Shift+S save sync.
   * Preserves card coordinates, width/height, scrollTop/scrollLeft, VAR collapse, and comment state.
   */
  updateOutlineInPlace(next: OutlineSymbolDto | OutlineFileDto): void {
    const scrollTop = this.bodyEl.scrollTop;
    const scrollLeft = this.bodyEl.scrollLeft;

    this.outline = next;
    this.lastSelectedIdent = null;
    if (!this.headerEl) {
      this.render();
      this.applyPositionAndSize();
    } else {
      const kind = next.CLASS_TYPE === "File" ? "File" : next.kind;
      if (this.kindPillEl) {
        this.kindPillEl.textContent = getKindMeta(kind).short;
      }
      if (this.titleEl) {
        this.titleEl.textContent = next.displayText;
        this.titleEl.title = next.displayText;
      }
      this.mergedGvlBadges =
        next.CLASS_TYPE === "Symbol" ? collectMergedGvlBadges(next) : [];
      this.syncGvlButton();
      this.syncVarCollapseButton();
      const { gitState, rawGitStatus } = this.applyGitDataset();
      this.renderBadgesRow(this.headerEl, gitState, rawGitStatus);
      this.renderGvlBadgesRow();
      this.renderBody();
      this.syncHeaderButtons();
      this.syncCommentState();
    }

    this.bodyEl.scrollTop = scrollTop;
    this.bodyEl.scrollLeft = scrollLeft;
  }

  private syncGvlButton(): void {
    if (!this.actionsEl) return;
    const count = this.mergedGvlBadges.length;
    if (this.kindType === "symbol" && count > 0) {
      if (!this.gvlBtn) {
        const gvlBtn = this.makeActionBtn("GVL", "", () => this.toggleShowGvl());
        this.gvlBtn = gvlBtn;
        this.actionsEl.insertBefore(gvlBtn, this.actionsEl.firstChild);
      }
      this.updateGvlButtonState();
    } else if (this.gvlBtn) {
      this.gvlBtn.remove();
      this.gvlBtn = null;
      this.showGvl = false;
      this.el.classList.remove("is-gvl-open");
    }
  }

  private updateGvlButtonState(): void {
    if (!this.gvlBtn) return;
    const count = this.mergedGvlBadges.length;
    const isOpen = this.showGvl && count > 0;
    this.gvlBtn.classList.toggle("is-active", isOpen);
    this.gvlBtn.setAttribute("aria-pressed", String(isOpen));
    this.gvlBtn.title = isOpen
      ? `Hide GVL accesses (${count})`
      : `Show GVL accesses (${count})`;
  }

  toggleShowGvl(): void {
    if (this.mergedGvlBadges.length === 0) return;
    this.showGvl = !this.showGvl;
    if (this.gvlBadgesEl) {
      this.gvlBadgesEl.hidden = !this.showGvl;
    }
    this.el.classList.toggle("is-gvl-open", this.showGvl);
    this.updateGvlButtonState();
    this.callbacks.onGeometryChange(this.uri);
  }

  private syncVarCollapseButton(): void {
    if (!this.actionsEl) return;
    const hasVarRanges =
      this.outline.CLASS_TYPE === "Symbol" && (this.outline.varRanges?.length ?? 0) > 0;
    if (hasVarRanges && !this.varCollapseBtn) {
      const varBtn = this.makeActionBtn("VAR", "Collapse/Expand VAR sections", () =>
        this.toggleVarCollapse()
      );
      this.varCollapseBtn = varBtn;
      const anchor = this.gvlBtn ? this.gvlBtn.nextSibling : this.actionsEl.firstChild;
      this.actionsEl.insertBefore(varBtn, anchor);
    } else if (!hasVarRanges && this.varCollapseBtn) {
      this.varCollapseBtn.remove();
      this.varCollapseBtn = null;
      this.varCollapsed = false;
    }
  }

  setSelected(selected: boolean): void {
    this.el.classList.toggle("is-selected", selected);
  }

  setGlobalCommentsHidden(hidden: boolean): void {
    if (this.commentsHidden === hidden) return;
    const scrollTop = this.bodyEl.scrollTop;
    const scrollLeft = this.bodyEl.scrollLeft;
    this.commentsHidden = hidden;
    this.renderBody();
    this.syncCommentState();
    this.bodyEl.scrollTop = scrollTop;
    this.bodyEl.scrollLeft = scrollLeft;
    this.callbacks.onGeometryChange(this.uri);
  }

  toggleVarCollapse(): void {
    this.varCollapsed = !this.varCollapsed;
    this.renderBody();
    this.syncHeaderButtons();
    this.callbacks.onGeometryChange(this.uri);
  }

  setPosition(x: number, y: number): void {
    this.x = x;
    this.y = y;
    this.applyPositionAndSize();
  }

  applyPositionAndSize(): void {
    this.el.style.left = `${this.x}px`;
    this.el.style.top = `${this.y}px`;
    this.el.style.width = `${this.width}px`;
    this.el.style.maxHeight = `${this.height}px`;
    this.el.style.setProperty("--tc-card-max-h", `${this.height}px`);
  }

  getActualHeight(): number {
    return this.el.offsetHeight || this.height;
  }

  getBodyWorldBounds(): { top: number; bottom: number } {
    if (this.el.closest(".tc-viewport")?.getAttribute("data-lod") === "compact") {
      const h = this.getActualHeight();
      const pad = Math.min(12, Math.floor(h / 4));
      return { top: this.y + pad, bottom: this.y + Math.max(pad + 16, h - pad) };
    }
    const worldEl = this.el.parentElement?.parentElement;
    if (!worldEl || this.bodyEl.offsetParent === null) {
      const h = this.getActualHeight();
      return { top: this.y + 32, bottom: this.y + Math.max(48, h - 8) };
    }
    const worldRect = worldEl.getBoundingClientRect();
    const bodyRect = this.bodyEl.getBoundingClientRect();
    const zoom = Math.max(0.05, this.callbacks.getZoom());
    const top = (bodyRect.top - worldRect.top) / zoom;
    const bottom = (bodyRect.bottom - worldRect.top) / zoom;
    if (bottom - top < 16) {
      const h = this.getActualHeight();
      return { top: this.y + 32, bottom: this.y + Math.max(48, h - 8) };
    }
    return { top, bottom };
  }

  getLineAnchorY(virtualLine: number): number | null {
    if (this.el.closest(".tc-viewport")?.getAttribute("data-lod") === "compact") {
      return this.y + this.getActualHeight() / 2;
    }
    const row = this.lineEls.get(virtualLine);
    if (!row || row.offsetParent === null) {
      return this.y + 34;
    }
    const worldEl = this.el.parentElement?.parentElement;
    if (!worldEl) return this.y + 34;
    const worldRect = worldEl.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const zoom = Math.max(0.05, this.callbacks.getZoom());
    return (rowRect.top + rowRect.height / 2 - worldRect.top) / zoom;
  }

  getMemberAnchorY(targetUri: string): number | null {
    if (this.el.closest(".tc-viewport")?.getAttribute("data-lod") === "compact") {
      return this.y + this.getActualHeight() / 2;
    }
    const key = targetUri.toLowerCase();
    let row = this.memberRowEls.get(key);
    if (!row) {
      const parentKey = getParentMemberUriKey(key);
      if (parentKey) {
        row = this.memberRowEls.get(parentKey);
      }
    }
    if (!row || row.offsetParent === null) {
      return null;
    }
    const worldEl = this.el.parentElement?.parentElement;
    if (!worldEl) return null;
    const worldRect = worldEl.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const zoom = Math.max(0.05, this.callbacks.getZoom());
    return (rowRect.top + rowRect.height / 2 - worldRect.top) / zoom;
  }

  setSecondaryRefDots(lines0Based: Iterable<number>): void {
    const next = new Set<number>();
    for (const ln of lines0Based) {
      if (Number.isInteger(ln) && ln >= 0) next.add(ln);
    }
    const unchanged =
      next.size === this.secondaryRefLines.size &&
      Array.from(next).every((ln) => this.secondaryRefLines.has(ln));
    if (unchanged) return;
    this.secondaryRefLines = next;
    this.applySecondaryRefDots();
  }

  private applySecondaryRefDots(): void {
    for (const [lineNo, row] of this.lineEls) {
      if (!row.classList.contains("tc-code-line")) continue;
      const wantDot = this.secondaryRefLines.has(lineNo);
      const gutter = row.querySelector(".tc-line-ref-gutter") as HTMLElement | null;
      if (!gutter) continue;
      const existingDot = gutter.querySelector(".tc-line-ref-dot");
      if (wantDot && !existingDot) {
        const dot = document.createElement("span");
        dot.className = "tc-line-ref-dot";
        dot.setAttribute("aria-hidden", "true");
        gutter.appendChild(dot);
      } else if (!wantDot && existingDot) {
        existingDot.remove();
      }
    }
  }

  highlightLine(line1Based: number, opts?: { smooth?: boolean }): void {
    const targetVLine = Math.max(0, line1Based - 1);
    let row = this.lineEls.get(targetVLine);
    if (row && row.classList.contains("tc-var-collapsed-pill") && this.varCollapsed) {
      this.toggleVarCollapse();
      row = this.lineEls.get(targetVLine);
    }
    if (!row) return;
    if (this.bodyEl.scrollHeight > this.bodyEl.clientHeight + 1) {
      const bodyRect = this.bodyEl.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const zoom = Math.max(0.05, this.callbacks.getZoom());
      const relTop = (rowRect.top - bodyRect.top) / zoom;
      const relBottom = (rowRect.bottom - bodyRect.top) / zoom;
      const needsScroll = relTop < 12 || relBottom > this.bodyEl.clientHeight - 12;
      if (needsScroll) {
        const relCenter = (relTop + relBottom) / 2;
        const maxScroll = Math.max(0, this.bodyEl.scrollHeight - this.bodyEl.clientHeight);
        const targetTop = Math.max(
          0,
          Math.min(maxScroll, this.bodyEl.scrollTop + relCenter - this.bodyEl.clientHeight / 2)
        );
        this.bodyEl.scrollTo({
          top: targetTop,
          behavior: opts?.smooth ? "smooth" : "auto"
        });
      }
    }
    const prevTimer = this.flashTimers.get(row);
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
      this.flashTimers.delete(row);
    }
    row.classList.remove("is-flash");
    void row.offsetWidth;
    row.classList.add("is-flash");
    const targetRow = row;
    const timerId = window.setTimeout(() => {
      this.flashTimers.delete(targetRow);
      targetRow.classList.remove("is-flash");
    }, 1250);
    this.flashTimers.set(targetRow, timerId);
  }

  private applyGitDataset(): { gitState: "modified" | "added" | null; rawGitStatus: string } {
    let gitState: "modified" | "added" | null = null;
    let rawGitStatus = "";
    if (this.outline.CLASS_TYPE === "Symbol" && this.outline.gitStatus) {
      rawGitStatus = this.outline.gitStatus;
      const gs = rawGitStatus.toLowerCase();
      if (gs === "modified" || gs === "renamed") {
        gitState = "modified";
      } else if (gs === "added" || gs === "untracked") {
        gitState = "added";
      }
    }
    return { gitState, rawGitStatus };
  }

  private renderBadgesRow(
    header: HTMLElement,
    gitState: "modified" | "added" | null,
    rawGitStatus: string
  ): void {
    if (this.badgesEl) {
      this.badgesEl.remove();
      this.badgesEl = null;
    }

    const nonGitNonGvlAttrs =
      this.outline.CLASS_TYPE === "Symbol"
        ? this.outline.attributes.filter(
            (a) =>
              !a.kind.startsWith("GIT: ") &&
              !a.kind.startsWith("GVL Read: ") &&
              !a.kind.startsWith("GVL Write: ")
          )
        : [];
    if (
      this.outline.CLASS_TYPE !== "Symbol" ||
      (gitState === null && nonGitNonGvlAttrs.length === 0)
    ) {
      return;
    }

    const badges = document.createElement("div");
    badges.className = "tc-card-badges";

    if (gitState !== null) {
      const gitBadge = document.createElement("span");
      gitBadge.className = "tc-badge";
      gitBadge.dataset.badgeKind = gitState === "modified" ? "git-modified" : "git-added";
      gitBadge.textContent = gitState === "modified" ? "[M]" : "[A]";
      gitBadge.title = `Git: ${rawGitStatus}`;
      badges.appendChild(gitBadge);
    }

    for (const attr of nonGitNonGvlAttrs) {
      const b = document.createElement("span");
      b.className = "tc-badge";
      b.title = attr.kind;
      b.textContent = attr.kind;

      if (attr.definitionRange) {
        b.classList.add("is-clickable");
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          this.callbacks.onOpenMember(attr.uri);
        });
      }
      badges.appendChild(b);
    }

    this.badgesEl = badges;
    header.appendChild(badges);
  }

  private renderGvlBadgesRow(): void {
    if (this.gvlBadgesEl) {
      this.gvlBadgesEl.remove();
      this.gvlBadgesEl = null;
    }

    const hasGvl = this.kindType === "symbol" && this.mergedGvlBadges.length > 0;
    const isOpen = this.showGvl && hasGvl;
    this.el.classList.toggle("is-gvl-open", isOpen);
    if (!hasGvl) {
      return;
    }

    const container = document.createElement("div");
    container.className = "tc-gvl-badges tc-scrollable";
    container.hidden = !this.showGvl;
    container.addEventListener("mousedown", (e) => e.stopPropagation());

    for (const badge of this.mergedGvlBadges) {
      const accessTag =
        badge.hasRead && badge.hasWrite ? "R/W" : badge.hasWrite ? "W" : "R";
      const accessWord =
        badge.hasRead && badge.hasWrite
          ? "Read/Write"
          : badge.hasWrite
            ? "Write"
            : "Read";
      const b = document.createElement("span");
      b.className = badge.hasDefinition ? "tc-badge is-clickable" : "tc-badge";
      b.dataset.badgeKind = "gvl";
      b.textContent = `GVL ${accessTag}: ${badge.qualifiedVar}`;
      if (badge.usageLines.length > 0) {
        const linesText = badge.usageLines.map((ln) => `L${ln + 1}`).join(", ");
        b.title = `GVL ${accessWord}: ${badge.qualifiedVar} (${linesText})`;
      } else {
        b.title = `GVL ${accessWord}: ${badge.qualifiedVar}`;
      }

      if (badge.hasDefinition) {
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          let usageLine: number | undefined;
          if (badge.usageLines.length > 0) {
            const idx = (this.gvlCycleIndex.get(badge.key) ?? 0) % badge.usageLines.length;
            usageLine = badge.usageLines[idx];
            this.gvlCycleIndex.set(badge.key, (idx + 1) % badge.usageLines.length);
          }
          if (this.callbacks.onOpenGvlAccess) {
            this.callbacks.onOpenGvlAccess({
              sourceUri: this.uri,
              targetUri: badge.uri,
              qualifiedVar: badge.qualifiedVar,
              usageLine,
              definitionLine: badge.definitionLine,
              isWrite: badge.hasWrite
            });
          } else {
            this.callbacks.onOpenMember(badge.uri);
          }
        });
      }
      container.appendChild(b);
    }

    this.gvlBadgesEl = container;
    if (this.bodyEl.parentElement === this.el) {
      this.el.insertBefore(container, this.bodyEl);
    } else {
      this.el.appendChild(container);
    }
  }

  private render(): void {
    this.el.innerHTML = "";
    this.badgesEl = null;
    this.gvlBadgesEl = null;
    this.gvlBtn = null;
    this.mergedGvlBadges =
      this.outline.CLASS_TYPE === "Symbol" ? collectMergedGvlBadges(this.outline) : [];
    if (this.mergedGvlBadges.length === 0) {
      this.showGvl = false;
    }

    const kind = this.outline.CLASS_TYPE === "File" ? "File" : this.outline.kind;
    const meta = getKindMeta(kind);

    const { gitState, rawGitStatus } = this.applyGitDataset();

    // Header
    const header = document.createElement("div");
    header.className = "tc-card-header";
    this.headerEl = header;

    const titleRow = document.createElement("div");
    titleRow.className = "tc-header-top";

    const titleLeft = document.createElement("div");
    titleLeft.className = "tc-header-title-group";

    const kindPill = document.createElement("span");
    kindPill.className = "tc-kind-pill";
    kindPill.textContent = meta.short;
    this.kindPillEl = kindPill;
    titleLeft.appendChild(kindPill);

    const titleEl = document.createElement("span");
    titleEl.className = "tc-card-title";
    titleEl.textContent = this.outline.displayText;
    titleEl.title = this.outline.displayText;
    this.titleEl = titleEl;
    titleLeft.appendChild(titleEl);

    const dirtyEl = document.createElement("span");
    dirtyEl.className = "tc-dirty-indicator";
    dirtyEl.textContent = "*";
    dirtyEl.title = "Unsaved changes in editor (press Ctrl+Shift+S to sync)";
    dirtyEl.hidden = !this.isDirty;
    this.dirtyEl = dirtyEl;
    titleLeft.appendChild(dirtyEl);

    titleRow.appendChild(titleLeft);

    const actions = document.createElement("div");
    actions.className = "tc-header-actions";
    this.actionsEl = actions;
    this.varCollapseBtn = null;

    if (this.kindType === "symbol") {
      const sym = this.outline as OutlineSymbolDto;
      if (this.mergedGvlBadges.length > 0) {
        const gvlBtn = this.makeActionBtn("GVL", "", () => this.toggleShowGvl());
        this.gvlBtn = gvlBtn;
        actions.appendChild(gvlBtn);
        this.updateGvlButtonState();
      }
      if (sym.varRanges.length > 0) {
        const varBtn = this.makeActionBtn("VAR", "Collapse/Expand VAR sections", () =>
          this.toggleVarCollapse()
        );
        this.varCollapseBtn = varBtn;
        actions.appendChild(varBtn);
      }

      const cmtBtn = this.makeActionBtn("//", "Toggle comments in this card", () => {
        const scrollTop = this.bodyEl.scrollTop;
        const scrollLeft = this.bodyEl.scrollLeft;
        this.commentsHidden = !this.commentsHidden;
        this.renderBody();
        this.syncCommentState();
        this.bodyEl.scrollTop = scrollTop;
        this.bodyEl.scrollLeft = scrollLeft;
        this.callbacks.onGeometryChange(this.uri);
      });
      this.commentBtn = cmtBtn;
      actions.appendChild(cmtBtn);

      actions.appendChild(
        this.makeActionBtn("^", "Open Parent / Overview", () =>
          this.callbacks.onOpenParent(this.uri)
        )
      );
      actions.appendChild(
        this.makeActionBtn("<>", "Show in IDE Editor", () => {
          const current = this.outline as OutlineSymbolDto;
          this.callbacks.onShowInCode(
            this.uri,
            current.declarationPhysicalStartLine,
            current.displayText,
            current.kind
          );
        })
      );
    }

    actions.appendChild(
      this.makeActionBtn("×", "Close card", () => this.callbacks.onClose(this.uri))
    );

    titleRow.appendChild(actions);
    header.appendChild(titleRow);

    // Badges row (Git, EXTENDS, IMPLEMENTS, pragmas)
    this.renderBadgesRow(header, gitState, rawGitStatus);

    this.el.appendChild(header);
    this.el.appendChild(this.bodyEl);
    this.renderGvlBadgesRow();

    const resizeHandle = document.createElement("div");
    resizeHandle.className = "tc-resize-handle";
    resizeHandle.title = "Drag to resize";
    const resizeSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    resizeSvg.setAttribute("width", "10");
    resizeSvg.setAttribute("height", "10");
    resizeSvg.setAttribute("viewBox", "0 0 10 10");
    resizeSvg.setAttribute("aria-hidden", "true");
    const resizePath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    resizePath.setAttribute("d", "M 8.5 2.5 L 2.5 8.5 M 8.5 6.5 L 6.5 8.5");
    resizePath.setAttribute("stroke", "currentColor");
    resizePath.setAttribute("stroke-width", "1");
    resizePath.setAttribute("stroke-linecap", "square");
    resizePath.setAttribute("fill", "none");
    resizeSvg.appendChild(resizePath);
    resizeHandle.appendChild(resizeSvg);
    this.el.appendChild(resizeHandle);

    this.renderBody();
    this.syncHeaderButtons();
    this.syncCommentState();
    this.bindHeaderDragAndResize(header, resizeHandle);
  }

  private renderBody(): void {
    this.clearFlashTimers();
    this.bodyEl.innerHTML = "";
    this.lineEls.clear();
    this.memberRowEls.clear();

    if (this.outline.CLASS_TYPE === "File") {
      const list = document.createElement("div");
      list.className = "tc-overview-list";
      for (const part of this.outline.parts) {
        list.appendChild(this.buildMemberRow(part));
      }
      this.bodyEl.appendChild(list);
      return;
    }

    const sym = this.outline;
    const varRanges = sym.varRanges ?? [];
    const inner = document.createElement("div");
    inner.className = "tc-card-body-inner";

    for (const part of sym.parts) {
      if (part.CLASS_TYPE === "Symbol") {
        inner.appendChild(this.buildMemberRow(part));
        continue;
      }

      const startLine = part.displayTextRange?.[0]?.line ?? 0;
      const lines = renderHighlightedLines(part.displayText, startLine, {
        skipComments: this.commentsHidden
      });
      if (lines.length === 0) {
        continue;
      }
      const codeBlock = document.createElement("div");
      codeBlock.className = "tc-code-body";
      const rawLines = part.displayText.replace(/\r\n?/g, "\n").split("\n");
      const partEndLine = startLine + Math.max(0, rawLines.length - 1);
      const partVarRanges = varRanges
        .filter((r) => r.endLine >= startLine && r.startLine <= partEndLine)
        .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);

      let mergedVarBlock: {
        startLine: number;
        endLine: number;
        label: string;
        tooltip: string;
      } | null = null;
      if (this.varCollapsed && partVarRanges.length > 0) {
        const mergedStart = Math.max(startLine, partVarRanges[0].startLine);
        const mergedEnd = Math.min(
          partEndLine,
          Math.max(...partVarRanges.map((r) => r.endLine))
        );
        const uniqueLineNums = new Set<number>();
        const uniqueKinds: string[] = [];
        const breakdownLines: string[] = [];
        for (const r of partVarRanges) {
          const rStart = Math.max(startLine, r.startLine);
          const rEnd = Math.min(partEndLine, r.endLine);
          for (let ln = rStart; ln <= rEnd; ln++) {
            uniqueLineNums.add(ln);
          }
          const sectionLabel = detectVarSectionLabel(rawLines, startLine, rStart, rEnd);
          if (!uniqueKinds.includes(sectionLabel)) {
            uniqueKinds.push(sectionLabel);
          }
          const rCount = Math.max(0, rEnd - rStart + 1);
          breakdownLines.push(`${sectionLabel}: ${rCount} ${rCount === 1 ? "line" : "lines"}`);
        }
        const totalLines = uniqueLineNums.size;
        const lineWord = totalLines === 1 ? "line" : "lines";
        const kindSummary = uniqueKinds.join(", ");
        const label =
          partVarRanges.length === 1
            ? `▸ ${kindSummary} collapsed (${totalLines} ${lineWord}) — click to expand`
            : `▸ ${kindSummary} collapsed (${totalLines} ${lineWord}, ${partVarRanges.length} blocks) — click to expand`;
        mergedVarBlock = {
          startLine: mergedStart,
          endLine: mergedEnd,
          label,
          tooltip: `${breakdownLines.join("\n")}\nClick to expand`
        };
      }

      let collapsedRow: HTMLElement | null = null;
      for (const hl of lines) {
        if (
          mergedVarBlock &&
          hl.virtualLine >= mergedVarBlock.startLine &&
          hl.virtualLine <= mergedVarBlock.endLine
        ) {
          if (!collapsedRow) {
            collapsedRow = document.createElement("div");
            collapsedRow.className = "tc-var-collapsed-pill";
            collapsedRow.textContent = mergedVarBlock.label;
            collapsedRow.title = mergedVarBlock.tooltip;
            collapsedRow.addEventListener("click", (e) => {
              if (e.ctrlKey || e.metaKey || e.shiftKey) return;
              e.stopPropagation();
              this.toggleVarCollapse();
            });
            codeBlock.appendChild(collapsedRow);
            for (let v = mergedVarBlock.startLine; v <= mergedVarBlock.endLine; v++) {
              this.lineEls.set(v, collapsedRow);
            }
          }
          continue;
        }

        const row = document.createElement("div");
        row.className = "tc-code-line";
        row.dataset.line = String(hl.virtualLine);

        const ln = document.createElement("span");
        ln.className = "tc-line-no";
        ln.textContent = String(hl.virtualLine + 1);

        const codeSpan = document.createElement("span");
        codeSpan.className = "tc-line-code";
        codeSpan.innerHTML = hl.html;

        const refGutter = document.createElement("span");
        refGutter.className = "tc-line-ref-gutter";
        refGutter.setAttribute("aria-hidden", "true");

        row.appendChild(ln);
        row.appendChild(codeSpan);
        row.appendChild(refGutter);
        codeBlock.appendChild(row);
        this.lineEls.set(hl.virtualLine, row);
      }

      inner.appendChild(codeBlock);
    }

    this.bodyEl.appendChild(inner);
    this.applySecondaryRefDots();
  }

  private buildMemberRow(member: OutlineSymbolDto): HTMLElement {
    const row = document.createElement("div");
    row.className = "tc-member-row";

    const dot = document.createElement("span");
    dot.className = "tc-member-dot";

    const text = document.createElement("span");
    text.className = "tc-member-text";
    text.textContent = member.displayText;

    row.appendChild(dot);
    row.appendChild(text);
    this.memberRowEls.set(member.uri.toLowerCase(), row);
    row.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.stopPropagation();
      this.callbacks.onOpenMember(member.uri);
    });
    return row;
  }

  private syncHeaderButtons(): void {
    if (this.varCollapseBtn) {
      this.varCollapseBtn.classList.toggle("is-active", this.varCollapsed);
    }
    this.updateGvlButtonState();
  }

  private syncCommentState(): void {
    if (this.commentBtn) {
      this.commentBtn.classList.toggle("is-active", this.commentsHidden);
    }
  }

  private makeActionBtn(label: string, title: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tc-card-btn";
    btn.textContent = label;
    btn.title = title;
    btn.addEventListener("mousedown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  private bindInteractions(): void {
    this.el.addEventListener("mouseenter", () => this.callbacks.onHoverChange(this.uri));
    this.el.addEventListener("mouseleave", () => this.callbacks.onHoverChange(null));
    this.el.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement | null)?.closest("button, .tc-badge.is-clickable, .tc-resize-handle")) {
        return;
      }
      if (e.shiftKey) {
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onToggleSelect(this.uri);
        return;
      }
      this.callbacks.onSelect(this.uri);
    });

    // Scroll inside code body updates SVG anchors in rAF (fast-preview + debounced OVG settle)
    this.bodyEl.addEventListener("scroll", () => {
      if (this.callbacks.onCodeScroll) {
        this.callbacks.onCodeScroll(this.uri);
      } else {
        this.callbacks.onGeometryChange(this.uri);
      }
    });

    // Strictly restrict code navigation to .tc-code-body identifiers
    this.bodyEl.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      const ident = (e.target as HTMLElement | null)?.closest("[data-ident='1']") as HTMLElement | null;
      if (!ident) return;
      const line = Number(ident.dataset.line ?? 0);
      const col = Number(ident.dataset.col ?? 0);
      const text = ident.textContent?.trim() || undefined;
      this.lastSelectedIdent = { line, col, text };
    });

    this.bodyEl.addEventListener("mouseup", () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) return;
      const node = sel.anchorNode ?? sel.focusNode;
      const el = node instanceof HTMLElement ? node : node?.parentElement ?? null;
      const ident = el?.closest("[data-ident='1']") as HTMLElement | null;
      if (!ident || !this.bodyEl.contains(ident)) return;
      const line = Number(ident.dataset.line ?? 0);
      const col = Number(ident.dataset.col ?? 0);
      const text = ident.textContent?.trim() || undefined;
      this.lastSelectedIdent = { line, col, text };
    });

    this.bodyEl.addEventListener("dblclick", (e) => {
      const ident = (e.target as HTMLElement | null)?.closest("[data-ident='1']") as HTMLElement | null;
      if (!ident) return;
      e.preventDefault();
      e.stopPropagation();
      const line = Number(ident.dataset.line ?? 0);
      const col = Number(ident.dataset.col ?? 0);
      const text = ident.textContent?.trim() || undefined;
      this.lastSelectedIdent = { line, col, text };
      this.callbacks.onNavigateIdent(this.uri, line, col, text);
    });

    this.bodyEl.addEventListener("contextmenu", (e) => {
      const ident = (e.target as HTMLElement | null)?.closest("[data-ident='1']") as HTMLElement | null;
      if (!ident) return;
      e.preventDefault();
      e.stopPropagation();
      const line = Number(ident.dataset.line ?? 0);
      const col = Number(ident.dataset.col ?? 0);
      const text = ident.textContent?.trim() || undefined;
      this.lastSelectedIdent = { line, col, text };
      this.callbacks.onIdentContextMenu(e, this.uri, line, col, text);
    });
  }

  private bindHeaderDragAndResize(header: HTMLElement, resizeHandle: HTMLElement): void {
    header.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.callbacks.onHeaderContextMenu(e, this.uri);
    });

    header.addEventListener("dblclick", (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      if ((e.target as HTMLElement | null)?.closest("button, .tc-badge.is-clickable")) return;
      e.preventDefault();
      e.stopPropagation();
      this.callbacks.onSelectDownstream(this.uri);
    });

    header.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement | null)?.closest("button, .tc-badge.is-clickable")) return;
      if (e.shiftKey) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onToggleSelect(this.uri);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      this.lastSelectedIdent = null;
      const wasInMulti = this.callbacks.isInMultiSelection(this.uri);
      if (!wasInMulti) {
        this.callbacks.onSelect(this.uri);
      }

      const startMouseX = e.clientX;
      const startMouseY = e.clientY;
      let hasMoved = false;
      this.cancelActiveDrag?.();

      const onMove = (ev: MouseEvent) => {
        if (ev.buttons === 0) {
          onUp();
          return;
        }
        if (!hasMoved) {
          if (Math.hypot(ev.clientX - startMouseX, ev.clientY - startMouseY) < 3) {
            return;
          }
          hasMoved = true;
          this.callbacks.onGroupDragStart(this.uri);
        }
        const zoom = Math.max(0.05, this.callbacks.getZoom());
        const dx = Math.round((ev.clientX - startMouseX) / zoom);
        const dy = Math.round((ev.clientY - startMouseY) / zoom);
        this.callbacks.onGroupDragMove(dx, dy);
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onUp);
        if (this.cancelActiveDrag === onUp) {
          this.cancelActiveDrag = null;
        }
        if (hasMoved) {
          this.callbacks.onGroupDragEnd();
        }
        if (wasInMulti && !hasMoved) {
          this.callbacks.onSelect(this.uri);
        }
      };

      this.cancelActiveDrag = onUp;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onUp);
    });

    resizeHandle.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      this.cancelActiveDrag?.();
      let hasResized = false;
      const startMouseX = e.clientX;
      const startMouseY = e.clientY;
      const startW = this.width;
      const startH = this.getActualHeight();

      const onMove = (ev: MouseEvent) => {
        if (ev.buttons === 0) {
          onUp();
          return;
        }
        if (!hasResized) {
          hasResized = true;
          this.callbacks.onResizeStart?.(this.uri);
        }
        const zoom = Math.max(0.05, this.callbacks.getZoom());
        this.width = Math.max(280, Math.round(startW + (ev.clientX - startMouseX) / zoom));
        this.height = Math.max(150, Math.round(startH + (ev.clientY - startMouseY) / zoom));
        this.applyPositionAndSize();
        this.callbacks.onGeometryChange(this.uri);
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onUp);
        if (this.cancelActiveDrag === onUp) {
          this.cancelActiveDrag = null;
        }
        if (hasResized) {
          this.callbacks.onResizeEnd?.(this.uri);
        }
      };

      this.cancelActiveDrag = onUp;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onUp);
    });
  }
}

function collectMergedGvlBadges(outline: OutlineSymbolDto): MergedGvlBadge[] {
  const byKey = new Map<string, MergedGvlBadge>();
  const ordered: MergedGvlBadge[] = [];

  for (const attr of outline.attributes ?? []) {
    const isWrite = attr.kind.startsWith("GVL Write: ");
    const isRead = !isWrite && attr.kind.startsWith("GVL Read: ");
    if (!isRead && !isWrite) continue;

    const qualifiedVar = attr.kind.slice(isWrite ? "GVL Write: ".length : "GVL Read: ".length).trim();
    if (!qualifiedVar) continue;

    const key = `${attr.uri.toLowerCase()}|${qualifiedVar.toLowerCase()}`;
    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        key,
        uri: attr.uri,
        qualifiedVar,
        hasRead: false,
        hasWrite: false,
        usageLines: [],
        definitionLine: undefined,
        hasDefinition: false
      };
      byKey.set(key, entry);
      ordered.push(entry);
    }

    if (isWrite) entry.hasWrite = true;
    else entry.hasRead = true;

    if (attr.usageLines && attr.usageLines.length > 0) {
      for (const ln of attr.usageLines) {
        if (Number.isInteger(ln) && ln >= 0) {
          entry.usageLines.push(ln);
        }
      }
    }

    if (attr.definitionRange) {
      entry.hasDefinition = true;
      const line = attr.definitionRange[0]?.line;
      const col = attr.definitionRange[0]?.character ?? 0;
      if (typeof line === "number" && Number.isInteger(line) && line >= 0) {
        if (entry.definitionLine === undefined || (entry.definitionLine === 0 && (line > 0 || col > 0))) {
          entry.definitionLine = line;
        }
      }
    }
  }

  for (const entry of ordered) {
    entry.usageLines.sort((a, b) => a - b);
    entry.usageLines = entry.usageLines.filter((ln, i, arr) => i === 0 || ln !== arr[i - 1]);
  }

  return ordered;
}

function detectVarSectionLabel(
  rawLines: string[],
  partStartLine: number,
  rangeStartLine: number,
  rangeEndLine: number
): string {
  for (let ln = rangeStartLine; ln <= rangeEndLine; ln++) {
    const text = (rawLines[ln - partStartLine] ?? "").trim();
    const match = text.match(/^(VAR(?:_[A-Z]+)?)\b/i);
    if (match) {
      return match[1].toUpperCase();
    }
  }
  return "VAR";
}
