using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using ElmSharp;
using Miauwatch.Native;
using Miauwatch.Native.Paint;

namespace Miauwatch.Tv
{
    /// <summary>
    /// Draws Miauwatch.Native's nodes with Evas objects:
    /// <list type="bullet">
    /// <item>background: a rectangle, or with a radius a 9-slice white rounded-rect image tinted by
    /// the colour;</item>
    /// <item>border: 4 rectangles, or one 9-slice ring;</item>
    /// <item>gradients: rasterized once per spec and size off the main loop, drawn stretched;</item>
    /// <item>experimental_cornerColor: a 9-slice cap in that colour outside the radius, raised over
    /// the children;</item>
    /// <item>overflow hidden (and a mask, and an Image with a radius): an Evas clipper, a rectangle
    /// or a rounded or gradient image;</item>
    /// <item>Text: a Textblock; Image: an Elementary image, downloaded once and faded in natively.</item>
    /// <item>scale: frames arrive scaled; Text is zoomed with an Evas map, square borders get
    /// thicker; radii (9-slice images) keep their size.</item>
    /// </list>
    /// </summary>
    sealed class EvasViews : IViewFactory
    {
        internal readonly Window Window;
        internal readonly string DataDir;
        internal readonly Action<string> Log;
        internal readonly ImageCache Images;
        internal ShadowTree Tree;

        /// <summary>Objects were created since the last restack (Evas puts new objects on top).</summary>
        public bool WantsRestack { get; internal set; }

        public EvasViews(Window window, string dataDir, Action<string> log)
        {
            Window = window;
            DataDir = dataDir;
            Log = log;
            Images = new ImageCache(dataDir, log);
            Directory.CreateDirectory(Path.Combine(dataDir, "paint"));
        }

        public INodeView Create(ShadowNode node) => new NodeView(this, node);

        // Evas stacks by creation order: after children are added or moved, raise every object in
        // tree order so later siblings (and children) draw above earlier ones; caps go over children.
        public void Restack(ShadowNode root)
        {
            WantsRestack = false;
            foreach (var child in root.Children) RestackNode(child);
        }

        static void RestackNode(ShadowNode node)
        {
            var view = node.View as NodeView;
            view?.RaiseObjects();
            foreach (var child in node.Children) RestackNode(child);
            view?.RaiseCap();
        }

        /// <summary>A white rounded rect (stroke 0), ring (stroke &gt; 0) or cap (stroke -1), 9-sliced.</summary>
        internal EvasImage Rounded(int radius, int stroke)
        {
            var path = Path.Combine(DataDir, "paint", "round-" + radius + "-" + stroke + ".png");
            if (!File.Exists(path))
            {
                var started = Stopwatch.StartNew();
                Gradients.RenderRounded(radius, stroke, path);
                Log("rounded " + radius + "/" + stroke + " made in " + started.Elapsed.TotalMilliseconds.ToString("0") + " ms");
            }
            var image = new EvasImage(Window);
            image.SetFile(path, null);
            image.SetBorder(radius, radius, radius, radius);
            image.IsFilled = true;
            return image;
        }

        /// <summary>A CSS-like mask-image: the gradient's alpha clips. Rendered small, synchronously.</summary>
        internal EvasImage MaskImage(string spec, int width, int height)
        {
            var path = Path.Combine(DataDir, "paint", "mask-" + Hash(spec + "@" + width + "x" + height) + ".png");
            if (!File.Exists(path))
            {
                var started = Stopwatch.StartNew();
                Gradients.Render(spec, width, height, 0.125, path);
                Log("mask " + width + "x" + height + " made in " + started.Elapsed.TotalMilliseconds.ToString("0") + " ms");
            }
            var image = new EvasImage(Window);
            image.SetFile(path, null);
            image.IsFilled = true;
            return image;
        }

        internal string GradientPath(string key) => Path.Combine(DataDir, "paint", "grad-" + Hash(key) + ".png");

        internal static string Hash(string text) => ImageCache.Hash(text);
    }

    sealed class NodeView : INodeView
    {
        readonly EvasViews _views;
        readonly ShadowNode _node;

