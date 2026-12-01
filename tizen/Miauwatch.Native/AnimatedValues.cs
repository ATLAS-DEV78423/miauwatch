using System;
using System.Collections.Generic;

namespace Miauwatch.Native
{
    /// <summary>A number animated natively (React Native's Animated.Value with useNativeDriver).</summary>
    public sealed class AnimatedValue
    {
        public readonly int Id;
        public double Value;
        internal Timing Running;

        internal AnimatedValue(int id, double value)
        {
            Id = id;
            Value = value;
        }
    }

    internal sealed class Timing
    {
        public int AnimationId;
        public double From, To, Start, Duration;
        public double[] Frames;
    }

    /// <summary>
    /// The animated values JS created, and the timings running on them. Ticked once per frame on
    /// the main loop; JS runs nothing per frame.
    /// </summary>
    public sealed class AnimatedValues
    {
        const double FrameMs = 1000.0 / 60;

        readonly Dictionary<int, AnimatedValue> _values = new Dictionary<int, AnimatedValue>();
        readonly List<AnimatedValue> _running = new List<AnimatedValue>();
        readonly IClock _clock;
        int _nextInternalId = -1;

        /// <summary>A timing ended: its animation id, whether it reached its end, the value.</summary>
        public event Action<int, bool, double> Ended;

        public AnimatedValues(IClock clock)
        {
            _clock = clock;
        }

        public bool Animating => _running.Count > 0;

        public AnimatedValue Get(int id) => _values.TryGetValue(id, out var v) ? v : null;

        public void Create(int id, double value) => _values[id] = new AnimatedValue(id, value);

        /// <summary>A value only native code drives (an image's fade-in); never seen by JS.</summary>
        internal AnimatedValue CreateInternal(double value)
        {
            var v = new AnimatedValue(_nextInternalId--, value);
            _values[v.Id] = v;
            return v;
        }

        public void Drop(int id)
        {
            if (!_values.TryGetValue(id, out var v)) return;
            Stop(v);
            _values.Remove(id);
        }

        public void Set(int id, double value)
        {
            if (!_values.TryGetValue(id, out var v)) return;
            Stop(v);
            v.Value = value;
        }

        public void Stop(int id)
        {
            if (_values.TryGetValue(id, out var v)) Stop(v);
        }

        void Stop(AnimatedValue v)
        {
            var timing = v.Running;
            if (timing == null) return;
            v.Running = null;
            _running.Remove(v);
            Ended?.Invoke(timing.AnimationId, false, v.Value);
        }

        /// <summary>
        /// Animates from the value's current number (on screen now, so a new target mid-animation
        /// continues smoothly) to <paramref name="to"/>.
        /// </summary>
        public void Start(int animationId, int valueId, double to, double durationMs, double[] frames, double delayMs)
        {
            if (!_values.TryGetValue(valueId, out var v)) return;
            Stop(v);
            if (durationMs <= 0 || frames == null || frames.Length == 0)
            {
                v.Value = to;
                Ended?.Invoke(animationId, true, to);
                return;
            }
            v.Running = new Timing
            {
                AnimationId = animationId,
                From = v.Value,
                To = to,
                Start = _clock.Now + delayMs,
                Duration = durationMs,
                Frames = frames,
            };
            _running.Add(v);
        }

        /// <summary>Advances every running timing to now. Returns whether any is still running.</summary>
        public bool Tick()
        {
            if (_running.Count == 0) return false;
            var now = _clock.Now;
            for (var i = _running.Count - 1; i >= 0; i--)
            {
                var v = _running[i];
                var t = v.Running;
                var elapsed = now - t.Start;
                if (elapsed < 0) continue;
                if (elapsed >= t.Duration)
                {
                    v.Value = t.To;
                    v.Running = null;
                    _running.RemoveAt(i);
                    Ended?.Invoke(t.AnimationId, true, t.To);
                    continue;
                }
                v.Value = t.From + (t.To - t.From) * Progress(t.Frames, elapsed);
            }
            return _running.Count > 0;
        }

        // The eased progress at `elapsed` ms, between the two frames around it.
        static double Progress(double[] frames, double elapsed)
        {
            var position = elapsed / FrameMs;
            var index = (int)position;
            if (index >= frames.Length - 1) return frames[frames.Length - 1];
            var fraction = position - index;
            return frames[index] + (frames[index + 1] - frames[index]) * fraction;
        }

        /// <summary>Ease-out cubic sampled like JS would, for native-only animations.</summary>
        internal static double[] EaseOutCubic(double durationMs)
        {
            var count = Math.Max(2, (int)Math.Ceiling(durationMs / FrameMs) + 1);
            var frames = new double[count];
            for (var i = 0; i < count; i++)
            {
                var t = Math.Min(1, i * FrameMs / durationMs);
                frames[i] = 1 - Math.Pow(1 - t, 3);
            }
            return frames;
        }
    }
}
