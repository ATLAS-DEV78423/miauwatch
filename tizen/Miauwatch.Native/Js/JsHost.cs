using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Jint;
using Jint.Native;

namespace Miauwatch.Native.Js
{
    /// <summary>
    /// Runs the app's JavaScript in Jint on its own thread, and gives it what a browser or React
    /// Native would: timers, fetch, storage, the remote's keys, and the native tree (exposed to JS as
    /// <c>host</c>; Js/host-shims.js builds the browser APIs on it).
    /// <para>
    /// The JS thread runs one queued task at a time, then the promise jobs it queued. The main loop
    /// only draws: each commit's operations are copied out of Jint here and applied there, so
    /// React's work never blocks a frame.
    /// </para>
    /// </summary>
    public sealed class JsHost : ITreeEvents
    {
        readonly Engine _engine;
        readonly IMainLoop _loop;
        readonly IClock _clock;
        readonly Func<ShadowTree> _tree;
        readonly string _dataDir;
        readonly Action<string> _log;
        readonly HttpClient _http;
        readonly BlockingCollection<Action> _queue = new BlockingCollection<Action>();
        readonly Dictionary<int, Timer> _timers = new Dictionary<int, Timer>();
        Dictionary<string, string> _storage;
        readonly Thread _thread;

        // Key-to-screen: from a key arriving on the main loop to its commit applied there.
        readonly ConcurrentQueue<double> _keysReceived = new ConcurrentQueue<double>();
        double _currentKeyAt = -1;
        readonly List<double> _keyToScreen = new List<double>();
        readonly List<double> _applyMs = new List<double>();

        /// <summary>Log key-to-screen statistics every this many keys (0: never).</summary>
        public int KeySummaryEvery = 10;

        /// <summary>The OS version JS sees as Platform.Version.</summary>
        public string PlatformVersion = "";

        /// <summary>Settings the app reads with host.config(key): the server address, and so on.</summary>
        public readonly Dictionary<string, string> Config = new Dictionary<string, string>();

        /// <summary>JS asked to exit (BackHandler.exitApp()); raised on the JS thread.</summary>
        public event Action ExitRequested;

        public JsHost(IMainLoop loop, IClock clock, Func<ShadowTree> tree, string dataDir, Action<string> log, HttpMessageHandler http = null)
        {
            _loop = loop;
            _clock = clock;
            _tree = tree;
            _dataDir = dataDir;
            _log = log;
            _http = http == null ? new HttpClient() : new HttpClient(http);
            _http.Timeout = TimeSpan.FromSeconds(30);
            _engine = new Engine();
            _engine.SetValue("host", new HostApi(this));
            _storage = LoadStorage();
            // React and Jint recurse deeply; the TV's default thread stack is too small.
            _thread = new Thread(WorkerLoop, 16 * 1024 * 1024) { IsBackground = true, Name = "js" };
            _thread.Start();
        }

        /// <summary>
        /// Runs the shims, then <paramref name="bundle"/>, then the component it registered as
        /// <paramref name="appKey"/> (AppRegistry); returns at once.
        /// </summary>
        public void Start(string bundle, string bundleName, string appKey)
        {
            Run(() =>
            {
                var started = _clock.Now;
                using (var stream = typeof(JsHost).Assembly.GetManifestResourceStream("host-shims.js"))
                using (var reader = new StreamReader(stream))
                {
                    _engine.Execute(reader.ReadToEnd(), "host-shims.js");
                }
                var shims = _clock.Now - started;
                started = _clock.Now;
                _engine.Execute(bundle, bundleName);
                _log("js: shims " + F0(shims) + " ms, " + bundleName + " parsed and run in " + F0(_clock.Now - started) + " ms");
                started = _clock.Now;
                Call("__hostRunApplication", appKey);
                _log("js: " + appKey + " first render in " + F0(_clock.Now - started) + " ms");
            });
        }

        /// <summary>Queues work for the JS thread.</summary>
        public void Run(Action action) => _queue.Add(action);

        void WorkerLoop()
        {
            foreach (var action in _queue.GetConsumingEnumerable())
            {
                try
                {
                    action();
                    _engine.Advanced.ProcessTasks();
                }
                catch (Exception e)
                {
                    _log("js error: " + e.Message + (e is Jint.Runtime.JavaScriptException js ? " at " + js.Location.Start.Line + ":" + js.Location.Start.Column + " " + js.JavaScriptStackTrace : ""));
                }
            }
        }