        EvasObject _fill;
        int _fillRadius;
        Image _gradient;
        string _drawnGradient, _pendingGradient;
        Rectangle[] _border;
        EvasImage _ring;
        string _drawnRing;
        EvasImage _cap;
        int _capRadius;
        EvasObject _clipper;
        string _clipperKind;
        // Objects (this node's and descendants') clipped by _clipper, and the clippers this node's
        // own objects are attached to, so either side can let go.
        readonly List<EvasObject> _clipped = new List<EvasObject>();
        readonly List<(NodeView owner, EvasObject obj)> _clippedBy = new List<(NodeView, EvasObject)>();
        TextBlock _text;
        EvasMap _textMap;
        Image _image;
        string _resizeMode;
        // A failed uri or gradient key isn't asked for again on every repaint (each frame of a
        // slide): an image waits for its retry timer, a gradient (rasterized here, so it would
        // fail the same way) until its key changes.
        string _drawnUri, _pendingUri, _failedUri, _failedGradient;
        bool _retryDue;
        int _imageRequest, _gradientRequest, _imageRetries;
        const int ImageRetries = 3;
        double _opacity = 1;
        Frame _frame;
        bool _visible;
        bool _destroyed;

        public NodeView(EvasViews views, ShadowNode node)
        {
            _views = views;
            _node = node;
        }

        Window Window => _views.Window;

        IEnumerable<EvasObject> Objects()
        {
            if (_fill != null) yield return _fill;
            if (_gradient != null) yield return _gradient;
            if (_image != null) yield return _image;
            if (_text != null) yield return _text;
            if (_border != null) foreach (var b in _border) yield return b;
            if (_ring != null) yield return _ring;
        }

        public void RaiseObjects()
        {
            foreach (var o in Objects()) o.RaiseTop();
        }

        public void RaiseCap() => _cap?.RaiseTop();

        bool ClipsChildren => _node.Str("overflow") == "hidden" || _node.Str("mask") != null || (_node.Type == "Image" && _node.Num("borderRadius", 0) > 0);

        // The nearest view at or above this node that clips, with its clipper made.
        static NodeView ClipOwner(ShadowNode node)
        {
            for (var n = node; n != null; n = n.Parent)
            {
                if (!(n.View is NodeView view) || !view.ClipsChildren) continue;
                view.EnsureClipper();
                return view;
            }
            return null;
        }

        void EnsureClipper()
        {
            var mask = _node.Str("mask");
            var radius = (int)Math.Round(_node.Num("borderRadius", 0));
            var w = Math.Max(1, (int)Math.Round(_node.Width));
            var h = Math.Max(1, (int)Math.Round(_node.Height));
            var kind = mask != null ? "mask:" + mask + "@" + w + "x" + h : radius > 0 ? "round:" + radius : "rect";
            if (_clipper != null && kind == _clipperKind) return;
            var old = _clipper;
            _clipper = mask != null ? _views.MaskImage(mask, w, h)
                : radius > 0 ? (EvasObject)_views.Rounded(radius, 0)
                : new Rectangle(Window);
            _clipper.Color = Color.White;
            _clipperKind = kind;
            if (old != null)
            {
                // A different shape (the mask's size changed): everything it clipped moves over.
                foreach (var o in _clipped) o.SetClip(_clipper);
                Drop(old);
            }
            var outer = ClipOwner(_node.Parent);
            if (outer != null) ClipTo(outer, _clipper);
        }

        void Attach(EvasObject o)
        {
            o.SetClip(_clipper);
            _clipped.Add(o);
            // A clipper with nothing to clip draws itself (white): show it only while used.
            if (_visible) _clipper.Show();
        }

        void Detach(EvasObject o)
        {
            _clipped.Remove(o);
            if (_clipped.Count == 0) _clipper?.Hide();
        }

        void ClipTo(NodeView owner, EvasObject o)
        {
            owner.Attach(o);
            _clippedBy.Add((owner, o));
        }

        // Unrealizes one of this node's objects, letting go of the clipper it was attached to.
        void Drop(EvasObject o)
        {
            if (o == null) return;
            for (var i = _clippedBy.Count - 1; i >= 0; i--)
            {
                if (_clippedBy[i].obj != o) continue;
                _clippedBy[i].owner.Detach(o);
                _clippedBy.RemoveAt(i);
            }
            o.Unrealize();
        }

        T Make<T>(T o) where T : EvasObject
        {
            var owner = ClipOwner(_node);
            if (owner != null) ClipTo(owner, o);
            _views.WantsRestack = true;
            return o;
        }

