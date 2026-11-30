using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.Linq;
using Miauwatch.Native;
using Miauwatch.Native.Js;
using Xunit;

namespace Miauwatch.Native.Tests
{
    /// <summary>Bundles js/sample.tsx like the TV build and runs it in Jint against the tree.</summary>
    public class JsHostTests : IDisposable
    {
        static readonly Lazy<string> Bundle = new Lazy<string>(BuildSample);

        readonly TestLoop _loop = new TestLoop();
        readonly ManualClock _clock = new ManualClock();
        readonly RecordingViews _views = new RecordingViews();
        readonly string _data = Path.Combine(Path.GetTempPath(), "miauwatch-test-" + Guid.NewGuid().ToString("N"));
        readonly ShadowTree _tree;
        readonly JsHost _host;
        // Errors the worker thread logged; checked on the test thread while draining.
        readonly ConcurrentQueue<string> _errors = new ConcurrentQueue<string>();

        public JsHostTests()
        {
            Directory.CreateDirectory(_data);
            _tree = new ShadowTree(_views, new FixedWidthText(), _loop, _clock, 1920, 1080, _ => { });
            _host = new JsHost(_loop, _clock, () => _tree, _data, message => { if (message.Contains("error")) _errors.Enqueue(message); });
            _tree.Events = _host;
        }

        public void Dispose() => Directory.Delete(_data, true);

        static string RepoRoot()
        {
            var dir = new DirectoryInfo(AppContext.BaseDirectory);
            while (dir != null && !File.Exists(Path.Combine(dir.FullName, "tizen", "js", "build.mjs"))) dir = dir.Parent;
            return dir?.FullName ?? throw new InvalidOperationException("repository not found");
        }

        static string BuildSample()
        {
            var root = RepoRoot();
            var output = Path.Combine(Path.GetTempPath(), "miauwatch-sample-" + Guid.NewGuid().ToString("N") + ".js");
            var start = new ProcessStartInfo("node")
            {
                WorkingDirectory = root,
                RedirectStandardError = true,
                RedirectStandardOutput = true,
            };
            start.ArgumentList.Add("tizen/js/build.mjs");
            start.ArgumentList.Add("tizen/Miauwatch.Native.Tests/js/sample.tsx");
            start.ArgumentList.Add(output);
            using (var node = Process.Start(start) ?? throw new InvalidOperationException("node didn't start"))
            {
                try
                {
                    // Both streams read at once, so neither pipe fills and blocks node.
                    var stdout = node.StandardOutput.ReadToEndAsync();
                    var stderr = node.StandardError.ReadToEndAsync();
                    if (!node.WaitForExit(120_000))
                    {
                        node.Kill(true);
                        throw new TimeoutException("bundling the sample took over 2 minutes");
                    }
                    node.WaitForExit();
                    if (node.ExitCode != 0) throw new Exception("bundle failed: " + stderr.Result + stdout.Result);
                    return File.ReadAllText(output);
                }
                finally
                {
                    if (File.Exists(output)) File.Delete(output);
                }
            }
        }

        void DrainUntil(Func<bool> done) => _loop.DrainUntil(() =>
        {
            if (_errors.TryDequeue(out var error)) throw new Exception(error);
            return done();
        });

        ShadowNode TextNode() => _views.Keys().Select(_tree.Find).FirstOrDefault(n => n?.IsText == true);

        [Fact]
        public void RunsTheAppAndAnswersTheRemote()
        {
            _host.Start(Bundle.Value, "sample.js", "main");
            DrainUntil(() => TextNode() != null);
            var text = TextNode();
            Assert.Equal("Count 0", text.Text);
            Assert.Equal(new Frame(10, 10, 70, 20), _views.Views[text.Id].Frame);

            _host.Key("Right");
            DrainUntil(() => TextNode().Text == "Count 1");
            var bar = _tree.Find(_views.Keys().First(id => _tree.Find(id).Type == "View" && _tree.Find(id).Props.ContainsKey("translateX")));
            // Count 1's animation (to 100 over 100 ms) starts from the worker: keep frames coming
            // until the bar gets there, rather than assuming which animation the first frame runs.
            var target = 10 + 70 + 10 + 100;
            DrainUntil(() =>
            {
                _clock.Now += 50;
                _loop.Frame();
                return _views.Views[bar.Id].Frame.X == target;
            });
            Assert.Equal(target, _views.Views[bar.Id].Frame.X);
        }
    }

    static class RecordingViewsExtensions
    {
        public static System.Collections.Generic.IEnumerable<int> Keys(this RecordingViews views) => views.Views.Keys.ToList();
    }
}