        /// <summary>A key from the remote, by its Tizen name (Left, Return, XF86Back, …).</summary>
        public void Key(string name)
        {
            _keysReceived.Enqueue(_clock.Now);
            Run(() =>
            {
                _keysReceived.TryDequeue(out _currentKeyAt);
                Call("__hostKey", name);
                _currentKeyAt = -1;
            });
        }

        void Call(string function, params JsValue[] args)
        {
            var fn = _engine.GetValue(function);
            if (fn.IsUndefined()) return;
            _engine.Invoke(fn, args);
        }

        // --- ITreeEvents (main loop → JS) ------------------------------------------------------------

        public void Layout(int nodeId, double x, double y, double width, double height) =>
            Run(() => Call("__hostLayout", nodeId, x, y, width, height));

        public void Measured(int callbackId, double x, double y, double width, double height, double pageX, double pageY) =>
            Run(() => Call("__hostMeasure", callbackId, x, y, width, height, pageX, pageY));

        public void AnimationEnded(int animationId, bool finished, double value) =>
            Run(() => Call("__hostAnimationEnd", animationId, finished, value));

        // --- Called from JS (on the JS thread) ---------------------------------------------------

        double Commit(JsValue ops)
        {
            var start = _clock.Now;
            var batch = NativeOp.FromJs(ops);
            var keyAt = _currentKeyAt;
            _currentKeyAt = -1;
            _loop.Post(() =>
            {
                try
                {
                    var applyStart = _clock.Now;
                    _tree().Apply(batch);
                    if (keyAt < 0) return;
                    var end = _clock.Now;
                    _applyMs.Add(end - applyStart);
                    _keyToScreen.Add(end - keyAt);
                    if (KeySummaryEvery > 0 && _keyToScreen.Count % KeySummaryEvery == 0) _log(KeySummary());
                }
                catch (Exception e)
                {
                    _log("apply error: " + e);
                }
            });
            return _clock.Now - start;
        }

        string KeySummary()
        {
            string Stats(List<double> values)
            {
                var v = values.OrderBy(x => x).ToList();
                double At(double p) => v[Math.Min(v.Count - 1, (int)(p * v.Count))];
                return "median " + F0(At(0.5)) + " ms, p90 " + F0(At(0.9)) + " ms, max " + F0(v[v.Count - 1]) + " ms";
            }
            return "key-to-screen (" + _keyToScreen.Count + " keys): " + Stats(_keyToScreen) + "; main-loop apply: " + Stats(_applyMs);
        }

        void SetTimer(int id, double ms, bool repeat)
        {
            var period = (int)Math.Max(ms, 1);
            // Always one-shot: an interval is re-armed after its callback has run, so a callback
            // slower than the period never queues a backlog ahead of keys and fetches.
            Timer timer = null;
            timer = new Timer(_ => Run(() =>
            {
                if (!_timers.TryGetValue(id, out var current) || current != timer) return;
                if (!repeat)
                {
                    _timers.Remove(id);
                    timer.Dispose();
                }
                try
                {
                    Call("__hostTimer", id);
                }
                finally
                {
                    // Still registered: the callback didn't clear it.
                    if (repeat && _timers.TryGetValue(id, out current) && current == timer)
                        timer.Change(period, Timeout.Infinite);
                }
            }), null, Timeout.Infinite, Timeout.Infinite);
            _timers[id] = timer;
            timer.Change(period, Timeout.Infinite);
        }

        void ClearTimer(int id)
        {
            if (!_timers.TryGetValue(id, out var timer)) return;
            _timers.Remove(id);
            timer.Dispose();
        }

        async Task FetchAsync(int id, string method, string url, string headersJson, string body)
        {
            try
            {
                using var request = new HttpRequestMessage(new HttpMethod(method), url);
                string contentType = null;
                foreach (var header in ParseFlatJson(headersJson))
                {
                    if (header.Key == "content-type") contentType = header.Value;
                    else request.Headers.TryAddWithoutValidation(header.Key, header.Value);
                }
                if (body != null)
                {
                    request.Content = new StringContent(body, Encoding.UTF8);
                    request.Content.Headers.ContentType = System.Net.Http.Headers.MediaTypeHeaderValue.Parse(contentType ?? "text/plain");
                }

                using var response = await _http.SendAsync(request).ConfigureAwait(false);
                var text = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
                var headers = response.Headers.Concat(response.Content.Headers)
                    .GroupBy(h => h.Key.ToLowerInvariant())
                    .ToDictionary(group => group.Key, group => string.Join(", ", group.SelectMany(h => h.Value)));
                var status = (int)response.StatusCode;
                // ToFlatJson uses the engine, so it runs on the JS thread.
                Run(() =>
                {
                    string headersJsonResult;
                    try
                    {
                        headersJsonResult = ToFlatJson(headers);
                    }
                    catch (Exception e)
                    {
                        Call("__hostFetchDone", id, 0, "{}", JsValue.Null, "unreadable response headers: " + e.Message);
                        return;
                    }
                    Call("__hostFetchDone", id, status, headersJsonResult, text, JsValue.Null);
                });
            }
            catch (Exception e)
            {
                Run(() => Call("__hostFetchDone", id, 0, "{}", JsValue.Null, e.GetBaseException().Message));
            }
        }