        public void Update(ShadowNode node, Frame f, double opacity)
        {
            if (_destroyed) return;
            var visible = opacity > 0 && f.Width > 0 && f.Height > 0 && node.Str("display") != "none";
            _visible = visible;
            _opacity = opacity;
            _frame = f;

            if (ClipsChildren)
            {
                EnsureClipper();
                _clipper.Move(f.X, f.Y);
                _clipper.Resize(f.Width, f.Height);
                Show(_clipper, visible && _clipped.Count > 0);
            }

            DrawBackground(f, opacity, visible);
            DrawGradient(f, opacity, visible);
            DrawBorder(f, opacity, visible);
            DrawCap(f, opacity, visible);

            if (node.IsText) DrawText(f, opacity, visible);
            else if (node.Type == "Image") DrawImage(f, opacity, visible);
        }

        void DrawBackground(Frame f, double opacity, bool visible)
        {
            var color = _node.Str("backgroundColor");
            var radius = (int)Math.Round(_node.Num("borderRadius", 0));
            if (color == null || _node.Type == "Text")
            {
                _fill?.Hide();
                return;
            }
            if (_fill == null || _fillRadius != radius)
            {
                Drop(_fill);
                _fill = Make(radius > 0 ? (EvasObject)_views.Rounded(radius, 0) : new Rectangle(Window));
                _fillRadius = radius;
            }
            _fill.Color = ColorOf(color, opacity);
            Place(_fill, f, visible);
        }

        void DrawBorder(Frame f, double opacity, bool visible)
        {
            var width = (int)Math.Round(_node.Num("borderWidth", 0));
            var color = _node.Str("borderColor");
            var radius = (int)Math.Round(_node.Num("borderRadius", 0));
            if (width <= 0 || color == null)
            {
                if (_border != null) foreach (var r in _border) r.Hide();
                _ring?.Hide();
                return;
            }
            var c = ColorOf(color, opacity);
            if (radius > 0)
            {
                var key = radius + "/" + width;
                if (_ring == null || _drawnRing != key)
                {
                    Drop(_ring);
                    _ring = Make(_views.Rounded(radius, width));
                    _drawnRing = key;
                }
                _ring.Color = c;
                Place(_ring, f, visible);
                if (_border != null) foreach (var r in _border) r.Hide();
                return;
            }
            _ring?.Hide();
            // Square borders scale with the node (rounded ones are 9-sliced at their own width).
            width = Math.Max(1, (int)Math.Round(width * Math.Min(_node.PaintedScaleX, _node.PaintedScaleY)));
            if (_border == null) _border = new[] { Make(new Rectangle(Window)), Make(new Rectangle(Window)), Make(new Rectangle(Window)), Make(new Rectangle(Window)) };
            Place(_border[0], new Frame(f.X, f.Y, f.Width, width), c, visible);
            Place(_border[1], new Frame(f.X, f.Y + f.Height - width, f.Width, width), c, visible);
            Place(_border[2], new Frame(f.X, f.Y, width, f.Height), c, visible);
            Place(_border[3], new Frame(f.X + f.Width - width, f.Y, width, f.Height), c, visible);
        }

        void DrawCap(Frame f, double opacity, bool visible)
        {
            var color = _node.Str("cornerColor");
            var radius = (int)Math.Round(_node.Num("borderRadius", 0));
            if (color == null || radius <= 0)
            {
                _cap?.Hide();
                return;
            }
            if (_cap == null || _capRadius != radius)
            {
                Drop(_cap);
                // Clipped by the parent's clipper, not this node's: it paints outside the radius.
                _cap = _views.Rounded(radius, -1);
                _capRadius = radius;
                var owner = ClipOwner(_node.Parent);
                if (owner != null) ClipTo(owner, _cap);
                _views.WantsRestack = true;
            }
            _cap.Color = ColorOf(color, opacity);
            Place(_cap, f, visible);
        }

