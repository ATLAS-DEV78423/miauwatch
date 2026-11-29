using System;
using System.Collections.Generic;
using System.Diagnostics;
using Facebook.Yoga;
using Miauwatch.Native.Layout;
using static Facebook.Yoga.YGConfigAPI;
using static Facebook.Yoga.YGNodeAPI;
using static Facebook.Yoga.YGNodeLayoutAPI;
using static Facebook.Yoga.YGNodeStyleAPI;

namespace Miauwatch.Native
{
    /// <summary>What the tree tells JS: layout changes, measurements, finished animations.</summary>
    public interface ITreeEvents
    {
        void Layout(int nodeId, double x, double y, double width, double height);
        void Measured(int callbackId, double x, double y, double width, double height, double pageX, double pageY);
        void AnimationEnded(int animationId, bool finished, double value);
    }

    /// <summary>
    /// The native side of packages/react-native-tizen. It applies the operation batches React
    /// commits, lays the tree out with Yoga, animates natively and has each node drawn by its view.
    /// Everything runs on the main loop.
    /// </summary>
    public sealed class ShadowTree
    {
        const double ImageFadeMs = 250;

        // Yoga's measure function gets only the Yoga node: the tree laying out on this thread is
        // _measuring, and the node is the Yoga node's context.
        [ThreadStatic] static ShadowTree _measuring;
        static readonly YGMeasureFunc MeasureDelegate = MeasureText;

        readonly IViewFactory _views;
        readonly ITextMeasurer _text;
        readonly IMainLoop _loop;
        readonly IClock _clock;
        readonly Action<string> _log;
        readonly Config _config;
        readonly Dictionary<int, ShadowNode> _nodes = new Dictionary<int, ShadowNode>();
        readonly ShadowNode _root;
        readonly Func<bool> _tick;
        bool _restack, _layoutDirty, _ticking;

        public readonly AnimatedValues Values;
        public readonly FrameStats Frames;
        public ITreeEvents Events;
        public double ScreenWidth { get; }
        public double ScreenHeight { get; }

        /// <summary>Time spent in the last batch's layout and in drawing it, in ms.</summary>
        public double LastLayoutMs, LastPaintMs;

        public ShadowTree(IViewFactory views, ITextMeasurer text, IMainLoop loop, IClock clock, double screenWidth, double screenHeight, Action<string> log)
        {
            _views = views;
            _text = text;
            _loop = loop;
            _clock = clock;
            _log = log;
            ScreenWidth = screenWidth;
            ScreenHeight = screenHeight;
            _config = YGConfigNew();
            YGConfigSetPointScaleFactor(_config, 1);
            // React Native's default ("compatibility") layout conformance.
            YGConfigSetErrata(_config, YGErrata.All);
            Values = new AnimatedValues(clock);
            Values.Ended += (id, finished, value) =>
            {
                // Native-only animations use their (negative) value's id; JS never hears of them.
                if (id < 0) Values.Drop(id);
                else Events?.AnimationEnded(id, finished, value);
            };
            Frames = new FrameStats(clock, log);
            _tick = Tick;

            _root = new ShadowNode(0, "Root") { Yoga = YGNodeNewWithConfig(_config) };
            YGNodeStyleSetWidth(_root.Yoga, (float)screenWidth);
            YGNodeStyleSetHeight(_root.Yoga, (float)screenHeight);
            _root.Width = screenWidth;
            _root.Height = screenHeight;
            _nodes[0] = _root;
        }

        public ShadowNode Root => _root;

        public ShadowNode Find(int id) => _nodes.TryGetValue(id, out var n) ? n : null;

        public int Count => _nodes.Count - 1;

