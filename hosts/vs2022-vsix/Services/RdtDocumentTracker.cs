using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Threading;
using Microsoft.VisualStudio;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;

namespace TwinCAT.CodeVisualizer.Vsix.Services
{
    /// <summary>
    /// Tracks Visual Studio Running Document Table (RDT) dirty state, open frame captions,
    /// save events, and IDE project document add/remove/rename events for TwinCAT source files
    /// without touching XML parsers or the Automation Interface during typing.
    /// </summary>
    public sealed class RdtDocumentTracker : IVsRunningDocTableEvents3, IVsTrackProjectDocumentsEvents2, IDisposable
    {
        private readonly IServiceProvider _serviceProvider;
        private readonly object _sync = new object();
        private readonly HashSet<string> _dirtyFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        private IVsRunningDocumentTable? _rdt;
        private uint _rdtCookie;
        private IVsTrackProjectDocuments2? _trackProjectDocs;
        private uint _trackProjectDocsCookie;
        private DispatcherTimer? _pollTimer;
        private bool _pollingActive;
        private int _deferredScanQueued;
        private volatile bool _disposed;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetLongPathNameW(string lpszShortPath, System.Text.StringBuilder lpszLongPath, uint cchBuffer);

        /// <summary>
        /// Raised only when the set of dirty TwinCAT file paths actually changes.
        /// Payload contains normalized full file paths.
        /// </summary>
        public event Action<IReadOnlyList<string>>? DirtyFilesChanged;

        /// <summary>
        /// Raised after Visual Studio finishes saving a supported TwinCAT document.
        /// Payload is the normalized full file path.
        /// </summary>
        public event Action<string>? DocumentSaved;

        /// <summary>
        /// Raised when TwinCAT source files or `.plcproj` files are added, removed, or renamed
        /// through Visual Studio / TcXaeShell project events (`IVsTrackProjectDocuments2`).
        /// </summary>
        public event Action<IReadOnlyList<string>>? ProjectFilesChanged;

        public RdtDocumentTracker(IServiceProvider serviceProvider)
        {
            _serviceProvider = serviceProvider ?? throw new ArgumentNullException(nameof(serviceProvider));
            _ = AdviseAsync();
        }

        private async Task AdviseAsync()
        {
            try
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (_disposed)
                    return;

                _rdt = _serviceProvider.GetService(typeof(SVsRunningDocumentTable)) as IVsRunningDocumentTable;
                if (_rdt != null)
                {
                    int hr = _rdt.AdviseRunningDocTableEvents(this, out _rdtCookie);
                    if (ErrorHandler.Failed(hr))
                    {
                        _rdt = null;
                        _rdtCookie = 0;
                    }
                }

                _trackProjectDocs = _serviceProvider.GetService(typeof(SVsTrackProjectDocuments)) as IVsTrackProjectDocuments2;
                if (_trackProjectDocs != null)
                {
                    int hr = _trackProjectDocs.AdviseTrackProjectDocumentsEvents(this, out _trackProjectDocsCookie);
                    if (ErrorHandler.Failed(hr))
                    {
                        _trackProjectDocs = null;
                        _trackProjectDocsCookie = 0;
                    }
                }

                ScanOpenDocumentsOnUiThread();
            }
            catch
            {
                // Ignore transient errors during IDE startup/shutdown
            }
        }

        /// <summary>
        /// Scans all currently open documents in the RDT once (e.g., when WebView2 finishes loading)
        /// so any files already modified before the tool window opened immediately display `*`.
        /// </summary>
        public async Task<IReadOnlyList<string>> ScanOpenDocumentsAsync()
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            if (_disposed)
                return Array.Empty<string>();

            if (_rdt == null)
            {
                _rdt = _serviceProvider.GetService(typeof(SVsRunningDocumentTable)) as IVsRunningDocumentTable;
            }

