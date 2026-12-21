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
    /// Tracks Visual Studio Running Document Table (RDT) dirty state and save events for TwinCAT
    /// source files without touching XML parsers or the Automation Interface during typing.
    /// </summary>
    public sealed class RdtDocumentTracker : IVsRunningDocTableEvents3, IDisposable
    {
        private readonly IServiceProvider _serviceProvider;
        private readonly object _sync = new object();
        private readonly HashSet<string> _dirtyFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        private IVsRunningDocumentTable? _rdt;
        private uint _rdtCookie;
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
                if (_rdt == null)
                    return;

                int hr = _rdt.AdviseRunningDocTableEvents(this, out _rdtCookie);
                if (ErrorHandler.Failed(hr))
                {
                    _rdt = null;
                    _rdtCookie = 0;
                    return;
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
                    object docData = Marshal.GetObjectForIUnknown(punkDocData);
                    if (docData is IVsPersistDocData persistDocData)
                    {
                        if (ErrorHandler.Succeeded(persistDocData.IsDocDataDirty(out int pfDirty)))
                        {
                            isDirty = pfDirty != 0;
                        }
                    }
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
            => VSConstants.S_OK;

        public int OnAfterDocumentWindowHide(uint docCookie, IVsWindowFrame pFrame)
            => VSConstants.S_OK;

        public int OnBeforeSave(uint docCookie)
            => VSConstants.S_OK;

        #endregion

        public void Dispose()
        {
            if (_disposed)
                return;
            _disposed = true;

            DirtyFilesChanged = null;
            DocumentSaved = null;

            var rdt = _rdt;
            uint cookie = _rdtCookie;
            _rdt = null;
            _rdtCookie = 0;

            if (rdt != null && cookie != 0)
            {
                if (ThreadHelper.CheckAccess())
                {
                    try { rdt.UnadviseRunningDocTableEvents(cookie); } catch { }
                }
                else
                {
                    _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
                    {
                        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                        try { rdt.UnadviseRunningDocTableEvents(cookie); } catch { }
                    });
                }
            }
        }
    }
}