        public void Apply(List<NativeOp> ops)
        {
            Frames.Committed();
            List<NativeOp> measures = null;
            foreach (var op in ops)
            {
                switch (op.Kind)
                {
                    case 'c': Create(op.Id, op.Type, op.Props); break;
                    case 'p': SetProps(_nodes[op.Id], op.Props); break;
                    case 'a': Attach(_nodes[op.Id], _nodes[op.A], null); break;
                    case 'i': Attach(_nodes[op.Id], _nodes[op.A], _nodes[op.B]); break;
                    case 'r': Remove(_nodes[op.Id], _nodes[op.A]); break;
                    case 'v': Values.Create(op.Id, op.Number); break;
                    case 'x': Values.Set(op.Id, op.Number); MarkAllDirty(); break;
                    case 'd': Values.Drop(op.Id); break;
                    case 't': Values.Start(op.Id, op.A, op.Number, op.Number2, op.Frames, op.Number3); break;
                    case 's': Values.Stop(op.Id); break;
                    case 'm': (measures ?? (measures = new List<NativeOp>())).Add(op); break;
                    default: throw new InvalidOperationException("unknown operation " + op.Kind);
                }
            }

            var started = _clock.Now;
            if (_layoutDirty) CalculateLayout();
            LastLayoutMs = _clock.Now - started;

            started = _clock.Now;
            Paint();
            LastPaintMs = _clock.Now - started;

            if (measures != null) foreach (var m in measures) Measure(m.Id, m.A);
            if (Values.Animating) StartTicking();
        }

        void Create(int id, string type, Dictionary<string, object> props)
        {
            var node = new ShadowNode(id, type) { Yoga = YGNodeNewWithConfig(_config) };
            YGNodeSetContext(node.Yoga, node);
            if (node.IsText) YGNodeSetMeasureFunc(node.Yoga, MeasureDelegate);
            _nodes[id] = node;
            SetProps(node, props);
            node.View = _views.Create(node);
        }

        void SetProps(ShadowNode node, Dictionary<string, object> props)
        {
            var previous = node.Props;
            var textBefore = node.IsText ? node.Text + "\n" + node.TextStyle.Key : null;
            node.SetProps(props, Values);
            LayoutStyle.Update(node.Yoga, previous, props, node.LayoutKeys);
            if (node.IsText && textBefore != node.Text + "\n" + node.TextStyle.Key) YGNodeMarkDirty(node.Yoga);
            _layoutDirty = true;
        }

        void Attach(ShadowNode parent, ShadowNode child, ShadowNode before)
        {
            if (child.Parent != null)
            {
                child.Parent.Children.Remove(child);
                YGNodeRemoveChild(child.Parent.Yoga, child.Yoga);
            }
            child.Parent = parent;
            var index = before == null ? -1 : parent.Children.IndexOf(before);
            if (index < 0) index = parent.Children.Count;
            parent.Children.Insert(index, child);
            YGNodeInsertChild(parent.Yoga, child.Yoga, (nuint)index);
            MarkDirty(child);
            _restack = true;
            _layoutDirty = true;
        }

        void Remove(ShadowNode parent, ShadowNode child)
        {
            parent.Children.Remove(child);
            YGNodeRemoveChild(parent.Yoga, child.Yoga);
            Destroy(child);
            _layoutDirty = true;
        }

        void Destroy(ShadowNode node)
        {
            foreach (var c in node.Children) Destroy(c);
            node.Children.Clear();
            node.View?.Destroy();
            node.View = null;
            YGNodeFree(node.Yoga);
            node.Yoga = null;
            _nodes.Remove(node.Id);
        }

        static void MarkDirty(ShadowNode node)
        {
            node.Dirty = true;
            foreach (var c in node.Children) MarkDirty(c);
        }

        void MarkAllDirty() => MarkDirty(_root);

        // --- Layout --------------------------------------------------------------------------------

        void CalculateLayout()
        {
            _layoutDirty = false;
            _measuring = this;
            try
            {
                YGNodeCalculateLayout(_root.Yoga, (float)ScreenWidth, (float)ScreenHeight, YGDirection.LTR);
            }
            finally
            {
                _measuring = null;
            }
            foreach (var child in _root.Children) ReadLayout(child);
        }

        // Copies Yoga's results into the nodes that have a new layout; their subtrees are the only
        // ones that can have changed.
        void ReadLayout(ShadowNode node)
        {
            if (!YGNodeGetHasNewLayout(node.Yoga)) return;
            YGNodeSetHasNewLayout(node.Yoga, false);
            double left = YGNodeLayoutGetLeft(node.Yoga), top = YGNodeLayoutGetTop(node.Yoga);
            double width = YGNodeLayoutGetWidth(node.Yoga), height = YGNodeLayoutGetHeight(node.Yoga);
            if (left != node.Left || top != node.Top || width != node.Width || height != node.Height)
            {
                node.Left = left;
                node.Top = top;
                node.Width = width;
                node.Height = height;
                node.Dirty = true;
                if (node.WantsLayoutEvents) Events?.Layout(node.Id, left, top, width, height);
            }
            foreach (var child in node.Children) ReadLayout(child);
        }

