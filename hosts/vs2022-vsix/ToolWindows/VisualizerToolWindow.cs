using System;
using System.Runtime.InteropServices;
using Microsoft.VisualStudio.Shell;
using TwinCAT.CodeVisualizer.Vsix.Services;

namespace TwinCAT.CodeVisualizer.Vsix.ToolWindows
{
    [Guid(TwinCatConstants.ToolWindowGuidString)]
    public sealed class VisualizerToolWindow : ToolWindowPane
    {
        public VisualizerToolWindowControl Control { get; }

        public VisualizerToolWindow() : base(null)
        {
            Caption = TwinCatConstants.ToolWindowCaption;
            Control = new VisualizerToolWindowControl();
            Content = Control;
        }

        protected override void Initialize()
        {
            base.Initialize();
            var sessionStore = (Package as VisualizerPackage)?.SessionStore ?? new VisualizerSessionStore();
            bool ownsSession = !(Package is VisualizerPackage);
            Control.AttachHost(this, sessionStore, ownsSession);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                Control.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
