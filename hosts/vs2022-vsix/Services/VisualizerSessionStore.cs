using System;
using System.IO;
using System.Threading.Tasks;
using Microsoft.VisualStudio;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Newtonsoft.Json.Linq;

namespace TwinCAT.CodeVisualizer.Vsix.Services
{
    internal enum SolutionChangeKind
    {
        Closed,
        Opened
    }

    /// <summary>
    /// Package-scoped session state shared across DocumentLikeTool tab close/reopen cycles.
    /// Keeps the Rust sidecar process (~1.2 MB Private) and latest Canvas JSON v2 snapshot alive
    /// until the Solution closes/changes or Visual Studio exits.
    /// </summary>
    internal sealed class VisualizerSessionStore : IVsSolutionEvents, IDisposable
    {
        private readonly object _sync = new object();
        private CoreSidecarClient? _sidecar;
        private IVsSolution? _solution;
        private uint _solutionEventsCookie;
        private string _currentWorkspacePath = string.Empty;
        private bool _workspaceLoaded;
        private JToken? _lastSummary;
        private string? _lastCanvasSnapshotJson;
        private string _lastSnapshotWorkspacePath = string.Empty;
        private Task _pendingUnloadTask = Task.CompletedTask;
        private volatile bool _disposed;

        public event Action<string>? SidecarRawMessageReceived;
        public event Action<SolutionChangeKind>? SolutionChanged;
        public event Action? SidecarExited;

        public CoreSidecarClient? Sidecar
        {
            get
            {
                lock (_sync)
                {
                    return _sidecar;
                }
            }
        }

        public string CurrentWorkspacePath
        {
            get
            {
                lock (_sync)
                {
                    return _currentWorkspacePath;
                }
            }
            set
            {
                lock (_sync)
                {
                    _currentWorkspacePath = value ?? string.Empty;
                }
            }
        }

        public bool WorkspaceLoaded
        {
            get
            {
                lock (_sync)
                {
                    return _workspaceLoaded;
                }
            }
            set
            {
                lock (_sync)
                {
                    _workspaceLoaded = value;
                }
            }
        }

        public JToken? LastSummary
        {
            get
            {
                lock (_sync)
                {
                    return _lastSummary;
                }
            }
            set
            {
                lock (_sync)
                {
                    _lastSummary = value;
                }
            }
        }

        public Task WaitPendingUnloadAsync()
        {
            Task task;
            lock (_sync)
            {
                task = _pendingUnloadTask;
            }
            return task;
        }

        public void EnsureSolutionEventsAdvised(IServiceProvider serviceProvider)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (_disposed || _solutionEventsCookie != 0)
                return;

            var solution = serviceProvider.GetService(typeof(SVsSolution)) as IVsSolution;
            if (solution == null)
                return;

            if (ErrorHandler.Succeeded(solution.AdviseSolutionEvents(this, out uint cookie)))
            {
                _solution = solution;
                _solutionEventsCookie = cookie;
            }
        }

        public CoreSidecarClient? EnsureSidecarStarted(out string? errorMessage, out bool wasRestarted)
        {
            errorMessage = null;
            wasRestarted = false;
            lock (_sync)
            {
                if (_disposed)
                    return null;

                if (_sidecar != null && _sidecar.IsRunning)
                    return _sidecar;

                try
                {
                    if (_sidecar != null)
                    {
                        wasRestarted = true;
                        _workspaceLoaded = false;
                        _lastSummary = null;
                        DisposeSidecarLocked();
                    }

                    string extDir = TwinCatConstants.GetExtensionDirectory();
                    string sidecarPath = Path.Combine(extDir, "CoreBin", "tc-visualizer-core.exe");
                    var client = new CoreSidecarClient(sidecarPath);
                    client.RawMessageReceived += OnSidecarRawMessage;
                    client.Exited += () => OnSidecarExited(client);
                    _sidecar = client;
                    return client;
                }
                catch (Exception ex)
                {
                    _sidecar = null;
                    errorMessage = ex.Message;
                    return null;
                }
            }
        }

