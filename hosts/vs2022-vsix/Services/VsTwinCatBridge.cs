using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using EnvDTE;
using EnvDTE80;
using Microsoft.VisualStudio;
using Microsoft.VisualStudio.PlatformUI;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;

namespace TwinCAT.CodeVisualizer.Vsix.Services
{
    public readonly struct ActiveTwinCatTarget
    {
        public string FilePath { get; }
        public string? MemberHint { get; }
        public IReadOnlyList<string> MemberHints { get; }

        public ActiveTwinCatTarget(string filePath, string? memberHint, IReadOnlyList<string>? memberHints = null)
        {
            FilePath = filePath ?? string.Empty;
            if (memberHints != null && memberHints.Count > 0)
            {
                MemberHints = memberHints;
                MemberHint = memberHints[0];
            }
            else if (!string.IsNullOrWhiteSpace(memberHint))
            {
                MemberHint = memberHint;
                MemberHints = new[] { memberHint! };
            }
            else
            {
                MemberHint = null;
                MemberHints = Array.Empty<string>();
            }
        }
    }

    public sealed class VsTwinCatBridge : IVsSelectionEvents, IDisposable
    {
        private static readonly HashSet<string> KnownBracketTags = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "METH", "METHOD",
            "PROP", "PROPERTY",
            "ACT", "ACTION",
            "TRANS", "TRANSITION",
            "GET", "SET",
            "POU", "FB", "PRG", "FUN", "FC", "ITF", "DUT", "GVL",
            "ST", "FBD", "LD", "SFC", "CFC",
            "Read Only", "Design", "Online"
        };

        private readonly IServiceProvider _serviceProvider;
        private Events? _dteEvents;
        private WindowEvents? _windowEvents;
        private IVsMonitorSelection? _monitorSelection;
        private uint _selectionCookie;
        private string _lastActiveTwinCatFile = string.Empty;
        private IReadOnlyList<string> _lastActiveMemberHints = Array.Empty<string>();
        private bool _disposed;

        /// <summary>
        /// Raised when IDE document frame focus changes so dirty state can be rescanned immediately.
        /// </summary>
        public event Action? DocumentFrameChanged;

        public VsTwinCatBridge(IServiceProvider serviceProvider)
        {
            _serviceProvider = serviceProvider;
            _ = HookWindowEventsAsync();
        }

