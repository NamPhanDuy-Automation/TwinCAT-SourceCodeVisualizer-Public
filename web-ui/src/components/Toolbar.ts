import type { EdgeStyleMode, WorkspaceObjectSummaryDto } from "../types.ts";

export interface ToolbarCallbacks {
  onLoadWorkspace: () => void;
  onRefreshWorkspace: () => void;
  onVisualizeActive: () => void;
  onProjectOverview: () => void;
  onOpenObject: (name: string) => void;
  onExpand: (name: string) => void;
  onLinkOpen: (mode: "both" | "outgoing" | "incoming") => void;
  onClearLinks: () => void;
  onFindRefs: () => void;
  onToggleEdgeStyle: (next: EdgeStyleMode) => void;
  onToggleEdgeLabels: (show: boolean) => void;
  onToggleGroupRefs: (enabled: boolean) => void;
  onToggleComments: () => void;
}

export class Toolbar {
  readonly el: HTMLElement;
  private readonly pickerWrap: HTMLElement;
  private readonly objectSelect: HTMLInputElement;
  private readonly pickerDropdown: HTMLElement;
  private readonly expandBtn: HTMLButtonElement;
  private readonly linkModeSelect: HTMLSelectElement;
  private readonly edgeStyleBtn: HTMLButtonElement;
  private readonly edgeLabelsBtn: HTMLButtonElement;
  private readonly groupRefsBtn: HTMLButtonElement;
  private readonly commentsBtn: HTMLButtonElement;
  private readonly cb: ToolbarCallbacks;
  private objects: WorkspaceObjectSummaryDto[] = [];
  private memberCounts = new Map<string, number>();
  private edgeStyle: EdgeStyleMode = "smoothstep";
  private edgeLabelsShown = false;
  private groupRefsEnabled = false;
  private commentsHidden = true;

  constructor(hostEl: HTMLElement, cb: ToolbarCallbacks) {
    this.cb = cb;
    this.el = document.createElement("div");
    this.el.className = "tc-toolbar";
    this.el.setAttribute("role", "toolbar");
    this.el.setAttribute("aria-label", "Visualizer commands");

    const addGroup = (label: string): HTMLElement => {
      const g = document.createElement("div");
      g.className = "tc-tb-group";
      g.setAttribute("role", "group");
      g.setAttribute("aria-label", label);
      this.el.appendChild(g);
      return g;
    };

    const addBtn = (
      parent: HTMLElement,
      text: string,
      title: string,
      onClick: () => void,
      className = "tc-btn"
    ): HTMLButtonElement => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = className;
      b.textContent = text;
      b.title = title;
      b.addEventListener("click", onClick);
      parent.appendChild(b);
      return b;
    };

    const addSep = () => {
      const s = document.createElement("span");
      s.className = "tc-tb-sep";
      s.setAttribute("aria-hidden", "true");
      this.el.appendChild(s);
    };

    const workspaceGroup = addGroup("Workspace");
    addBtn(workspaceGroup, "Load Solution...", "Load .plcproj / .tsproj / .sln / folder", cb.onLoadWorkspace);
    addBtn(workspaceGroup, "Refresh", "Rescan workspace files and Git status", cb.onRefreshWorkspace);
    addBtn(workspaceGroup, "Active POU", "Visualize active document in IDE", cb.onVisualizeActive);
    addBtn(workspaceGroup, "Overview", "Open Project Overview card", cb.onProjectOverview);
    addSep();

    const pickerGroup = addGroup("Object picker and expansion");
    this.pickerWrap = document.createElement("div");
    this.pickerWrap.className = "tc-picker-wrap";