            return ScanOpenDocumentsOnUiThread(alwaysReturnCurrent: true);
        }

        /// <summary>
        /// Requests a coalesced background rescan of open RDT documents and IDE frame captions.
        /// </summary>
        public void RequestRescan()
        {
            if (_disposed)
                return;
            ScheduleDeferredRescan();
        }

        /// <summary>
        /// Enables or disables the lightweight 1-second split-view dirty polling timer.
        /// The timer runs strictly while the Visualizer tab is visible and stops immediately when hidden/disposed.
        /// </summary>
        public void SetPollingActive(bool active)
        {
            bool shouldRun = active && !_disposed;
            _pollingActive = shouldRun;

            if (ThreadHelper.CheckAccess())
            {
                ApplyPollingStateOnUiThread(shouldRun);
            }
            else
            {
                _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
                {
                    try
                    {
                        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                        if (!_disposed)
                        {
                            ApplyPollingStateOnUiThread(_pollingActive);
                        }
                    }
                    catch
                    {
                        // Ignore during IDE shutdown
                    }
                });
            }
        }

        private void ApplyPollingStateOnUiThread(bool shouldRun)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (!shouldRun || _disposed)
            {
                _pollTimer?.Stop();
                return;
            }

            if (_pollTimer == null)
            {
                _pollTimer = new DispatcherTimer(DispatcherPriority.Background)
                {
                    Interval = TimeSpan.FromSeconds(1)
                };
                _pollTimer.Tick += OnPollTimerTick;
            }

            if (!_pollTimer.IsEnabled)
            {
                _pollTimer.Start();
            }
        }

        private void OnPollTimerTick(object? sender, EventArgs e)
        {
            if (_disposed || !_pollingActive)
            {
                _pollTimer?.Stop();
                return;
            }

            try
            {
                ThreadHelper.ThrowIfNotOnUIThread();
                ScanOpenDocumentsOnUiThread();
            }
            catch
            {
                // Ignore transient COM exceptions during editor transitions
            }
        }

        private IReadOnlyList<string> ScanOpenDocumentsOnUiThread(bool alwaysReturnCurrent = false)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (_disposed)
                return Array.Empty<string>();
            var nextDirty = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            if (_rdt != null && ErrorHandler.Succeeded(_rdt.GetRunningDocumentsEnum(out IEnumRunningDocuments enumDocs)) && enumDocs != null)
            {
                uint[] cookies = new uint[1];
                while (enumDocs.Next(1, cookies, out uint fetched) == VSConstants.S_OK && fetched == 1)
                {
                    if (TryGetDocumentInfo(cookies[0], out string? path, out bool isDirty) && isDirty && path != null)
                    {
                        nextDirty.Add(path);
                    }
                }
            }

            foreach (string captionDirtyPath in CollectDirtyFrameFiles(_serviceProvider))
            {
                nextDirty.Add(captionDirtyPath);
            }

            bool changed;
            IReadOnlyList<string> snapshot;
            lock (_sync)
            {
                changed = !_dirtyFiles.SetEquals(nextDirty);
                _dirtyFiles.Clear();
                foreach (string p in nextDirty)
                {
                    _dirtyFiles.Add(p);
                }
                snapshot = _dirtyFiles.OrderBy(p => p, StringComparer.OrdinalIgnoreCase).ToArray();
            }

            if (changed)
            {
                DirtyFilesChanged?.Invoke(snapshot);
            }
            return alwaysReturnCurrent ? snapshot : Array.Empty<string>();
        }

        private bool TryGetDocumentInfo(uint docCookie, out string? normalizedPath, out bool isDirty)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            normalizedPath = null;
            isDirty = false;

            if (_rdt == null)
                return false;

            IntPtr punkDocData = IntPtr.Zero;
            try
            {
                int hr = _rdt.GetDocumentInfo(
                    docCookie,
                    out _,
                    out _,
                    out _,
                    out string mkDocument,
                    out IVsHierarchy hierarchy,
                    out uint itemId,
                    out punkDocData);

                if (ErrorHandler.Failed(hr))
                    return false;

                string? resolvedPath = VsTwinCatBridge.ResolveOwningTwinCatFile(mkDocument, hierarchy, itemId, out _);
                if (string.IsNullOrWhiteSpace(resolvedPath) || !IsTrackedTwinCatFile(resolvedPath))
                    return false;

                normalizedPath = NormalizePath(resolvedPath!);

                if (punkDocData != IntPtr.Zero)
                {
                    isDirty = IsDocDataDirty(punkDocData);
                }

                return true;
            }
            catch
            {
                return false;
            }
            finally
            {
                if (punkDocData != IntPtr.Zero)
                {
                    Marshal.Release(punkDocData);
                }
            }
        }

        internal static bool IsDocDataDirty(IntPtr punkDocData)
        {
            if (punkDocData == IntPtr.Zero)
                return false;

            try
            {
                object docData = Marshal.GetObjectForIUnknown(punkDocData);
                if (docData is IVsPersistDocData persistDocData)
                {
                    if (ErrorHandler.Succeeded(persistDocData.IsDocDataDirty(out int pfDirty)) && pfDirty != 0)
                    {
                        return true;
                    }
                }
                if (docData is IPersistFileFormat persistFileFormat)
                {
                    if (ErrorHandler.Succeeded(persistFileFormat.IsDirty(out int pfIsDirty)) && pfIsDirty != 0)
                    {
                        return true;
                    }
                }
            }
            catch
            {
                // Ignore COM exceptions from custom TwinCAT DocData implementations
            }
            return false;
        }

        internal static bool HasDirtyCaptionMarker(string? caption)
        {
            if (string.IsNullOrWhiteSpace(caption))
                return false;

            string trimmed = caption!.Trim();
            while (trimmed.EndsWith("]", StringComparison.Ordinal))
            {
                int openIdx = trimmed.LastIndexOf('[');
                if (openIdx <= 0)
                    break;
                trimmed = trimmed.Substring(0, openIdx).TrimEnd();
            }
            return trimmed.EndsWith("*", StringComparison.Ordinal);
        }

        internal static HashSet<string> CollectDirtyFrameFiles(IServiceProvider serviceProvider)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var dirty = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                var shell = serviceProvider.GetService(typeof(SVsUIShell)) as IVsUIShell;
                if (shell == null || ErrorHandler.Failed(shell.GetDocumentWindowEnum(out IEnumWindowFrames enumFrames)) || enumFrames == null)
                    return dirty;

                var frames = new IVsWindowFrame[1];
                while (enumFrames.Next(1, frames, out uint fetched) == VSConstants.S_OK && fetched == 1)
                {
                    var frame = frames[0];
                    if (frame == null)
                        continue;

                    string? caption = null;
                    string? ownerCaption = null;
                    try
                    {
                        if (ErrorHandler.Succeeded(frame.GetProperty((int)__VSFPROPID.VSFPROPID_Caption, out object cObj)) && cObj is string cs)
                            caption = cs;
                    }
                    catch { }
                    try
                    {
                        if (ErrorHandler.Succeeded(frame.GetProperty((int)__VSFPROPID.VSFPROPID_OwnerCaption, out object oObj)) && oObj is string os)
                            ownerCaption = os;
                    }
                    catch { }

                    if (!HasDirtyCaptionMarker(caption) && !HasDirtyCaptionMarker(ownerCaption))
                        continue;

                    string? mkDoc = null;
                    try
                    {
                        if (ErrorHandler.Succeeded(frame.GetProperty((int)__VSFPROPID.VSFPROPID_pszMkDocument, out object mkObj)) && mkObj is string ms)
                            mkDoc = ms;
                    }
                    catch { }

                    IVsHierarchy? hierarchy = null;
                    uint itemId = VSConstants.VSITEMID_NIL;
                    try
                    {
                        if (ErrorHandler.Succeeded(frame.GetProperty((int)__VSFPROPID.VSFPROPID_Hierarchy, out object hObj)))
                            hierarchy = hObj as IVsHierarchy;
                    }
                    catch { }
                    try
                    {
                        if (ErrorHandler.Succeeded(frame.GetProperty((int)__VSFPROPID.VSFPROPID_ItemID, out object idObj)) && idObj != null)
                            itemId = unchecked((uint)Convert.ToInt32(idObj));
                    }
                    catch { }

                    string? resolved = VsTwinCatBridge.ResolveOwningTwinCatFile(mkDoc, hierarchy, itemId, out _);
                    if (!string.IsNullOrWhiteSpace(resolved) && IsTrackedTwinCatFile(resolved))
                    {
                        dirty.Add(NormalizePath(resolved!));
                    }
                }
            }
            catch
            {
                // Ignore transient errors while enumerating IDE document frames
            }
            return dirty;
        }

        private void UpdateDirtyPath(string normalizedPath, bool isDirty)
        {
            bool changed;
            IReadOnlyList<string> snapshot;
            lock (_sync)
            {
                changed = isDirty
                    ? _dirtyFiles.Add(normalizedPath)
                    : _dirtyFiles.Remove(normalizedPath);
                if (!changed)
                    return;
                snapshot = _dirtyFiles.OrderBy(p => p, StringComparer.OrdinalIgnoreCase).ToArray();
            }

            DirtyFilesChanged?.Invoke(snapshot);
        }

        public static bool IsTrackedTwinCatFile(string? path)
        {
            return TwinCatConstants.IsSupportedSourceFile(path);
        }

        public static bool IsTrackedTwinCatOrProjectFile(string? path)
        {
            if (string.IsNullOrWhiteSpace(path))
                return false;
            if (TwinCatConstants.IsSupportedSourceFile(path))
                return true;
            return path!.EndsWith(".plcproj", StringComparison.OrdinalIgnoreCase);
        }

        private void RaiseProjectFilesChanged(IEnumerable<string?>? rawPaths)
        {
            if (_disposed || rawPaths == null)
                return;

            var unique = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string? raw in rawPaths)
            {
                if (string.IsNullOrWhiteSpace(raw))
                    continue;
                string? stripped = VsTwinCatBridge.StripUriOrMonikerFragment(raw, out _);
                string candidate = !string.IsNullOrWhiteSpace(stripped) ? stripped! : raw!;
                if (!IsTrackedTwinCatOrProjectFile(candidate))
                    continue;
                string norm = NormalizePath(candidate);
                if (!string.IsNullOrWhiteSpace(norm))
                {
                    unique.Add(norm);
                }
            }

            if (unique.Count == 0)
                return;

            ProjectFilesChanged?.Invoke(unique.ToArray());
        }

        public static string NormalizePath(string path)
        {
            if (string.IsNullOrWhiteSpace(path))
                return string.Empty;

            string cleaned = path.Replace('/', '\\');
            if (cleaned.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
            {
                cleaned = @"\\" + cleaned.Substring(8);
            }
            else if (cleaned.StartsWith(@"\\?\", StringComparison.OrdinalIgnoreCase))
            {
                cleaned = cleaned.Substring(4);
            }

            try
            {
                cleaned = Path.GetFullPath(cleaned);
            }
            catch
            {
                // Keep cleaned path as-is if GetFullPath rejects malformed input
            }

            if (cleaned.IndexOf('~') >= 0)
            {
                string? expanded = TryExpandLongPath(cleaned);
                if (!string.IsNullOrWhiteSpace(expanded))
                {
                    cleaned = expanded!;
                    if (cleaned.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
                    {
                        cleaned = @"\\" + cleaned.Substring(8);
                    }
                    else if (cleaned.StartsWith(@"\\?\", StringComparison.OrdinalIgnoreCase))
                    {
                        cleaned = cleaned.Substring(4);
                    }
                }
            }

            try
            {
                string root = Path.GetPathRoot(cleaned) ?? string.Empty;
                if (cleaned.Length > root.Length)
                {
                    cleaned = cleaned.TrimEnd('\\');
                }
            }
            catch
            {
                if (cleaned.Length > 3)
                {
                    cleaned = cleaned.TrimEnd('\\');
                }
            }

            return cleaned;
        }

        private static string? TryExpandLongPath(string path)
        {
            try
            {
                var sb = new System.Text.StringBuilder(Math.Max(260, path.Length + 64));
                uint len = GetLongPathNameW(path, sb, (uint)sb.Capacity);
                if (len == 0)
                    return null;
                if (len >= sb.Capacity)
                {
                    sb.Capacity = (int)len + 1;
                    len = GetLongPathNameW(path, sb, (uint)sb.Capacity);
                    if (len == 0 || len >= sb.Capacity)
                        return null;
                }
                return sb.ToString();
            }
            catch
            {
                return null;
            }
        }

        #region IVsRunningDocTableEvents3

        public int OnAfterFirstDocumentLock(uint docCookie, uint dwRDTLockType, uint dwReadLocksRemaining, uint dwEditLocksRemaining)
            => VSConstants.S_OK;

        public int OnBeforeLastDocumentUnlock(uint docCookie, uint dwRDTLockType, uint dwReadLocksRemaining, uint dwEditLocksRemaining)
            => VSConstants.S_OK;

        public int OnAfterLastDocumentUnlock(uint docCookie, uint dwRDTLockType, uint dwReadLocksRemaining, uint dwEditLocksRemaining)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (dwEditLocksRemaining == 0 && !_disposed)
            {
                // Rescan entire RDT so multi-cookie .TcPOU tabs and "Don't Save" closes never leave stale `*`.
                ScanOpenDocumentsOnUiThread();
                ScheduleDeferredRescan();
            }
            return VSConstants.S_OK;
        }

        private void ScheduleDeferredRescan()
        {
            if (_disposed)
                return;
            if (Interlocked.Exchange(ref _deferredScanQueued, 1) != 0)
                return;

            var dispatcher = Application.Current?.Dispatcher;
            if (dispatcher != null && !dispatcher.HasShutdownStarted)
            {
                _ = dispatcher.BeginInvoke(
                    DispatcherPriority.Background,
                    new Action(() =>
                    {
                        Interlocked.Exchange(ref _deferredScanQueued, 0);
                        if (_disposed)
                            return;
                        try
                        {
                            ThreadHelper.ThrowIfNotOnUIThread();
                            ScanOpenDocumentsOnUiThread();
                        }
                        catch
                        {
                            // Ignore transient teardown errors
                        }
                    }));
            }
            else
            {
                _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
                {
                    try
                    {
                        await Task.Yield();
                        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                        Interlocked.Exchange(ref _deferredScanQueued, 0);
                        if (!_disposed)
                        {
                            ScanOpenDocumentsOnUiThread();
                        }
                    }
                    catch
                    {
                        Interlocked.Exchange(ref _deferredScanQueued, 0);
                    }
                });
            }
        }

        public int OnAfterSave(uint docCookie)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (_disposed)
                return VSConstants.S_OK;

            if (TryGetDocumentInfo(docCookie, out string? path, out bool isDirty) && path != null)
            {
                if (isDirty)
                {
                    UpdateDirtyPath(path, true);
                }
                else
                {
                    ScanOpenDocumentsOnUiThread();
                }
                DocumentSaved?.Invoke(path);
            }
            else
            {
                ScanOpenDocumentsOnUiThread();
            }
            return VSConstants.S_OK;
        }

        public int OnAfterAttributeChange(uint docCookie, uint grfAttribs)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (_disposed)
                return VSConstants.S_OK;

            if ((grfAttribs & (uint)__VSRDTATTRIB.RDTA_DocDataIsDirty) != 0)
            {
                if (TryGetDocumentInfo(docCookie, out string? path, out bool isDirty) && path != null && isDirty)
                {
                    UpdateDirtyPath(path, true);
                }
                else
                {
                    ScanOpenDocumentsOnUiThread();
                }
            }
            return VSConstants.S_OK;
        }

        public int OnAfterAttributeChangeEx(
            uint docCookie,
            uint grfAttribs,
            IVsHierarchy pHierOld,
            uint itemidOld,
            string pszMkDocumentOld,
            IVsHierarchy pHierNew,
            uint itemidNew,
            string pszMkDocumentNew)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (_disposed)
                return VSConstants.S_OK;

            bool needsRescan = false;
            if ((grfAttribs & ((uint)__VSRDTATTRIB.RDTA_DocDataIsDirty | (uint)__VSRDTATTRIB.RDTA_DocDataReloaded)) != 0)
            {
                if ((grfAttribs & (uint)__VSRDTATTRIB.RDTA_DocDataIsDirty) != 0 &&
                    TryGetDocumentInfo(docCookie, out string? path, out bool isDirty) &&
                    path != null &&
                    isDirty)
                {
                    UpdateDirtyPath(path, true);
                }
                else
                {
                    needsRescan = true;
                }
            }
            if ((grfAttribs & (uint)__VSRDTATTRIB.RDTA_MkDocument) != 0)
            {
                needsRescan = true;
            }
            if (needsRescan)
            {
                ScanOpenDocumentsOnUiThread();
            }
            return VSConstants.S_OK;
        }

        public int OnBeforeDocumentWindowShow(uint docCookie, int fFirstShow, IVsWindowFrame pFrame)
        {
            if (!_disposed)
                ScheduleDeferredRescan();
            return VSConstants.S_OK;
        }

        public int OnAfterDocumentWindowHide(uint docCookie, IVsWindowFrame pFrame)
        {
            if (!_disposed)
                ScheduleDeferredRescan();
            return VSConstants.S_OK;
        }

        public int OnBeforeSave(uint docCookie)
            => VSConstants.S_OK;

        #endregion

        #region IVsTrackProjectDocumentsEvents2

        public int OnQueryAddFiles(IVsProject pProject, int cFiles, string[] rgpszMkDocuments, VSQUERYADDFILEFLAGS[] rgFlags, VSQUERYADDFILERESULTS[] pSummaryResult, VSQUERYADDFILERESULTS[] rgResults)
        {
            if (pSummaryResult != null && pSummaryResult.Length > 0)
                pSummaryResult[0] = VSQUERYADDFILERESULTS.VSQUERYADDFILERESULTS_AddOK;
            if (rgResults != null)
            {
                for (int i = 0; i < rgResults.Length; i++)
                    rgResults[i] = VSQUERYADDFILERESULTS.VSQUERYADDFILERESULTS_AddOK;
            }
            return VSConstants.S_OK;
        }

        public int OnAfterAddFilesEx(int cProjects, int cFiles, IVsProject[] rgpProjects, int[] rgFirstIndices, string[] rgpszMkDocuments, VSADDFILEFLAGS[] rgFlags)
        {
            RaiseProjectFilesChanged(rgpszMkDocuments);
            return VSConstants.S_OK;
        }

        public int OnAfterAddDirectoriesEx(int cProjects, int cDirectories, IVsProject[] rgpProjects, int[] rgFirstIndices, string[] rgpszMkDocuments, VSADDDIRECTORYFLAGS[] rgFlags)
            => VSConstants.S_OK;

        public int OnAfterRemoveFiles(int cProjects, int cFiles, IVsProject[] rgpProjects, int[] rgFirstIndices, string[] rgpszMkDocuments, VSREMOVEFILEFLAGS[] rgFlags)
        {
            RaiseProjectFilesChanged(rgpszMkDocuments);
            if (!_disposed)
                ScheduleDeferredRescan();
            return VSConstants.S_OK;
        }

        public int OnAfterRemoveDirectories(int cProjects, int cDirectories, IVsProject[] rgpProjects, int[] rgFirstIndices, string[] rgpszMkDocuments, VSREMOVEDIRECTORYFLAGS[] rgFlags)
            => VSConstants.S_OK;

        public int OnQueryRenameFiles(IVsProject pProject, int cFiles, string[] rgszMkOldNames, string[] rgszMkNewNames, VSQUERYRENAMEFILEFLAGS[] rgFlags, VSQUERYRENAMEFILERESULTS[] pSummaryResult, VSQUERYRENAMEFILERESULTS[] rgResults)
        {
            if (pSummaryResult != null && pSummaryResult.Length > 0)
                pSummaryResult[0] = VSQUERYRENAMEFILERESULTS.VSQUERYRENAMEFILERESULTS_RenameOK;
            if (rgResults != null)
            {
                for (int i = 0; i < rgResults.Length; i++)
                    rgResults[i] = VSQUERYRENAMEFILERESULTS.VSQUERYRENAMEFILERESULTS_RenameOK;
            }
            return VSConstants.S_OK;
        }

        public int OnAfterRenameFiles(int cProjects, int cFiles, IVsProject[] rgpProjects, int[] rgFirstIndices, string[] rgszMkOldNames, string[] rgszMkNewNames, VSRENAMEFILEFLAGS[] rgFlags)
        {
            var combined = new List<string?>();
            if (rgszMkOldNames != null) combined.AddRange(rgszMkOldNames);
            if (rgszMkNewNames != null) combined.AddRange(rgszMkNewNames);
            RaiseProjectFilesChanged(combined);
            if (!_disposed)
                ScheduleDeferredRescan();
            return VSConstants.S_OK;
        }

        public int OnQueryRenameDirectories(IVsProject pProject, int cDirs, string[] rgszMkOldNames, string[] rgszMkNewNames, VSQUERYRENAMEDIRECTORYFLAGS[] rgFlags, VSQUERYRENAMEDIRECTORYRESULTS[] pSummaryResult, VSQUERYRENAMEDIRECTORYRESULTS[] rgResults)
        {
            if (pSummaryResult != null && pSummaryResult.Length > 0)
                pSummaryResult[0] = VSQUERYRENAMEDIRECTORYRESULTS.VSQUERYRENAMEDIRECTORYRESULTS_RenameOK;
            if (rgResults != null)
            {
                for (int i = 0; i < rgResults.Length; i++)
                    rgResults[i] = VSQUERYRENAMEDIRECTORYRESULTS.VSQUERYRENAMEDIRECTORYRESULTS_RenameOK;
            }
            return VSConstants.S_OK;
        }

        public int OnAfterRenameDirectories(int cProjects, int cDirs, IVsProject[] rgpProjects, int[] rgFirstIndices, string[] rgszMkOldNames, string[] rgszMkNewNames, VSRENAMEDIRECTORYFLAGS[] rgFlags)
            => VSConstants.S_OK;

        public int OnQueryAddDirectories(IVsProject pProject, int cDirectories, string[] rgpszMkDocuments, VSQUERYADDDIRECTORYFLAGS[] rgFlags, VSQUERYADDDIRECTORYRESULTS[] pSummaryResult, VSQUERYADDDIRECTORYRESULTS[] rgResults)
        {
            if (pSummaryResult != null && pSummaryResult.Length > 0)
                pSummaryResult[0] = VSQUERYADDDIRECTORYRESULTS.VSQUERYADDDIRECTORYRESULTS_AddOK;
            if (rgResults != null)
            {
                for (int i = 0; i < rgResults.Length; i++)
                    rgResults[i] = VSQUERYADDDIRECTORYRESULTS.VSQUERYADDDIRECTORYRESULTS_AddOK;
            }
            return VSConstants.S_OK;
        }

        public int OnQueryRemoveFiles(IVsProject pProject, int cFiles, string[] rgpszMkDocuments, VSQUERYREMOVEFILEFLAGS[] rgFlags, VSQUERYREMOVEFILERESULTS[] pSummaryResult, VSQUERYREMOVEFILERESULTS[] rgResults)
        {
            if (pSummaryResult != null && pSummaryResult.Length > 0)
                pSummaryResult[0] = VSQUERYREMOVEFILERESULTS.VSQUERYREMOVEFILERESULTS_RemoveOK;
            if (rgResults != null)
            {
                for (int i = 0; i < rgResults.Length; i++)
                    rgResults[i] = VSQUERYREMOVEFILERESULTS.VSQUERYREMOVEFILERESULTS_RemoveOK;
            }
            return VSConstants.S_OK;
        }

        public int OnQueryRemoveDirectories(IVsProject pProject, int cDirectories, string[] rgpszMkDocuments, VSQUERYREMOVEDIRECTORYFLAGS[] rgFlags, VSQUERYREMOVEDIRECTORYRESULTS[] pSummaryResult, VSQUERYREMOVEDIRECTORYRESULTS[] rgResults)
        {
            if (pSummaryResult != null && pSummaryResult.Length > 0)
                pSummaryResult[0] = VSQUERYREMOVEDIRECTORYRESULTS.VSQUERYREMOVEDIRECTORYRESULTS_RemoveOK;
            if (rgResults != null)
            {
                for (int i = 0; i < rgResults.Length; i++)
                    rgResults[i] = VSQUERYREMOVEDIRECTORYRESULTS.VSQUERYREMOVEDIRECTORYRESULTS_RemoveOK;
            }
            return VSConstants.S_OK;
        }

        public int OnAfterSccStatusChanged(int cProjects, int cFiles, IVsProject[] rgpProjects, int[] rgFirstIndices, string[] rgpszMkDocuments, uint[] rgdwSccStatus)
            => VSConstants.S_OK;

        #endregion

        public void Dispose()
        {
            if (_disposed)
                return;
            _disposed = true;
            _pollingActive = false;

            DirtyFilesChanged = null;
            DocumentSaved = null;
            ProjectFilesChanged = null;

            var timer = _pollTimer;
            _pollTimer = null;
            if (timer != null)
            {
                timer.Tick -= OnPollTimerTick;
                if (ThreadHelper.CheckAccess())
                {
                    try { timer.Stop(); } catch { }
                }
                else
                {
                    _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
                    {
                        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                        try { timer.Stop(); } catch { }
                    });
                }
            }

            var rdt = _rdt;
            uint cookie = _rdtCookie;
            _rdt = null;
            _rdtCookie = 0;

            var trackDocs = _trackProjectDocs;
            uint trackCookie = _trackProjectDocsCookie;
            _trackProjectDocs = null;
            _trackProjectDocsCookie = 0;

            if ((rdt != null && cookie != 0) || (trackDocs != null && trackCookie != 0))
            {
                if (ThreadHelper.CheckAccess())
                {
                    if (rdt != null && cookie != 0)
                    {
                        try { rdt.UnadviseRunningDocTableEvents(cookie); } catch { }
                    }
                    if (trackDocs != null && trackCookie != 0)
                    {
                        try { trackDocs.UnadviseTrackProjectDocumentsEvents(trackCookie); } catch { }
                    }
                }
                else
                {
                    _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
                    {
                        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                        if (rdt != null && cookie != 0)
                        {
                            try { rdt.UnadviseRunningDocTableEvents(cookie); } catch { }
                        }
                        if (trackDocs != null && trackCookie != 0)
                        {
                            try { trackDocs.UnadviseTrackProjectDocumentsEvents(trackCookie); } catch { }
                        }
                    });
                }
            }
        }
    }
}
