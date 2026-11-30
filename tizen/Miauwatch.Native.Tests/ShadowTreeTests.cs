using System.Collections.Generic;
using Miauwatch.Native;
using Xunit;

namespace Miauwatch.Native.Tests
{
    public class ShadowTreeTests
    {
        readonly ManualClock _clock = new ManualClock();
        readonly TestLoop _loop = new TestLoop();
        readonly RecordingViews _views = new RecordingViews();
        readonly FixedWidthText _text = new FixedWidthText();
        readonly RecordingEvents _events = new RecordingEvents();
        readonly ShadowTree _tree;

        public ShadowTreeTests()
        {
            _tree = new ShadowTree(_views, _text, _loop, _clock, 1920, 1080, _ => { }) { Events = _events };
        }

        static Dictionary<string, object> P(params (string key, object value)[] props)
        {
            var d = new Dictionary<string, object>();
            foreach (var (key, value) in props) d[key] = value is int i ? (double)i : value;
            return d;
        }

        static NativeOp Create(int id, string type, Dictionary<string, object> props) => new NativeOp { Kind = 'c', Id = id, Type = type, Props = props };
        static NativeOp Props(int id, Dictionary<string, object> props) => new NativeOp { Kind = 'p', Id = id, Props = props };
        static NativeOp Append(int parent, int child) => new NativeOp { Kind = 'a', Id = parent, A = child };
        static NativeOp Insert(int parent, int child, int before) => new NativeOp { Kind = 'i', Id = parent, A = child, B = before };
        static NativeOp Remove(int parent, int child) => new NativeOp { Kind = 'r', Id = parent, A = child };

        Frame FrameOf(int id) => _views.Views[id].Frame;

        [Fact]
        public void LaysOutWithFlexbox()
        {
            _tree.Apply(new List<NativeOp>
            {
                Create(1, "View", P(("flexDirection", "row"), ("padding", 10), ("gap", 5), ("height", 100))),
                Create(2, "View", P(("width", 50))),
                Create(3, "View", P(("flexGrow", 1))),
                Create(4, "View", P(("width", "25%"))),
                Append(1, 2),
                Append(1, 3),
                Append(1, 4),
                Append(0, 1),
            });

            Assert.Equal(new Frame(0, 0, 1920, 100), FrameOf(1));
            Assert.Equal(new Frame(10, 10, 50, 80), FrameOf(2));
            // 1900 inner − 50 − 475 (25% of 1900) − 2 gaps of 5
            Assert.Equal(new Frame(65, 10, 1365, 80), FrameOf(3));
            Assert.Equal(new Frame(1435, 10, 475, 80), FrameOf(4));
        }

        [Fact]
        public void MeasuresTextAndRemeasuresWhenItChanges()
        {
            _tree.Apply(new List<NativeOp>
            {
                Create(1, "View", P(("width", 200), ("alignItems", "flex-start"))),
                Create(2, "Text", P(("text", "Hello"), ("fontSize", 20))),
                Create(3, "Text", P(("text", "A long title that wraps"), ("numberOfLines", 2))),
                Append(1, 2),
                Append(1, 3),
                Append(0, 1),
            });
            Assert.Equal(new Frame(0, 0, 50, 20), FrameOf(2));
            Assert.Equal(new Frame(0, 20, 200, 40), FrameOf(3));

            _tree.Apply(new List<NativeOp> { Props(2, P(("text", "Hello again"), ("fontSize", 20))) });
            Assert.Equal(new Frame(0, 0, 110, 20), FrameOf(2));
        }

        [Fact]
        public void ResetsLayoutStylesThatAreGone()
        {
            _tree.Apply(new List<NativeOp>
            {
                Create(1, "View", P(("width", 300), ("height", 10), ("marginLeft", 40))),
                Append(0, 1),
            });
            Assert.Equal(new Frame(40, 0, 300, 10), FrameOf(1));

            _tree.Apply(new List<NativeOp> { Props(1, P(("height", 10))) });
            Assert.Equal(new Frame(0, 0, 1920, 10), FrameOf(1));
        }

        [Fact]
        public void PositionsAbsoluteChildrenAndAddsTranslate()
        {
            _tree.Apply(new List<NativeOp>
            {
                Create(1, "View", P(("width", 400), ("height", 300), ("marginTop", 100))),
                Create(2, "View", P(("position", "absolute"), ("right", 10), ("bottom", 20), ("width", 50), ("height", 50), ("translateX", -5))),
                Append(1, 2),
                Append(0, 1),
            });
            Assert.Equal(new Frame(335, 330, 50, 50), FrameOf(2));
        }

        [Fact]
        public void MovesInsertsAndRemovesChildren()
        {
            _tree.Apply(new List<NativeOp>
            {
                Create(1, "View", P(("flexDirection", "row"))),
                Create(2, "View", P(("width", 10), ("height", 10))),
                Create(3, "View", P(("width", 20), ("height", 10))),
                Append(1, 2),
                Append(1, 3),
                Append(0, 1),
            });
            _tree.Apply(new List<NativeOp> { Insert(1, 3, 2) });
            Assert.Equal(0, FrameOf(3).X);
            Assert.Equal(20, FrameOf(2).X);

            _tree.Apply(new List<NativeOp> { Remove(1, 3) });
            Assert.False(_views.Views.ContainsKey(3));
            Assert.Null(_tree.Find(3));
            Assert.Equal(0, FrameOf(2).X);
        }

        [Fact]
        public void MultipliesOpacityDownTheTree()
        {
            _tree.Apply(new List<NativeOp>
            {
                Create(1, "View", P(("opacity", 0.5))),
                Create(2, "View", P(("opacity", 0.5), ("height", 10))),
                Append(1, 2),
                Append(0, 1),
            });
            Assert.Equal(0.25, _views.Views[2].Opacity);
        }

        [Fact]
        public void SkipsViewsThatDidNotChange()
        {
            _tree.Apply(new List<NativeOp>
            {
                Create(1, "View", P(("flexDirection", "row"))),
                Create(2, "View", P(("width", 10), ("height", 10))),
                Create(3, "View", P(("width", 10), ("height", 10))),
                Append(1, 2),
                Append(1, 3),
                Append(0, 1),
            });
            var before = _views.Views[2].Updates;
            _tree.Apply(new List<NativeOp> { Props(3, P(("width", 30), ("height", 10))) });
            Assert.Equal(before, _views.Views[2].Updates);
            Assert.Equal(30, FrameOf(3).Width);
        }

        [Fact]
        public void ReportsLayoutChangesToNodesThatAsk()
        {
            _tree.Apply(new List<NativeOp>
            {
                Create(1, "View", P(("width", 100), ("height", 40), ("onLayout", true))),
                Create(2, "View", P(("width", 100), ("height", 40))),
                Append(0, 1),
                Append(0, 2),
            });
            Assert.Equal(new[] { "layout 1 0,0 100x40" }, _events.Log);

            _events.Log.Clear();
            _tree.Apply(new List<NativeOp> { Props(2, P(("width", 100), ("height", 80))) });
            Assert.Empty(_events.Log);
        }

        [Fact]
        public void MeasuresNodesOnRequest()
        {
            _tree.Apply(new List<NativeOp>
            {
                Create(1, "View", P(("padding", 30))),
                Create(2, "View", P(("width", 10), ("height", 20), ("marginLeft", 5))),
                Append(1, 2),
                Append(0, 1),
                new NativeOp { Kind = 'm', Id = 2, A = 7 },
            });
            Assert.Contains("measured 7 35,30 10x20 page 35,30", _events.Log);
        }
    }
}