        private void DisposeSidecarLocked()
        {
            var old = _sidecar;
            _sidecar = null;
            if (old != null)
            {
                try { old.RawMessageReceived -= OnSidecarRawMessage; } catch { }
                try { old.Dispose(); } catch { }
            }
        }

        private void OnSidecarRawMessage(string json)
        {
            if (_disposed)
                return;

            var handler = SidecarRawMessageReceived;
            handler?.Invoke(json);
        }

        private void OnSidecarExited(CoreSidecarClient client)
        {
            bool wasCurrent;
            lock (_sync)
            {
                wasCurrent = ReferenceEquals(_sidecar, client);
                if (wasCurrent)
                {
                    _workspaceLoaded = false;
                    _lastSummary = null;
                }
            }

            if (wasCurrent && !_disposed)
            {
                SidecarExited?.Invoke();
            }
        }

        public void SaveSnapshot(string json, string workspacePath)
        {
            if (string.IsNullOrWhiteSpace(json) || string.IsNullOrWhiteSpace(workspacePath))
                return;

            string norm = RdtDocumentTracker.NormalizePath(workspacePath);
            lock (_sync)
            {
                if (_disposed)
                    return;
                _lastCanvasSnapshotJson = json;
                _lastSnapshotWorkspacePath = norm;
            }
        }

        public string? GetSnapshotForWorkspace(string workspacePath)
        {
            if (string.IsNullOrWhiteSpace(workspacePath))
                return null;

            string norm = RdtDocumentTracker.NormalizePath(workspacePath);
            lock (_sync)
            {
                if (string.IsNullOrWhiteSpace(_lastCanvasSnapshotJson) ||
                    string.IsNullOrWhiteSpace(_lastSnapshotWorkspacePath))
                {
                    return null;
                }

                return string.Equals(_lastSnapshotWorkspacePath, norm, StringComparison.OrdinalIgnoreCase)
                    ? _lastCanvasSnapshotJson
                    : null;
            }
        }

        public void EnsureWorkspaceMatches(string workspacePath)
        {
            string norm = string.IsNullOrWhiteSpace(workspacePath)
                ? string.Empty
                : RdtDocumentTracker.NormalizePath(workspacePath);
            lock (_sync)
            {
                if (string.IsNullOrEmpty(norm) ||
                    (!string.IsNullOrEmpty(_lastSnapshotWorkspacePath) &&
                     !string.Equals(_lastSnapshotWorkspacePath, norm, StringComparison.OrdinalIgnoreCase)))
                {
                    _lastCanvasSnapshotJson = null;
                    _lastSnapshotWorkspacePath = string.Empty;
                }
            }
        }

        public void ClearSnapshot()
        {
            lock (_sync)
            {
                _lastCanvasSnapshotJson = null;
                _lastSnapshotWorkspacePath = string.Empty;
            }
        }

        private void ResetForSolutionChange()
        {
            lock (_sync)
            {
                _currentWorkspacePath = string.Empty;
                _workspaceLoaded = false;
                _lastSummary = null;
                _lastCanvasSnapshotJson = null;
                _lastSnapshotWorkspacePath = string.Empty;
            }
        }

        #region IVsSolutionEvents

        public int OnAfterOpenProject(IVsHierarchy pHierarchy, int fAdded) => VSConstants.S_OK;
        public int OnQueryCloseProject(IVsHierarchy pHierarchy, int fRemoving, ref int pfCancel) => VSConstants.S_OK;
        public int OnBeforeCloseProject(IVsHierarchy pHierarchy, int fRemoved) => VSConstants.S_OK;
        public int OnAfterLoadProject(IVsHierarchy pStubHierarchy, IVsHierarchy pRealHierarchy) => VSConstants.S_OK;
        public int OnQueryUnloadProject(IVsHierarchy pRealHierarchy, ref int pfCancel) => VSConstants.S_OK;
        public int OnBeforeUnloadProject(IVsHierarchy pRealHierarchy, IVsHierarchy pStubHierarchy) => VSConstants.S_OK;