    this.objectSelect = document.createElement("input");
    this.objectSelect.type = "text";
    this.objectSelect.className = "tc-input tc-object-picker";
    this.objectSelect.placeholder = "Search POU / Method / Property / DUT / GVL...";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "tc-picker-toggle";
    toggleBtn.textContent = "▾";
    toggleBtn.title = "Show all PLC objects";
    toggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.pickerDropdown.style.display === "block") {
        this.hideDropdown();
      } else {
        this.renderDropdown(false);
      }
    });

    this.pickerDropdown = document.createElement("div");
    this.pickerDropdown.className = "tc-picker-dropdown tc-scrollable";
    this.pickerDropdown.style.display = "none";

    this.objectSelect.addEventListener("focus", () => {
      this.objectSelect.select();
      this.renderDropdown(false);
    });
    this.objectSelect.addEventListener("input", () => this.renderDropdown(true));
    this.objectSelect.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.hideDropdown();
        const val = this.objectSelect.value.trim();
        if (val) cb.onOpenObject(val);
      } else if (e.key === "Escape") {
        this.hideDropdown();
      }
    });

    window.addEventListener("mousedown", (e) => {
      if (!this.pickerWrap.contains(e.target as Node)) {
        this.hideDropdown();
      }
    });

    this.pickerWrap.appendChild(this.objectSelect);
    this.pickerWrap.appendChild(toggleBtn);
    this.pickerWrap.appendChild(this.pickerDropdown);
    pickerGroup.appendChild(this.pickerWrap);

    addBtn(
      pickerGroup,
      "Open",
      "Open selected PLC object",
      () => {
        this.hideDropdown();
        cb.onOpenObject(this.objectSelect.value.trim());
      },
      "tc-btn tc-btn-primary"
    );
    this.expandBtn = addBtn(pickerGroup, "Expand", "Auto-expand 1 dependency level", () => {
      this.hideDropdown();
      cb.onExpand(this.objectSelect.value.trim());
    });
    addSep();

    const topologyGroup = addGroup("Topology and analysis");
    this.linkModeSelect = document.createElement("select");
    this.linkModeSelect.className = "tc-select";
    this.linkModeSelect.title = "Direction for linking open windows";
    for (const [val, label] of [
      ["both", "Both"],
      ["outgoing", "Outgoing"],
      ["incoming", "Incoming"]
    ]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = label;
      this.linkModeSelect.appendChild(opt);
    }
    topologyGroup.appendChild(this.linkModeSelect);

    addBtn(topologyGroup, "Link Open", "Draw links strictly between open cards", () =>
      cb.onLinkOpen(this.linkModeSelect.value as "both" | "outgoing" | "incoming")
    );
    addBtn(
      topologyGroup,
      "Clear Link",
      "Clear links connected to selected card, or links between multi-selected cards",
      cb.onClearLinks
    );
    addBtn(topologyGroup, "Find Refs", "Find project-wide references", cb.onFindRefs);
    addSep();

    const viewGroup = addGroup("Canvas view");
    this.edgeStyleBtn = addBtn(
      viewGroup,
      "Edge: SmoothStep",
      "Switch between SmoothStep and Bezier edges",
      () => {
        this.edgeStyle = this.edgeStyle === "smoothstep" ? "bezier" : "smoothstep";
        this.syncEdgeStyleLabel();
        cb.onToggleEdgeStyle(this.edgeStyle);
      }
    );

    this.edgeLabelsBtn = addBtn(
      viewGroup,
      "Labels: Hidden",
      "Show or hide labels on focused dependency edges",
      () => {
        this.edgeLabelsShown = !this.edgeLabelsShown;
        const hidden = !this.edgeLabelsShown;
        this.edgeLabelsBtn.textContent = hidden ? "Labels: Hidden" : "Labels: Shown";
        this.edgeLabelsBtn.classList.toggle("is-active", hidden);
        this.edgeLabelsBtn.setAttribute("aria-pressed", String(hidden));
        cb.onToggleEdgeLabels(this.edgeLabelsShown);
      }
    );
    this.edgeLabelsBtn.classList.add("is-active");
    this.edgeLabelsBtn.setAttribute("aria-pressed", "true");

    this.groupRefsBtn = addBtn(
      viewGroup,
      "Group Refs: Off",
      "Group multiple references per card pair with (+N) badge and line selector",
      () => {
        this.groupRefsEnabled = !this.groupRefsEnabled;
        this.syncGroupRefsLabel();
        cb.onToggleGroupRefs(this.groupRefsEnabled);
      }
    );
    this.groupRefsBtn.setAttribute("aria-pressed", "false");

    this.commentsBtn = addBtn(
      viewGroup,
      "Comments: Hidden",
      "Hide or show ST comments across cards",
      () => {
        this.commentsHidden = !this.commentsHidden;
        this.commentsBtn.textContent = this.commentsHidden ? "Comments: Hidden" : "Comments: Shown";
        this.commentsBtn.classList.toggle("is-active", this.commentsHidden);
        this.commentsBtn.setAttribute("aria-pressed", String(this.commentsHidden));
        cb.onToggleComments();
      }
    );
    this.commentsBtn.classList.add("is-active");
    this.commentsBtn.setAttribute("aria-pressed", "true");

    hostEl.appendChild(this.el);
  }

  setEdgeStyle(style: EdgeStyleMode): void {
    this.edgeStyle = style;
    this.syncEdgeStyleLabel();
  }

  setGroupRefs(enabled: boolean): void {
    this.groupRefsEnabled = enabled;
    this.syncGroupRefsLabel();
  }

  setExpandEnabled(enabled: boolean): void {
    this.expandBtn.disabled = !enabled;
    this.expandBtn.title = enabled
      ? "Auto-expand 1 dependency level"
      : "Overview card cannot be expanded";
  }

  setWorkspaceObjects(objects: WorkspaceObjectSummaryDto[]): void {
    this.objects = [...objects].sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName));

    const parentMap = new Map<string, string>();
    for (const o of this.objects) {
      if (o.parentQualifiedName) {
        parentMap.set(o.qualifiedName.toLowerCase(), o.parentQualifiedName.toLowerCase());
      }
    }
    const counts = new Map<string, number>();
    for (const o of this.objects) {
      if (!o.parentQualifiedName) continue;
      let cur: string | undefined = o.parentQualifiedName.toLowerCase();
      const seen = new Set<string>();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        counts.set(cur, (counts.get(cur) ?? 0) + 1);
        cur = parentMap.get(cur);
      }
    }
    this.memberCounts = counts;

    if (this.objects.length === 0) {
      this.objectSelect.value = "";
      this.hideDropdown();
    } else if (!this.objectSelect.value) {
      const roots = this.objects.filter((o) => !o.parentQualifiedName);
      const pool = roots.length > 0 ? roots : this.objects;
      const mainObj = pool.find((o) => o.qualifiedName.toUpperCase() === "MAIN") ?? pool[0];
      this.objectSelect.value = mainObj.qualifiedName;
    }
  }

  setSelectedObjectName(name: string): void {
    this.objectSelect.value = name;
  }

  private renderDropdown(filterByInput: boolean): void {
    this.pickerDropdown.innerHTML = "";
    const q = filterByInput ? this.objectSelect.value.trim().toLowerCase() : "";
    let list: WorkspaceObjectSummaryDto[];
    if (q) {
      const scored: Array<{ obj: WorkspaceObjectSummaryDto; rank: number; isMember: number }> = [];
      for (const o of this.objects) {
        const qn = o.qualifiedName.toLowerCase();
        const nm = o.name.toLowerCase();
        const kd = o.kind.toLowerCase();
        let rank = -1;
        if (qn === q) {
          rank = 0;
        } else if (qn.startsWith(q)) {
          rank = 1;
        } else if (nm.startsWith(q)) {
          rank = 2;
        } else if (qn.includes(q) || nm.includes(q) || kd.includes(q)) {
          rank = 3;
        }
        if (rank >= 0) {
          scored.push({ obj: o, rank, isMember: o.parentQualifiedName ? 1 : 0 });
        }
      }
      scored.sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        if (a.isMember !== b.isMember) return a.isMember - b.isMember;
        return a.obj.qualifiedName.localeCompare(b.obj.qualifiedName);
      });
      list = scored.map((s) => s.obj);
    } else {
      const roots = this.objects.filter((o) => !o.parentQualifiedName);
      list = roots.length > 0 ? roots : this.objects;
    }

    if (list.length === 0) {
      const empty = document.createElement("div");
      empty.className = "tc-picker-empty";
      empty.textContent =
        this.objects.length === 0 ? "No workspace loaded yet" : `No matches for "${q}"`;
      this.pickerDropdown.appendChild(empty);
      this.pickerDropdown.style.display = "block";
      return;
    }

    const maxItems = 120;
    const shown = list.slice(0, maxItems);
    for (const o of shown) {
      const isMember = Boolean(o.parentQualifiedName);
      const row = document.createElement("button");
      row.type = "button";
      row.className = isMember ? "tc-picker-item is-member" : "tc-picker-item";
      row.title = o.qualifiedName;

      const nameSpan = document.createElement("span");
      nameSpan.className = "tc-picker-item-name";
      nameSpan.textContent = o.qualifiedName;

      const metaSpan = document.createElement("span");
      metaSpan.className = "tc-picker-item-kind";
      const memberCount = !isMember ? (this.memberCounts.get(o.qualifiedName.toLowerCase()) ?? 0) : 0;
      const memberSuffix =
        !q && memberCount > 0 ? ` · ${memberCount} ${memberCount === 1 ? "member" : "members"}` : "";
      metaSpan.textContent = `${o.kind}${memberSuffix}${o.gitStatus ? ` · ${o.gitStatus}` : ""}`;

      row.appendChild(nameSpan);
      row.appendChild(metaSpan);
      row.addEventListener("click", () => {
        this.objectSelect.value = o.qualifiedName;
        this.hideDropdown();
        this.cb.onOpenObject(o.qualifiedName);
      });
      this.pickerDropdown.appendChild(row);
    }

    if (list.length > maxItems) {
      const more = document.createElement("div");
      more.className = "tc-picker-empty tc-picker-more";
      more.textContent = `Showing ${maxItems} of ${list.length} matches — keep typing to narrow`;
      this.pickerDropdown.appendChild(more);
    }

    this.pickerDropdown.style.display = "block";
  }

  private hideDropdown(): void {
    this.pickerDropdown.style.display = "none";
  }

  private syncEdgeStyleLabel(): void {
    this.edgeStyleBtn.textContent =
      this.edgeStyle === "smoothstep" ? "Edge: SmoothStep" : "Edge: Bezier";
  }

  private syncGroupRefsLabel(): void {
    this.groupRefsBtn.textContent = this.groupRefsEnabled ? "Group Refs: On" : "Group Refs: Off";
    this.groupRefsBtn.classList.toggle("is-active", this.groupRefsEnabled);
    this.groupRefsBtn.setAttribute("aria-pressed", String(this.groupRefsEnabled));
  }
}
