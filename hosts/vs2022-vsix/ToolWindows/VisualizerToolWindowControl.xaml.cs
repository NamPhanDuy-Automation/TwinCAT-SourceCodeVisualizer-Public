using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using Microsoft.VisualStudio.PlatformUI;
using Microsoft.VisualStudio.Shell;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Microsoft.Win32;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using TwinCAT.CodeVisualizer.Vsix.Services;

namespace TwinCAT.CodeVisualizer.Vsix.ToolWindows
{
    public partial class VisualizerToolWindowControl : UserControl, IDisposable
    {
        private const string VirtualHost = "twincat-visualizer.local";
        private const long MaxCanvasFileBytes = 32L * 1024 * 1024;
        private const int RestoreFlushTimeoutMs = 2000;

        private static readonly HashSet<string> AllowedSidecarMethods = new HashSet<string>(StringComparer.Ordinal)
        {
            "workspace/getOverview",
            "symbol/getOutline",
            "symbol/resolveDefinition",
            "symbol/resolveParent",
            "symbol/inspectVariable",
            "graph/autoExpand",
            "graph/linkOpenWindows",
            "symbol/findReferences",
            "git/refresh",
            "symbol/toPhysicalLine"
        };

        private readonly CancellationTokenSource _initCts = new CancellationTokenSource();
        private readonly Queue<string> _pendingMessages = new Queue<string>();
        private readonly object _indexSync = new object();
        private readonly object _loadSync = new object();
        private readonly Dictionary<string, HashSet<string>> _fileToObjectIds =
            new Dictionary<string, HashSet<string>>(StringComparer.OrdinalIgnoreCase);
        private IReadOnlyList<string> _latestDirtyFiles = Array.Empty<string>();
        private string _lastSentDirtyKey = string.Empty;
        private IServiceProvider? _serviceProvider;
        private VisualizerSessionStore? _session;
        private bool _ownsSession;
        private VsTwinCatBridge? _bridge;
        private RdtDocumentTracker? _rdtTracker;
        private WebView2? _webView;
        private WebViewAirspaceGuard? _airspaceGuard;
        private volatile bool _isUiReady;
        private volatile bool _isWebViewReady;
        private bool _awaitingRestore;
        private CancellationTokenSource? _restoreFlushCts;
        private Task? _loadInFlight;
        private string _loadInFlightPath = string.Empty;
        private int _loadInFlightGen;
        private int _loadGeneration;
        private volatile bool _disposed;
        private Window? _trackedMainWindow;
        private CoreWebView2MemoryUsageTargetLevel _lastMemoryLevel = CoreWebView2MemoryUsageTargetLevel.Normal;

        public VisualizerToolWindowControl()
        {
            InitializeComponent();
            Loaded += OnControlLoaded;
            Unloaded += OnControlUnloaded;
            IsVisibleChanged += OnControlIsVisibleChanged;
            VSColorTheme.ThemeChanged += OnVsThemeChanged;
        }

        internal void AttachHost(IServiceProvider serviceProvider, VisualizerSessionStore sessionStore, bool ownsSession)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            _serviceProvider = serviceProvider;

            if (_session != null)
            {
                if (!ReferenceEquals(_session, sessionStore))
                {
                    Interlocked.Increment(ref _loadGeneration);
                }
                _session.SidecarRawMessageReceived -= OnSidecarRawMessage;
                _session.SolutionChanged -= OnSessionSolutionChanged;
                _session.SidecarExited -= OnSessionSidecarExited;
            }
            _session = sessionStore;
            _ownsSession = ownsSession;
            _session.SidecarRawMessageReceived += OnSidecarRawMessage;
            _session.SolutionChanged += OnSessionSolutionChanged;
            _session.SidecarExited += OnSessionSidecarExited;
            _session.EnsureSolutionEventsAdvised(serviceProvider);

            if (_bridge == null)
            {
                _bridge = new VsTwinCatBridge(serviceProvider);
                _bridge.DocumentFrameChanged += OnBridgeDocumentFrameChanged;
            }
            if (_rdtTracker == null)
            {
                _rdtTracker = new RdtDocumentTracker(serviceProvider);
                _rdtTracker.DirtyFilesChanged += OnRdtDirtyFilesChanged;
                _rdtTracker.DocumentSaved += OnRdtDocumentSaved;
                _rdtTracker.ProjectFilesChanged += OnRdtProjectFilesChanged;
            }
            _rdtTracker.SetPollingActive(IsVisible && !_disposed);
            _airspaceGuard?.AttachServiceProvider(serviceProvider);
        }

        private void PreviewSnapshot_PreviewMouseDown(object sender, MouseButtonEventArgs e)
        {
            _airspaceGuard?.HandleSnapshotPreviewMouseDown();
        }

        private void OnControlLoaded(object sender, RoutedEventArgs e)
        {
            if (_disposed)
                return;

            AttachMainWindowMemoryHooks();
            UpdateMemoryUsageTargetLevel();
            _rdtTracker?.SetPollingActive(IsVisible && !_disposed);
            if (IsVisible)
            {
                _rdtTracker?.RequestRescan();
            }
            StartWebViewOnce();
        }

        private void StartWebViewOnce()
        {
            if (_disposed || _webView != null)
                return;

            EnsureSidecar(out _);

            var wv = new WebView2
            {
                Margin = new Thickness(0),
                HorizontalAlignment = HorizontalAlignment.Stretch,
                VerticalAlignment = VerticalAlignment.Stretch,
                // Eliminate white HwndHost flash during initialization/swap (#1E1E1E)
                DefaultBackgroundColor = System.Drawing.Color.FromArgb(255, 30, 30, 30)
            };
            Panel.SetZIndex(wv, 2);
            _webView = wv;
            WebViewHostGrid.Children.Add(wv);

            _airspaceGuard?.Dispose();
            _airspaceGuard = new WebViewAirspaceGuard(
                WebViewHostGrid,
                wv,
                PreviewSnapshot,
                () => _isUiReady && _isWebViewReady && !_disposed && ReferenceEquals(_webView, wv));
            if (_serviceProvider != null)
            {
                _airspaceGuard.AttachServiceProvider(_serviceProvider);
            }

            _ = InitializeWebViewAsync(wv, _initCts.Token);
        }

