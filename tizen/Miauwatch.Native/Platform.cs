using System;

namespace Miauwatch.Native
{
    // What the core needs from the platform it runs on. The TV implements these with Ecore, Evas
    // and ElmSharp (Miauwatch.Tv); the tests implement them in memory.

    /// <summary>The thread that owns the screen (Ecore's main loop on the TV).</summary>
    public interface IMainLoop
    {
        /// <summary>Runs <paramref name="action"/> on the main loop, soon, from any thread.</summary>
        void Post(Action action);

        /// <summary>
        /// Calls <paramref name="tick"/> once per display frame, on the main loop, until it
        /// returns false.
        /// </summary>
        void RequestFrames(Func<bool> tick);
    }

    /// <summary>Milliseconds from a fixed start, with sub-millisecond precision.</summary>
    public interface IClock
    {
        double Now { get; }
    }

    public sealed class StopwatchClock : IClock
    {
        readonly System.Diagnostics.Stopwatch _watch = System.Diagnostics.Stopwatch.StartNew();
        public double Now => _watch.Elapsed.TotalMilliseconds;
    }

    public struct TextStyle
    {
        public string FontFamily;
        public double FontSize;
        /// <summary>CSS weight: 100–900.</summary>
        public int FontWeight;
        public bool Italic;
        /// <summary>Line height in points; 0 means the font's own.</summary>
        public double LineHeight;
        public double LetterSpacing;
        /// <summary>0 means no limit.</summary>
        public int NumberOfLines;
        public string TextAlign;

        public string Key => FontFamily + "|" + FontSize + "|" + FontWeight + "|" + Italic + "|" + LineHeight + "|" + LetterSpacing + "|" + NumberOfLines + "|" + TextAlign;
    }

    /// <summary>Measures text for layout, on the main loop.</summary>
    public interface ITextMeasurer
    {
        /// <summary>
        /// The size <paramref name="text"/> takes in <paramref name="style"/>, wrapped at
        /// <paramref name="maxWidth"/> (NaN: no limit).
        /// </summary>
        (double width, double height) Measure(string text, TextStyle style, double maxWidth);
    }

    /// <summary>
    /// Draws one node: created when the node is, updated when its frame, opacity or props change,
    /// destroyed with it. Implemented with Evas objects on the TV.
    /// </summary>
    public interface INodeView
    {
        /// <summary>
        /// <paramref name="frame"/> is in screen points, translate included; opacity is the
        /// node's times its ancestors'.
        /// </summary>
        void Update(ShadowNode node, Frame frame, double opacity);

        void Destroy();
    }

    public interface IViewFactory
    {
        INodeView Create(ShadowNode node);

        /// <summary>
        /// Whether paint order needs restoring though no child moved (a view made new objects that
        /// the platform stacks on top).
        /// </summary>
        bool WantsRestack { get; }

        /// <summary>Restores paint order: tree order, children over their parent.</summary>
        void Restack(ShadowNode root);
    }

    public struct Frame : IEquatable<Frame>
    {
        public int X, Y, Width, Height;

        public Frame(int x, int y, int width, int height)
        {
            X = x;
            Y = y;
            Width = width;
            Height = height;
        }

        public bool Equals(Frame other) => X == other.X && Y == other.Y && Width == other.Width && Height == other.Height;
        public override bool Equals(object obj) => obj is Frame f && Equals(f);
        public override int GetHashCode() => ((X * 397 ^ Y) * 397 ^ Width) * 397 ^ Height;
        public override string ToString() => X + "," + Y + " " + Width + "x" + Height;
    }
}
