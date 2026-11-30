using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using ElmSharp;
using Miauwatch.Native;
using Miauwatch.Native.Js;
using Tizen.Applications;

namespace Miauwatch.Tv
{
    /// <summary>
    /// The TV app: a full-screen window, the JS runtime with the app's bundle (res/app.js), and
    /// Evas views for the tree it renders. Remote keys go to JS; JS decides when Back exits.
    /// </summary>
    public sealed class App : CoreUIApplication
    {
        static readonly HttpClient Http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };

        Window _window;
        EcoreLoop _loop;
        ShadowTree _tree;
        JsHost _js;
        EcoreEvent<EcoreKeyEventArgs> _keyDown;
        Dictionary<string, string> _config = new Dictionary<string, string>();
        string _beaconUrl;

        protected override void OnCreate()
        {
            base.OnCreate();
            try
            {
                Start();
            }
            catch (Exception e)
            {
                Log("start failed: " + e);
                throw;
            }
        }

        void Start()
        {
            var resource = Current.DirectoryInfo.Resource;
            var data = Current.DirectoryInfo.Data;
            _config = ReadConfig(Path.Combine(resource, "config.txt"));
            _config.TryGetValue("beacon", out _beaconUrl);
            var clock = new StopwatchClock();

            Elementary.Initialize();
            Elementary.ThemeOverlay();
            _window = new Window("Miauwatch") { BackgroundColor = Color.Black };
            _window.Show();
            var size = _window.ScreenSize;
            Log("window " + size.Width + "x" + size.Height + ", " + EcoreLoop.UseSixtyFps());

            TextBlock.AddFontDirectory(Path.Combine(resource, "fonts"));
            _loop = new EcoreLoop();
            var views = new EvasViews(_window, data, Log);
            _tree = new ShadowTree(views, new TextMeasurer(_window), _loop, clock, size.Width, size.Height, Log);
            views.Tree = _tree;

            _js = new JsHost(_loop, clock, () => _tree, data, Log);
            _tree.Events = _js;
            foreach (var entry in _config) _js.Config[entry.Key] = entry.Value;
            _js.PlatformVersion = Tizen.System.Information.TryGetValue("http://tizen.org/feature/platform.version", out string version) ? version : "";
            _js.ExitRequested += () => _loop.Post(Exit);
            Log("js host ready in " + clock.Now.ToString("0") + " ms");
            _js.Start(File.ReadAllText(Path.Combine(resource, "app.js")), "app.js", "main");

            // Kept in a field: a local would let the GC free the callback the TV still calls.
            _keyDown = new EcoreEvent<EcoreKeyEventArgs>(EcoreEventType.KeyDown, EcoreKeyEventArgs.Create);
            _keyDown.On += (s, e) => _js.Key(e.KeyName);
        }

        bool _benchStarted;

        // The benchmark starts once Home's first rows have their cards (the demo logs "home ready"),
        // so it never times an empty carousel; with no rows it reports that and exits.
        void OnLog(string message)
        {
            if (_benchStarted || !message.StartsWith("console.log: home ")) return;
            if (!_config.TryGetValue("bench", out var bench) || bench != "true") return;
            void Done() => EcoreMainloop.AddTimer(0.5, () => { Exit(); return false; });
            if (message == "console.log: home empty")
            {
                _benchStarted = true;
                Log("bench: skipped, Home has no rows");
                Log("bench: done");
                _loop.Post(Done);
            }
            else if (message == "console.log: home ready")
            {
                _benchStarted = true;
                _loop.Post(() => Bench.Run(_js, _tree, _loop, Log, Done));
            }
        }

        // Development builds send their log to scripts' beacon listener (TVs block dlog).
        void Log(string message)
        {
            OnLog(message);
            if (string.IsNullOrEmpty(_beaconUrl)) return;
            try { Http.GetAsync(_beaconUrl + Uri.EscapeDataString(message)); } catch { }
        }

        static Dictionary<string, string> ReadConfig(string path)
        {
            var config = new Dictionary<string, string>();
            if (!File.Exists(path)) return config;
            foreach (var line in File.ReadAllLines(path))
            {
                var eq = line.IndexOf('=');
                if (eq <= 0 || line.TrimStart().StartsWith("#")) continue;
                config[line.Substring(0, eq).Trim()] = line.Substring(eq + 1).Trim();
            }
            return config;
        }

        static void Main(string[] args)
        {
            new App().Run(args);
        }
    }
}
