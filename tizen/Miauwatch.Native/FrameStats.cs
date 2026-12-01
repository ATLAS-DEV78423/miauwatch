using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace Miauwatch.Native
{
    /// <summary>
    /// Frame timing on the main loop.
    /// <list type="bullet">
    /// <item>Animation sessions: from the first animation to the last one ending. Per frame, the gap
    /// since the previous one (over 25 ms is at least one missed 60 Hz frame) and whether a commit
    /// ran in between.</item>
    /// <item>Benchmark windows: every frame between <see cref="WindowStart"/> and
    /// <see cref="WindowStop"/>, pauses included, with the same summary as the web app's
    /// scripts/tv-bench.mjs.</item>
    /// </list>
    /// </summary>
    public sealed class FrameStats
    {
        readonly IClock _clock;
        readonly Action<string> _log;

        double _sessionStart, _lastTick, _maxGap, _tickWork;
        int _frames, _slow, _slowWithCommit, _sessions;
        bool _committedSinceTick;
        // Lifetime percentiles use 1 ms buckets, with >= 1000 ms grouped into the last bucket.
        const int GapOverflow = 1000;
        readonly long[] _gapHistogram = new long[GapOverflow + 1];
        long _allFrames, _allSlow, _allSlowWithCommit;

        List<double> _window;
        double _windowStart, _windowLast;

        /// <summary>Log a summary of every frame so far after this many animations (0: never).</summary>
        public int SummaryEvery = 10;

        public FrameStats(IClock clock, Action<string> log)
        {
            _clock = clock;
            _log = log;
        }

        internal void Committed() => _committedSinceTick = true;

        internal void AnimationStarted()
        {
            _sessionStart = _lastTick = _clock.Now;
            _frames = _slow = _slowWithCommit = 0;
            _maxGap = _tickWork = 0;
            _committedSinceTick = false;
        }

        internal void Tick(double workMs)
        {
            var now = _clock.Now;
            var gap = now - _lastTick;
            _lastTick = now;
            _frames++;
            _tickWork += workMs;
            _allFrames++;
            _gapHistogram[(int)Math.Min(GapOverflow, Math.Max(0, Math.Floor(gap)))]++;
            if (gap > _maxGap) _maxGap = gap;
            if (gap > 25)
            {
                _slow++;
                _allSlow++;
                if (_committedSinceTick)
                {
                    _slowWithCommit++;
                    _allSlowWithCommit++;
                }
            }
            _committedSinceTick = false;
        }

        internal void AnimationEnded()
        {
            _sessions++;
            var duration = _clock.Now - _sessionStart;
            _log("anim: " + _frames + " frames in " + F0(duration) + " ms (" + F0(_frames * 1000 / Math.Max(1, duration)) + " fps), max gap " + F0(_maxGap) +
                " ms, " + _slow + " slow (" + _slowWithCommit + " with a commit), tick work avg " + (_tickWork / Math.Max(1, _frames)).ToString("0.00", CultureInfo.InvariantCulture) + " ms");
            if (SummaryEvery > 0 && _sessions % SummaryEvery == 0) _log(Summary());
        }

        public string Summary()
        {
            if (_allFrames == 0) return "frames: none";
            string At(double p)
            {
                long rank = (long)(p * _allFrames);
                for (int i = 0; i < GapOverflow; i++)
                {
                    rank -= _gapHistogram[i];
                    if (rank < 0) return F0(i);
                }
                return GapOverflow + "+";
            }
            return "frames: " + _allFrames + " in " + _sessions + " animations, gap median " + At(0.5) + " ms, p90 " + At(0.9) +
                " ms, p99 " + At(0.99) + " ms, slow " + _allSlow + " (" + F1(100.0 * _allSlow / _allFrames) + "%), " + _allSlowWithCommit + " of them with a commit";
        }

        /// <summary>Starts recording every frame, like a requestAnimationFrame chain.</summary>
        public void WindowStart(IMainLoop loop)
        {
            var frames = _window = new List<double>();
            _windowStart = _windowLast = _clock.Now;
            loop.RequestFrames(() =>
            {
                if (_window != frames) return false;
                var now = _clock.Now;
                frames.Add(now - _windowLast);
                _windowLast = now;
                return true;
            });
        }

        /// <summary>Stops recording; the summary has tv-bench.mjs's fields.</summary>
        public string WindowStop()
        {
            var f = _window;
            _window = null;
            if (f == null || f.Count < 2) return "no frames";
            var elapsed = _clock.Now - _windowStart;
            f = f.Skip(1).ToList();
            var s = f.OrderBy(x => x).ToList();
            string At(double q) => F1(s[Math.Min(s.Count - 1, (int)(s.Count * q))]);
            int Over(double ms) => f.Count(x => x > ms);
            return F0(f.Count / (elapsed / 1000)) + " fps over " + F1(elapsed / 1000) + " s | " + f.Count + " frames, p50 " + At(0.5) + " ms, p90 " + At(0.9) +
                " ms, p95 " + At(0.95) + " ms, max " + F0(s[s.Count - 1]) + " ms | over 34 ms: " + Over(34) + ", over 50 ms: " + Over(50);
        }

        static string F0(double v) => v.ToString("0", CultureInfo.InvariantCulture);
        static string F1(double v) => v.ToString("0.0", CultureInfo.InvariantCulture);
    }
}
