using System;
using System.Collections.Generic;
using System.Globalization;

namespace Miauwatch.Native
{
    /// <summary>
    /// One node of the native tree: the host component React created (View, Text, Image, …), its
    /// props, its Yoga node and its view. Lives on the main loop.
    /// </summary>
    public sealed class ShadowNode
    {
        public readonly int Id;
        public readonly string Type;
        public ShadowNode Parent { get; internal set; }
        public readonly List<ShadowNode> Children = new List<ShadowNode>();

        internal Facebook.Yoga.Node Yoga;
        public INodeView View { get; internal set; }
        internal HashSet<string> LayoutKeys = new HashSet<string>();

        public Dictionary<string, object> Props { get; private set; } = new Dictionary<string, object>();

        /// <summary>Position in the parent and size, from the last layout (points).</summary>
        public double Left, Top, Width, Height;

        // Animatable: a number or a binding to an animated value.
        internal Animatable TranslateX, TranslateY, ScaleX = Animatable.Of(1), ScaleY = Animatable.Of(1), Opacity = Animatable.Of(1);
        /// <summary>An image's fade-in, driven natively when it finishes decoding.</summary>
        internal Animatable ImageOpacity = Animatable.Of(1);

        // What was last drawn, to skip nodes that didn't change.
        internal Frame PaintedFrame = new Frame(int.MinValue, int.MinValue, -1, -1);
        internal double PaintedOpacity = -1, PaintedImageOpacity = -1;

        /// <summary>
        /// Where the node was last drawn: its top-left on screen and the scale it's drawn at (its
        /// own times its ancestors'). The frame views get is the layout size times this scale.
        /// </summary>
        public double PageX { get; internal set; }
        public double PageY { get; internal set; }
        public double PaintedScaleX { get; internal set; } = 1;
        public double PaintedScaleY { get; internal set; } = 1;
        internal bool Dirty = true;

        public string Text { get; private set; } = "";
        public TextStyle TextStyle { get; private set; }
        public bool WantsLayoutEvents { get; private set; }

        internal ShadowNode(int id, string type)
        {
            Id = id;
            Type = type;
        }

        public bool IsText => Type == "Text";

        /// <summary>The image's current fade-in, 0–1.</summary>
        public double ImageAlpha => ImageOpacity.Value;

        internal void SetProps(Dictionary<string, object> props, AnimatedValues values)
        {
            Props = props;
            TranslateX = Animatable.Parse(Get(props, "translateX"), 0, values);
            TranslateY = Animatable.Parse(Get(props, "translateY"), 0, values);
            ScaleX = Animatable.Parse(Get(props, "scaleX"), 1, values);
            ScaleY = Animatable.Parse(Get(props, "scaleY"), 1, values);
            Opacity = Animatable.Parse(Get(props, "opacity"), 1, values);
            WantsLayoutEvents = Bool("onLayout");
            if (IsText)
            {
                Text = Str("text") ?? "";
                TextStyle = new TextStyle
                {
                    FontFamily = Str("fontFamily"),
                    FontSize = Num("fontSize", 14),
                    FontWeight = Weight(Get(props, "fontWeight")),
                    Italic = Str("fontStyle") == "italic",
                    LineHeight = Num("lineHeight", 0),
                    LetterSpacing = Num("letterSpacing", 0),
                    NumberOfLines = (int)Num("numberOfLines", 0),
                    TextAlign = Str("textAlign"),
                };
            }
            Dirty = true;
        }

        // React Native takes "100"–"900", "normal" and "bold"; numbers are accepted too.
        static int Weight(object weight)
        {
            if (weight is double d) return (int)d;
            if (weight as string == "bold") return 700;
            return int.TryParse(weight as string, NumberStyles.Integer, CultureInfo.InvariantCulture, out var w) ? w : 400;
        }

        static object Get(Dictionary<string, object> props, string key) => props.TryGetValue(key, out var v) ? v : null;

        public string Str(string key) => Props.TryGetValue(key, out var v) ? v as string : null;

        public double Num(string key, double fallback) => Props.TryGetValue(key, out var v) && v is double d ? d : fallback;

        public bool Bool(string key) => Props.TryGetValue(key, out var v) && v is bool b && b;

        public override string ToString() => Type + "#" + Id;
    }

    /// <summary>A number that is either fixed or follows an animated value.</summary>
    internal struct Animatable
    {
        double _fixed;
        AnimatedValue _value;
        double[] _input, _output;
        bool _clamp;

        public static Animatable Of(double value) => new Animatable { _fixed = value };

        // A number, or "@<id>" / "@<id>|in0,in1,…|out0,out1,…|clamp|extend": an animated value,
        // optionally through a linear interpolation (React Native's interpolate()).
        public static Animatable Parse(object prop, double fallback, AnimatedValues values)
        {
            if (prop is double d) return Of(d);
            if (!(prop is string s) || s.Length < 2 || s[0] != '@') return Of(fallback);
            var parts = s.Substring(1).Split('|');
            var value = values.Get(int.Parse(parts[0], CultureInfo.InvariantCulture));
            if (value == null) return Of(fallback);
            var result = new Animatable { _value = value };
            if (parts.Length >= 3)
            {
                result._input = Numbers(parts[1]);
                result._output = Numbers(parts[2]);
                result._clamp = parts.Length < 4 || parts[3] == "clamp";
            }
            return result;
        }

        static double[] Numbers(string list)
        {
            var items = list.Split(',');
            var numbers = new double[items.Length];
            for (var i = 0; i < items.Length; i++) numbers[i] = double.Parse(items[i], CultureInfo.InvariantCulture);
            return numbers;
        }

        public double Value
        {
            get
            {
                if (_value == null) return _fixed;
                var x = _value.Value;
                if (_input == null) return x;
                return Interpolate(x, _input, _output, _clamp);
            }
        }

        internal static double Interpolate(double x, double[] input, double[] output, bool clamp)
        {
            var last = input.Length - 1;
            var i = 1;
            while (i < last && x > input[i]) i++;
            var x0 = input[i - 1];
            var x1 = input[i];
            if (clamp)
            {
                if (x <= input[0]) return output[0];
                if (x >= input[last]) return output[last];
            }
            var t = x1 == x0 ? 0 : (x - x0) / (x1 - x0);
            return output[i - 1] + (output[i] - output[i - 1]) * t;
        }
    }
}
