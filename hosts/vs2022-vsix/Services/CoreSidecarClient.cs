using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace TwinCAT.CodeVisualizer.Vsix.Services
{
    /// <summary>
    /// Manages the Rust static-analysis sidecar process (`tc-visualizer-core.exe`) over UTF-8 stdio JSON-RPC 2.0.
    /// </summary>
    public sealed class CoreSidecarClient : IDisposable
    {
        private static readonly TimeSpan DefaultCallTimeout = TimeSpan.FromSeconds(30);
        private const int MaxStderrTailChars = 2048;

        private readonly Process _process;
        private readonly StreamWriter _stdinWriter;
        private readonly SemaphoreSlim _writeLock = new SemaphoreSlim(1, 1);
        private readonly ConcurrentDictionary<string, TaskCompletionSource<JObject>> _pendingHostCalls =
            new ConcurrentDictionary<string, TaskCompletionSource<JObject>>(StringComparer.Ordinal);
        private readonly object _stderrLock = new object();
        private readonly StringBuilder _stderrTail = new StringBuilder();
        private int _nextHostId;
        private volatile bool _disposed;

        public bool IsRunning => !_disposed && IsProcessAlive();

        public event Action<string>? RawMessageReceived;
        public event Action? Exited;

        internal static JObject ParseJsonSafe(string raw)
        {
            using var sr = new StringReader(raw);
            using var reader = new JsonTextReader(sr)
            {
                DateParseHandling = DateParseHandling.None,
                MaxDepth = 64
            };
            return JObject.Load(reader);
        }

        public CoreSidecarClient(string exePath)
        {
            if (!File.Exists(exePath))
                throw new FileNotFoundException("Rust sidecar executable not found.", exePath);

            var utf8NoBom = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
            var psi = new ProcessStartInfo
            {
                FileName = exePath,
                WorkingDirectory = Path.GetDirectoryName(exePath) ?? AppDomain.CurrentDomain.BaseDirectory,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = utf8NoBom,
                StandardErrorEncoding = utf8NoBom
            };

            _process = Process.Start(psi) ?? throw new InvalidOperationException("Failed to start tc-visualizer-core.exe.");
            _stdinWriter = new StreamWriter(_process.StandardInput.BaseStream, utf8NoBom)
            {
                AutoFlush = true
            };

            _ = Task.Run(ReadStdoutLoopAsync);
            _ = Task.Run(DrainStderrLoopAsync);
        }

        private bool IsProcessAlive()
        {
            try
            {
                return !_process.HasExited;
            }
            catch
            {
                return false;
            }
        }

        private string GetStderrTail()
        {
            lock (_stderrLock)
            {
                return _stderrTail.ToString().Trim();
            }
        }

        public async Task<bool> SendRawJsonAsync(string jsonLine)
        {
            if (_disposed || !IsProcessAlive() || string.IsNullOrWhiteSpace(jsonLine))
                return false;

            bool locked = false;
            try
            {
                await _writeLock.WaitAsync().ConfigureAwait(false);
                locked = true;
                if (_disposed || !IsProcessAlive())
                    return false;
                await _stdinWriter.WriteLineAsync(jsonLine).ConfigureAwait(false);
                await _stdinWriter.FlushAsync().ConfigureAwait(false);
                return true;
            }
            catch (Exception ex) when (ex is IOException || ex is InvalidOperationException || ex is ObjectDisposedException)
            {
                return false;
            }
            finally
            {
                if (locked)
                {
                    try { _writeLock.Release(); } catch (ObjectDisposedException) { }
                }
            }
        }

        public async Task<JToken?> CallAsync(string method, object? paramsObj = null, TimeSpan? timeout = null)
        {
            if (!IsRunning)
                throw new InvalidOperationException("Rust sidecar is not running.");

            string id = "host_" + Interlocked.Increment(ref _nextHostId);
            var tcs = new TaskCompletionSource<JObject>(TaskCreationOptions.RunContinuationsAsynchronously);
            _pendingHostCalls[id] = tcs;

            var payload = JsonConvert.SerializeObject(new
            {
                jsonrpc = "2.0",
                id,
                method,
                @params = paramsObj ?? new { }
            }, Formatting.None);

            TimeSpan effectiveTimeout = timeout ?? DefaultCallTimeout;

            try
            {
                bool sent = await SendRawJsonAsync(payload).ConfigureAwait(false);
                if (!sent)
                {
                    throw new InvalidOperationException($"Failed to send RPC '{method}' to Rust sidecar.");
                }

                using var delayCts = new CancellationTokenSource();
                Task delayTask = Task.Delay(effectiveTimeout, delayCts.Token);
                Task finished = await Task.WhenAny(tcs.Task, delayTask).ConfigureAwait(false);
                if (finished != tcs.Task)
                {
                    tcs.TrySetCanceled();
                    throw new TimeoutException($"Sidecar RPC '{method}' timed out after {effectiveTimeout.TotalSeconds:0}s.");
                }

                delayCts.Cancel();
                var resp = await tcs.Task.ConfigureAwait(false);
                if (resp["error"] != null && resp["error"]!.Type != JTokenType.Null)
                {
                    throw new InvalidOperationException(resp["error"]?["message"]?.Value<string>() ?? "Sidecar RPC error");
                }
                return resp["result"];
            }
            finally
            {
                _pendingHostCalls.TryRemove(id, out _);
            }
        }

        private async Task ReadStdoutLoopAsync()
        {
            try
            {
                while (!_disposed)
                {
                    string? line = await _process.StandardOutput.ReadLineAsync().ConfigureAwait(false);
                    if (line == null)
                        break;
                    if (string.IsNullOrWhiteSpace(line))
                        continue;

                    if (!_pendingHostCalls.IsEmpty &&
                        line.IndexOf("\"host_", StringComparison.Ordinal) >= 0)
                    {
                        try
                        {
                            var obj = ParseJsonSafe(line);
                            string? id = obj["id"]?.Type == JTokenType.String ? obj["id"]!.Value<string>() : null;
                            if (id != null && id.StartsWith("host_", StringComparison.Ordinal) &&
                                _pendingHostCalls.TryRemove(id, out var tcs))
                            {
                                tcs.TrySetResult(obj);
                                continue;
                            }
                        }
                        catch
                        {
                            // Forward raw line if non-standard
                        }
                    }

                    try
                    {
                        RawMessageReceived?.Invoke(line);
                    }
                    catch
                    {
                        // Never let a UI subscriber error terminate the stdout reader loop
                    }
                }
            }
            catch
            {
                // Process exited or stream closed
            }
            finally
            {
                string tail = GetStderrTail();
                string message = string.IsNullOrEmpty(tail)
                    ? "Rust sidecar exited unexpectedly."
                    : $"Rust sidecar exited unexpectedly: {tail}";

                foreach (var kv in _pendingHostCalls)
                {
                    if (_disposed)
                        kv.Value.TrySetCanceled();
                    else
                        kv.Value.TrySetException(new IOException(message));
                }
                _pendingHostCalls.Clear();

                if (!_disposed)
                {
                    try { Exited?.Invoke(); } catch { }
                }
            }
        }

        private async Task DrainStderrLoopAsync()
        {
            try
            {
                var buffer = new char[1024];
                while (!_disposed)
                {
                    int read = await _process.StandardError.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false);
                    if (read <= 0)
                        break;

                    lock (_stderrLock)
                    {
                        _stderrTail.Append(buffer, 0, read);
                        if (_stderrTail.Length > MaxStderrTailChars)
                        {
                            _stderrTail.Remove(0, _stderrTail.Length - MaxStderrTailChars);
                        }
                    }
                }
            }
            catch
            {
                // Ignore
            }
        }

        public void Dispose()
        {
            if (_disposed)
                return;
            _disposed = true;

            RawMessageReceived = null;
            Exited = null;

            foreach (var kv in _pendingHostCalls)
            {
                kv.Value.TrySetCanceled();
            }
            _pendingHostCalls.Clear();

            try { _stdinWriter.Dispose(); } catch { }
            try
            {
                if (!_process.HasExited)
                {
                    if (!_process.WaitForExit(500))
                        _process.Kill();
                }
            }
            catch { }
            try { _process.Dispose(); } catch { }
            try { _writeLock.Dispose(); } catch { }
        }
    }
}
