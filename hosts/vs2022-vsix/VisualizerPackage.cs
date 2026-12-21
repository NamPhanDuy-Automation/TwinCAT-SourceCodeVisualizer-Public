using System;
using System.ComponentModel.Design;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using TwinCAT.CodeVisualizer.Vsix.Services;
using TwinCAT.CodeVisualizer.Vsix.ToolWindows;
using Task = System.Threading.Tasks.Task;

namespace TwinCAT.CodeVisualizer.Vsix
{
    [PackageRegistration(UseManagedResourcesOnly = true, AllowsBackgroundLoading = true)]
    [Guid(PackageGuidString)]
    [ProvideMenuResource("Menus.ctmenu", 1)]
    [ProvideToolWindow(typeof(VisualizerToolWindow), DocumentLikeTool = true)]
    public sealed class VisualizerPackage : AsyncPackage
    {
        public const string PackageGuidString = "7d3b21c4-8f0a-4a51-b9e2-4f91d8c3a201";
        public static readonly Guid CommandSetGuid = new Guid("4c9a128e-3b5c-44e9-8f12-9d63a1c5b710");

        public const int OpenVisualizerToolWindowId = 0x0100;
        public const int VisualizeActivePouId = 0x0101;
        public const int VisualizerWindowInstanceId = 0;

        // Lightweight in-memory store (zero process/WebView2 startup during InitializeAsync).
        internal VisualizerSessionStore SessionStore { get; } = new VisualizerSessionStore();

        protected override async Task InitializeAsync(CancellationToken cancellationToken, IProgress<ServiceProgressData> progress)
        {
            await JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);

            var commandService = await GetServiceAsync(typeof(IMenuCommandService)) as IMenuCommandService;
            if (commandService != null)
            {
                var openCmdId = new CommandID(CommandSetGuid, OpenVisualizerToolWindowId);
                commandService.AddCommand(new MenuCommand(ExecuteOpenToolWindow, openCmdId));

                var visualizeCmdId = new CommandID(CommandSetGuid, VisualizeActivePouId);
                commandService.AddCommand(new MenuCommand(ExecuteVisualizeActivePou, visualizeCmdId));
            }
        }

        private void ExecuteOpenToolWindow(object sender, EventArgs e)
        {
            JoinableTaskFactory.RunAsync(async () =>
            {
                await ShowVisualizerWindowAsync();
            });
        }

        private void ExecuteVisualizeActivePou(object sender, EventArgs e)
        {
            JoinableTaskFactory.RunAsync(async () =>
            {
                await JoinableTaskFactory.SwitchToMainThreadAsync(DisposalToken);
                // Capture active TwinCAT editor/selection BEFORE focusing the Visualizer tool window
                var preCaptured = TwinCAT.CodeVisualizer.Vsix.Services.VsTwinCatBridge.TryCaptureCurrentIdeTarget(this);
                var window = await ShowVisualizerWindowAsync();
                if (window != null)
                {
                    await window.Control.VisualizeActiveDocumentAsync(preCaptured);
                }
            });
        }

        private async System.Threading.Tasks.Task<VisualizerToolWindow?> ShowVisualizerWindowAsync()
        {
            await JoinableTaskFactory.SwitchToMainThreadAsync(DisposalToken);
            // Always pin id = 0 so DocumentLikeTool never spawns duplicate canvas tabs.
            var window = await ShowToolWindowAsync(
                typeof(VisualizerToolWindow),
                VisualizerWindowInstanceId,
                create: true,
                cancellationToken: DisposalToken) as VisualizerToolWindow;

            if (window?.Frame is IVsWindowFrame frame)
            {
                Microsoft.VisualStudio.ErrorHandler.ThrowOnFailure(frame.Show());
            }

            return window;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                SessionStore.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