        // Rasterized off the main loop at half size and cached by spec and layout size; stretched to
        // the painted frame, so a scale animation doesn't rasterize it again at every size.
        void DrawGradient(Frame f, double opacity, bool visible)
        {
            var spec = _node.Str("gradients");
            if (spec == null)
            {
                // A rasterization still running must not show itself when it lands.
                _pendingGradient = null;
                // Set again later, the gradient gets a new try.
                _failedGradient = null;
                _gradientRequest++;
                _gradient?.Hide();
                return;
            }
            if (_gradient == null) _gradient = Make(new Image(Window) { IsFixedAspect = false });
            var image = _gradient;
            image.Move(f.X, f.Y);
            image.Resize(f.Width, f.Height);
            image.Color = new Color(255, 255, 255, (int)Math.Round(255 * opacity));
            int w = Math.Max(1, (int)Math.Round(_node.Width)), h = Math.Max(1, (int)Math.Round(_node.Height));
            var key = spec + "@" + w + "x" + h;
            Show(image, visible && _drawnGradient == key);
            if (_pendingGradient == key || _failedGradient == key) return;
            if (_drawnGradient == key || f.Width <= 0 || f.Height <= 0)
            {
                // Back to the drawn one (or nothing to draw): a rasterization still running for
                // another key must not replace it when it lands.
                _pendingGradient = null;
                _gradientRequest++;
                return;
            }
            _pendingGradient = key;
            _failedGradient = null;
            // Each request has its own number: a late result of an earlier one can't touch it.
            var request = ++_gradientRequest;
            var path = _views.GradientPath(key);
            Task.Run(() =>
            {
                var started = Stopwatch.StartNew();
                if (!File.Exists(path)) Gradients.Render(spec, w, h, 0.5, path);
                return started.Elapsed.TotalMilliseconds;
            }).ContinueWith(task =>
            {
                if (task.IsFaulted)
                {
                    _views.Log("gradient failed: " + task.Exception?.GetBaseException().Message);
                    // Lets the next paint try this gradient again, unless a newer one is pending.
                    EcoreMainloop.PostAndWakeUp(() => GradientFailed(request, key));
                    return;
                }
                EcoreMainloop.PostAndWakeUp(async () =>
                {
                    if (_destroyed || request != _gradientRequest) return;
                    if (!await TryLoad(image, path))
                    {
                        GradientFailed(request, key);
                        return;
                    }
                    if (_destroyed) return;
                    // The image shows this key now, whatever was asked for meanwhile.
                    _drawnGradient = key;
                    if (request != _gradientRequest)
                    {
                        // Superseded while loading (by going back to the drawn gradient, say):
                        // draw again so the wanted one is hidden until it's loaded back.
                        DrawGradient(_frame, _opacity, _visible);
                        return;
                    }
                    _pendingGradient = null;
                    if (task.Result > 50) _views.Log("gradient " + w + "x" + h + " ready in " + task.Result.ToString("0") + " ms");
                    if (_visible) image.Show();
                });
            });
        }

        void GradientFailed(int request, string key)
        {
            if (request != _gradientRequest) return;
            _pendingGradient = null;
            _failedGradient = key;
        }

        void DrawText(Frame f, double opacity, bool visible)
        {
            if (_text == null) _text = Make(new TextBlock(Window));
            var color = Scale(_node.Str("color") ?? "#ffffffff", opacity);
            var wrap = _node.TextStyle.NumberOfLines != 1;
            _text.Set(_node.Text, _node.TextStyle, color, wrap);
            double sx = _node.PaintedScaleX, sy = _node.PaintedScaleY;
            if (sx == 1 && sy == 1)
            {
                if (_text.IsMapEnabled) _text.IsMapEnabled = false;
                Place(_text, f, visible);
                return;
            }
            // Scaled: lay the text out at its own size (so it wraps as measured) and zoom it
            // onto the frame with an Evas map, rather than re-shaping it at another font size.
            var w = Math.Max(1, (int)Math.Round(_node.Width));
            var h = Math.Max(1, (int)Math.Round(_node.Height));
            _text.Move(f.X, f.Y);
            _text.Resize(w, h);
            // One map per text, filled again each time (Evas copies it on set).
            var map = _textMap ?? (_textMap = new EvasMap(4));
            map.PopulatePoints(new Rect(f.X, f.Y, w, h), 0);
            map.Zoom(sx, sy, f.X, f.Y);
            _text.EvasMap = map;
            _text.IsMapEnabled = true;
            Show(_text, visible);
        }