        private void DisposeWebViewInstance(WebView2 wv)
        {
            try
            {
                if (wv.CoreWebView2 != null)
                {
                    wv.CoreWebView2.WebMessageReceived -= OnWebMessageReceived;
                    wv.CoreWebView2.NavigationStarting -= OnNavigationStarting;
                    wv.CoreWebView2.FrameNavigationStarting -= OnNavigationStarting;
                    wv.CoreWebView2.NewWindowRequested -= OnNewWindowRequested;
                    wv.CoreWebView2.PermissionRequested -= OnPermissionRequested;
                }
            }
            catch
            {
                // Ignore if CoreWebView2 is already disposed or tearing down
            }

            try
            {
                WebViewHostGrid.Children.Remove(wv);
            }
            catch
            {
                // Ignore during shutdown
            }

            try
            {
                wv.Dispose();
            }
            catch
            {
                // Ignore disposal exceptions during rapid open/close
            }
        }

        private void OnControlUnloaded(object sender, RoutedEventArgs e)
        {
            DetachMainWindowMemoryHooks();
            _rdtTracker?.SetPollingActive(false);
            UpdateMemoryUsageTargetLevel();
        }

        private void OnControlIsVisibleChanged(object sender, DependencyPropertyChangedEventArgs e)
        {
            UpdateMemoryUsageTargetLevel();
            bool visible = IsVisible && !_disposed;
            _rdtTracker?.SetPollingActive(visible);
            if (visible)
            {
                _rdtTracker?.RequestRescan();
            }
        }

        private void AttachMainWindowMemoryHooks()
        {
            var win = Window.GetWindow(this) ?? Application.Current?.MainWindow;
            if (ReferenceEquals(win, _trackedMainWindow))
                return;

            DetachMainWindowMemoryHooks();
            _trackedMainWindow = win;
            if (_trackedMainWindow != null)
            {
                _trackedMainWindow.Activated += OnMainWindowActivationChanged;
                _trackedMainWindow.Deactivated += OnMainWindowActivationChanged;
            }
        }

        private void DetachMainWindowMemoryHooks()
        {
            if (_trackedMainWindow != null)
            {
                _trackedMainWindow.Activated -= OnMainWindowActivationChanged;
                _trackedMainWindow.Deactivated -= OnMainWindowActivationChanged;
                _trackedMainWindow = null;
            }
        }

        private void OnMainWindowActivationChanged(object? sender, EventArgs e)
        {
            // Hint Chromium memory level only; NEVER hide or snapshot WebView2 on deactivation.
            UpdateMemoryUsageTargetLevel();
            if (IsVisible && !_disposed && _trackedMainWindow != null && _trackedMainWindow.IsActive)
            {
                _rdtTracker?.RequestRescan();
            }
        }

        private void UpdateMemoryUsageTargetLevel()
        {
            if (_disposed || !_isWebViewReady)
                return;

            var core = _webView?.CoreWebView2;
            if (core == null)
                return;

            bool shouldUseLow = !IsVisible || (_trackedMainWindow != null && !_trackedMainWindow.IsActive);
            var target = shouldUseLow
                ? CoreWebView2MemoryUsageTargetLevel.Low
                : CoreWebView2MemoryUsageTargetLevel.Normal;
            if (target == _lastMemoryLevel)
                return;

            try
            {
                core.MemoryUsageTargetLevel = target;
                _lastMemoryLevel = target;
            }
            catch
            {
                // Ignore if runtime version does not support MemoryUsageTargetLevel or is closing
            }
        }

        private static string BuildWebViewBrowserArguments()
        {
            const string baseArgs =
                "--renderer-process-limit=1 " +
                "--disable-extensions " +
                "--disable-background-networking " +
                "--disable-sync " +
                "--disable-component-update " +
                "--disable-features=TranslateUI,MediaRouter,OptimizationHints";

            if (TwinCatConstants.IsEnvFlagEnabled("TC_VISUALIZER_DISABLE_GPU"))
            {
                return baseArgs + " --disable-gpu --disable-gpu-compositing";
            }

            return baseArgs;
        }

        private CoreSidecarClient? EnsureSidecar(out bool wasRestarted)
        {
            wasRestarted = false;
            if (_session == null || _disposed)
                return null;

            var sidecar = _session.EnsureSidecarStarted(out string? err, out wasRestarted);
            if (sidecar == null && !string.IsNullOrWhiteSpace(err))
            {
                PostHostStatus("Sidecar start error: " + err);
            }
            return sidecar;
        }

        private async Task<CoreSidecarClient?> EnsureSidecarAndWorkspaceAsync()
        {
            var session = _session;
            if (session == null || _disposed)
                return null;

            int gen = Volatile.Read(ref _loadGeneration);
            var sidecar = EnsureSidecar(out bool wasRestarted);
            if (sidecar == null)
                return null;

            string currentPath = session.CurrentWorkspacePath;
            if (!session.WorkspaceLoaded && !string.IsNullOrEmpty(currentPath))
            {
                var loadTask = LoadWorkspacePathAsync(currentPath, isRecovery: wasRestarted);
                gen = Volatile.Read(ref _loadGeneration);
                await loadTask.ConfigureAwait(false);
                if (_disposed || gen != Volatile.Read(ref _loadGeneration) || !ReferenceEquals(_session, session))
                    return null;
                return session.WorkspaceLoaded ? session.Sidecar : null;
            }

            if (_disposed || gen != Volatile.Read(ref _loadGeneration) || !ReferenceEquals(_session, session))
                return null;

            if (wasRestarted)
            {
                PostHostStatus("Analysis core restarted.");
            }

            return sidecar;
        }

        private static bool IsAllowedVirtualHostUri(string? uri)
        {
            return !string.IsNullOrEmpty(uri) &&
                   uri!.StartsWith($"https://{VirtualHost}/", StringComparison.OrdinalIgnoreCase);
        }