        public int OnAfterOpenSolution(object pUnkReserved, int fNewSolution)
        {
            ResetForSolutionChange();
            SolutionChanged?.Invoke(SolutionChangeKind.Opened);
            return VSConstants.S_OK;
        }

        public int OnQueryCloseSolution(object pUnkReserved, ref int pfCancel) => VSConstants.S_OK;

        public int OnBeforeCloseSolution(object pUnkReserved)
        {
            ResetForSolutionChange();
            return VSConstants.S_OK;
        }

        public int OnAfterCloseSolution(object pUnkReserved)
        {
            ResetForSolutionChange();
            var handler = SolutionChanged;
            if (handler == null)
            {
                // Tab is closed: dispose sidecar immediately to release OS folder handles and return RAM to 0 MB.
                CoreSidecarClient? sidecarToDispose;
                lock (_sync)
                {
                    sidecarToDispose = _sidecar;
                    _sidecar = null;
                }
                if (sidecarToDispose != null)
                {
                    try { sidecarToDispose.RawMessageReceived -= OnSidecarRawMessage; } catch { }
                    try { sidecarToDispose.Dispose(); } catch { }
                }
                return VSConstants.S_OK;
            }

            CoreSidecarClient? activeSidecar;
            lock (_sync)
            {
                activeSidecar = _sidecar;
                if (activeSidecar != null && activeSidecar.IsRunning)
                {
                    var captured = activeSidecar;
                    _pendingUnloadTask = Task.Run(async () =>
                    {
                        try
                        {
                            await captured.CallAsync("workspace/unload", new { }, TimeSpan.FromSeconds(5))
                                .ConfigureAwait(false);
                        }
                        catch
                        {
                            bool shouldDispose = false;
                            lock (_sync)
                            {
                                if (ReferenceEquals(_sidecar, captured) && !_disposed)
                                {
                                    _sidecar = null;
                                    _currentWorkspacePath = string.Empty;
                                    _workspaceLoaded = false;
                                    _lastSummary = null;
                                    _lastCanvasSnapshotJson = null;
                                    _lastSnapshotWorkspacePath = string.Empty;
                                    shouldDispose = true;
                                }
                            }

                            if (shouldDispose)
                            {
                                try { captured.RawMessageReceived -= OnSidecarRawMessage; } catch { }
                                try { captured.Dispose(); } catch { }
                                if (!_disposed)
                                {
                                    SidecarExited?.Invoke();
                                }
                            }
                        }
                    });
                }
            }

            handler.Invoke(SolutionChangeKind.Closed);
            return VSConstants.S_OK;
        }

        #endregion

        public void Dispose()
        {
            CoreSidecarClient? sidecarToDispose;
            IVsSolution? solution;
            uint cookie;

            lock (_sync)
            {
                if (_disposed)
                    return;
                _disposed = true;
                sidecarToDispose = _sidecar;
                _sidecar = null;
                solution = _solution;
                cookie = _solutionEventsCookie;
                _solution = null;
                _solutionEventsCookie = 0;
                _currentWorkspacePath = string.Empty;
                _workspaceLoaded = false;
                _lastSummary = null;
                _lastCanvasSnapshotJson = null;
                _lastSnapshotWorkspacePath = string.Empty;
            }

            SidecarRawMessageReceived = null;
            SolutionChanged = null;
            SidecarExited = null;

            if (solution != null && cookie != 0)
            {
                if (ThreadHelper.CheckAccess())
                {
                    try { solution.UnadviseSolutionEvents(cookie); } catch { }
                }
                else
                {
                    _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
                    {
                        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                        try { solution.UnadviseSolutionEvents(cookie); } catch { }
                    });
                }
            }

            if (sidecarToDispose != null)
            {
                try { sidecarToDispose.RawMessageReceived -= OnSidecarRawMessage; } catch { }
                sidecarToDispose.Dispose();
            }
        }
    }
}
