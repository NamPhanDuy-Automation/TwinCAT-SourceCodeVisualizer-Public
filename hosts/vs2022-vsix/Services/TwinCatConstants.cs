using System;
using System.IO;

namespace TwinCAT.CodeVisualizer.Vsix.Services
{
    internal static class TwinCatConstants
    {
        public const string ToolWindowCaption = "TwinCAT Source Code Visualizer";
        public const string ToolWindowGuidString = "a7f31c90-41b2-4e8d-9f30-6a82d1f4c7e1";
        public static readonly Guid ToolWindowGuid = new Guid(ToolWindowGuidString);

        public static readonly string[] SupportedSourceExtensions =
        {
            ".TcPOU", ".TcDUT", ".TcGVL", ".TcIO", ".TcMETH", ".TcAct", ".TcProp"
        };

        public static bool IsSupportedSourceFile(string? path)
        {
            if (string.IsNullOrWhiteSpace(path))
                return false;

            string ext = Path.GetExtension(path);
            foreach (string supported in SupportedSourceExtensions)
            {
                if (ext.Equals(supported, StringComparison.OrdinalIgnoreCase))
                    return true;
            }
            return false;
        }

        public static bool IsEnvFlagEnabled(string name)
        {
            string? val = Environment.GetEnvironmentVariable(name);
            if (string.IsNullOrWhiteSpace(val))
                return false;

            string trimmed = val!.Trim();
            return string.Equals(trimmed, "1", StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(trimmed, "true", StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(trimmed, "on", StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(trimmed, "yes", StringComparison.OrdinalIgnoreCase);
        }

        public static string GetExtensionDirectory()
        {
            return Path.GetDirectoryName(typeof(TwinCatConstants).Assembly.Location)
                   ?? AppDomain.CurrentDomain.BaseDirectory;
        }
    }
}