        private async Task HookWindowEventsAsync()
        {
            try
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (_disposed)
                    return;

                _monitorSelection = _serviceProvider.GetService(typeof(SVsShellMonitorSelection)) as IVsMonitorSelection;
                if (_monitorSelection != null)
                {
                    if (ErrorHandler.Succeeded(_monitorSelection.AdviseSelectionEvents(this, out uint cookie)))
                    {
                        _selectionCookie = cookie;
                    }
                    else
                    {
                        _monitorSelection = null;
                    }
                }

                var dte = _serviceProvider.GetService(typeof(DTE)) as DTE2;
                if (dte?.Events != null)
                {
                    _dteEvents = dte.Events;
                    _windowEvents = _dteEvents.WindowEvents;
                    _windowEvents.WindowActivated += OnWindowActivated;
                }

                var current = TryCaptureCurrentIdeTarget(_serviceProvider);
                if (!string.IsNullOrWhiteSpace(current.FilePath) || current.MemberHints.Count > 0)
                {
                    CacheTarget(current);
                }
            }
            catch
            {
                // Ignore if IDE services are unavailable during startup/shutdown
            }
        }

        private void CacheTarget(ActiveTwinCatTarget target)
        {
            if (!string.IsNullOrWhiteSpace(target.FilePath))
            {
                _lastActiveTwinCatFile = target.FilePath;
            }
            _lastActiveMemberHints = target.MemberHints ?? Array.Empty<string>();
        }

        private void OnWindowActivated(Window gotFocus, Window lostFocus)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                if (TryExtractFromDteWindow(gotFocus, out var gotTarget))
                {
                    CacheTarget(gotTarget);
                    return;
                }

                if (TryExtractFromDteWindow(lostFocus, out var lostTarget))
                {
                    CacheTarget(lostTarget);
                }
            }
            catch
            {
                // Ignore transient COM errors
            }
            DocumentFrameChanged?.Invoke();
        }

        public int OnSelectionChanged(
            IVsHierarchy pHierOld,
            uint itemidOld,
            IVsMultiItemSelect pMISOld,
            ISelectionContainer pSCOld,
            IVsHierarchy pHierNew,
            uint itemidNew,
            IVsMultiItemSelect pMISNew,
            ISelectionContainer pSCNew)
        {
            return VSConstants.S_OK;
        }

        public int OnElementValueChanged(uint elementid, object varValueOld, object varValueNew)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (elementid != (uint)VSConstants.VSSELELEMID.SEID_DocumentFrame)
                return VSConstants.S_OK;

            try
            {
                if (varValueNew is IVsWindowFrame frame && TryExtractFromWindowFrame(frame, out var target))
                {
                    CacheTarget(target);
                }
            }
            catch
            {
                // Ignore transient COM errors
            }
            DocumentFrameChanged?.Invoke();
            return VSConstants.S_OK;
        }

        public int OnCmdUIContextChanged(uint dwCmdUICookie, int fActive)
        {
            return VSConstants.S_OK;
        }

        public async Task<string> TryGetSolutionDirectoryOrFileAsync()
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var dte = _serviceProvider.GetService(typeof(DTE)) as DTE2;
            if (dte?.Solution != null && !string.IsNullOrWhiteSpace(dte.Solution.FullName))
            {
                return dte.Solution.FullName;
            }
            return string.Empty;
        }

        public async Task<ActiveTwinCatTarget> TryGetActiveTargetAsync()
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();

            var captured = TryCaptureCurrentIdeTarget(_serviceProvider);
            if (!string.IsNullOrWhiteSpace(captured.FilePath) || captured.MemberHints.Count > 0)
            {
                CacheTarget(captured);
                return captured;
            }

            // Fall back to previously focused TwinCAT editor tab (e.g. when user clicked inside MDI Visualizer tab)
            if (!string.IsNullOrWhiteSpace(_lastActiveTwinCatFile) && File.Exists(_lastActiveTwinCatFile))
            {
                return new ActiveTwinCatTarget(_lastActiveTwinCatFile, null, _lastActiveMemberHints);
            }

            // Last resort: first open TwinCAT document in IDE
            var dte = _serviceProvider.GetService(typeof(DTE)) as DTE2;
            try
            {
                if (dte?.Documents != null)
                {
                    foreach (Document doc in dte.Documents)
                    {
                        if (TryExtractFromDteDocument(doc, out var docTarget) && File.Exists(docTarget.FilePath))
                        {
                            CacheTarget(docTarget);
                            return docTarget;
                        }
                    }
                }
            }
            catch
            {
                // Ignore document enumeration errors
            }

            return new ActiveTwinCatTarget(string.Empty, null);
        }

        /// <summary>
        /// Captures the currently active TwinCAT editor/selection directly on the UI thread.
        /// Call this BEFORE showing/focusing the Visualizer tool window so dte.ActiveWindow / SEID_DocumentFrame
        /// still point to the TwinCAT editor tab.
        /// </summary>
        public static ActiveTwinCatTarget TryCaptureCurrentIdeTarget(IServiceProvider serviceProvider)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (serviceProvider == null)
                return new ActiveTwinCatTarget(string.Empty, null);

            // 1. IVsMonitorSelection SEID_DocumentFrame (most accurate for TcXaeShell custom editor tabs)
            try
            {
                var monitor = serviceProvider.GetService(typeof(SVsShellMonitorSelection)) as IVsMonitorSelection;
                if (monitor != null &&
                    ErrorHandler.Succeeded(monitor.GetCurrentElementValue(
                        (uint)VSConstants.VSSELELEMID.SEID_DocumentFrame,
                        out object frameObj)) &&
                    frameObj is IVsWindowFrame docFrame &&
                    TryExtractFromWindowFrame(docFrame, out var frameTarget))
                {
                    return frameTarget;
                }
            }
            catch
            {
                // Continue to DTE fallbacks
            }

            var dte = serviceProvider.GetService(typeof(DTE)) as DTE2;
            if (dte == null)
                return new ActiveTwinCatTarget(string.Empty, null);

            // 2. dte.ActiveDocument (using doc.ActiveWindow?.Caption, NOT dte.ActiveWindow?.Caption when Visualizer is focused)
            try
            {
                if (TryExtractFromDteDocument(dte.ActiveDocument, out var docTarget))
                {
                    return docTarget;
                }
            }
            catch
            {
                // Continue to Solution Explorer selection fallback
            }

            // 3. Selected item in Solution Explorer (POU, Method, Property, Get/Set, Action, Transition node)
            try
            {
                if (dte.SelectedItems != null)
                {
                    foreach (SelectedItem sel in dte.SelectedItems)
                    {
                        if (TryExtractFromSelectedItem(sel, out var selTarget))
                        {
                            return selTarget;
                        }
                    }
                }
            }
            catch
            {
                // Ignore selection enumeration errors
            }

            return new ActiveTwinCatTarget(string.Empty, null);
        }

        private static bool IsVisualizerFrame(IVsWindowFrame frame, string? caption)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                if (ErrorHandler.Succeeded(frame.GetGuidProperty((int)__VSFPROPID.VSFPROPID_GuidPersistenceSlot, out Guid slot)) &&
                    slot == TwinCatConstants.ToolWindowGuid)
                {
                    return true;
                }
            }
            catch
            {
                // Ignore
            }

            return !string.IsNullOrWhiteSpace(caption) &&
                   caption!.Trim().Equals(TwinCatConstants.ToolWindowCaption, StringComparison.OrdinalIgnoreCase);
        }

        private static bool TryExtractFromWindowFrame(IVsWindowFrame frame, out ActiveTwinCatTarget target)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            target = new ActiveTwinCatTarget(string.Empty, null);

            string? ownerCaption = GetFrameStringProp(frame, (int)__VSFPROPID.VSFPROPID_OwnerCaption);
            string? caption = GetFrameStringProp(frame, (int)__VSFPROPID.VSFPROPID_Caption);
            if (IsVisualizerFrame(frame, ownerCaption) || IsVisualizerFrame(frame, caption))
                return false;

            string? mkDoc = GetFrameStringProp(frame, (int)__VSFPROPID.VSFPROPID_pszMkDocument);
            IVsHierarchy? hierarchy = null;
            uint itemId = VSConstants.VSITEMID_NIL;

            try
            {
                if (ErrorHandler.Succeeded(frame.GetProperty((int)__VSFPROPID.VSFPROPID_Hierarchy, out object hierObj)))
                {
                    hierarchy = hierObj as IVsHierarchy;
                }
                if (ErrorHandler.Succeeded(frame.GetProperty((int)__VSFPROPID.VSFPROPID_ItemID, out object idObj)) && idObj != null)
                {
                    itemId = Convert.ToUInt32(idObj);
                }
            }
            catch
            {
                // Continue with mkDoc/captions only
            }

            var chainNames = new List<string>();
            string? resolvedFile = ResolveOwningTwinCatFile(mkDoc, hierarchy, itemId, out string? mkFragment, chainNames);
            if (string.IsNullOrWhiteSpace(resolvedFile) && chainNames.Count == 0)
                return false;

            var hints = BuildOrderedMemberHints(resolvedFile, chainNames, mkFragment, ownerCaption, caption);
            if (string.IsNullOrWhiteSpace(resolvedFile) && hints.Count == 0)
                return false;

            target = new ActiveTwinCatTarget(resolvedFile ?? string.Empty, null, hints);
            return true;
        }

        private static bool TryExtractFromDteWindow(Window? window, out ActiveTwinCatTarget target)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            target = new ActiveTwinCatTarget(string.Empty, null);
            if (window == null)
                return false;

            string? caption = null;
            try { caption = window.Caption; } catch { }
            if (!string.IsNullOrWhiteSpace(caption) &&
                caption!.Trim().Equals(TwinCatConstants.ToolWindowCaption, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            if (window.Object is IVsWindowFrame frame && TryExtractFromWindowFrame(frame, out target))
                return true;

            return TryExtractFromDteDocument(window.Document, out target, caption);
        }

        private static bool TryExtractFromDteDocument(Document? doc, out ActiveTwinCatTarget target, string? overrideCaption = null)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            target = new ActiveTwinCatTarget(string.Empty, null);
            if (doc == null)
                return false;

            string rawFull = doc.FullName ?? string.Empty;
            string? filePath = StripUriOrMonikerFragment(rawFull, out string? fragment);
            if (!IsSupportedTwinCatFile(filePath))
                return false;

            string? docWinCaption = overrideCaption;
            if (string.IsNullOrWhiteSpace(docWinCaption))
            {
                try
                {
                    string? candidate = doc.ActiveWindow?.Caption;
                    if (!string.IsNullOrWhiteSpace(candidate) &&
                        !candidate!.Trim().Equals(TwinCatConstants.ToolWindowCaption, StringComparison.OrdinalIgnoreCase))
                    {
                        docWinCaption = candidate;
                    }
                }
                catch
                {
                    // Ignore
                }
            }

            var chainNames = new List<string>();
            try
            {
                CollectProjectItemChain(doc.ProjectItem, chainNames);
            }
            catch
            {
                // Ignore
            }

            var hints = BuildOrderedMemberHints(filePath, chainNames, fragment, docWinCaption, doc.Name);
            target = new ActiveTwinCatTarget(filePath!, null, hints);
            return true;
        }

        private static bool TryExtractFromSelectedItem(SelectedItem? sel, out ActiveTwinCatTarget target)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            target = new ActiveTwinCatTarget(string.Empty, null);
            if (sel?.ProjectItem == null || sel.ProjectItem.FileCount < 1)
                return false;

            string rawPath = sel.ProjectItem.FileNames[1];
            string? filePath = StripUriOrMonikerFragment(rawPath, out string? fragment);
            if (!IsSupportedTwinCatFile(filePath) || !File.Exists(filePath))
                return false;

            var chainNames = new List<string>();
            try
            {
                CollectProjectItemChain(sel.ProjectItem, chainNames);
            }
            catch
            {
                // Ignore
            }

            var hints = BuildOrderedMemberHints(filePath, chainNames, fragment, sel.Name, sel.ProjectItem.Name);
            target = new ActiveTwinCatTarget(filePath!, null, hints);
            return true;
        }

        private static void CollectProjectItemChain(ProjectItem? item, List<string> namesBottomUp)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var current = item;
            int depth = 0;
            while (current != null && depth < 8)
            {
                string? name = null;
                try { name = current.Name; } catch { }
                if (!string.IsNullOrWhiteSpace(name))
                {
                    namesBottomUp.Add(name!.Trim());
                }

                ProjectItem? parentItem = null;
                try
                {
                    if (current.Collection?.Parent is ProjectItem pi)
                    {
                        parentItem = pi;
                    }
                }
                catch
                {
                    break;
                }
                current = parentItem;
                depth++;
            }
        }

        internal static string? ResolveOwningTwinCatFile(
            string? mkDocument,
            IVsHierarchy? hierarchy,
            uint itemId,
            out string? mkFragment,
            List<string>? chainNamesBottomUp = null)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            mkFragment = null;

            string? directFile = StripUriOrMonikerFragment(mkDocument, out mkFragment);
            string? resolvedFile = IsSupportedTwinCatFile(directFile) ? directFile : null;

            if (hierarchy != null && itemId != VSConstants.VSITEMID_NIL && itemId != VSConstants.VSITEMID_ROOT)
            {
                uint curId = itemId;
                int depth = 0;
                while (curId != VSConstants.VSITEMID_NIL && curId != VSConstants.VSITEMID_ROOT && depth < 8)
                {
                    if (chainNamesBottomUp != null)
                    {
                        try
                        {
                            if (ErrorHandler.Succeeded(hierarchy.GetProperty(curId, (int)__VSHPROPID.VSHPROPID_Name, out object nameObj)) &&
                                nameObj is string nodeName &&
                                !string.IsNullOrWhiteSpace(nodeName))
                            {
                                chainNamesBottomUp.Add(nodeName.Trim());
                            }
                        }
                        catch
                        {
                            // Ignore
                        }
                    }

                    if (resolvedFile == null)
                    {
                        try
                        {
                            if (ErrorHandler.Succeeded(hierarchy.GetCanonicalName(curId, out string canon)) &&
                                !string.IsNullOrWhiteSpace(canon))
                            {
                                string? stripped = StripUriOrMonikerFragment(canon, out string? canonFrag);
                                if (IsSupportedTwinCatFile(stripped))
                                {
                                    resolvedFile = stripped;
                                    if (string.IsNullOrWhiteSpace(mkFragment) && !string.IsNullOrWhiteSpace(canonFrag))
                                    {
                                        mkFragment = canonFrag;
                                    }
                                }
                            }
                        }
                        catch
                        {
                            // Ignore
                        }
                    }

                    try
                    {
                        int hr = hierarchy.GetProperty(curId, (int)__VSHPROPID.VSHPROPID_Parent, out object parentObj);
                        if (ErrorHandler.Failed(hr) || !TryToItemId(parentObj, out uint nextId))
                            break;
                        if (nextId == curId)
                            break;
                        curId = nextId;
                    }
                    catch
                    {
                        break;
                    }
                    depth++;
                }
            }

            return resolvedFile;
        }

        private static string? GetFrameStringProp(IVsWindowFrame frame, int propId)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                if (ErrorHandler.Succeeded(frame.GetProperty(propId, out object obj)) && obj is string s)
                {
                    return s;
                }
            }
            catch
            {
                // Ignore
            }
            return null;
        }

        internal static string? StripUriOrMonikerFragment(string? raw, out string? fragment)
        {
            fragment = null;
            if (string.IsNullOrWhiteSpace(raw))
                return null;

            string s = raw!.Trim();

            // Normalize verbatim Windows prefixes case-insensitively before URI/path handling.
            if (s.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
            {
                s = @"\\" + s.Substring(8);
            }
            else if (s.StartsWith(@"\\?\", StringComparison.OrdinalIgnoreCase))
            {
                s = s.Substring(4);
            }

            if (s.StartsWith("file:", StringComparison.OrdinalIgnoreCase))
            {
                int hashIdx = s.IndexOf('#');
                if (hashIdx >= 0)
                {
                    string frag = s.Substring(hashIdx + 1).Trim();
                    if (frag.Length > 0)
                        fragment = frag;
                    s = s.Substring(0, hashIdx);
                }

                int queryIdx = s.IndexOf('?');
                if (queryIdx >= 0)
                    s = s.Substring(0, queryIdx);

                if (Uri.TryCreate(s, UriKind.Absolute, out var uri) && uri.IsFile)
                {
                    s = uri.LocalPath;
                }

                return s.Trim();
            }

            // Raw Windows/UNC path or moniker: only strip # when the prefix is a supported TwinCAT file
            // so directory names like "C:\Dev\C#_TwinCAT\MAIN.TcPOU" remain intact.
            int searchFrom = s.Length - 1;
            while (searchFrom >= 0)
            {
                int idx = s.LastIndexOf('#', searchFrom);
                if (idx < 0)
                    break;
                string candidatePath = s.Substring(0, idx).Trim();
                if (IsSupportedTwinCatFile(candidatePath))
                {
                    string frag = s.Substring(idx + 1).Trim();
                    if (frag.Length > 0)
                        fragment = frag;
                    return candidatePath;
                }
                searchFrom = idx - 1;
            }

            return s;
        }

        private static List<string> BuildOrderedMemberHints(
            string? filePath,
            IReadOnlyList<string> chainNamesBottomUp,
            params string?[] rawLabels)
        {
            var result = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            string fileStem = string.Empty;
            string fileName = string.Empty;
            if (!string.IsNullOrWhiteSpace(filePath))
            {
                try { fileStem = Path.GetFileNameWithoutExtension(filePath); } catch { }
                try { fileName = Path.GetFileName(filePath); } catch { }
            }

            void AddHint(string? raw)
            {
                if (string.IsNullOrWhiteSpace(raw))
                    return;
                string h = raw!.Trim();
                if (h.Length == 0)
                    return;
                if (h.Equals(TwinCatConstants.ToolWindowCaption, StringComparison.OrdinalIgnoreCase))
                    return;
                if (!string.IsNullOrWhiteSpace(fileStem) && h.Equals(fileStem, StringComparison.OrdinalIgnoreCase))
                    return;
                if (!string.IsNullOrWhiteSpace(fileName) && h.Equals(fileName, StringComparison.OrdinalIgnoreCase))
                    return;
                if (seen.Add(h))
                {
                    result.Add(h);
                }
            }

            // 1. Build qualified hierarchy chains starting from the owning POU stem downward
            var cleanChain = new List<string>();
            foreach (string raw in chainNamesBottomUp)
            {
                string? cleaned = CleanSingleLabel(raw, fileStem, fileName);
                if (string.IsNullOrWhiteSpace(cleaned))
                    continue;
                cleanChain.Add(cleaned!);
                if (!string.IsNullOrWhiteSpace(fileStem) &&
                    cleaned!.Equals(fileStem, StringComparison.OrdinalIgnoreCase))
                {
                    break;
                }
            }

            // cleanChain is bottom-up: e.g. ["Get", "TargetPos", "FB_Machine"]
            if (cleanChain.Count > 0)
            {
                var topDown = cleanChain.AsEnumerable().Reverse().ToList();
                // Most specific full chain first (e.g. "FB_Machine.TargetPos.Get"), then shorter suffixes
                for (int start = 0; start < topDown.Count; start++)
                {
                    string joined = string.Join(".", topDown.Skip(start));
                    AddHint(joined);
                }
                AddHint(cleanChain[0]);
            }

            // 2. Cleaned candidates from mkDoc fragment, owner caption, window caption, document name
            foreach (string hint in ExtractCandidateHints(filePath, rawLabels))
            {
                AddHint(hint);
            }

            return result;
        }

        private static IEnumerable<string> ExtractCandidateHints(string? filePath, params string?[] rawLabels)
        {
            string fileStem = string.Empty;
            string fileName = string.Empty;
            if (!string.IsNullOrWhiteSpace(filePath))
            {
                try { fileStem = Path.GetFileNameWithoutExtension(filePath); } catch { }
                try { fileName = Path.GetFileName(filePath); } catch { }
            }

            foreach (string? raw in rawLabels)
            {
                string? cleaned = CleanSingleLabel(raw, fileStem, fileName);
                if (!string.IsNullOrWhiteSpace(cleaned))
                {
                    yield return cleaned!;
                }
            }
        }

        private static string? CleanSingleLabel(string? raw, string fileStem, string fileName)
        {
            if (string.IsNullOrWhiteSpace(raw))
                return null;

            string s = raw!.Trim().TrimEnd('*', ' ', '\t');
            if (s.Length == 0 || s.Equals(TwinCatConstants.ToolWindowCaption, StringComparison.OrdinalIgnoreCase))
                return null;

            // Handle bracket suffixes carefully:
            //   "General_Init [METH]"      -> "General_Init" (known TwinCAT tag)
            //   "General_Init [Read Only]" -> "General_Init" (known VS tag)
            //   "FB_Axis.TcPOU [MoveAbs]"  -> "MoveAbs"      (before '[' is file name/stem, inside is member)
            int openBracket = s.LastIndexOf('[');
            int closeBracket = s.LastIndexOf(']');
            if (openBracket >= 0 && closeBracket > openBracket)
            {
                string before = s.Substring(0, openBracket).Trim().TrimEnd('*', ' ', '\t');
                string inside = s.Substring(openBracket + 1, closeBracket - openBracket - 1).Trim();
                bool insideIsTag = KnownBracketTags.Contains(inside);
                bool beforeIsFile = string.IsNullOrWhiteSpace(before) ||
                                    (!string.IsNullOrWhiteSpace(fileName) && before.Equals(fileName, StringComparison.OrdinalIgnoreCase)) ||
                                    (!string.IsNullOrWhiteSpace(fileStem) && before.Equals(fileStem, StringComparison.OrdinalIgnoreCase));

                if (!insideIsTag && beforeIsFile && inside.Length > 0)
                {
                    s = inside;
                }
                else if (before.Length > 0)
                {
                    s = before;
                }
            }

            // Strip trailing parenthetical kind label like "MoveAbs (METHOD)"
            int openParen = s.LastIndexOf('(');
            if (openParen > 0 && s.EndsWith(")", StringComparison.Ordinal))
            {
                string before = s.Substring(0, openParen).Trim();
                if (before.Length > 0)
                    s = before;
            }

            s = s.Trim().TrimEnd('*', ' ', '\t');
            if (s.Length == 0)
                return null;

            foreach (string ext in TwinCatConstants.SupportedSourceExtensions)
            {
                if (s.Length > ext.Length && s.EndsWith(ext, StringComparison.OrdinalIgnoreCase))
                {
                    s = s.Substring(0, s.Length - ext.Length);
                    break;
                }
            }

            s = s.Trim();
            if (s.Length == 0 || KnownBracketTags.Contains(s))
                return null;

            return s;
        }

        public async Task<int> SaveAllDirtyDocumentsAsync()
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var rdt = _serviceProvider.GetService(typeof(SVsRunningDocumentTable)) as IVsRunningDocumentTable;
            if (rdt == null)
                return 0;

            var dirtyTwinCatCookies = new List<uint>();

            var captionDirtyFiles = RdtDocumentTracker.CollectDirtyFrameFiles(_serviceProvider);
            try
            {
                if (ErrorHandler.Succeeded(rdt.GetRunningDocumentsEnum(out IEnumRunningDocuments enumDocs)) && enumDocs != null)
                {
                    uint[] cookies = new uint[1];
                    while (enumDocs.Next(1, cookies, out uint fetched) == VSConstants.S_OK && fetched == 1)
                    {
                        IntPtr punkDocData = IntPtr.Zero;
                        try
                        {
                            if (ErrorHandler.Succeeded(rdt.GetDocumentInfo(
                                    cookies[0],
                                    out _,
                                    out _,
                                    out _,
                                    out string mkDoc,
                                    out IVsHierarchy hier,
                                    out uint itemId,
                                    out punkDocData)))
                            {
                                string? resolved = ResolveOwningTwinCatFile(mkDoc, hier, itemId, out _);
                                if (!IsSupportedTwinCatFile(resolved))
                                    continue;

                                string normResolved = RdtDocumentTracker.NormalizePath(resolved!);
                                if (RdtDocumentTracker.IsDocDataDirty(punkDocData) ||
                                    captionDirtyFiles.Contains(normResolved))
                                {
                                    dirtyTwinCatCookies.Add(cookies[0]);
                                }
                            }
                        }
                        catch
                        {
                            // Ignore individual document probe failure
                        }
                        finally
                        {
                            if (punkDocData != IntPtr.Zero)
                            {
                                Marshal.Release(punkDocData);
                            }
                        }
                    }
                }
            }
            catch
            {
                return 0;
            }

            if (dirtyTwinCatCookies.Count == 0)
                return 0;

            int savedCount = 0;
            foreach (uint cookie in dirtyTwinCatCookies)
            {
                try
                {
                    int hr = rdt.SaveDocuments(
                        (uint)__VSRDTSAVEOPTIONS.RDTSAVEOPT_SaveIfDirty,
                        null,
                        VSConstants.VSITEMID_NIL,
                        cookie);
                    if (ErrorHandler.Succeeded(hr))
                    {
                        savedCount++;
                    }
                }
                catch
                {
                    // Continue saving remaining dirty TwinCAT PLC cookies
                }
            }

            return savedCount;
        }

        public async Task<string?> OpenSourceLocationAsync(
            string uriString,
            int line,
            string? qualifiedName = null,
            string? kind = null)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            if (string.IsNullOrWhiteSpace(uriString))
                return null;

            string? localPath = StripUriOrMonikerFragment(uriString, out string? rawFragment);
            if (string.IsNullOrWhiteSpace(localPath) || !File.Exists(localPath))
                return null;

            if (!IsSupportedTwinCatFile(localPath))
                return "Refused to open non-TwinCAT file.";

            string normalizedPath = RdtDocumentTracker.NormalizePath(localPath!);
            string fileStem = string.Empty;
            string fileName = string.Empty;
            try { fileStem = Path.GetFileNameWithoutExtension(normalizedPath); } catch { }
            try { fileName = Path.GetFileName(normalizedPath); } catch { }

            string[] memberSegments = ExtractMemberSegments(rawFragment, qualifiedName, fileStem);

            var dte = _serviceProvider.GetService(typeof(DTE)) as DTE2;
            IVsHierarchy? parentHier = null;
            uint parentItemId = VSConstants.VSITEMID_NIL;
            bool hasParentHier = TryFindHierarchyNodeForFile(normalizedPath, out parentHier, out parentItemId) && parentHier != null;

            if (memberSegments.Length > 0)
            {
                // 1. Activate already-open document frame if it matches the exact member chain
                if (TryActivateOpenMemberFrame(normalizedPath, fileStem, fileName, memberSegments))
                {
                    return null;
                }

                // 2. Walk IVsHierarchy (RDT hint first, then IVsSolution including nested hierarchies)
                if (hasParentHier && parentHier != null &&
                    TryFindMemberNode(
                        parentHier,
                        parentItemId,
                        fileStem,
                        fileName,
                        memberSegments,
                        segIndex: 0,
                        kind,
                        out IVsHierarchy? targetHier,
                        out uint targetItemId) &&
                    targetHier != null &&
                    TryOpenHierarchyItem(targetHier, targetItemId))
                {
                    return null;
                }

                // 3. Fallback: EnvDTE recursive ProjectItems walk (triggers lazy expansion in some TC3 nodes)
                if (dte != null && TryOpenMemberViaDte(dte, normalizedPath, fileStem, fileName, memberSegments, kind))
                {
                    return null;
                }

                // 4. Last resort: open parent POU/DUT/GVL/ITF via TwinCAT IDE editor (never raw XML if in solution)
                string? openParentErr = TryOpenRootObjectOrLooseFile(
                    dte,
                    normalizedPath,
                    fileStem,
                    fileName,
                    hasParentHier,
                    parentHier,
                    parentItemId,
                    line);
                if (openParentErr != null)
                    return openParentErr;

                return $"Could not locate member '{string.Join(".", memberSegments)}' in Solution Explorer; opened parent file.";
            }

            return TryOpenRootObjectOrLooseFile(
                dte,
                normalizedPath,
                fileStem,
                fileName,
                hasParentHier,
                parentHier,
                parentItemId,
                line);
        }

        private string? TryOpenRootObjectOrLooseFile(
            DTE2? dte,
            string normalizedPath,
            string fileStem,
            string fileName,
            bool hasParentHier,
            IVsHierarchy? parentHier,
            uint parentItemId,
            int line)
        {
            ThreadHelper.ThrowIfNotOnUIThread();

            // (a) Activate an already-open root frame (empty member chain)
            if (TryActivateOpenMemberFrame(normalizedPath, fileStem, fileName, Array.Empty<string>()))
            {
                return null;
            }

            // (b) Open via IVsHierarchy node
            if (hasParentHier && parentHier != null && TryOpenHierarchyItem(parentHier, parentItemId))
            {
                return null;
            }

            // (c) Open via EnvDTE ProjectItem
            ProjectItem? parentItem = dte != null ? TryFindProjectItemInSolution(dte, normalizedPath) : null;
            if (parentItem != null && TryOpenProjectItem(parentItem))
            {
                return null;
            }

            // Never open raw XML in VS if the file belongs to a loaded project in the solution.
            if (hasParentHier || parentItem != null)
            {
                return $"Could not open TwinCAT editor for '{fileName}'; refused to open raw XML.";
            }

            // Only loose files outside any loaded solution project fall back to OpenFile.
            OpenPhysicalFileFallback(dte, normalizedPath, line);
            return null;
        }

        private static void OpenPhysicalFileFallback(DTE2? dte, string localPath, int line)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (dte == null)
                return;

            var window = dte.ItemOperations.OpenFile(localPath);
            window?.Activate();

            if (window?.Document?.Selection is TextSelection sel && line >= 0)
            {
                try
                {
                    sel.GotoLine(line + 1, Select: false);
                }
                catch
                {
                    // TwinCAT custom split editor may ignore TextSelection if graphical/split
                }
            }
        }

        private static string[] ExtractMemberSegments(string? rawFragment, string? qualifiedName, string fileStem)
        {
            string source = string.Empty;
            if (!string.IsNullOrWhiteSpace(rawFragment))
            {
                try
                {
                    source = Uri.UnescapeDataString(rawFragment!).Trim();
                }
                catch
                {
                    source = rawFragment!.Trim();
                }
            }
            else if (!string.IsNullOrWhiteSpace(qualifiedName))
            {
                string q = qualifiedName!.Trim();
                if (!string.IsNullOrWhiteSpace(fileStem) &&
                    q.StartsWith(fileStem + ".", StringComparison.OrdinalIgnoreCase))
                {
                    source = q.Substring(fileStem.Length + 1).Trim();
                }
            }

            if (string.IsNullOrWhiteSpace(source))
                return Array.Empty<string>();

            return source
                .Split(new[] { '.' }, StringSplitOptions.RemoveEmptyEntries)
                .Select(s => s.Trim())
                .Where(s => s.Length > 0)
                .ToArray();
        }

        private bool TryActivateOpenMemberFrame(
            string normalizedTargetPath,
            string fileStem,
            string fileName,
            string[] memberSegments)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var uiShell = _serviceProvider.GetService(typeof(SVsUIShell)) as IVsUIShell;
            if (uiShell == null)
                return false;

            try
            {
                if (ErrorHandler.Failed(uiShell.GetDocumentWindowEnum(out IEnumWindowFrames enumFrames)) || enumFrames == null)
                    return false;

                var frames = new IVsWindowFrame[1];
                while (enumFrames.Next(1, frames, out uint fetched) == VSConstants.S_OK && fetched == 1)
                {
                    IVsWindowFrame frame = frames[0];
                    if (frame == null)
                        continue;

                    string? ownerCaption = GetFrameStringProp(frame, (int)__VSFPROPID.VSFPROPID_OwnerCaption);
                    string? caption = GetFrameStringProp(frame, (int)__VSFPROPID.VSFPROPID_Caption);
                    if (IsVisualizerFrame(frame, ownerCaption) || IsVisualizerFrame(frame, caption))
                        continue;

                    string? mkDoc = GetFrameStringProp(frame, (int)__VSFPROPID.VSFPROPID_pszMkDocument);
                    IVsHierarchy? hierarchy = null;
                    uint itemId = VSConstants.VSITEMID_NIL;
                    try
                    {
                        if (ErrorHandler.Succeeded(frame.GetProperty((int)__VSFPROPID.VSFPROPID_Hierarchy, out object hierObj)))
                            hierarchy = hierObj as IVsHierarchy;
                        if (ErrorHandler.Succeeded(frame.GetProperty((int)__VSFPROPID.VSFPROPID_ItemID, out object idObj)))
                            TryToItemId(idObj, out itemId);
                    }
                    catch
                    {
                        // Ignore
                    }

                    var chainBottomUp = new List<string>();
                    string? resolved = ResolveOwningTwinCatFile(mkDoc, hierarchy, itemId, out string? mkFrag, chainBottomUp);
                    if (string.IsNullOrWhiteSpace(resolved))
                        continue;
                    if (!string.Equals(RdtDocumentTracker.NormalizePath(resolved!), normalizedTargetPath, StringComparison.OrdinalIgnoreCase))
                        continue;

                    string[] frameMemberSegs = ExtractFrameMemberChain(chainBottomUp, mkFrag, fileStem, fileName);
                    if (SegmentsEqualIgnoreCase(frameMemberSegs, memberSegments))
                    {
                        if (ErrorHandler.Succeeded(frame.Show()))
                            return true;
                    }
                }
            }
            catch
            {
                // Continue to hierarchy walk
            }

            return false;
        }

        private static string[] ExtractFrameMemberChain(
            IReadOnlyList<string> chainBottomUp,
            string? mkFragment,
            string fileStem,
            string fileName)
        {
            if (!string.IsNullOrWhiteSpace(mkFragment))
            {
                string decoded = mkFragment!;
                try { decoded = Uri.UnescapeDataString(decoded); } catch { }
                var fragSegs = decoded
                    .Split(new[] { '.' }, StringSplitOptions.RemoveEmptyEntries)
                    .Select(s => s.Trim())
                    .Where(s => s.Length > 0)
                    .ToArray();
                if (fragSegs.Length > 0)
                    return fragSegs;
            }

            var cleaned = new List<string>();
            foreach (string raw in chainBottomUp)
            {
                string? label = CleanSingleLabel(raw, fileStem, fileName);
                if (string.IsNullOrWhiteSpace(label))
                    continue;
                if (!string.IsNullOrWhiteSpace(fileStem) && label!.Equals(fileStem, StringComparison.OrdinalIgnoreCase))
                    break;
                cleaned.Add(label!);
            }
            cleaned.Reverse();
            return cleaned.ToArray();
        }

        private static bool SegmentsEqualIgnoreCase(string[] a, string[] b)
        {
            if (a.Length != b.Length)
                return false;
            for (int i = 0; i < a.Length; i++)
            {
                if (!string.Equals(a[i], b[i], StringComparison.OrdinalIgnoreCase))
                    return false;
            }
            return true;
        }

        private bool TryFindHierarchyNodeForFile(
            string normalizedTargetPath,
            out IVsHierarchy? foundHier,
            out uint foundItemId)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            foundHier = null;
            foundItemId = VSConstants.VSITEMID_NIL;

            // Fast path: check currently open RDT documents belonging to this file and walk up to the owning POU/ITF node
            var rdt = _serviceProvider.GetService(typeof(SVsRunningDocumentTable)) as IVsRunningDocumentTable;
            if (rdt != null)
            {
                try
                {
                    if (ErrorHandler.Succeeded(rdt.GetRunningDocumentsEnum(out IEnumRunningDocuments enumDocs)) && enumDocs != null)
                    {
                        uint[] cookies = new uint[1];
                        while (enumDocs.Next(1, cookies, out uint fetched) == VSConstants.S_OK && fetched == 1)
                        {
                            IntPtr punkDocData = IntPtr.Zero;
                            try
                            {
                                if (ErrorHandler.Failed(rdt.GetDocumentInfo(
                                        cookies[0], out _, out _, out _, out string mkDoc,
                                        out IVsHierarchy hier, out uint itemId, out punkDocData)))
                                {
                                    continue;
                                }

                                if (hier != null && TryFindAncestorMatchingFile(hier, itemId, normalizedTargetPath, out uint ownerId))
                                {
                                    foundHier = hier;
                                    foundItemId = ownerId;
                                    return true;
                                }
                            }
                            catch
                            {
                                // Continue
                            }
                            finally
                            {
                                if (punkDocData != IntPtr.Zero)
                                    Marshal.Release(punkDocData);
                            }
                        }
                    }
                }
                catch
                {
                    // Fall through to full solution scan
                }
            }

            // Full solution hierarchy scan (handles nested TwinCAT .plcproj hierarchies inside .tsproj)
            var solution = _serviceProvider.GetService(typeof(SVsSolution)) as IVsSolution;
            if (solution == null)
                return false;

            try
            {
                Guid emptyGuid = Guid.Empty;
                if (ErrorHandler.Failed(solution.GetProjectEnum(
                        (uint)__VSENUMPROJFLAGS.EPF_ALLINSOLUTION,
                        ref emptyGuid,
                        out IEnumHierarchies enumHiers)) ||
                    enumHiers == null)
                {
                    return false;
                }

                var visitedHiers = new HashSet<IntPtr>();
                var arr = new IVsHierarchy[1];
                while (enumHiers.Next(1, arr, out uint fetched) == VSConstants.S_OK && fetched == 1)
                {
                    IVsHierarchy hier = arr[0];
                    if (hier == null)
                        continue;

                    if (SearchHierarchyForFile(hier, VSConstants.VSITEMID_ROOT, normalizedTargetPath, visitedHiers, 0, out foundHier, out foundItemId))
                    {
                        return true;
                    }
                }
            }
            catch
            {
                // Ignore
            }

            return false;
        }

        private static bool TryFindAncestorMatchingFile(
            IVsHierarchy hier,
            uint startItemId,
            string normalizedTargetPath,
            out uint ownerItemId)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            ownerItemId = VSConstants.VSITEMID_NIL;
            uint curId = startItemId;
            for (int depth = 0; depth < 10 && curId != VSConstants.VSITEMID_NIL && curId != VSConstants.VSITEMID_ROOT; depth++)
            {
                if (IsCanonicalMatch(hier, curId, normalizedTargetPath))
                {
                    ownerItemId = curId;
                    return true;
                }

                if (ErrorHandler.Failed(hier.GetProperty(curId, (int)__VSHPROPID.VSHPROPID_Parent, out object parentObj)) ||
                    !TryToItemId(parentObj, out uint nextId) ||
                    nextId == curId)
                {
                    break;
                }
                curId = nextId;
            }
            return false;
        }

        private static bool SearchHierarchyForFile(
            IVsHierarchy hier,
            uint rootItemId,
            string normalizedTargetPath,
            HashSet<IntPtr> visitedHiers,
            int depth,
            out IVsHierarchy? foundHier,
            out uint foundItemId)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            foundHier = null;
            foundItemId = VSConstants.VSITEMID_NIL;
            if (depth > 20)
                return false;

            if (rootItemId == VSConstants.VSITEMID_ROOT)
            {
                IntPtr iUnk = Marshal.GetIUnknownForObject(hier);
                try
                {
                    if (!visitedHiers.Add(iUnk))
                        return false;
                }
                finally
                {
                    Marshal.Release(iUnk);
                }
            }
            else if (IsCanonicalMatch(hier, rootItemId, normalizedTargetPath))
            {
                foundHier = hier;
                foundItemId = rootItemId;
                return true;
            }

            if (rootItemId != VSConstants.VSITEMID_ROOT &&
                TryUnwrapNestedHierarchy(hier, rootItemId, out IVsHierarchy? nestedHier, out uint nestedItemId) &&
                nestedHier != null)
            {
                if (SearchHierarchyForFile(nestedHier, nestedItemId, normalizedTargetPath, visitedHiers, depth + 1, out foundHier, out foundItemId))
                    return true;
            }

            foreach (uint childId in EnumerateChildItemIds(hier, rootItemId))
            {
                if (SearchHierarchyForFile(hier, childId, normalizedTargetPath, visitedHiers, depth + 1, out foundHier, out foundItemId))
                    return true;
            }

            return false;
        }

        private static bool IsCanonicalMatch(IVsHierarchy hier, uint itemId, string normalizedTargetPath)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                if (ErrorHandler.Succeeded(hier.GetCanonicalName(itemId, out string canon)) && !string.IsNullOrWhiteSpace(canon))
                {
                    string? stripped = StripUriOrMonikerFragment(canon, out _);
                    if (!string.IsNullOrWhiteSpace(stripped) &&
                        string.Equals(RdtDocumentTracker.NormalizePath(stripped!), normalizedTargetPath, StringComparison.OrdinalIgnoreCase))
                    {
                        return true;
                    }
                }
            }
            catch
            {
                // Ignore
            }
            return false;
        }

        private static bool TryFindMemberNode(
            IVsHierarchy hier,
            uint parentItemId,
            string fileStem,
            string fileName,
            string[] memberSegments,
            int segIndex,
            string? kind,
            out IVsHierarchy? targetHier,
            out uint targetItemId,
            int intermediateDepth = 0)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            targetHier = null;
            targetItemId = VSConstants.VSITEMID_NIL;
            if (segIndex >= memberSegments.Length || intermediateDepth > 5)
                return false;

            string want = memberSegments[segIndex];
            bool isLast = segIndex == memberSegments.Length - 1;

            var children = new List<(IVsHierarchy Hier, uint ItemId, string RawName, string CleanName)>();
            foreach (uint rawChildId in EnumerateChildItemIds(hier, parentItemId))
            {
                IVsHierarchy childHier = hier;
                uint childId = rawChildId;
                if (TryUnwrapNestedHierarchy(hier, rawChildId, out IVsHierarchy? nestedHier, out uint nestedId) &&
                    nestedHier != null)
                {
                    childHier = nestedHier;
                    childId = nestedId;
                }

                string rawName = GetHierarchyItemLabel(childHier, childId);
                string cleanName = CleanSingleLabel(rawName, fileStem, fileName) ?? rawName.Trim();
                children.Add((childHier, childId, rawName, cleanName));
            }

            // 1. Exact matches at this level (prefer matching kind tag on final segment if ambiguous)
            var matches = children
                .Where(c => string.Equals(c.CleanName, want, StringComparison.OrdinalIgnoreCase))
                .OrderByDescending(c => isLast && RawNameMatchesKind(c.RawName, kind) ? 1 : 0)
                .ToList();

            foreach (var match in matches)
            {
                if (isLast)
                {
                    targetHier = match.Hier;
                    targetItemId = match.ItemId;
                    return true;
                }

                if (TryFindMemberNode(match.Hier, match.ItemId, fileStem, fileName, memberSegments, segIndex + 1, kind, out targetHier, out targetItemId, 0))
                {
                    return true;
                }
            }

            // 2. Recurse through intermediate virtual folders inside the POU (e.g., "Methods", "Properties")
            foreach (var child in children)
            {
                if (matches.Any(m => m.ItemId == child.ItemId && ReferenceEquals(m.Hier, child.Hier)))
                    continue;
                if (TryFindMemberNode(child.Hier, child.ItemId, fileStem, fileName, memberSegments, segIndex, kind, out targetHier, out targetItemId, intermediateDepth + 1))
                {
                    return true;
                }
            }

            return false;
        }

        private static bool RawNameMatchesKind(string rawName, string? kind)
        {
            if (string.IsNullOrWhiteSpace(rawName) || string.IsNullOrWhiteSpace(kind))
                return false;
            string k = kind!.Trim();
            if (k.Equals("Method", StringComparison.OrdinalIgnoreCase))
                return rawName.IndexOf("[METH", StringComparison.OrdinalIgnoreCase) >= 0;
            if (k.Equals("Property", StringComparison.OrdinalIgnoreCase))
                return rawName.IndexOf("[PROP", StringComparison.OrdinalIgnoreCase) >= 0;
            if (k.Equals("Action", StringComparison.OrdinalIgnoreCase))
                return rawName.IndexOf("[ACT", StringComparison.OrdinalIgnoreCase) >= 0;
            if (k.Equals("Transition", StringComparison.OrdinalIgnoreCase))
                return rawName.IndexOf("[TRANS", StringComparison.OrdinalIgnoreCase) >= 0;
            return false;
        }

        private static string GetHierarchyItemLabel(IVsHierarchy hier, uint itemId)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                if (ErrorHandler.Succeeded(hier.GetProperty(itemId, (int)__VSHPROPID.VSHPROPID_Name, out object nameObj)) &&
                    nameObj is string s && !string.IsNullOrWhiteSpace(s))
                {
                    return s.Trim();
                }
                if (ErrorHandler.Succeeded(hier.GetProperty(itemId, (int)__VSHPROPID.VSHPROPID_Caption, out object capObj)) &&
                    capObj is string c && !string.IsNullOrWhiteSpace(c))
                {
                    return c.Trim();
                }
            }
            catch
            {
                // Ignore
            }
            return string.Empty;
        }

        private static bool TryUnwrapNestedHierarchy(
            IVsHierarchy hier,
            uint itemId,
            out IVsHierarchy? nestedHier,
            out uint nestedItemId)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            nestedHier = null;
            nestedItemId = VSConstants.VSITEMID_NIL;
            IntPtr ptr = IntPtr.Zero;
            try
            {
                Guid iid = typeof(IVsHierarchy).GUID;
                if (ErrorHandler.Succeeded(hier.GetNestedHierarchy(itemId, ref iid, out ptr, out uint outId)) &&
                    ptr != IntPtr.Zero)
                {
                    nestedHier = Marshal.GetObjectForIUnknown(ptr) as IVsHierarchy;
                    nestedItemId = outId;
                    return nestedHier != null;
                }
            }
            catch
            {
                // Ignore
            }
            finally
            {
                if (ptr != IntPtr.Zero)
                    Marshal.Release(ptr);
            }
            return false;
        }

        private static List<uint> EnumerateChildItemIds(IVsHierarchy hier, uint parentItemId)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var list = new List<uint>();
            var seen = new HashSet<uint>();
            if (!TryGetChildAndSiblingProps(hier, parentItemId, (int)__VSHPROPID.VSHPROPID_FirstChild, (int)__VSHPROPID.VSHPROPID_NextSibling, list, seen))
            {
                TryGetChildAndSiblingProps(hier, parentItemId, (int)__VSHPROPID.VSHPROPID_FirstVisibleChild, (int)__VSHPROPID.VSHPROPID_NextVisibleSibling, list, seen);
            }
            return list;
        }

        private static bool TryGetChildAndSiblingProps(
            IVsHierarchy hier,
            uint parentItemId,
            int firstProp,
            int nextProp,
            List<uint> list,
            HashSet<uint> seen)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                if (ErrorHandler.Failed(hier.GetProperty(parentItemId, firstProp, out object firstObj)) ||
                    !TryToItemId(firstObj, out uint childId))
                {
                    return false;
                }

                int safety = 0;
                while (childId != VSConstants.VSITEMID_NIL && safety < 10_000)
                {
                    safety++;
                    if (!seen.Add(childId))
                        break;
                    list.Add(childId);

                    if (ErrorHandler.Failed(hier.GetProperty(childId, nextProp, out object nextObj)) ||
                        !TryToItemId(nextObj, out uint nextId))
                    {
                        break;
                    }
                    childId = nextId;
                }
                return list.Count > 0;
            }
            catch
            {
                return false;
            }
        }

        private static bool TryToItemId(object? raw, out uint itemId)
        {
            itemId = VSConstants.VSITEMID_NIL;
            if (raw == null)
                return false;
            try
            {
                if (raw is uint u)
                    itemId = u;
                else if (raw is int i)
                    itemId = unchecked((uint)i);
                else if (raw is long l)
                    itemId = unchecked((uint)l);
                else
                    itemId = unchecked((uint)Convert.ToInt32(raw));
                return itemId != VSConstants.VSITEMID_NIL;
            }
            catch
            {
                return false;
            }
        }

        private static bool TryOpenHierarchyItem(IVsHierarchy hier, uint itemId)
        {
            ThreadHelper.ThrowIfNotOnUIThread();

            // 1. IVsProject.OpenItem (primary, then code logical view)
            if (hier is IVsProject project)
            {
                Guid[] views = { VSConstants.LOGVIEWID_Primary, VSConstants.LOGVIEWID_Code };
                foreach (Guid v in views)
                {
                    try
                    {
                        Guid logicalView = v;
                        if (ErrorHandler.Succeeded(project.OpenItem(itemId, ref logicalView, IntPtr.Zero, out IVsWindowFrame frame)) &&
                            frame != null)
                        {
                            frame.Show();
                            return true;
                        }
                    }
                    catch
                    {
                        // Try next strategy
                    }
                }
            }

            // 2. EnvDTE.ProjectItem.Open via VSHPROPID_ExtObject
            try
            {
                if (ErrorHandler.Succeeded(hier.GetProperty(itemId, (int)__VSHPROPID.VSHPROPID_ExtObject, out object ext)) &&
                    ext is ProjectItem pi &&
                    TryOpenProjectItem(pi))
                {
                    return true;
                }
            }
            catch
            {
                // Try next strategy
            }

            // 3. IVsUIHierarchy.ExecCommand (UIHWCMDID_DoubleClick / UIHWCMDID_Open)
            if (hier is IVsUIHierarchy uiHier)
            {
                Guid cmdGroup = VSConstants.GUID_VsUIHierarchyWindowCmds;
                uint[] cmdIds =
                {
                    (uint)VSConstants.VsUIHierarchyWindowCmdIds.UIHWCMDID_DoubleClick,
                    (uint)VSConstants.VsUIHierarchyWindowCmdIds.UIHWCMDID_EnterKey
                };
                foreach (uint cmdId in cmdIds)
                {
                    try
                    {
                        if (ErrorHandler.Succeeded(uiHier.ExecCommand(itemId, ref cmdGroup, cmdId, 0, IntPtr.Zero, IntPtr.Zero)))
                            return true;
                    }
                    catch
                    {
                        // Try next
                    }
                }
            }

            return false;
        }

        private static ProjectItem? TryFindProjectItemInSolution(DTE2 dte, string normalizedTargetPath)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                if (dte.Solution?.Projects == null)
                    return null;

                foreach (Project proj in dte.Solution.Projects)
                {
                    ProjectItem? found = FindProjectItemByPath(proj.ProjectItems, normalizedTargetPath, 0);
                    if (found != null)
                        return found;
                }
            }
            catch
            {
                // Ignore
            }
            return null;
        }

        private static bool TryOpenMemberViaDte(
            DTE2 dte,
            string normalizedTargetPath,
            string fileStem,
            string fileName,
            string[] memberSegments,
            string? kind)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                ProjectItem? parentItem = TryFindProjectItemInSolution(dte, normalizedTargetPath);
                if (parentItem == null)
                    return false;

                ProjectItem? memberItem = FindChildMemberItem(parentItem.ProjectItems, fileStem, fileName, memberSegments, 0, kind, 0);
                if (memberItem != null && TryOpenProjectItem(memberItem))
                {
                    return true;
                }
            }
            catch
            {
                // Ignore
            }
            return false;
        }

        private static ProjectItem? FindProjectItemByPath(ProjectItems? items, string normalizedTargetPath, int depth)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (items == null || depth > 20)
                return null;

            foreach (ProjectItem item in items)
            {
                try
                {
                    if (item.FileCount >= 1)
                    {
                        string raw = item.FileNames[1];
                        string? stripped = StripUriOrMonikerFragment(raw, out _);
                        if (!string.IsNullOrWhiteSpace(stripped) &&
                            string.Equals(RdtDocumentTracker.NormalizePath(stripped!), normalizedTargetPath, StringComparison.OrdinalIgnoreCase))
                        {
                            return item;
                        }
                    }

                    if (item.SubProject?.ProjectItems != null)
                    {
                        var foundSub = FindProjectItemByPath(item.SubProject.ProjectItems, normalizedTargetPath, depth + 1);
                        if (foundSub != null)
                            return foundSub;
                    }

                    var foundChild = FindProjectItemByPath(item.ProjectItems, normalizedTargetPath, depth + 1);
                    if (foundChild != null)
                        return foundChild;
                }
                catch
                {
                    // Skip inaccessible project item
                }
            }
            return null;
        }

        private static ProjectItem? FindChildMemberItem(
            ProjectItems? items,
            string fileStem,
            string fileName,
            string[] memberSegments,
            int segIndex,
            string? kind,
            int intermediateDepth)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (items == null || segIndex >= memberSegments.Length || intermediateDepth > 5)
                return null;

            string want = memberSegments[segIndex];
            bool isLast = segIndex == memberSegments.Length - 1;
            var children = new List<(ProjectItem Item, string RawName, string CleanName)>();

            foreach (ProjectItem item in items)
            {
                try
                {
                    string rawName = item.Name ?? string.Empty;
                    string cleanName = CleanSingleLabel(rawName, fileStem, fileName) ?? rawName.Trim();
                    children.Add((item, rawName, cleanName));
                }
                catch
                {
                    // Skip
                }
            }

            var matches = children
                .Where(c => string.Equals(c.CleanName, want, StringComparison.OrdinalIgnoreCase))
                .OrderByDescending(c => isLast && RawNameMatchesKind(c.RawName, kind) ? 1 : 0)
                .ToList();

            foreach (var match in matches)
            {
                if (isLast)
                    return match.Item;

                var nested = FindChildMemberItem(match.Item.ProjectItems, fileStem, fileName, memberSegments, segIndex + 1, kind, 0);
                if (nested != null)
                    return nested;
            }

            foreach (var child in children)
            {
                if (matches.Any(m => ReferenceEquals(m.Item, child.Item)))
                    continue;
                var nested = FindChildMemberItem(child.Item.ProjectItems, fileStem, fileName, memberSegments, segIndex, kind, intermediateDepth + 1);
                if (nested != null)
                    return nested;
            }

            return null;
        }

        private static bool TryOpenProjectItem(ProjectItem item)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            string[] viewKinds = { EnvDTE.Constants.vsViewKindPrimary, EnvDTE.Constants.vsViewKindCode, string.Empty };
            foreach (string viewKind in viewKinds)
            {
                try
                {
                    Window? win = string.IsNullOrEmpty(viewKind) ? item.Open() : item.Open(viewKind);
                    if (win != null)
                    {
                        win.Activate();
                        return true;
                    }
                }
                catch
                {
                    // Try next view kind
                }
            }
            return false;
        }

        public static bool IsSupportedTwinCatFile(string? path)
        {
            return TwinCatConstants.IsSupportedSourceFile(path);
        }

        public static string GetCurrentThemeCssClass()
        {
            var bg = VSColorTheme.GetThemedColor(EnvironmentColors.ToolWindowBackgroundColorKey);
            double luminance = (0.299 * bg.R + 0.587 * bg.G + 0.114 * bg.B) / 255.0;
            return luminance < 0.5 ? "theme-dark" : "theme-light";
        }

        public void Dispose()
        {
            if (_disposed)
                return;
            _disposed = true;
            DocumentFrameChanged = null;

            var windowEvents = _windowEvents;
            _windowEvents = null;
            _dteEvents = null;
            if (windowEvents != null)
            {
                try { windowEvents.WindowActivated -= OnWindowActivated; } catch { }
            }

            var monitor = _monitorSelection;
            uint cookie = _selectionCookie;
            _monitorSelection = null;
            _selectionCookie = 0;

            if (monitor != null && cookie != 0)
            {
                if (ThreadHelper.CheckAccess())
                {
                    try { monitor.UnadviseSelectionEvents(cookie); } catch { }
                }
                else
                {
                    _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
                    {
                        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                        try { monitor.UnadviseSelectionEvents(cookie); } catch { }
                    });
                }
            }
        }
    }
}