        void DrawImage(Frame f, double opacity, bool visible)
        {
            if (_image == null) _image = Make(new Image(Window));
            var mode = _node.Str("resizeMode") ?? "cover";
            if (mode != _resizeMode)
            {
                _image.IsFixedAspect = mode != "stretch";
                _image.CanFillOutside = mode == "cover";
                _resizeMode = mode;
            }
            _image.Move(f.X, f.Y);
            _image.Resize(f.Width, f.Height);
            var uri = _node.Str("uri") ?? "";
            _image.Color = new Color(255, 255, 255, (int)Math.Round(255 * opacity * _node.ImageAlpha));
            Show(_image, visible && _drawnUri == uri);
            if (uri != _failedUri) _failedUri = null;
            if (_pendingUri == uri || (_failedUri != null && !_retryDue)) return;
            if (_drawnUri == uri || uri.Length == 0)
            {
                // A download still running for another uri must not replace this one.
                _pendingUri = null;
                _imageRequest++;
                return;
            }
            // Drawn only once loaded. Each request has its own number, so a late result of an
            // earlier one (even for the same uri) can't touch it.
            _pendingUri = uri;
            var request = ++_imageRequest;
            if (_failedUri == null) _imageRetries = 0;
            _retryDue = false;
            var image = _image;
            void Failed()
            {
                if (_destroyed || request != _imageRequest) return;
                _pendingUri = null;
                _failedUri = uri;
                // Nothing repaints a still screen: try again after 2, 4 and 8 s while it's wanted,
                // then give up on this uri until it changes.
                if (_imageRetries >= ImageRetries) return;
                var delay = 2000 << _imageRetries++;
                Task.Delay(delay).ContinueWith(_ => EcoreMainloop.PostAndWakeUp(() =>
                {
                    if (_destroyed || request != _imageRequest || _failedUri != uri) return;
                    _retryDue = true;
                    DrawImage(_frame, _opacity, _visible);
                }));
            }
            _views.Images.Get(uri).ContinueWith(task =>
            {
                if (task.IsFaulted || task.Result == null)
                {
                    EcoreMainloop.PostAndWakeUp(Failed);
                    return;
                }
                EcoreMainloop.PostAndWakeUp(async () =>
                {
                    // The node may be gone, or showing another image by now.
                    if (_destroyed || request != _imageRequest) return;
                    if (!await TryLoad(image, task.Result))
                    {
                        // Not an image (an error page served as 200, say): download it afresh.
                        _views.Images.Forget(task.Result);
                        Failed();
                        return;
                    }
                    if (_destroyed) return;
                    // The image shows this uri now, whatever was asked for meanwhile.
                    _drawnUri = uri;
                    if (request != _imageRequest)
                    {
                        // Superseded while loading: draw again so the wanted one is hidden and
                        // loaded back.
                        DrawImage(_frame, _opacity, _visible);
                        return;
                    }
                    _pendingUri = null;
                    _failedUri = null;
                    // Faded in natively, or shown at once when fadeDuration is 0.
                    var alpha = _views.Tree.FadeInImage(_node) ? 0 : _opacity * _node.ImageAlpha;
                    image.Color = new Color(255, 255, 255, (int)Math.Round(255 * alpha));
                    if (_visible) image.Show();
                });
            });
        }

        public void Destroy()
        {
            _destroyed = true;
            foreach (var (owner, o) in _clippedBy) owner.Detach(o);
            _clippedBy.Clear();
            _clipped.Clear();
            foreach (var o in Objects()) o.Unrealize();
            _cap?.Unrealize();
            _clipper?.Unrealize();
            _fill = _gradient = _image = null;
            _text = null;
            _border = null;
            _ring = _cap = null;
            _clipper = null;
        }

        // LoadAsync throws when Elementary refuses the file; here that's a failed load (an
        // exception would end the main loop's posted callback, and the app).
        static async Task<bool> TryLoad(Image image, string path)
        {
            try
            {
                return await image.LoadAsync(path);
            }
            catch (InvalidOperationException)
            {
                return false;
            }
        }

        static void Place(EvasObject o, Frame f, bool visible)
        {
            o.Move(f.X, f.Y);
            o.Resize(f.Width, f.Height);
            Show(o, visible);
        }

        static void Place(Rectangle r, Frame f, Color color, bool visible)
        {
            r.Color = color;
            Place(r, f, visible);
        }

        static void Show(EvasObject o, bool visible)
        {
            if (visible) o.Show();
            else o.Hide();
        }

        // "#rrggbbaa" with the node's opacity applied.
        static Color ColorOf(string hex, double opacity)
        {
            if (hex == null || hex.Length != 9) return Color.Transparent;
            int Channel(int i) => int.Parse(hex.Substring(1 + i * 2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            return new Color(Channel(0), Channel(1), Channel(2), (int)Math.Round(Channel(3) * opacity));
        }

        static string Scale(string hex, double opacity)
        {
            if (opacity >= 1 || hex.Length != 9) return hex;
            var alpha = (int)Math.Round(int.Parse(hex.Substring(7, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture) * opacity);
            return hex.Substring(0, 7) + alpha.ToString("x2", CultureInfo.InvariantCulture);
        }
    }
}