        private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (!IsAllowedVirtualHostUri(e.Uri))
            {
                e.Cancel = true;
            }
        }

        private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
        }

        private void OnPermissionRequested(object? sender, CoreWebView2PermissionRequestedEventArgs e)
        {
            e.State = CoreWebView2PermissionState.Deny;
        }

        private void OnSessionSolutionChanged(SolutionChangeKind kind)
        {
            if (kind == SolutionChangeKind.Closed)
            {
                Interlocked.Increment(ref _loadGeneration);
                lock (_loadSync)
                {
                    _loadInFlight = null;
                    _loadInFlightPath = string.Empty;
                }
            }

            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (_disposed)
                    return;

                if (kind == SolutionChangeKind.Closed)
                {
                    CancelRestoreFlushTimer();
                    _awaitingRestore = false;
                    lock (_indexSync)
                    {
                        _fileToObjectIds.Clear();
                    }
                    _latestDirtyFiles = Array.Empty<string>();
                    _lastSentDirtyKey = string.Empty;
                    PostNotification("host/workspaceCleared", new { });
                }
                else if (kind == SolutionChangeKind.Opened && _isUiReady)
                {
                    await LoadCurrentSolutionAsync();
                }
            });
        }

        private void OnSessionSidecarExited()
        {
            if (_disposed)
                return;

            PostHostStatus("Analysis core exited. It will restart on next action.");
        }

        private static void ConfigureWebView2LoaderPath(string extDir)
        {
            string rid = RuntimeInformation.ProcessArchitecture switch
            {
                Architecture.X64 => "win-x64",
                Architecture.Arm64 => "win-arm64",
                _ => "win-x86"
            };

            string candidate = Path.Combine(extDir, "runtimes", rid, "native");
            string loaderDir = File.Exists(Path.Combine(candidate, "WebView2Loader.dll"))
                ? candidate
                : extDir;

            if (File.Exists(Path.Combine(loaderDir, "WebView2Loader.dll")))
            {
                try
                {
                    CoreWebView2Environment.SetLoaderDllFolderPath(loaderDir);
                }
                catch (InvalidOperationException)
                {
                    // WebView2Loader.dll already loaded in this process
                }
            }
        }

        private async Task InitializeWebViewAsync(WebView2 wv, CancellationToken ct)
        {
            try
            {
                string extDir = TwinCatConstants.GetExtensionDirectory();
                ConfigureWebView2LoaderPath(extDir);

                string userDataFolder = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "TwinCAT_SourceCodeVisualizer",
                    "WebView2Cache");
                Directory.CreateDirectory(userDataFolder);

                // Retry briefly if a recently closed WebView2 browser process is still shutting down.
                int[] retryDelaysMs = { 250, 600 };
                Exception? lastErr = null;
                bool initialized = false;

                for (int attempt = 0; attempt <= retryDelaysMs.Length; attempt++)
                {
                    if (_disposed || ct.IsCancellationRequested || !ReferenceEquals(_webView, wv))
                    {
                        DisposeWebViewInstance(wv);
                        return;
                    }

                    try
                    {
                        var envOptions = new CoreWebView2EnvironmentOptions(BuildWebViewBrowserArguments());
                        var env = await CoreWebView2Environment.CreateAsync(
                            userDataFolder: userDataFolder,
                            options: envOptions);

                        if (_disposed || ct.IsCancellationRequested || !ReferenceEquals(_webView, wv))
                        {
                            DisposeWebViewInstance(wv);
                            return;
                        }

                        await wv.EnsureCoreWebView2Async(env);

                        if (_disposed || ct.IsCancellationRequested || !ReferenceEquals(_webView, wv))
                        {
                            DisposeWebViewInstance(wv);
                            return;
                        }

                        initialized = true;
                        break;
                    }
                    catch (Exception ex) when (attempt < retryDelaysMs.Length && !ct.IsCancellationRequested && !_disposed)
                    {
                        lastErr = ex;
                        await Task.Delay(retryDelaysMs[attempt], ct);
                    }
                    catch (OperationCanceledException)
                    {
                        DisposeWebViewInstance(wv);
                        return;
                    }
                    catch (Exception ex)
                    {
                        lastErr = ex;
                    }
                }

                if (!initialized)
                {
                    bool wasDisposed = _disposed || ct.IsCancellationRequested;
                    if (ReferenceEquals(_webView, wv))
                    {
                        _webView = null;
                    }
                    DisposeWebViewInstance(wv);
                    if (!wasDisposed && lastErr != null)
                    {
                        MessageBox.Show("WebView2 init error: " + lastErr.Message, "TwinCAT Source Code Visualizer");
                    }
                    return;
                }

                if (_disposed || ct.IsCancellationRequested || !ReferenceEquals(_webView, wv))
                {
                    DisposeWebViewInstance(wv);
                    return;
                }

                string webAssetsDir = Path.Combine(extDir, "WebAssets");
                if (!Directory.Exists(webAssetsDir))
                {
                    PostHostStatus($"WebAssets folder not found: {webAssetsDir}");
                    return;
                }

                var core = wv.CoreWebView2;
                if (core == null || _disposed || ct.IsCancellationRequested || !ReferenceEquals(_webView, wv))
                {
                    DisposeWebViewInstance(wv);
                    return;
                }

                var settings = core.Settings;
#if DEBUG
                settings.AreDevToolsEnabled = true;
#else
                settings.AreDevToolsEnabled = false;
#endif
                settings.AreDefaultContextMenusEnabled = false;
                settings.AreBrowserAcceleratorKeysEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.IsZoomControlEnabled = false;
                settings.IsGeneralAutofillEnabled = false;
                settings.IsPasswordAutosaveEnabled = false;
                settings.IsBuiltInErrorPageEnabled = false;

                core.SetVirtualHostNameToFolderMapping(
                    VirtualHost,
                    webAssetsDir,
                    CoreWebView2HostResourceAccessKind.Deny);

                core.NavigationStarting += OnNavigationStarting;
                core.FrameNavigationStarting += OnNavigationStarting;
                core.NewWindowRequested += OnNewWindowRequested;
                core.PermissionRequested += OnPermissionRequested;
                core.WebMessageReceived += OnWebMessageReceived;
                core.Navigate($"https://{VirtualHost}/index.html");

                _isWebViewReady = true;
                UpdateMemoryUsageTargetLevel();
            }
            catch (OperationCanceledException)
            {
                DisposeWebViewInstance(wv);
            }
            catch (ObjectDisposedException)
            {
                // Tab closed concurrently during initialization
            }
            catch (Exception ex)
            {
                if (!_disposed && !ct.IsCancellationRequested)
                {
                    MessageBox.Show("WebView2 init error: " + ex.Message, "TwinCAT Source Code Visualizer");
                }
            }
        }

        public Task LoadCurrentSolutionAsync() => TryLoadCurrentSolutionAsync();

        private async Task<bool> TryLoadCurrentSolutionAsync()
        {
            var bridge = _bridge;
            var session = _session;
            if (bridge == null || session == null || _disposed)
                return false;

            int gen = Volatile.Read(ref _loadGeneration);
            var sidecar = EnsureSidecar(out bool wasRestarted);
            if (sidecar == null)
                return false;

            string slnOrDir = await bridge.TryGetSolutionDirectoryOrFileAsync();
            if (_disposed || gen != Volatile.Read(ref _loadGeneration) || !ReferenceEquals(_session, session))
                return false;

            if (string.IsNullOrWhiteSpace(slnOrDir))
            {
                Interlocked.Increment(ref _loadGeneration);
                lock (_loadSync)
                {
                    _loadInFlight = null;
                    _loadInFlightPath = string.Empty;
                }
                session.CurrentWorkspacePath = string.Empty;
                session.WorkspaceLoaded = false;
                session.LastSummary = null;
                session.ClearSnapshot();
                return true;
            }

            session.EnsureWorkspaceMatches(slnOrDir);
            var loadTask = LoadWorkspacePathAsync(slnOrDir, isRecovery: wasRestarted);
            int loadGen = Volatile.Read(ref _loadGeneration);
            await loadTask;
            return !_disposed &&
                   loadGen == Volatile.Read(ref _loadGeneration) &&
                   ReferenceEquals(_session, session);
        }

        private Task LoadWorkspacePathAsync(string path, bool isRecovery = false)
        {
            var session = _session;
            if (session == null || _disposed || string.IsNullOrWhiteSpace(path))
                return Task.CompletedTask;

            string normPath = RdtDocumentTracker.NormalizePath(path);
            lock (_loadSync)
            {
                if (_loadInFlight != null &&
                    !_loadInFlight.IsCompleted &&
                    string.Equals(_loadInFlightPath, normPath, StringComparison.OrdinalIgnoreCase))
                {
                    return _loadInFlight;
                }

                int gen = Interlocked.Increment(ref _loadGeneration);
                _loadInFlightGen = gen;
                _loadInFlightPath = normPath;
                var task = LoadWorkspacePathCoreAsync(session, gen, path, normPath, isRecovery);
                if (!task.IsCompleted)
                {
                    _loadInFlight = task;
                }
                else
                {
                    _loadInFlight = null;
                    _loadInFlightPath = string.Empty;
                }
                return task;
            }
        }

        private async Task LoadWorkspacePathCoreAsync(
            VisualizerSessionStore session,
            int gen,
            string rawPath,
            string normPath,
            bool isRecovery)
        {
            try
            {
                if (_disposed || gen != Volatile.Read(ref _loadGeneration) || !ReferenceEquals(_session, session))
                    return;

                try
                {
                    await session.WaitPendingUnloadAsync().ConfigureAwait(false);
                }
                catch
                {
                    // Ignore unload error before loading next workspace
                }

                if (_disposed || gen != Volatile.Read(ref _loadGeneration) || !ReferenceEquals(_session, session))
                    return;

                var sidecar = EnsureSidecar(out bool restartedHere);
                if (sidecar == null)
                    return;

                if (_disposed || gen != Volatile.Read(ref _loadGeneration) || !ReferenceEquals(_session, session))
                    return;

                bool showRestarted = isRecovery || restartedHere;
                session.CurrentWorkspacePath = normPath;
                var summary = await sidecar.CallAsync("workspace/load", new { path = rawPath }, TimeSpan.FromSeconds(120))
                    .ConfigureAwait(false);
                if (_disposed || gen != Volatile.Read(ref _loadGeneration) || !ReferenceEquals(_session, session))
                    return;

                session.WorkspaceLoaded = true;
                session.LastSummary = summary;
                if (summary != null)
                {
                    UpdateFileIndexFromSummary(summary);
                    PostNotification("host/workspaceLoaded", summary);
                    PublishDirtyState(force: false);
                }

                if (showRestarted)
                {
                    PostHostStatus("Analysis core restarted.");
                }
            }
            finally
            {
                lock (_loadSync)
                {
                    if (_loadInFlightGen == gen)
                    {
                        _loadInFlight = null;
                        _loadInFlightPath = string.Empty;
                    }
                }
            }
        }

        public async Task VisualizeActiveDocumentAsync(ActiveTwinCatTarget? preCaptured = null)
        {
            var bridge = _bridge;
            var session = _session;
            if (bridge == null || session == null || _disposed)
                return;

            var sidecar = await EnsureSidecarAndWorkspaceAsync();
            if (sidecar == null || _disposed || !ReferenceEquals(_session, session))
                return;

            int gen = Volatile.Read(ref _loadGeneration);
            ActiveTwinCatTarget target = preCaptured.HasValue &&
                                         (!string.IsNullOrWhiteSpace(preCaptured.Value.FilePath) ||
                                          preCaptured.Value.MemberHints.Count > 0)
                ? preCaptured.Value
                : await bridge.TryGetActiveTargetAsync();
            if (_disposed || gen != Volatile.Read(ref _loadGeneration) || !ReferenceEquals(_session, session))
                return;

            string activePath = target.FilePath;
            if (string.IsNullOrWhiteSpace(activePath) && target.MemberHints.Count == 0)
            {
                PostHostStatus("No active TwinCAT document found. Open a .TcPOU/.TcDUT/.TcGVL/.TcIO file first.");
                return;
            }

            if (!session.WorkspaceLoaded)
            {
                bool solutionChecked = await TryLoadCurrentSolutionAsync();
                if (!solutionChecked || _disposed || !ReferenceEquals(_session, session))
                    return;

                if (!session.WorkspaceLoaded && !string.IsNullOrWhiteSpace(activePath) && File.Exists(activePath))
                {
                    string? dir = Path.GetDirectoryName(activePath);
                    var loadTask = LoadWorkspacePathAsync(!string.IsNullOrEmpty(dir) ? dir! : activePath);
                    int fallbackGen = Volatile.Read(ref _loadGeneration);
                    await loadTask;
                    if (_disposed || fallbackGen != Volatile.Read(ref _loadGeneration) || !ReferenceEquals(_session, session))
                        return;
                }

                if (!session.WorkspaceLoaded)
                    return;

                sidecar = session.Sidecar;
                if (sidecar == null || !sidecar.IsRunning)
                    return;
            }

            gen = Volatile.Read(ref _loadGeneration);
            var outline = await sidecar.CallAsync("symbol/getOutline", new
            {
                uriOrName = activePath,
                memberHint = target.MemberHint,
                memberHints = target.MemberHints
            });
            if (_disposed || gen != Volatile.Read(ref _loadGeneration) || !ReferenceEquals(_session, session))
                return;

            if (outline == null || outline.Type == JTokenType.Null)
            {
                string label = !string.IsNullOrWhiteSpace(activePath)
                    ? Path.GetFileName(activePath)
                    : (target.MemberHint ?? "unknown");
                PostHostStatus($"Active file is not a supported TwinCAT source: {label}");
                return;
            }

            PostNotification("host/openOutline", outline);
        }

        private async void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (_disposed)
                return;

            if (!Uri.TryCreate(e.Source, UriKind.Absolute, out var srcUri) ||
                !string.Equals(srcUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(srcUri.Host, VirtualHost, StringComparison.OrdinalIgnoreCase) ||
                !srcUri.IsDefaultPort)
            {
                return;
            }

            try
            {
                var msg = CoreSidecarClient.ParseJsonSafe(e.WebMessageAsJson);
                string method = msg["method"]?.Value<string>() ?? string.Empty;

                if (method.StartsWith("host/", StringComparison.Ordinal))
                {
                    var @params = msg["params"] as JObject;
                    await HandleHostActionAsync(method, @params);
                    return;
                }

                JToken? idToken = msg["id"];
                if (idToken != null &&
                    idToken.Type == JTokenType.String &&
                    (idToken.Value<string>() ?? string.Empty).StartsWith("host_", StringComparison.Ordinal))
                {
                    return;
                }

                if (!AllowedSidecarMethods.Contains(method))
                {
                    if (idToken != null)
                    {
                        PostRpcError(idToken, -32601, $"RPC method '{method}' is not permitted from WebView.");
                    }
                    return;
                }

                var sidecar = await EnsureSidecarAndWorkspaceAsync();
                if (sidecar == null)
                {
                    if (idToken != null)
                    {
                        PostRpcError(idToken, -32000, "Analysis core is unavailable.");
                    }
                    return;
                }

                bool sent = await sidecar.SendRawJsonAsync(msg.ToString(Formatting.None));
                if (!sent && idToken != null)
                {
                    PostRpcError(idToken, -32000, "Failed to send request to analysis core.");
                }
            }
            catch (Exception ex)
            {
                PostHostStatus("Bridge error: " + ex.Message);
            }
        }

        private void PostRpcError(JToken idToken, int code, string message)
        {
            PostRawJson(JsonConvert.SerializeObject(new
            {
                jsonrpc = "2.0",
                id = idToken,
                error = new { code, message }
            }, Formatting.None));
        }

        private async Task HandleHostActionAsync(string method, JObject? @params)
        {
            if (_disposed)
                return;

            switch (method)
            {
                case "host/ready":
                    _isUiReady = true;
                    SyncTheme();

                    string currentSln = _bridge != null ? await _bridge.TryGetSolutionDirectoryOrFileAsync() : string.Empty;
                    if (_disposed || _session == null)
                        return;

                    string normCurrentSln = string.IsNullOrWhiteSpace(currentSln)
                        ? string.Empty
                        : RdtDocumentTracker.NormalizePath(currentSln);
                    if (_session.WorkspaceLoaded &&
                        !string.IsNullOrEmpty(normCurrentSln) &&
                        string.Equals(_session.CurrentWorkspacePath, normCurrentSln, StringComparison.OrdinalIgnoreCase) &&
                        _session.LastSummary != null &&
                        _session.Sidecar != null &&
                        _session.Sidecar.IsRunning)
                    {
                        JToken summaryToSend = _session.LastSummary;
                        try
                        {
                            var freshSummary = await _session.Sidecar
                                .CallAsync("workspace/getSummary", new { }, TimeSpan.FromSeconds(10))
                                .ConfigureAwait(false);
                            if (_disposed || _session == null)
                                return;
                            if (freshSummary != null)
                            {
                                _session.LastSummary = freshSummary;
                                summaryToSend = freshSummary;
                            }
                        }
                        catch
                        {
                            // Fall back to cached LastSummary if transient RPC fails
                        }
                        UpdateFileIndexFromSummary(summaryToSend);
                        PostNotification("host/workspaceLoaded", summaryToSend);
                        PublishDirtyState(force: false);
                    }
                    else
                    {
                        await LoadCurrentSolutionAsync();
                        if (_disposed || _session == null)
                            return;
                    }

                    bool startedRestore = false;
                    string? snapshotJson = _session.GetSnapshotForWorkspace(_session.CurrentWorkspacePath);
                    if (!string.IsNullOrWhiteSpace(snapshotJson))
                    {
                        try
                        {
                            var snapshot = CoreSidecarClient.ParseJsonSafe(snapshotJson!);
                            _awaitingRestore = true;
                            startedRestore = true;
                            PostNotificationNow("host/beginRestore", new { });
                            PostNotificationNow("host/restoreCanvas", snapshot);
                            ScheduleRestoreFlushTimeout();
                        }
                        catch
                        {
                            _awaitingRestore = false;
                            _session.ClearSnapshot();
                        }
                    }

                    if (!startedRestore)
                    {
                        FlushPendingMessages();
                    }

                    if (_rdtTracker != null)
                    {
                        var initialDirty = await _rdtTracker.ScanOpenDocumentsAsync();
                        if (_disposed)
                            return;
                        _latestDirtyFiles = initialDirty;
                        PublishDirtyState(force: true);
                    }
                    _airspaceGuard?.OnUiReady();
                    break;

                case "host/stateSnapshot":
                    if (!_awaitingRestore && _session != null && @params != null)
                    {
                        string? json = @params["json"]?.Value<string>();
                        if (!string.IsNullOrWhiteSpace(json))
                        {
                            _session.SaveSnapshot(json!, _session.CurrentWorkspacePath);
                        }
                    }
                    break;

                case "host/restoreComplete":
                    CompleteRestoreAndFlush();
                    break;

                case "host/pickWorkspace":
                    await PickAndLoadWorkspaceAsync();
                    break;

                case "host/refreshWorkspace":
                    await RefreshWorkspaceAsync();
                    break;

                case "host/visualizeActive":
                    await VisualizeActiveDocumentAsync();
                    break;

                case "host/openRawSource":
                    if (_bridge != null && @params != null)
                    {
                        string uri = @params["uri"]?.Value<string>() ?? string.Empty;
                        int line = @params["line"]?.Value<int>() ?? 0;
                        string? qualifiedName = @params["qualifiedName"]?.Value<string>();
                        string? kind = @params["kind"]?.Value<string>();
                        string? warning = await _bridge.OpenSourceLocationAsync(uri, line, qualifiedName, kind);
                        if (!string.IsNullOrWhiteSpace(warning))
                        {
                            PostHostStatus(warning!);
                        }
                    }
                    break;

                case "host/saveCanvas":
                    HandleSaveCanvas(@params);
                    break;

                case "host/loadCanvas":
                    HandleLoadCanvas();
                    break;

                case "host/saveAllDocuments":
                    if (_bridge != null)
                    {
                        int savedCount = await _bridge.SaveAllDirtyDocumentsAsync();
                        if (savedCount > 0)
                        {
                            PostHostStatus($"Saved {savedCount} TwinCAT PLC document(s).");
                        }
                        else
                        {
                            PostHostStatus("All TwinCAT documents are already saved.");
                        }
                    }
                    break;
            }
        }

        private void ScheduleRestoreFlushTimeout()
        {
            CancelRestoreFlushTimer();
            var cts = new CancellationTokenSource();
            _restoreFlushCts = cts;
            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                try
                {
                    await Task.Delay(RestoreFlushTimeoutMs, cts.Token);
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    if (!_disposed && _awaitingRestore)
                    {
                        CompleteRestoreAndFlush();
                    }
                }
                catch (OperationCanceledException)
                {
                    // Restore completed normally before timeout
                }
            });
        }

        private void CancelRestoreFlushTimer()
        {
            var cts = _restoreFlushCts;
            _restoreFlushCts = null;
            if (cts != null)
            {
                try { cts.Cancel(); } catch { }
                try { cts.Dispose(); } catch { }
            }
        }

        private void CompleteRestoreAndFlush()
        {
            CancelRestoreFlushTimer();
            _awaitingRestore = false;
            FlushPendingMessages();
        }

        private async Task PickAndLoadWorkspaceAsync()
        {
            string? slnPath = _bridge != null ? await _bridge.TryGetSolutionDirectoryOrFileAsync() : null;
            if (_disposed)
                return;

            var dlg = new OpenFileDialog
            {
                Title = "Select TwinCAT Project (.plcproj / .tsproj / .sln / .TcPOU)",
                Filter = "TwinCAT Files (*.plcproj;*.tsproj;*.sln;*.TcPOU;*.TcDUT;*.TcGVL;*.TcIO)|*.plcproj;*.tsproj;*.sln;*.TcPOU;*.TcDUT;*.TcGVL;*.TcIO|All Files (*.*)|*.*",
                RestoreDirectory = true,
                InitialDirectory = !string.IsNullOrEmpty(slnPath)
                    ? Path.GetDirectoryName(slnPath)
                    : Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments)
            };

            if (dlg.ShowDialog() == true)
            {
                await LoadWorkspacePathAsync(dlg.FileName);
            }
        }

        private void HandleSaveCanvas(JObject? @params)
        {
            string json = @params?["json"]?.Value<string>() ?? "{}";
            var dlg = new SaveFileDialog
            {
                Title = "Save TwinCAT Diagram Canvas (v2)",
                Filter = "Canvas JSON (*.json)|*.json",
                DefaultExt = ".json",
                RestoreDirectory = true,
                FileName = "twincat-diagram-v2.json"
            };

            if (dlg.ShowDialog() != true)
                return;

            try
            {
                if (!string.Equals(Path.GetExtension(dlg.FileName), ".json", StringComparison.OrdinalIgnoreCase))
                {
                    PostHostStatus("Canvas can only be saved as .json");
                    return;
                }

                File.WriteAllText(dlg.FileName, json, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
                PostHostStatus($"Saved canvas to {Path.GetFileName(dlg.FileName)}");
            }
            catch (Exception ex)
            {
                PostHostStatus("Failed to save canvas: " + ex.Message);
            }
        }

        private void HandleLoadCanvas()
        {
            var dlg = new OpenFileDialog
            {
                Title = "Load TwinCAT Diagram Canvas (v2)",
                Filter = "Canvas JSON (*.json)|*.json",
                RestoreDirectory = true
            };

            if (dlg.ShowDialog() != true)
                return;

            try
            {
                var info = new FileInfo(dlg.FileName);
                if (info.Length > MaxCanvasFileBytes)
                {
                    PostHostStatus("Canvas file exceeds 32 MB limit.");
                    return;
                }

                string text;
                using (var fs = new FileStream(dlg.FileName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var sr = new StreamReader(fs, Encoding.UTF8, detectEncodingFromByteOrderMarks: true))
                {
                    text = sr.ReadToEnd();
                }

                var canvas = CoreSidecarClient.ParseJsonSafe(text);
                PostNotification("host/restoreCanvas", canvas);
            }
            catch (Exception ex)
            {
                PostHostStatus("Failed to load canvas: " + ex.Message);
            }
        }

        private void OnVsThemeChanged(ThemeChangedEventArgs e)
        {
            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (_disposed)
                    return;
                SyncTheme();
            });
        }

        private void SyncTheme()
        {
            string themeClass = VsTwinCatBridge.GetCurrentThemeCssClass();
            PostNotification("host/setTheme", new { themeClass });
        }

        private void OnSidecarRawMessage(string json)
        {
            if (_disposed)
                return;

            // Keep the file -> objectId mapping fresh when core emits workspace/objectsUpdated.
            // Runs on sidecar reader thread; never blocks the VS UI thread.
            if (json.IndexOf("\"workspace/objectsUpdated\"", StringComparison.Ordinal) >= 0)
            {
                try
                {
                    var obj = CoreSidecarClient.ParseJsonSafe(json);
                    if (string.Equals(obj["method"]?.Value<string>(), "workspace/objectsUpdated", StringComparison.Ordinal))
                    {
                        UpdateFileIndexFromObjectsUpdated(obj["params"] as JObject);
                    }
                }
                catch
                {
                    // Forward raw message even if metadata inspection fails
                }
            }
            PostRawJson(json);
        }

        private async Task RefreshWorkspaceAsync()
        {
            var session = _session;
            if (session == null || _disposed)
                return;

            var sidecar = session.Sidecar;
            if (session.WorkspaceLoaded && sidecar != null && sidecar.IsRunning)
            {
                try
                {
                    var result = await sidecar.CallAsync("workspace/reload", new { }, TimeSpan.FromSeconds(120))
                        .ConfigureAwait(false);
                    if (_disposed || !ReferenceEquals(_session, session))
                        return;

                    if (result?["summary"] is JToken freshSummary)
                    {
                        session.LastSummary = freshSummary;
                        UpdateFileIndexFromSummary(freshSummary);
                    }
                    if (result != null)
                    {
                        PostNotification("host/workspaceRefreshed", result);
                    }

                    if (_rdtTracker != null)
                    {
                        var initialDirty = await _rdtTracker.ScanOpenDocumentsAsync();
                        if (_disposed)
                            return;
                        _latestDirtyFiles = initialDirty;
                        PublishDirtyState(force: true);
                    }
                    return;
                }
                catch (Exception ex)
                {
                    PostHostStatus("Refresh failed: " + ex.Message);
                    return;
                }
            }

            await LoadCurrentSolutionAsync();
        }

        private void OnBridgeDocumentFrameChanged()
        {
            _rdtTracker?.RequestRescan();
        }

        private void OnRdtDirtyFilesChanged(IReadOnlyList<string> dirtyFiles)
        {
            _latestDirtyFiles = dirtyFiles;
            PublishDirtyState(force: false);
        }

        private void OnRdtProjectFilesChanged(IReadOnlyList<string> paths)
        {
            if (_session == null || _disposed || paths == null || paths.Count == 0)
                return;

            var batch = new List<string>(paths);
            _ = Task.Run(async () =>
            {
                try
                {
                    var sidecar = await EnsureSidecarAndWorkspaceAsync().ConfigureAwait(false);
                    if (sidecar == null || _disposed)
                        return;

                    string payload = JsonConvert.SerializeObject(new
                    {
                        jsonrpc = "2.0",
                        method = "workspace/syncFiles",
                        @params = new { paths = batch }
                    }, Formatting.None);
                    await sidecar.SendRawJsonAsync(payload).ConfigureAwait(false);
                }
                catch
                {
                    // Ignore transient errors if sidecar is restarting/disposed
                }
            });
        }

        private void OnRdtDocumentSaved(string normalizedPath)
        {
            if (_session == null || _disposed || string.IsNullOrWhiteSpace(normalizedPath))
                return;

            // Dispatch on a background thread so Visual Studio's UI thread is never blocked on save.
            _ = Task.Run(async () =>
            {
                try
                {
                    var sidecar = await EnsureSidecarAndWorkspaceAsync().ConfigureAwait(false);
                    if (sidecar == null || _disposed)
                        return;

                    string payload = JsonConvert.SerializeObject(new
                    {
                        jsonrpc = "2.0",
                        method = "workspace/syncFiles",
                        @params = new { paths = new[] { normalizedPath } }
                    }, Formatting.None);
                    await sidecar.SendRawJsonAsync(payload).ConfigureAwait(false);
                }
                catch
                {
                    // Ignore transient errors if sidecar is restarting/disposed
                }
            });
        }

        private void UpdateFileIndexFromSummary(JToken summary)
        {
            var next = new Dictionary<string, HashSet<string>>(StringComparer.OrdinalIgnoreCase);
            if (summary["objects"] is JArray objects)
            {
                foreach (var item in objects)
                {
                    string? filePath = item["filePath"]?.Value<string>();
                    string? uri = item["uri"]?.Value<string>();
                    if (string.IsNullOrWhiteSpace(filePath) || string.IsNullOrWhiteSpace(uri))
                        continue;

                    string normPath = RdtDocumentTracker.NormalizePath(filePath!);
                    if (!next.TryGetValue(normPath, out var set))
                    {
                        set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                        next[normPath] = set;
                    }
                    set.Add(uri!);
                }
            }

            lock (_indexSync)
            {
                _fileToObjectIds.Clear();
                foreach (var kv in next)
                {
                    _fileToObjectIds[kv.Key] = kv.Value;
                }
            }
        }

        private void UpdateFileIndexFromObjectsUpdated(JObject? @params)
        {
            if (@params == null)
                return;

            lock (_indexSync)
            {
                if (@params["removedUris"] is JArray removedArr)
                {
                    var removed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    foreach (var r in removedArr)
                    {
                        string? uri = r.Value<string>();
                        if (!string.IsNullOrWhiteSpace(uri))
                            removed.Add(uri!);
                    }
                    if (removed.Count > 0)
                    {
                        var emptyKeys = new List<string>();
                        foreach (var kv in _fileToObjectIds)
                        {
                            kv.Value.ExceptWith(removed);
                            if (kv.Value.Count == 0)
                            {
                                emptyKeys.Add(kv.Key);
                            }
                        }
                        foreach (var key in emptyKeys)
                        {
                            _fileToObjectIds.Remove(key);
                        }
                    }
                }

                if (@params["outlines"] is JArray outlines)
                {
                    foreach (var o in outlines)
                    {
                        string? filePath = o["physicalFilePath"]?.Value<string>();
                        string? uri = o["uri"]?.Value<string>();
                        if (string.IsNullOrWhiteSpace(filePath) || string.IsNullOrWhiteSpace(uri))
                            continue;

                        string normPath = RdtDocumentTracker.NormalizePath(filePath!);
                        if (!_fileToObjectIds.TryGetValue(normPath, out var set))
                        {
                            set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                            _fileToObjectIds[normPath] = set;
                        }
                        set.Add(uri!);
                    }
                }
            }
        }

        private void PublishDirtyState(bool force)
        {
            if (_disposed)
                return;

            var dirtyFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var dirtyObjectIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (string rawPath in _latestDirtyFiles)
            {
                if (string.IsNullOrWhiteSpace(rawPath))
                    continue;
                string norm = RdtDocumentTracker.NormalizePath(rawPath);
                dirtyFiles.Add(norm);
            }

            lock (_indexSync)
            {
                foreach (string normFile in dirtyFiles)
                {
                    if (_fileToObjectIds.TryGetValue(normFile, out var ids))
                    {
                        foreach (string id in ids)
                        {
                            dirtyObjectIds.Add(id);
                        }
                    }
                }
            }

            var sortedFiles = new List<string>(dirtyFiles);
            sortedFiles.Sort(StringComparer.OrdinalIgnoreCase);
            var sortedIds = new List<string>(dirtyObjectIds);
            sortedIds.Sort(StringComparer.OrdinalIgnoreCase);

            string key = string.Join("|", sortedFiles) + "#" + string.Join("|", sortedIds);
            if (!force && string.Equals(key, _lastSentDirtyKey, StringComparison.Ordinal))
                return;

            _lastSentDirtyKey = key;
            PostNotification("host/dirtyStateChanged", new
            {
                dirtyFiles = sortedFiles,
                dirtyObjectIds = sortedIds
            });
        }

        private void PostHostStatus(string text)
        {
            PostNotification("host/status", new { text });
        }

        private void PostNotification(string method, object @params)
        {
            PostRawJson(JsonConvert.SerializeObject(new
            {
                jsonrpc = "2.0",
                method,
                @params
            }, Formatting.None));
        }

        private void PostNotificationNow(string method, object @params)
        {
            var core = _webView?.CoreWebView2;
            if (core == null || _disposed || !_isWebViewReady)
                return;

            string json = JsonConvert.SerializeObject(new
            {
                jsonrpc = "2.0",
                method,
                @params
            }, Formatting.None);
            try
            {
                core.PostWebMessageAsJson(json);
            }
            catch (Exception ex) when (ex is ObjectDisposedException || ex is COMException)
            {
                // WebView2 disposed or tearing down concurrently
            }
        }

        private void PostRawJson(string json)
        {
            // IMPORTANT: Never touch WebView/CoreWebView2 here because PostRawJson is invoked on a background thread!
            if (_disposed)
                return;

            if (!_isUiReady || !_isWebViewReady || _awaitingRestore)
            {
                lock (_pendingMessages)
                {
                    if (_pendingMessages.Count >= 64)
                    {
                        _pendingMessages.Dequeue();
                    }
                    _pendingMessages.Enqueue(json);
                }
                return;
            }

            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (_disposed || !_isWebViewReady)
                    return;
                // NEVER force WebView2 visible here: background updates must not break Snapshot Mode
                // while an Auto-Hide flyout or IDE menu is covering the tool window.
                try
                {
                    _webView?.CoreWebView2?.PostWebMessageAsJson(json);
                }
                catch (Exception ex) when (ex is ObjectDisposedException || ex is COMException)
                {
                    // Disposed between check and post
                }
            });
        }

        private void FlushPendingMessages()
        {
            var core = _webView?.CoreWebView2;
            if (core == null || _disposed)
                return;

            lock (_pendingMessages)
            {
                while (_pendingMessages.Count > 0)
                {
                    string json = _pendingMessages.Dequeue();
                    try
                    {
                        core.PostWebMessageAsJson(json);
                    }
                    catch (Exception ex) when (ex is ObjectDisposedException || ex is COMException)
                    {
                        break;
                    }
                }
            }
        }

        public void Dispose()
        {
            if (_disposed)
                return;
            _disposed = true;
            Interlocked.Increment(ref _loadGeneration);
            lock (_loadSync)
            {
                _loadInFlight = null;
                _loadInFlightPath = string.Empty;
            }
            _isWebViewReady = false;
            _isUiReady = false;
            _awaitingRestore = false;
            CancelRestoreFlushTimer();

            try { _initCts.Cancel(); } catch { }
            try { _initCts.Dispose(); } catch { }

            VSColorTheme.ThemeChanged -= OnVsThemeChanged;
            Loaded -= OnControlLoaded;
            Unloaded -= OnControlUnloaded;
            IsVisibleChanged -= OnControlIsVisibleChanged;
            DetachMainWindowMemoryHooks();

            if (_session != null)
            {
                _session.SidecarRawMessageReceived -= OnSidecarRawMessage;
                _session.SolutionChanged -= OnSessionSolutionChanged;
                _session.SidecarExited -= OnSessionSidecarExited;
                if (_ownsSession)
                {
                    _session.Dispose();
                }
                _session = null;
            }

            _airspaceGuard?.Dispose();
            _airspaceGuard = null;

            var oldWv = _webView;
            _webView = null;
            if (oldWv != null)
            {
                DisposeWebViewInstance(oldWv);
            }

            PreviewSnapshot.Source = null;
            PreviewSnapshot.Visibility = Visibility.Collapsed;

            lock (_pendingMessages)
            {
                _pendingMessages.Clear();
            }

            if (_rdtTracker != null)
            {
                _rdtTracker.DirtyFilesChanged -= OnRdtDirtyFilesChanged;
                _rdtTracker.DocumentSaved -= OnRdtDocumentSaved;
                _rdtTracker.ProjectFilesChanged -= OnRdtProjectFilesChanged;
                _rdtTracker.Dispose();
                _rdtTracker = null;
            }

            if (_bridge != null)
            {
                _bridge.DocumentFrameChanged -= OnBridgeDocumentFrameChanged;
                _bridge.Dispose();
                _bridge = null;
            }
        }
    }
}