        // --- Storage: localStorage as a JSON file in the app's data folder -------------------------

        string StoragePath => Path.Combine(_dataDir, "localStorage.json");

        string StorageTempPath => StoragePath + ".tmp";

        Dictionary<string, string> LoadStorage()
        {
            try
            {
                if (File.Exists(StoragePath)) return ParseFlatJson(File.ReadAllText(StoragePath));
                // No storage file but a complete temp file: a save stopped before its move. The temp
                // file is only moved once fully written, so it parses or is discarded.
                if (File.Exists(StorageTempPath))
                {
                    var recovered = ParseFlatJson(File.ReadAllText(StorageTempPath));
                    File.Move(StorageTempPath, StoragePath);
                    _log("storage recovered from " + Path.GetFileName(StorageTempPath));
                    return recovered;
                }
                return new Dictionary<string, string>();
            }
            catch (Exception e)
            {
                _log("storage unreadable, starting empty: " + e.Message);
                return new Dictionary<string, string>();
            }
        }

        /// <summary>
        /// Writes <paramref name="storage"/> to disk and only then makes it the live map, so a
        /// failed save leaves memory matching the file.
        /// </summary>
        void SaveStorage(Dictionary<string, string> storage)
        {
            var temp = StorageTempPath;
            File.WriteAllText(temp, ToFlatJson(storage));
            // File.Replace is a single rename over the old file on Linux, so there is never a
            // moment without a storage file.
            if (File.Exists(StoragePath)) File.Replace(temp, StoragePath, null);
            else File.Move(temp, StoragePath);
            _storage = storage;
        }

        // Headers and storage are flat string maps. Jint parses and writes them, so .NET needs no
        // JSON library (a newer System.Text.Json would clash with the TV's .NET runtime).
        Dictionary<string, string> ParseFlatJson(string json)
        {
            var result = new Dictionary<string, string>();
            if (string.IsNullOrEmpty(json)) return result;
            var parsed = new Jint.Native.Json.JsonParser(_engine).Parse(json).AsObject();
            foreach (var key in parsed.GetOwnPropertyKeys()) result[key.ToString()] = parsed.Get(key).ToString();
            return result;
        }

        string ToFlatJson(Dictionary<string, string> map)
        {
            var obj = new JsObject(_engine);
            foreach (var entry in map) obj.Set(entry.Key, entry.Value);
            return new Jint.Native.Json.JsonSerializer(_engine).Serialize(obj).ToString();
        }

        static string F0(double v) => v.ToString("0", CultureInfo.InvariantCulture);

        /// <summary>The <c>host</c> object JS sees. Every method runs on the JS thread.</summary>
        public sealed class HostApi
        {
            readonly JsHost _host;

            internal HostApi(JsHost host)
            {
                _host = host;
            }

            public double commit(JsValue ops) => _host.Commit(ops);
            public double now() => _host._clock.Now;
            public void log(string level, string message) => _host._log("console." + level + ": " + message);
            public void setTimer(double id, double ms, bool repeat) => _host.SetTimer((int)id, ms, repeat);
            public void clearTimer(double id) => _host.ClearTimer((int)id);
            public void fetch(double id, string method, string url, string headersJson, string body) => _ = _host.FetchAsync((int)id, method, url, headersJson, body);
            public string storageGet(string key) => _host._storage.TryGetValue(key, out var value) ? value : null;

            public void storageSet(string key, string value)
            {
                var next = new Dictionary<string, string>(_host._storage) { [key] = value };
                _host.SaveStorage(next);
            }

            public void storageRemove(string key)
            {
                if (!_host._storage.ContainsKey(key)) return;
                var next = new Dictionary<string, string>(_host._storage);
                next.Remove(key);
                _host.SaveStorage(next);
            }

            public void exit() => _host.ExitRequested?.Invoke();
            public string config(string key) => _host.Config.TryGetValue(key, out var value) ? value : null;
            public string platformVersion() => _host.PlatformVersion;
            public double screenWidth() => _host._tree().ScreenWidth;
            public double screenHeight() => _host._tree().ScreenHeight;
        }
    }
}
