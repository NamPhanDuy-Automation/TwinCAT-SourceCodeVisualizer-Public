using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Media.Media3D;
using System.Windows.Threading;
using Microsoft.VisualStudio;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace TwinCAT.CodeVisualizer.Vsix.Services
{
    /// <summary>
    /// Guards the WebView2 HwndHost against Visual Studio / TcXaeShell airspace occlusion
    /// strictly when real WPF IDE UI physically intersects WebViewHostGrid (or WM_ENTERMENULOOP).
    ///
    /// Golden rule:
    ///   Moving the cursor across the canvas, collapsed Auto-Hide tab strips (TcAgent Chat,
    ///   Solution Explorer, Git Changes), IDE titlebars, or docked non-overlapping tool windows
    ///   (e.g. Error List) NEVER enters Snapshot Mode, NEVER calls CapturePreviewAsync, and
    ///   NEVER changes WebView2.Visibility.
    ///
    /// Zero mouse/hover/cursor polling, zero MainWindow.Deactivated freezes, zero blind
    /// SEID_WindowFrame freezes, and zero MainWindow move/resize snapshot holds.
    /// </summary>
    public sealed class WebViewAirspaceGuard : IVsSelectionEvents, IDisposable
    {
        private const int CaptureTimeoutMs = 150;
        private const int MinOverlayOverlapPx = 4;
        private const double MinFlyoutExtentDip = 80.0;
        private const int LiveLayoutThrottleMs = 150;
        private const int SnapshotLayoutThrottleMs = 16;
        private const int DelayedFrameCheck1Ms = 60;
        private const int DelayedFrameCheck2DeltaMs = 100;
        private const int DelayedFrameCheck3DeltaMs = 160;
        private const int MaxAutoHideRootScanNodes = 10_000;
        private const int MaxFlyoutSubtreeNodes = 4_000;
        private const int MaxAdornerShallowNodes = 64;
        private const int MaxLogFileBytes = 262_144;

        private const int WmEnterMenuLoop = 0x0211;
        private const int WmExitMenuLoop = 0x0212;

        private static readonly object LogLock = new object();
        private static readonly string LogFilePath = Path.Combine(Path.GetTempPath(), "tc_visualizer_airspace.log");
        private static readonly bool EnableDiagnosticLog = ResolveDiagnosticLogEnabled();

        private readonly FrameworkElement _hostGrid;
        private readonly WebView2 _webView;
        private readonly Image _previewSnapshot;
        private readonly Func<bool> _isUiReady;

        private readonly DispatcherTimer _delayedFrameCheckTimer;
        private readonly DispatcherTimer _deferredLayoutTimer;
        private readonly List<WeakReference<FrameworkElement>> _cachedAutoHideRoots = new List<WeakReference<FrameworkElement>>();
        private readonly Stack<DependencyObject> _flyoutTraversalStack = new Stack<DependencyObject>();
        private readonly Stack<(DependencyObject Node, int Depth)> _shallowTraversalStack = new Stack<(DependencyObject Node, int Depth)>();
        private readonly Queue<DependencyObject> _bfsTraversalQueue = new Queue<DependencyObject>();
        private readonly HashSet<FrameworkElement> _autoHideRootAdded = new HashSet<FrameworkElement>();

        private IVsMonitorSelection? _monitorSelection;
        private uint _selectionCookie;
        private Window? _mainWindow;
        private HwndSource? _mainWindowHwndSource;

        private int _airspaceGeneration;
        private int _delayedFrameCheckStep;
        private int _lastLayoutEvalTick;
        private bool _hasEvaluatedLayout;
        private bool _layoutEvalQueued;
        private bool _layoutHooked;
        private bool _autoHideCacheSearched;
        private bool _isSnapshotMode;
        private bool _isInMenuLoop;
        private bool _loggedAutoHideMissForCurrentFrame;
        private WeakReference<IVsWindowFrame>? _activeAutoHideFrame;
        private WeakReference<FrameworkElement>? _activeAutoHideElement;
        private string _activeAutoHideCaption = string.Empty;
        private bool _disposed;

        private readonly struct OverlayHit
        {
            public bool HasOverlay { get; }
            public string OverlayType { get; }
            public Rect OverlayRect { get; }
            public bool HasRect { get; }

            public OverlayHit(string overlayType, Rect overlayRect, bool hasRect)
            {
                HasOverlay = true;
                OverlayType = overlayType;
                OverlayRect = overlayRect;
                HasRect = hasRect;
            }

            public static OverlayHit None => default;
        }

        public WebViewAirspaceGuard(
            FrameworkElement hostGrid,
            WebView2 webView,
            Image previewSnapshot,
            Func<bool> isUiReady)
        {
            _hostGrid = hostGrid ?? throw new ArgumentNullException(nameof(hostGrid));
            _webView = webView ?? throw new ArgumentNullException(nameof(webView));
            _previewSnapshot = previewSnapshot ?? throw new ArgumentNullException(nameof(previewSnapshot));
            _isUiReady = isUiReady ?? throw new ArgumentNullException(nameof(isUiReady));

            _delayedFrameCheckTimer = new DispatcherTimer(DispatcherPriority.Background)
            {
                Interval = TimeSpan.FromMilliseconds(DelayedFrameCheck1Ms)
            };
            _delayedFrameCheckTimer.Tick += OnDelayedFrameCheckTick;

            _deferredLayoutTimer = new DispatcherTimer(DispatcherPriority.Background);
            _deferredLayoutTimer.Tick += OnDeferredLayoutTick;

            // Intentionally NO MouseLeave / MouseEnter / LostFocus / IsKeyboardFocusWithinChanged /
            // GetCursorPos / Deactivated / LocationChanged / SizeChanged snapshot triggers.
            _hostGrid.Loaded += OnHostGridLoaded;
            _hostGrid.Unloaded += OnHostGridUnloaded;
            _hostGrid.IsVisibleChanged += OnHostGridIsVisibleChanged;

            if (_hostGrid.IsLoaded)
            {
                AttachMainWindow(forceRefreshAutoHideCache: true);
                SyncLayoutHook();
            }
        }

        public void AttachServiceProvider(IServiceProvider serviceProvider)
        {
            if (serviceProvider == null || _disposed)
                return;

            _ = ThreadHelper.JoinableTaskFactory.RunAsync(async () =>
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (_disposed || _monitorSelection != null)
                    return;

                try
                {
                    _monitorSelection = serviceProvider.GetService(typeof(SVsShellMonitorSelection)) as IVsMonitorSelection;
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
                }
                catch
                {
                    _monitorSelection = null;
                }
            });
        }

        public void OnUiReady()
        {
            if (_disposed)
                return;

            AttachMainWindow(forceRefreshAutoHideCache: true);
            SyncLayoutHook();
            EvaluateAirspaceState("UiReady", focusWebViewOnExit: false);
        }

        public void HandleSnapshotPreviewMouseDown()
        {
            if (_disposed)
                return;

            _isInMenuLoop = false;
            AttachMainWindow(forceRefreshAutoHideCache: false);
            EvaluateAirspaceState("SnapshotMouseDown", focusWebViewOnExit: true);
        }

        private void OnHostGridLoaded(object sender, RoutedEventArgs e)
        {
            if (_disposed)
                return;

            AttachMainWindow(forceRefreshAutoHideCache: true);
            SyncLayoutHook();
            EvaluateAirspaceState("Loaded", focusWebViewOnExit: false);
        }

        private void OnHostGridUnloaded(object sender, RoutedEventArgs e)
        {
            _isInMenuLoop = false;
            StopTimers();
            UnhookLayout();
            DetachMainWindow();
        }

        private void OnHostGridIsVisibleChanged(object sender, DependencyPropertyChangedEventArgs e)
        {
            SyncLayoutHook();
            if (!_hostGrid.IsVisible)
            {
                StopTimers();
                return;
            }

            if (!_disposed && _isUiReady())
            {
                AttachMainWindow(forceRefreshAutoHideCache: false);
                EvaluateAirspaceState("IsVisibleChanged", focusWebViewOnExit: false);
            }
        }

        private void SyncLayoutHook()
        {
            bool shouldHook = !_disposed && _hostGrid.IsLoaded && _hostGrid.IsVisible && _isUiReady();
            if (shouldHook && !_layoutHooked)
            {
                _hostGrid.LayoutUpdated += OnLayoutUpdated;
                _layoutHooked = true;
            }
            else if (!shouldHook && _layoutHooked)
            {
                UnhookLayout();
            }
        }

        private void UnhookLayout()
        {
            if (_layoutHooked)
            {
                _hostGrid.LayoutUpdated -= OnLayoutUpdated;
                _layoutHooked = false;
            }
            _layoutEvalQueued = false;
            _deferredLayoutTimer.Stop();
        }

        private void StopTimers()
        {
            _delayedFrameCheckTimer.Stop();
            _delayedFrameCheckStep = 0;
            _deferredLayoutTimer.Stop();
            _layoutEvalQueued = false;
        }

        private void AttachMainWindow(bool forceRefreshAutoHideCache)
        {
            var win = Window.GetWindow(_hostGrid) ?? Application.Current?.MainWindow;
            if (ReferenceEquals(win, _mainWindow))
            {
                EnsureMainWindowHook();
                if (forceRefreshAutoHideCache || (!_autoHideCacheSearched && _mainWindow != null))
                {
                    RefreshAutoHideRootCache();
                }
                return;
            }

            DetachMainWindow();
            ClearActiveAutoHideFrame();
            _mainWindow = win;
            _cachedAutoHideRoots.Clear();
            _autoHideCacheSearched = false;

            if (_mainWindow != null)
            {
                EnsureMainWindowHook();
                RefreshAutoHideRootCache();
            }
        }

        private void EnsureMainWindowHook()
        {
            if (_mainWindow == null || _mainWindowHwndSource != null)
                return;

            try
            {
                if (PresentationSource.FromVisual(_mainWindow) is HwndSource src && !src.IsDisposed)
                {
                    _mainWindowHwndSource = src;
                    _mainWindowHwndSource.AddHook(MainWindowWndProc);
                }
            }
            catch
            {
                _mainWindowHwndSource = null;
            }
        }

        private void DetachMainWindow()
        {
            _isInMenuLoop = false;
            if (_mainWindowHwndSource != null)
            {
                try
                {
                    if (!_mainWindowHwndSource.IsDisposed)
                    {
                        _mainWindowHwndSource.RemoveHook(MainWindowWndProc);
                    }
                }
                catch
                {
                    // Ignore during shutdown
                }
                _mainWindowHwndSource = null;
            }

            _mainWindow = null;
            _cachedAutoHideRoots.Clear();
            _autoHideCacheSearched = false;
        }

        private IntPtr MainWindowWndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (msg == WmEnterMenuLoop)
            {
                _isInMenuLoop = true;
                if (!_disposed && _isUiReady() && _hostGrid.IsVisible)
                {
                    TryGetScreenRect(_hostGrid, out Rect webViewRect);
                    EnterSnapshotMode("WM_ENTERMENULOOP", new OverlayHit("Win32MenuLoop", Rect.Empty, hasRect: false), webViewRect);
                }
            }
            else if (msg == WmExitMenuLoop)
            {
                _isInMenuLoop = false;
                EvaluateAirspaceState("WM_EXITMENULOOP", focusWebViewOnExit: false);
            }
            return IntPtr.Zero;
        }

        private void OnLayoutUpdated(object? sender, EventArgs e)
        {
            if (_disposed || !_isUiReady() || !_hostGrid.IsVisible || _layoutEvalQueued)
                return;

            int minIntervalMs = _isSnapshotMode ? SnapshotLayoutThrottleMs : LiveLayoutThrottleMs;
            int now = Environment.TickCount;
            int elapsed = _hasEvaluatedLayout ? unchecked(now - _lastLayoutEvalTick) : minIntervalMs;

            if (elapsed >= minIntervalMs)
            {
                QueueLayoutEvaluation();
            }
            else if (!_deferredLayoutTimer.IsEnabled)
            {
                int remainingMs = Math.Max(1, minIntervalMs - Math.Max(0, elapsed));
                _deferredLayoutTimer.Interval = TimeSpan.FromMilliseconds(remainingMs);
                _deferredLayoutTimer.Start();
            }
        }

        private void OnDeferredLayoutTick(object? sender, EventArgs e)
        {
            _deferredLayoutTimer.Stop();
            if (_disposed || !_isUiReady() || !_hostGrid.IsVisible || _layoutEvalQueued)
                return;

            QueueLayoutEvaluation();
        }

        private void QueueLayoutEvaluation()
        {
            _layoutEvalQueued = true;
            _ = _hostGrid.Dispatcher.BeginInvoke(
                DispatcherPriority.Background,
                new Action(() =>
                {
                    _layoutEvalQueued = false;
                    if (_disposed || !_isUiReady() || !_hostGrid.IsVisible)
                        return;

                    _lastLayoutEvalTick = Environment.TickCount;
                    _hasEvaluatedLayout = true;
                    EvaluateAirspaceState("LayoutUpdated", focusWebViewOnExit: false);
                }));
        }

        private void ScheduleDelayedFrameChecks()
        {
            _delayedFrameCheckStep = 1;
            _delayedFrameCheckTimer.Stop();
            _delayedFrameCheckTimer.Interval = TimeSpan.FromMilliseconds(DelayedFrameCheck1Ms);
            _delayedFrameCheckTimer.Start();
        }

        private void OnDelayedFrameCheckTick(object? sender, EventArgs e)
        {
            _delayedFrameCheckTimer.Stop();
            if (_disposed || !_isUiReady() || !_hostGrid.IsVisible)
            {
                _delayedFrameCheckStep = 0;
                return;
            }

            if (_delayedFrameCheckStep == 1)
            {
                EvaluateAirspaceState("SEID_WindowFrame+60ms", focusWebViewOnExit: false);
                if (!_isSnapshotMode)
                {
                    _delayedFrameCheckStep = 2;
                    _delayedFrameCheckTimer.Interval = TimeSpan.FromMilliseconds(DelayedFrameCheck2DeltaMs);
                    _delayedFrameCheckTimer.Start();
                }
                else
                {
                    _delayedFrameCheckStep = 0;
                }
            }
            else if (_delayedFrameCheckStep == 2)
            {
                EvaluateAirspaceState("SEID_WindowFrame+160ms", focusWebViewOnExit: false);
                if (!_isSnapshotMode)
                {
                    _delayedFrameCheckStep = 3;
                    _delayedFrameCheckTimer.Interval = TimeSpan.FromMilliseconds(DelayedFrameCheck3DeltaMs);
                    _delayedFrameCheckTimer.Start();
                }
                else
                {
                    _delayedFrameCheckStep = 0;
                }
            }
            else if (_delayedFrameCheckStep == 3)
            {
                _delayedFrameCheckStep = 0;
                EvaluateAirspaceState("SEID_WindowFrame+320ms", focusWebViewOnExit: false);
                LogAutoHideMissIfApplicable();
            }
        }

        private void EvaluateAirspaceState(string reason, bool focusWebViewOnExit)
        {
            if (_disposed || !_isUiReady() || !_hostGrid.IsVisible)
                return;

            AttachMainWindow(forceRefreshAutoHideCache: false);

            bool hasWebViewRect = TryGetScreenRect(_hostGrid, out Rect webViewRect);
            OverlayHit hit = IsAnyOverlayIntersectingWebView(webViewRect, hasWebViewRect);

            if (hit.HasOverlay)
            {
                EnterSnapshotMode(reason, hit, webViewRect);
            }
            else
            {
                ExitSnapshotMode(reason, webViewRect, focusWebViewOnExit);
            }
        }

        private OverlayHit IsAnyOverlayIntersectingWebView(Rect webViewRect, bool hasWebViewRect)
        {
            // 1. Native/VS menu loop (always guard because Win32 menu popups may draw above HwndHost)
            if (_isInMenuLoop)
            {
                return new OverlayHit("Win32MenuLoop", Rect.Empty, hasRect: false);
            }

            if (!hasWebViewRect)
            {
                return OverlayHit.None;
            }

            // 2. Open WPF PopupRoot (ContextMenu, MenuItem dropdown, ComboBox) & Dock Drag Adorners
            //    Iterates PresentationSource.CurrentSources (O(1), typically 2-5 sources) and ignores ToolTips.
            OverlayHit sourceHit = FindIntersectingPopupOrDockAdorner(webViewRect);
            if (sourceHit.HasOverlay)
            {
                return sourceHit;
            }

            // 3. Expanded Auto-Hide flyout inside cached AutoHideRootControl references only
            //    (NEVER walks MainWindow every frame; ignores collapsed AutoHideTabItem strips).
            OverlayHit flyoutHit = FindIntersectingAutoHideFlyout(webViewRect);
            if (flyoutHit.HasOverlay)
            {
                return flyoutHit;
            }

            // 4. Active non-Visualizer IVsWindowFrame explicitly in VSFM_AutoHide mode (unpinned tool window)
            //    whose live content FrameworkElement physically overlaps WebViewHostGrid.
            return FindIntersectingActiveAutoHideFrame(webViewRect);
        }

        private OverlayHit FindIntersectingPopupOrDockAdorner(Rect webViewRect)
        {
            try
            {
                foreach (PresentationSource src in PresentationSource.CurrentSources)
                {
                    if (!(src is HwndSource hwndSrc) || hwndSrc.IsDisposed)
                        continue;

                    if (ReferenceEquals(hwndSrc, _mainWindowHwndSource))
                        continue;

                    if (!(hwndSrc.RootVisual is FrameworkElement root) || !root.IsVisible)
                        continue;

                    string rootTypeName = root.GetType().Name;

                    // 2a. Open WPF PopupRoot (menus / dropdowns / context menus; skip ToolTips)
                    if (string.Equals(rootTypeName, "PopupRoot", StringComparison.Ordinal))
                    {
                        if (root.Parent is Popup popup)
                        {
                            if (!popup.IsOpen || IsToolTipElement(popup.Child))
                                continue;
                        }

                        if (ContainsToolTipShallow(root))
                            continue;

                        if (root.ActualWidth > MinOverlayOverlapPx &&
                            root.ActualHeight > MinOverlayOverlapPx &&
                            TryGetScreenRect(root, out Rect popupRect) &&
                            IntersectsWithMinOverlap(popupRect, webViewRect, MinOverlayOverlapPx))
                        {
                            return new OverlayHit("PopupRoot", popupRect, hasRect: true);
                        }
                        continue;
                    }

                    // 2b. Active VS Dock Drag Adorners or Auto-Hide flyout hosted in a separate HwndSource.
                    //     Intentionally excludes static DockTarget containers and independent floating tool windows.
                    if (TryFindIntersectingDockAdorner(root, webViewRect, out OverlayHit adornerHit))
                    {
                        return adornerHit;
                    }
                    if (TryFindIntersectingAutoHideSourceElement(root, webViewRect, out OverlayHit autoHideSourceHit))
                    {
                        return autoHideSourceHit;
                    }
                }
            }
            catch
            {
                // Ignore transient PresentationSource enumeration changes
            }

            return OverlayHit.None;
        }

        private bool TryFindIntersectingDockAdorner(FrameworkElement root, Rect webViewRect, out OverlayHit hit)
        {
            hit = OverlayHit.None;
            _shallowTraversalStack.Clear();
            _shallowTraversalStack.Push((root, 0));
            int visited = 0;

            try
            {
                while (_shallowTraversalStack.Count > 0 && visited < MaxAdornerShallowNodes)
                {
                    var (node, depth) = _shallowTraversalStack.Pop();
                    visited++;

                    if (node is FrameworkElement fe)
                    {
                        if (!fe.IsVisible)
                            continue;

                        string typeName = fe.GetType().Name;
                        if (IsDockAdornerTypeName(typeName))
                        {
                            if (fe.ActualWidth > MinOverlayOverlapPx &&
                                fe.ActualHeight > MinOverlayOverlapPx &&
                                TryGetScreenRect(fe, out Rect adornerRect) &&
                                IntersectsWithMinOverlap(adornerRect, webViewRect, MinOverlayOverlapPx))
                            {
                                hit = new OverlayHit(typeName, adornerRect, hasRect: true);
                                return true;
                            }
                            continue;
                        }
                    }

                    if (depth >= 3 || !(node is Visual || node is Visual3D))
                        continue;

                    int childCount = VisualTreeHelper.GetChildrenCount(node);
                    for (int i = 0; i < childCount; i++)
                    {
                        _shallowTraversalStack.Push((VisualTreeHelper.GetChild(node, i), depth + 1));
                    }
                }
            }
            finally
            {
                _shallowTraversalStack.Clear();
            }

            return false;
        }

        private static bool IsDockAdornerTypeName(string typeName)
        {
            return typeName.IndexOf("DockAdorner", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private bool TryFindIntersectingAutoHideSourceElement(FrameworkElement root, Rect webViewRect, out OverlayHit hit)
        {
            hit = OverlayHit.None;
            _shallowTraversalStack.Clear();
            _shallowTraversalStack.Push((root, 0));
            int visited = 0;

            try
            {
                while (_shallowTraversalStack.Count > 0 && visited < MaxAdornerShallowNodes)
                {
                    var (node, depth) = _shallowTraversalStack.Pop();
                    visited++;

                    if (node is FrameworkElement fe)
                    {
                        if (!fe.IsVisible)
                            continue;

                        string typeName = fe.GetType().Name;
                        if (typeName.IndexOf("AutoHideTabItem", StringComparison.OrdinalIgnoreCase) >= 0)
                            continue;

                        if (IsAutoHideFlyoutBodyTypeName(typeName) &&
                            fe.ActualWidth > MinFlyoutExtentDip &&
                            fe.ActualHeight > MinFlyoutExtentDip &&
                            TryGetScreenRect(fe, out Rect flyoutRect) &&
                            IntersectsWithMinOverlap(flyoutRect, webViewRect, MinOverlayOverlapPx))
                        {
                            hit = new OverlayHit(typeName + ":Source", flyoutRect, hasRect: true);
                            return true;
                        }
                    }

                    if (depth >= 4 || !(node is Visual || node is Visual3D))
                        continue;

                    int childCount = VisualTreeHelper.GetChildrenCount(node);
                    for (int i = 0; i < childCount; i++)
                    {
                        _shallowTraversalStack.Push((VisualTreeHelper.GetChild(node, i), depth + 1));
                    }
                }
            }
            finally
            {
                _shallowTraversalStack.Clear();
            }

            return false;
        }

        private OverlayHit FindIntersectingActiveAutoHideFrame(Rect webViewRect)
        {
            if (_activeAutoHideFrame == null)
                return OverlayHit.None;

            if (!_activeAutoHideFrame.TryGetTarget(out IVsWindowFrame? frame) || frame == null)
            {
                ClearActiveAutoHideFrame();
                return OverlayHit.None;
            }

            try
            {
                if (ErrorHandler.Failed(frame.IsOnScreen(out int pfOnScreen)) || pfOnScreen == 0)
                {
                    ClearActiveAutoHideFrame();
                    return OverlayHit.None;
                }

                FrameworkElement? fe = null;
                if (_activeAutoHideElement != null && _activeAutoHideElement.TryGetTarget(out FrameworkElement? cachedFe))
                {
                    fe = cachedFe;
                }
                else
                {
                    fe = ExtractFrameFrameworkElement(frame);
                    if (fe != null)
                    {
                        _activeAutoHideElement = new WeakReference<FrameworkElement>(fe);
                    }
                }

                if (fe != null &&
                    fe.IsVisible &&
                    fe.ActualWidth > MinFlyoutExtentDip &&
                    fe.ActualHeight > MinFlyoutExtentDip &&
                    TryGetScreenRect(fe, out Rect frameRect) &&
                    IntersectsWithMinOverlap(frameRect, webViewRect, MinOverlayOverlapPx))
                {
                    return new OverlayHit("AutoHideFrameDocView:" + _activeAutoHideCaption, frameRect, hasRect: true);
                }
            }
            catch
            {
                ClearActiveAutoHideFrame();
            }

            return OverlayHit.None;
        }

        private void ClearActiveAutoHideFrame()
        {
            _activeAutoHideFrame = null;
            _activeAutoHideElement = null;
            _activeAutoHideCaption = string.Empty;
            _loggedAutoHideMissForCurrentFrame = false;
        }

        private void LogAutoHideMissIfApplicable()
        {
            if (_loggedAutoHideMissForCurrentFrame || _activeAutoHideFrame == null)
                return;
            if (!_activeAutoHideFrame.TryGetTarget(out IVsWindowFrame? frame) || frame == null)
                return;

            _loggedAutoHideMissForCurrentFrame = true;
            try
            {
                int onScreen = 0;
                frame.IsOnScreen(out onScreen);
                string docViewType = "none";
                string docViewRect = "none";
                if (_activeAutoHideElement != null && _activeAutoHideElement.TryGetTarget(out FrameworkElement? fe) && fe != null)
                {
                    docViewType = fe.GetType().Name;
                    if (TryGetScreenRect(fe, out Rect r))
                        docViewRect = FormatRect(r);
                }
                TryGetScreenRect(_hostGrid, out Rect webViewRect);
                WriteDiagnosticLog(
                    $"AutoHide miss | caption={_activeAutoHideCaption} | isOnScreen={onScreen} | " +
                    $"docView={docViewType} | docRect={docViewRect} | cachedRoots={_cachedAutoHideRoots.Count} | " +
                    $"webViewRect={FormatRect(webViewRect)}");
            }
            catch
            {
                // Ignore logging errors
            }
        }

        private static bool IsAutoHideWindowFrame(IVsWindowFrame frame, out string caption)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            caption = string.Empty;
            try
            {
                if (ErrorHandler.Succeeded(frame.GetProperty((int)__VSFPROPID.VSFPROPID_Caption, out object capObj)) && capObj is string s)
                {
                    caption = s.Trim();
                }

                if (ErrorHandler.Succeeded(frame.GetProperty((int)__VSFPROPID.VSFPROPID_FrameMode, out object modeObj)) && modeObj != null)
                {
                    int mode = Convert.ToInt32(modeObj);
                    return mode == (int)VSFRAMEMODE2.VSFM_AutoHide;
                }
            }
            catch
            {
                // Ignore
            }
            return false;
        }

        private static FrameworkElement? ExtractFrameFrameworkElement(IVsWindowFrame frame)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                if (ErrorHandler.Succeeded(frame.GetProperty((int)__VSFPROPID.VSFPROPID_DocView, out object viewObj)) && viewObj != null)
                {
                    if (viewObj is FrameworkElement fe)
                        return fe;

                    if (viewObj is IVsUIWpfElement wpfElem &&
                        ErrorHandler.Succeeded(wpfElem.GetFrameworkElement(out object rawFe)) &&
                        rawFe is FrameworkElement elem)
                    {
                        return elem;
                    }

                    if (viewObj is IVsWindowPane pane)
                    {
                        var contentProp = pane.GetType().GetProperty("Content");
                        if (contentProp?.GetValue(pane) is FrameworkElement paneFe)
                            return paneFe;
                    }
                }
            }
            catch
            {
                // Ignore
            }
            return null;
        }

        private OverlayHit FindIntersectingAutoHideFlyout(Rect webViewRect)
        {
            if (_cachedAutoHideRoots.Count == 0)
                return OverlayHit.None;

            for (int r = _cachedAutoHideRoots.Count - 1; r >= 0; r--)
            {
                if (!_cachedAutoHideRoots[r].TryGetTarget(out FrameworkElement? autoHideRoot) ||
                    autoHideRoot == null ||
                    PresentationSource.FromVisual(autoHideRoot) == null)
                {
                    _cachedAutoHideRoots.RemoveAt(r);
                    continue;
                }

                if (!autoHideRoot.IsVisible)
                    continue;

                _flyoutTraversalStack.Clear();
                _flyoutTraversalStack.Push(autoHideRoot);
                int visited = 0;

                try
                {
                    while (_flyoutTraversalStack.Count > 0 && visited < MaxFlyoutSubtreeNodes)
                    {
                        DependencyObject node = _flyoutTraversalStack.Pop();
                        visited++;

                        if (node is FrameworkElement fe)
                        {
                            if (!fe.IsVisible)
                                continue;

                            string typeName = fe.GetType().Name;

                            // Always skip collapsed tab item buttons (~24-32px edge chrome).
                            // Do NOT skip AutoHideChannelControl because VS 2022 / TcXaeShell may nest the flyout inside it.
                            if (typeName.IndexOf("AutoHideTabItem", StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                continue;
                            }

                            // Only match an expanded flyout body meeting ALL 3 criteria:
                            //   1. IsVisible == true
                            //   2. ActualWidth > 80 && ActualHeight > 80
                            //   3. Physical screen rect intersects WebViewHostGrid by > 4px in both W and H
                            if (IsAutoHideFlyoutBodyTypeName(typeName) &&
                                fe.ActualWidth > MinFlyoutExtentDip &&
                                fe.ActualHeight > MinFlyoutExtentDip &&
                                TryGetScreenRect(fe, out Rect flyoutRect) &&
                                IntersectsWithMinOverlap(flyoutRect, webViewRect, MinOverlayOverlapPx))
                            {
                                return new OverlayHit(typeName, flyoutRect, hasRect: true);
                            }
                        }

                        if (!(node is Visual || node is Visual3D))
                            continue;

                        int childCount = VisualTreeHelper.GetChildrenCount(node);
                        for (int i = 0; i < childCount; i++)
                        {
                            _flyoutTraversalStack.Push(VisualTreeHelper.GetChild(node, i));
                        }
                    }
                }
                finally
                {
                    _flyoutTraversalStack.Clear();
                }
            }

            return OverlayHit.None;
        }

        private static bool IsAutoHideFlyoutBodyTypeName(string typeName)
        {
            return typeName.IndexOf("AutoHideWindow", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   typeName.IndexOf("AutoHideSlide", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   typeName.IndexOf("AutoHideHwndContentControl", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   typeName.IndexOf("AutoHideFlyout", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   typeName.IndexOf("AutoHideFrame", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   typeName.IndexOf("AutoHideWell", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private bool HasLiveAutoHideRoot()
        {
            for (int i = _cachedAutoHideRoots.Count - 1; i >= 0; i--)
            {
                if (_cachedAutoHideRoots[i].TryGetTarget(out FrameworkElement? root) &&
                    root != null &&
                    PresentationSource.FromVisual(root) != null)
                {
                    return true;
                }
                _cachedAutoHideRoots.RemoveAt(i);
            }
            return false;
        }

        private void RefreshAutoHideRootCache()
        {
            _cachedAutoHideRoots.Clear();
            _autoHideCacheSearched = true;

            _autoHideRootAdded.Clear();

            try
            {
                // 1. Walk upward from _hostGrid first (O(depth), immune to large visual tree BFS cutoffs)
                try
                {
                    DependencyObject? cur = _hostGrid;
                    int steps = 0;
                    while (cur != null && steps < 64)
                    {
                        steps++;
                        if (cur is FrameworkElement curFe &&
                            curFe.GetType().Name.IndexOf("AutoHideRootControl", StringComparison.OrdinalIgnoreCase) >= 0 &&
                            _autoHideRootAdded.Add(curFe))
                        {
                            _cachedAutoHideRoots.Add(new WeakReference<FrameworkElement>(curFe));
                        }
                        cur = VisualTreeHelper.GetParent(cur);
                    }
                }
                catch
                {
                    // Continue with MainWindow BFS
                }

                if (_mainWindow == null)
                    return;

                try
                {
                    // 2. Breadth-first scan finds any sibling shell-level AutoHideRootControl nodes
                    //    without descending deep into Solution Explorer trees or editor documents.
                    _bfsTraversalQueue.Clear();
                    _bfsTraversalQueue.Enqueue(_mainWindow);
                    int visited = 0;

                    while (_bfsTraversalQueue.Count > 0 && visited < MaxAutoHideRootScanNodes)
                    {
                        DependencyObject node = _bfsTraversalQueue.Dequeue();
                        visited++;

                        if (node is FrameworkElement fe)
                        {
                            string typeName = fe.GetType().Name;
                            if (typeName.IndexOf("AutoHideRootControl", StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                if (_autoHideRootAdded.Add(fe))
                                {
                                    _cachedAutoHideRoots.Add(new WeakReference<FrameworkElement>(fe));
                                }
                                // Do not descend into AutoHideRootControl during discovery; nested search happens per-check.
                                continue;
                            }
                        }

                        if (!(node is Visual || node is Visual3D))
                            continue;

                        int childCount = VisualTreeHelper.GetChildrenCount(node);
                        for (int i = 0; i < childCount; i++)
                        {
                            _bfsTraversalQueue.Enqueue(VisualTreeHelper.GetChild(node, i));
                        }
                    }
                }
                catch
                {
                    // Ignore transient visual tree errors during shell startup/teardown
                }
            }
            finally
            {
                _bfsTraversalQueue.Clear();
                _autoHideRootAdded.Clear();
            }
        }

        private void EnterSnapshotMode(string reason, OverlayHit hit, Rect webViewRect)
        {
            if (_disposed || _isSnapshotMode)
                return;

            _isSnapshotMode = true;
            int gen = ++_airspaceGeneration;

            WriteDiagnosticLog(
                $"Live -> Snapshot | reason={reason} | overlayType={hit.OverlayType} | " +
                $"overlayRect={(hit.HasRect ? FormatRect(hit.OverlayRect) : "none")} | " +
                $"webViewRect={FormatRect(webViewRect)}");

            _ = CaptureAndFreezeAsync(gen, webViewRect);
        }

        private async Task CaptureAndFreezeAsync(int gen, Rect expectedWebViewRect)
        {
            if (_disposed || gen != _airspaceGeneration || !_isSnapshotMode || !_isUiReady())
                return;

            var core = _webView.CoreWebView2;
            if (core == null)
            {
                if (gen == _airspaceGeneration && _isSnapshotMode)
                {
                    _webView.Visibility = Visibility.Hidden;
                }
                return;
            }

            try
            {
                // Intentionally omit `using` so GC reclaims the buffer only after captureTask completes.
                var ms = new MemoryStream();
                Task captureTask = core.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Jpeg, ms);
                _ = captureTask.ContinueWith(
                    t => { _ = t.Exception; },
                    TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously);

                using var timeoutCts = new CancellationTokenSource();
                Task delayTask = Task.Delay(CaptureTimeoutMs, timeoutCts.Token);
                Task completed = await Task.WhenAny(captureTask, delayTask);
                timeoutCts.Cancel();

                // Discard stale async result immediately if a newer Live/Snapshot transition started
                if (_disposed || gen != _airspaceGeneration || !_isSnapshotMode)
                    return;

                if (completed == captureTask && !captureTask.IsFaulted && !captureTask.IsCanceled && ms.Length > 0)
                {
                    ms.Position = 0;
                    var bmp = new BitmapImage();
                    bmp.BeginInit();
                    bmp.CacheOption = BitmapCacheOption.OnLoad;
                    bmp.StreamSource = ms;
                    bmp.EndInit();
                    bmp.Freeze();

                    if (expectedWebViewRect.Width > 0 && expectedWebViewRect.Height > 0)
                    {
                        double dx = Math.Abs(bmp.PixelWidth - expectedWebViewRect.Width);
                        double dy = Math.Abs(bmp.PixelHeight - expectedWebViewRect.Height);
                        if (dx > 1.5 || dy > 1.5)
                        {
                            WriteDiagnosticLog(
                                $"DPI bmp_mismatch | bmp={bmp.PixelWidth}x{bmp.PixelHeight} | " +
                                $"webViewRect={FormatRect(expectedWebViewRect)}");
                        }
                    }

                    // Show SnapshotImage FIRST, then hide WebView2 with Visibility.Hidden (never Collapsed)
                    _previewSnapshot.Source = bmp;
                    _previewSnapshot.Visibility = Visibility.Visible;
                    _webView.Visibility = Visibility.Hidden;
                    return;
                }

                // Timeout or empty frame: still hide WebView2 over #1E1E1E background so IDE flyout is never clipped
                _webView.Visibility = Visibility.Hidden;
            }
            catch
            {
                if (!_disposed && gen == _airspaceGeneration && _isSnapshotMode)
                {
                    _webView.Visibility = Visibility.Hidden;
                }
            }
        }

        private void ExitSnapshotMode(string reason, Rect webViewRect, bool focusWebView)
        {
            if (_disposed)
                return;

            if (!_isSnapshotMode)
            {
                // Silently clean up any stale visual state without emitting a spurious transition log
                if (_webView.Visibility != Visibility.Visible ||
                    _previewSnapshot.Visibility != Visibility.Collapsed ||
                    _previewSnapshot.Source != null)
                {
                    _webView.Visibility = Visibility.Visible;
                    _previewSnapshot.Visibility = Visibility.Collapsed;
                    _previewSnapshot.Source = null;
                }
                return;
            }

            _isSnapshotMode = false;
            int gen = ++_airspaceGeneration;

            WriteDiagnosticLog(
                $"Snapshot -> Live | reason={reason} | overlayType=none | overlayRect=none | " +
                $"webViewRect={FormatRect(webViewRect)}");

            // Show Live WebView2 FIRST, wait 1 render frame, then hide & CLEAR SnapshotImage.Source
            _webView.Visibility = Visibility.Visible;
            if (focusWebView)
            {
                _webView.Focus();
            }

            _ = _hostGrid.Dispatcher.BeginInvoke(
                DispatcherPriority.Render,
                new Action(() =>
                {
                    if (_disposed || gen != _airspaceGeneration || _isSnapshotMode)
                        return;

                    _previewSnapshot.Visibility = Visibility.Collapsed;
                    _previewSnapshot.Source = null;
                }));
        }

        private static bool TryGetScreenRect(FrameworkElement element, out Rect screenRect)
        {
            screenRect = Rect.Empty;

            if (!element.IsVisible || element.ActualWidth <= 0 || element.ActualHeight <= 0)
                return false;

            if (PresentationSource.FromVisual(element) == null)
                return false;

            try
            {
                Point p1 = element.PointToScreen(new Point(0, 0));
                Point p2 = element.PointToScreen(new Point(element.ActualWidth, element.ActualHeight));

                double left = Math.Min(p1.X, p2.X);
                double top = Math.Min(p1.Y, p2.Y);
                double right = Math.Max(p1.X, p2.X);
                double bottom = Math.Max(p1.Y, p2.Y);
                double w = right - left;
                double h = bottom - top;

                if (w <= 0 || h <= 0)
                    return false;

                screenRect = new Rect(left, top, w, h);
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static bool IntersectsWithMinOverlap(Rect a, Rect b, double minOverlapPx)
        {
            double overlapW = Math.Min(a.Right, b.Right) - Math.Max(a.Left, b.Left);
            double overlapH = Math.Min(a.Bottom, b.Bottom) - Math.Max(a.Top, b.Top);
            return overlapW > minOverlapPx && overlapH > minOverlapPx;
        }

        private static bool IsToolTipElement(UIElement? element)
        {
            if (element == null)
                return false;

            return element is ToolTip ||
                   element.GetType().Name.IndexOf("ToolTip", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private static bool ContainsToolTipShallow(DependencyObject root)
        {
            if (!(root is Visual || root is Visual3D))
                return false;

            int count = VisualTreeHelper.GetChildrenCount(root);
            for (int i = 0; i < count; i++)
            {
                DependencyObject child = VisualTreeHelper.GetChild(root, i);
                if (child is ToolTip ||
                    child.GetType().Name.IndexOf("ToolTip", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    return true;
                }

                if (child is Visual || child is Visual3D)
                {
                    int grandCount = VisualTreeHelper.GetChildrenCount(child);
                    for (int j = 0; j < grandCount; j++)
                    {
                        DependencyObject grand = VisualTreeHelper.GetChild(child, j);
                        if (grand is ToolTip ||
                            grand.GetType().Name.IndexOf("ToolTip", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            return true;
                        }
                    }
                }
            }

            return false;
        }

        private static bool ResolveDiagnosticLogEnabled()
        {
            return TwinCatConstants.IsEnvFlagEnabled("TC_VISUALIZER_AIRSPACE_LOG");
        }

        private static string FormatRect(Rect r)
        {
            if (r.IsEmpty)
                return "none";

            return string.Format(
                CultureInfo.InvariantCulture,
                "{0},{1},{2},{3}",
                Math.Round(r.Left),
                Math.Round(r.Top),
                Math.Round(r.Width),
                Math.Round(r.Height));
        }

        private static void WriteDiagnosticLog(string message)
        {
            if (!EnableDiagnosticLog)
                return;

            try
            {
                string line = string.Format(
                    CultureInfo.InvariantCulture,
                    "[{0:HH:mm:ss.fff}] {1}{2}",
                    DateTime.Now,
                    message,
                    Environment.NewLine);

                lock (LogLock)
                {
                    bool overwrite = false;
                    if (File.Exists(LogFilePath))
                    {
                        if ((File.GetAttributes(LogFilePath) & FileAttributes.ReparsePoint) != 0)
                            return;

                        var info = new FileInfo(LogFilePath);
                        if (info.Length > MaxLogFileBytes)
                        {
                            overwrite = true;
                        }
                    }

                    using var fs = new FileStream(
                        LogFilePath,
                        overwrite ? FileMode.Create : FileMode.Append,
                        FileAccess.Write,
                        FileShare.ReadWrite);
                    using var writer = new StreamWriter(fs, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
                    writer.Write(line);
                }
            }
            catch
            {
                // Logging must never affect IDE stability
            }
        }

        #region IVsSelectionEvents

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
            if (elementid != (uint)VSConstants.VSSELELEMID.SEID_WindowFrame)
                return VSConstants.S_OK;

            if (_disposed || !_isUiReady() || !_hostGrid.IsVisible)
                return VSConstants.S_OK;

            try
            {
                bool isVisualizerActive = false;
                if (varValueNew is IVsWindowFrame frame &&
                    ErrorHandler.Succeeded(frame.GetGuidProperty((int)__VSFPROPID.VSFPROPID_GuidPersistenceSlot, out Guid slot)))
                {
                    isVisualizerActive = slot == TwinCatConstants.ToolWindowGuid;
                }

                // Lazily retry AutoHideRootControl discovery only on frame transitions (never inside LayoutUpdated)
                AttachMainWindow(forceRefreshAutoHideCache: !HasLiveAutoHideRoot());

                if (isVisualizerActive)
                {
                    ClearActiveAutoHideFrame();
                    _delayedFrameCheckTimer.Stop();
                    _delayedFrameCheckStep = 0;
                    EvaluateAirspaceState("SEID_WindowFrame:Visualizer", focusWebViewOnExit: false);
                }
                else
                {
                    if (varValueNew is IVsWindowFrame activeFrame && IsAutoHideWindowFrame(activeFrame, out string caption))
                    {
                        _activeAutoHideFrame = new WeakReference<IVsWindowFrame>(activeFrame);
                        FrameworkElement? fe = ExtractFrameFrameworkElement(activeFrame);
                        _activeAutoHideElement = fe != null ? new WeakReference<FrameworkElement>(fe) : null;
                        _activeAutoHideCaption = caption;
                        _loggedAutoHideMissForCurrentFrame = false;
                    }
                    else
                    {
                        ClearActiveAutoHideFrame();
                    }

                    // NEVER blindly enter Snapshot Mode for pinned windows (e.g. Error List).
                    // Check real physical overlap immediately, then re-check briefly in case an Auto-Hide flyout animates open.
                    EvaluateAirspaceState("SEID_WindowFrame", focusWebViewOnExit: false);
                    if (!_isSnapshotMode)
                    {
                        ScheduleDelayedFrameChecks();
                    }
                }
            }
            catch
            {
                // Ignore transient COM errors
            }

            return VSConstants.S_OK;
        }

        public int OnCmdUIContextChanged(uint dwCmdUICookie, int fActive)
        {
            return VSConstants.S_OK;
        }

        #endregion

        public void Dispose()
        {
            if (_disposed)
                return;
            _disposed = true;
            _airspaceGeneration++;

            StopTimers();
            _delayedFrameCheckTimer.Tick -= OnDelayedFrameCheckTick;
            _deferredLayoutTimer.Tick -= OnDeferredLayoutTick;

            UnhookLayout();
            _hostGrid.Loaded -= OnHostGridLoaded;
            _hostGrid.Unloaded -= OnHostGridUnloaded;
            _hostGrid.IsVisibleChanged -= OnHostGridIsVisibleChanged;

            DetachMainWindow();
            ClearActiveAutoHideFrame();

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

            _previewSnapshot.Source = null;
        }
    }
}