        static YGSize MeasureText(Node yogaNode, float width, MeasureMode widthMode, float height, MeasureMode heightMode)
        {
            var tree = _measuring;
            if (tree == null || !(YGNodeGetContext(yogaNode) is ShadowNode node)) return default;
            var maxWidth = widthMode == MeasureMode.Undefined ? double.NaN : width;
            try
            {
                var (w, h) = tree._text.Measure(node.Text, node.TextStyle, maxWidth);
                // Exactly: the width is given; at most: the text's own width, up to it.
                return new YGSize
                {
                    Width = widthMode == MeasureMode.Exactly ? width : widthMode == MeasureMode.AtMost ? (float)Math.Min(w, width) : (float)w,
                    Height = heightMode == MeasureMode.Exactly ? height : heightMode == MeasureMode.AtMost ? (float)Math.Min(h, height) : (float)h,
                };
            }
            catch (Exception e)
            {
                tree._log("text measure failed for " + node + ": " + e.Message);
                return default;
            }
        }

        // --- Drawing and animation -----------------------------------------------------------------

        // Walks the tree from the root and updates the views of nodes whose position, size, opacity
        // or props changed. Positions are absolute: the parent's plus the node's layout and translate.
        void Paint()
        {
            foreach (var child in _root.Children) Paint(child, 0, 0, 1, false);
            if (!_restack && !_views.WantsRestack) return;
            _restack = false;
            _views.Restack(_root);
        }

        void Paint(ShadowNode node, double parentX, double parentY, double parentOpacity, bool parentChanged)
        {
            var x = parentX + node.Left + node.TranslateX.Value;
            var y = parentY + node.Top + node.TranslateY.Value;
            var frame = new Frame((int)Math.Round(x), (int)Math.Round(y), (int)Math.Round(node.Width), (int)Math.Round(node.Height));
            var opacity = parentOpacity * node.Opacity.Value;
            var imageOpacity = node.ImageOpacity.Value;
            var changed = parentChanged || node.Dirty || !frame.Equals(node.PaintedFrame) || opacity != node.PaintedOpacity || imageOpacity != node.PaintedImageOpacity;
            if (changed)
            {
                node.View?.Update(node, frame, opacity);
                node.PaintedFrame = frame;
                node.PaintedOpacity = opacity;
                node.PaintedImageOpacity = imageOpacity;
                node.Dirty = false;
            }
            foreach (var child in node.Children) Paint(child, x, y, opacity, changed);
        }

        void StartTicking()
        {
            if (_ticking) return;
            _ticking = true;
            Frames.AnimationStarted();
            _loop.RequestFrames(_tick);
        }

        bool Tick()
        {
            var started = _clock.Now;
            var running = Values.Tick();
            Paint();
            Frames.Tick(_clock.Now - started);
            if (running) return true;
            _ticking = false;
            Frames.AnimationEnded();
            return false;
        }

        /// <summary>
        /// Fades an image in natively once its view has decoded it, over the Image's fadeDuration
        /// (React Native's Android prop; 250 ms unless set, 0 to show it at once).
        /// </summary>
        public void FadeInImage(ShadowNode node)
        {
            var duration = node.Num("fadeDuration", ImageFadeMs);
            if (duration <= 0) return;
            var value = Values.CreateInternal(0);
            node.ImageOpacity = Animatable.Parse("@" + value.Id, 1, Values);
            Values.Start(value.Id, value.Id, 1, duration, AnimatedValues.EaseOutCubic(duration), 0);
            StartTicking();
        }

        // --- Measuring -----------------------------------------------------------------------------

        void Measure(int nodeId, int callbackId)
        {
            if (!_nodes.TryGetValue(nodeId, out var node) || node.Yoga == null)
            {
                Events?.Measured(callbackId, 0, 0, 0, 0, 0, 0);
                return;
            }
            double pageX = 0, pageY = 0;
            for (var n = node; n != null && n != _root; n = n.Parent)
            {
                pageX += n.Left + n.TranslateX.Value;
                pageY += n.Top + n.TranslateY.Value;
            }
            Events?.Measured(callbackId, node.Left, node.Top, node.Width, node.Height, pageX, pageY);
        }
    }
}
