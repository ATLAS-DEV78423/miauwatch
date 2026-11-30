using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using ElmSharp;
using Miauwatch.Native;

namespace Miauwatch.Tv
{
    /// <summary>
    /// An Evas Textblock: one per Text node, and one hidden for measuring, so layout and drawing
    /// use the same metrics. ElmSharp has no Textblock class; this wraps Evas's C API.
    /// </summary>
    sealed class TextBlock : EvasObject
    {
        [DllImport("libevas.so.1")] static extern IntPtr evas_object_evas_get(IntPtr obj);
        [DllImport("libevas.so.1")] static extern IntPtr evas_object_textblock_add(IntPtr evas);
        [DllImport("libevas.so.1")] static extern IntPtr evas_textblock_style_new();
        [DllImport("libevas.so.1")] static extern void evas_textblock_style_free(IntPtr style);
        [DllImport("libevas.so.1")] static extern void evas_textblock_style_set(IntPtr style, string text);
        [DllImport("libevas.so.1")] static extern void evas_object_textblock_style_set(IntPtr obj, IntPtr style);
        [DllImport("libevas.so.1")] static extern void evas_object_textblock_text_markup_set(IntPtr obj, string text);
        [DllImport("libevas.so.1")] static extern void evas_object_textblock_size_formatted_get(IntPtr obj, out int w, out int h);
        [DllImport("libevas.so.1")] static extern void evas_font_path_global_append(string path);

        IntPtr _style;
        string _styleText, _markup;

        public TextBlock(EvasObject parent) : base(parent)
        {
        }

        protected override IntPtr CreateHandle(EvasObject parent) => evas_object_textblock_add(evas_object_evas_get(parent.Handle));

        public static void AddFontDirectory(string path) => evas_font_path_global_append(path);

        /// <summary>Sets the text and its style; only what changed reaches Evas.</summary>
        public void Set(string text, TextStyle style, string color, bool wrap)
        {
            var styleText = "DEFAULT='" + Style(style, color, wrap) + "'";
            if (styleText != _styleText)
            {
                var next = evas_textblock_style_new();
                evas_textblock_style_set(next, styleText);
                evas_object_textblock_style_set(Handle, next);
                if (_style != IntPtr.Zero) evas_textblock_style_free(_style);
                _style = next;
                _styleText = styleText;
                _markup = null;
            }
            var markup = Escape(text);
            if (markup == _markup) return;
            evas_object_textblock_text_markup_set(Handle, markup);
            _markup = markup;
        }

        public (int width, int height) Formatted()
        {
            evas_object_textblock_size_formatted_get(Handle, out var w, out var h);
            return (w, h);
        }

        protected override void OnUnrealize()
        {
            base.OnUnrealize();
            if (_style != IntPtr.Zero) evas_textblock_style_free(_style);
            _style = IntPtr.Zero;
        }

        internal static string Style(TextStyle s, string color, bool wrap)
        {
            var b = new StringBuilder();
            b.Append("font=").Append(FontName(s)).Append(" font_size=").Append(Num(s.FontSize));
            b.Append(" color=").Append(color ?? "#ffffffff");
            if (s.LineHeight > 0) b.Append(" linesize=").Append(Num(s.LineHeight));
            switch (s.TextAlign)
            {
                case "center": b.Append(" align=center"); break;
                case "right": b.Append(" align=right"); break;
                default: b.Append(" align=left"); break;
            }
            b.Append(wrap ? " wrap=word" : " wrap=none");
            b.Append(" ellipsis=1.0");
            return b.ToString();
        }

        // Poppins as shipped in res/fonts; fontconfig names its weights by style.
        static string FontName(TextStyle s)
        {
            var family = string.IsNullOrEmpty(s.FontFamily) || s.FontFamily.IndexOf("Poppins", StringComparison.OrdinalIgnoreCase) >= 0 ? "Poppins" : s.FontFamily;
            var weight = s.FontWeight >= 700 ? "Bold" : s.FontWeight >= 600 ? "SemiBold" : s.FontWeight >= 500 ? "Medium" : "Regular";
            return family + ":style=" + weight;
        }

        static string Num(double v) => ((int)Math.Round(v)).ToString(CultureInfo.InvariantCulture);

        static string Escape(string text) => text.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace("\n", "<br/>");
    }

    /// <summary>Measures text with a hidden Textblock (main loop only).</summary>
    sealed class TextMeasurer : ITextMeasurer
    {
        const int Unbounded = 100000;
        readonly TextBlock _block;
        // Line heights by style, from their own block: setting "Ag" unwrapped on _block would swap
        // its Evas style back and forth on every measure of a numberOfLines text.
        readonly TextBlock _lineBlock;
        readonly Dictionary<string, int> _lineHeights = new Dictionary<string, int>();

        public TextMeasurer(EvasObject window)
        {
            _block = new TextBlock(window);
            _lineBlock = new TextBlock(window);
        }

        public (double width, double height) Measure(string text, TextStyle style, double maxWidth)
        {
            var wrap = !double.IsNaN(maxWidth);
            _block.Set(text, style, null, wrap);
            _block.Resize(wrap ? Math.Max(1, (int)Math.Ceiling(maxWidth)) : Unbounded, Unbounded);
            var (w, h) = _block.Formatted();
            if (style.NumberOfLines > 0)
            {
                // Textblock has no line limit: cap the height at that many lines of this style
                // (unwrapped text can still have line breaks).
                h = Math.Min(h, LineHeight(style) * style.NumberOfLines);
            }
            return (w, h);
        }

        int LineHeight(TextStyle style)
        {
            var key = TextBlock.Style(style, null, false);
            if (_lineHeights.TryGetValue(key, out var line)) return line;
            _lineBlock.Set("Ag", style, null, false);
            _lineBlock.Resize(Unbounded, Unbounded);
            line = _lineBlock.Formatted().height;
            _lineHeights[key] = line;
            return line;
        }
    }
}
