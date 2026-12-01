using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using Miauwatch.Native;

namespace Miauwatch.Native.Tests
{
    sealed class ManualClock : IClock
    {
        public double Now { get; set; }
    }

    /// <summary>A main loop the test drives: posted work runs on Drain(), frames on Frame().</summary>
    sealed class TestLoop : IMainLoop
    {
        readonly Queue<Action> _posted = new Queue<Action>();
        readonly List<Func<bool>> _frames = new List<Func<bool>>();
        readonly object _lock = new object();

        public void Post(Action action)
        {
            lock (_lock) _posted.Enqueue(action);
        }

        public void RequestFrames(Func<bool> tick) => _frames.Add(tick);

        public bool Drain()
        {
            var ran = false;
            while (true)
            {
                Action next;
                lock (_lock)
                {
                    if (_posted.Count == 0) return ran;
                    next = _posted.Dequeue();
                }
                next();
                ran = true;
            }
        }

        /// <summary>Waits (up to 10 s) for work posted from another thread, running it.</summary>
        public void DrainUntil(Func<bool> done)
        {
            var deadline = DateTime.UtcNow.AddSeconds(10);
            while (!done())
            {
                if (!Drain()) Thread.Sleep(5);
                if (DateTime.UtcNow > deadline) throw new TimeoutException("the main loop never got there");
            }
        }

        public int FrameCallbacks => _frames.Count;

        public void Frame()
        {
            foreach (var tick in _frames.ToList())
            {
                if (!tick()) _frames.Remove(tick);
            }
        }
    }

    /// <summary>Text 10 points wide per character and 20 per line, wrapped at maxWidth.</summary>
    sealed class FixedWidthText : ITextMeasurer
    {
        public int Calls;

        public (double width, double height) Measure(string text, TextStyle style, double maxWidth)
        {
            Calls++;
            var width = text.Length * 10.0;
            if (double.IsNaN(maxWidth) || width <= maxWidth) return (width, 20);
            var lines = Math.Ceiling(width / maxWidth);
            if (style.NumberOfLines > 0) lines = Math.Min(lines, style.NumberOfLines);
            return (maxWidth, lines * 20);
        }
    }

    sealed class RecordingViews : IViewFactory
    {
        public readonly Dictionary<int, RecordingView> Views = new Dictionary<int, RecordingView>();
        public int Restacks;

        public INodeView Create(ShadowNode node)
        {
            var view = new RecordingView(this, node.Id);
            Views[node.Id] = view;
            return view;
        }

        public bool WantsRestack => false;

        public void Restack(ShadowNode root) => Restacks++;
    }

    sealed class RecordingView : INodeView
    {
        readonly RecordingViews _owner;
        readonly int _id;
        public Frame Frame;
        public double Opacity;
        public double ImageAlpha;
        public int Updates;

        public RecordingView(RecordingViews owner, int id)
        {
            _owner = owner;
            _id = id;
        }

        public void Update(ShadowNode node, Frame frame, double opacity)
        {
            Frame = frame;
            Opacity = opacity;
            ImageAlpha = node.ImageAlpha;
            Updates++;
        }

        public void Destroy() => _owner.Views.Remove(_id);
    }

    sealed class RecordingEvents : ITreeEvents
    {
        public readonly List<string> Log = new List<string>();
        public void Layout(int nodeId, double x, double y, double width, double height) => Log.Add($"layout {nodeId} {x},{y} {width}x{height}");
        public void Measured(int callbackId, double x, double y, double width, double height, double pageX, double pageY) => Log.Add($"measured {callbackId} {x},{y} {width}x{height} page {pageX},{pageY}");
        public void AnimationEnded(int animationId, bool finished, double value) => Log.Add($"ended {animationId} {finished} {value}");
    }
}
