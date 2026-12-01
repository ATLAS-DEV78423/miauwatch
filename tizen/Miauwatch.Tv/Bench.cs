using System;
using System.Collections.Generic;
using ElmSharp;
using Miauwatch.Native;
using Miauwatch.Native.Js;

namespace Miauwatch.Tv
{
    /// <summary>
    /// The web app's TV benchmark (scripts/tv-bench.mjs, docs/development/tv-benchmarks.md) replayed
    /// with the same keys and timings: from Home, Down × 2, then four windows: 4 × Right 600 ms apart
    /// (row 3, first pass), 4 × Left back, Right held 2.5 s (a key every 50 ms), 3 × Down 800 ms apart.
    /// Each window records every frame, pauses included. Turned on by bench=true in res/config.txt.
    /// </summary>
    static class Bench
    {
        public static void Run(JsHost js, ShadowTree tree, IMainLoop loop, Action<string> log, Action done)
        {
            var steps = new List<(Action action, double waitMs)>();
            void Wait(double ms) => steps.Add((null, ms));
            void Press(string key, int repeat, double delay)
            {
                for (var i = 0; i < repeat; i++) steps.Add((() => js.Key(key), delay));
            }
            void Start() => steps.Add((() => tree.Frames.WindowStart(loop), 0));
            void Stop(string name) => steps.Add((() => log("bench: " + name + ": " + tree.Frames.WindowStop()), 0));

            Wait(3000);
            Press("Down", 2, 1500);
            Wait(1500);
            Start(); Press("Right", 4, 600); Stop("row 3 first pass, 4 x Right");
            Wait(1500);
            Start(); Press("Left", 4, 600); Stop("row 3, 4 x Left back");
            Wait(1500);
            Start(); Press("Right", 50, 50); Stop("hold Right 2.5 s");
            Wait(1500);
            Start(); Press("Down", 3, 800); Stop("3 x Down, 800 ms apart");
            Wait(1000);
            steps.Add((() => { log("bench: done"); done(); }, 0));

            var index = 0;
            void Next()
            {
                while (index < steps.Count)
                {
                    var (action, waitMs) = steps[index++];
                    action?.Invoke();
                    if (waitMs > 0)
                    {
                        EcoreMainloop.AddTimer(waitMs / 1000.0, () => { Next(); return false; });
                        return;
                    }
                }
            }
            log("bench: starting in 3 s, hands off the remote");
            Next();
        }
    }
}
