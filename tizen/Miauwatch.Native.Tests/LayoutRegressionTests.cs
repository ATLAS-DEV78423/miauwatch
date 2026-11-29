using System;
using System.Collections.Generic;
using Facebook.Yoga;
using Xunit;
using static Facebook.Yoga.YGNodeAPI;
using static Facebook.Yoga.YGNodeLayoutAPI;
using static Facebook.Yoga.YGNodeStyleAPI;

namespace Miauwatch.Native.Tests
{
    public class LayoutRegressionTests
    {
        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public void ClampedGrowSharesAreRedistributedInEitherOrder(bool reverse)
        {
            var row = YGNodeNew();
            YGNodeStyleSetFlexDirection(row, YGFlexDirection.Row);
            var a = YGNodeNew();
            var b = YGNodeNew();
            var c = YGNodeNew();
            var children = reverse ? new[] { b, a, c } : new[] { a, b, c };
            for (int i = 0; i < children.Length; i++)
            {
                YGNodeStyleSetFlexBasis(children[i], 10);
                YGNodeStyleSetFlexGrow(children[i], 1);
                YGNodeInsertChild(row, children[i], (nuint)i);
            }
            YGNodeStyleSetMaxWidth(a, 20);
            YGNodeStyleSetMaxWidth(b, 52);

            YGNodeCalculateLayout(row, 120, 10, YGDirection.LTR);

            Assert.Equal(20f, YGNodeLayoutGetWidth(a));
            Assert.Equal(50f, YGNodeLayoutGetWidth(b));
            Assert.Equal(50f, YGNodeLayoutGetWidth(c));
        }

        [Fact]
        public void ClampedShrinkShareIsRedistributed()
        {
            var row = YGNodeNew();
            YGNodeStyleSetFlexDirection(row, YGFlexDirection.Row);
            var limited = YGNodeNew();
            var flexible = YGNodeNew();
            foreach (var child in new[] { limited, flexible })
            {
                YGNodeStyleSetFlexBasis(child, 100);
                YGNodeStyleSetFlexShrink(child, 1);
                YGNodeInsertChild(row, child, YGNodeGetChildCount(row));
            }
            YGNodeStyleSetMinWidth(limited, 90);

            YGNodeCalculateLayout(row, 100, 10, YGDirection.LTR);

            Assert.Equal(90f, YGNodeLayoutGetWidth(limited));
            Assert.Equal(10f, YGNodeLayoutGetWidth(flexible));
        }

        [Fact]
        public void MeasurementCapsCompareInTheSameSpace()
        {
            bool CanReuse(float width, float height) => Cache.CanUseCachedMeasurement(
                SizingMode.FitContent, width, SizingMode.FitContent, height,
                SizingMode.FitContent, 100, SizingMode.FitContent, 100,
                70, 70, 20, 20, null);

            Assert.False(CanReuse(110, 100));
            Assert.False(CanReuse(100, 110));
            Assert.True(CanReuse(95, 95));
        }

        [Fact]
        public void PercentagePaddingIsRecomputedWhenOwnerWidthChanges()
        {
            var node = YGNodeNew();
            var widths = new List<float>();
            YGNodeStyleSetWidth(node, 100);
            YGNodeStyleSetPaddingPercent(node, YGEdge.Horizontal, 10);
            YGNodeSetMeasureFunc(node, (_, width, _, _, _) =>
            {
                widths.Add(width);
                return new YGSize { Width = width, Height = width };
            });

            YGNodeCalculateLayout(node, 100, float.NaN, YGDirection.LTR);
            YGNodeCalculateLayout(node, 200, float.NaN, YGDirection.LTR);
            YGNodeCalculateLayout(node, 200, float.NaN, YGDirection.LTR);

            Assert.Equal(new[] { 80f, 60f }, widths);
            Assert.Equal(20f, YGNodeLayoutGetPadding(node, YGEdge.Left));
        }

        [Fact]
        public void PercentageBoundsOnlyOverrideWidthWhenTheyMatch()
        {
            var node = YGNodeNew();
            YGNodeStyleSetWidth(node, 100);
            YGNodeStyleSetMinWidthPercent(node, 20);
            YGNodeStyleSetMaxWidthPercent(node, 80);
            YGNodeCalculateLayout(node, 200, 10, YGDirection.LTR);
            Assert.Equal(100f, YGNodeLayoutGetWidth(node));

            YGNodeStyleSetMinWidthPercent(node, 80);
            YGNodeCalculateLayout(node, 200, 10, YGDirection.LTR);
            Assert.Equal(160f, YGNodeLayoutGetWidth(node));
        }

        [Fact]
        public void ExplicitRtlDirectionDeterminesBothMargins()
        {
            var node = YGNodeNew();
            YGNodeStyleSetDirection(node, YGDirection.RTL);
            YGNodeStyleSetWidth(node, 100);
            YGNodeStyleSetMargin(node, YGEdge.Start, 10);
            YGNodeStyleSetMargin(node, YGEdge.Left, 20);

            YGNodeCalculateLayout(node, 200, 10, YGDirection.LTR);

            Assert.Equal(100f, YGNodeLayoutGetWidth(node));
            Assert.Equal(20f, YGNodeLayoutGetMargin(node, YGEdge.Left));
            Assert.Equal(10f, YGNodeLayoutGetMargin(node, YGEdge.Right));
        }

        [Fact]
        public void IndexedSizeCanRoundTripThroughKeywords()
        {
            var pool = new StyleValuePool();
            var handle = new StyleValueHandle();
            pool.Store(ref handle, StyleSizeLength.Percent(50.5f));
            foreach (var keyword in new[]
            {
                StyleSizeLength.OfFitContent(), StyleSizeLength.OfStretch(), StyleSizeLength.OfMaxContent(),
                StyleSizeLength.Stretch(0.5f),
            })
            {
                pool.Store(ref handle, keyword);
                Assert.Equal(keyword, pool.GetSize(handle));
            }
            pool.Store(ref handle, StyleSizeLength.Points(12.5f));
            Assert.Equal(StyleSizeLength.Points(12.5f), pool.GetSize(handle));
        }

        [Theory]
        [InlineData(0)]
        [InlineData(1)]
        [InlineData(2)]
        [InlineData(3)]
        public void ClearingAClonePreservesTheOriginalOwners(int operation)
        {
            var original = YGNodeNew();
            var shared = YGNodeNew();
            YGNodeInsertChild(original, shared, 0);
            var clone = YGNodeClone(original);
            var owned = YGNodeNew();
            YGNodeSetChildren(clone, new[] { owned, shared });
            Assert.Same(original, shared.GetOwner());
            Assert.Same(clone, owned.GetOwner());

            switch (operation)
            {
                case 0: YGNodeFree(clone); break;
                case 1: YGNodeRemoveAllChildren(clone); break;
                case 2: YGNodeSetChildren(clone, Array.Empty<Node>()); break;
                case 3: YGNodeSetChildren(clone, new[] { YGNodeNew() }); break;
            }

            Assert.Same(original, shared.GetOwner());
            Assert.Null(owned.GetOwner());
        }

        [Fact]
        public void FreeingAnAttachedChildInvalidatesItsOwner()
        {
            var owner = YGNodeNew();
            var child = YGNodeNew();
            YGNodeInsertChild(owner, child, 0);
            YGNodeStyleSetHeight(child, 20);
            YGNodeCalculateLayout(owner, 100, float.NaN, YGDirection.LTR);
            Assert.Equal(20f, YGNodeLayoutGetHeight(owner));

            YGNodeFree(child);
            Assert.True(YGNodeIsDirty(owner));
            YGNodeCalculateLayout(owner, 100, float.NaN, YGDirection.LTR);
            Assert.Equal(0f, YGNodeLayoutGetHeight(owner));
        }

        [Fact]
        public void CopyingStyleCreatesIndependentValues()
        {
            var source = YGNodeNew();
            var destination = YGNodeNew();
            YGNodeStyleSetWidth(source, 50.5f);
            YGNodeCopyStyle(destination, source);
            YGNodeStyleSetWidth(destination, 75.5f);

            Assert.Equal(50.5f, YGNodeStyleGetWidth(source).Value);
            Assert.Equal(75.5f, YGNodeStyleGetWidth(destination).Value);
        }

        [Fact]
        public void StyleEqualityComparesSizingUnitsBoxSizingAndOrderedGridTracks()
        {
            var a = new Style();
            var b = a.Clone();
            Assert.Equal(a, b);
            a.SetDimension(Dimension.Width, StyleSizeLength.OfFitContent());
            b.SetDimension(Dimension.Width, StyleSizeLength.Percent(1));
            Assert.NotEqual(a, b);
            b.SetDimension(Dimension.Width, StyleSizeLength.OfFitContent());
            Assert.Equal(a, b);
            a.GridTemplateColumns.AddRange(new[] { GridTrackSize.Fr(1), GridTrackSize.Fr(2) });
            b.GridTemplateColumns.AddRange(new[] { GridTrackSize.Fr(2), GridTrackSize.Fr(1) });
            Assert.NotEqual(a, b);
            b.GridTemplateColumns.Reverse();
            Assert.Equal(a, b);
            b.BoxSizing = BoxSizing.ContentBox;
            Assert.NotEqual(a, b);
        }

        [Fact]
        public void ConfigurationSnapshotsAndErrataPreserveVersionTracking()
        {
            var config = new Config();
            config.GetEnabledExperiments().Set(ExperimentalFeature.WebFlexBasis, true);
            Assert.False(config.IsExperimentalFeatureEnabled(ExperimentalFeature.WebFlexBasis));
            config.AddErrata((Errata)1);
            var version = config.GetVersion();
            config.AddErrata((Errata)3);
            Assert.Equal((Errata)3, config.GetErrata());
            Assert.Equal(version + 1, config.GetVersion());
            config.AddErrata((Errata)3);
            Assert.Equal(version + 1, config.GetVersion());
        }

        [Fact]
        public void RejectedWideValueDoesNotConsumeTheLastBufferSlot()
        {
            var buffer = new SmallValueBuffer<InlineCapacity>();
            for (int i = 0; i < 4095; i++) buffer.Push((uint)i);
            Assert.Throws<InvalidOperationException>(() => buffer.Push(1UL << 40));
            Assert.Equal((ushort)4095, buffer.Push(42u));
            Assert.Equal(42u, buffer.Get32(4095));
        }

        struct InlineCapacity : IConstant
        {
            public int Value => 4;
        }

        [Fact]
        public void UnsetSizesAndNaNValuesHaveStableRepresentations()
        {
            var node = YGNodeNew();
            Assert.True(float.IsNaN(YGNodeStyleGetWidth(node).Value));
            Assert.True(float.IsNaN(YGNodeStyleGetMinWidth(node).Value));
            var value = new YGValue(float.NaN, Unit.Point);
            Assert.Contains(value, new HashSet<YGValue> { value });
            Assert.True(float.IsFinite(StyleSizeLength.Percent(1e20f).Resolve(1e20f).Unwrap()));
            Assert.True(float.IsFinite(StyleLength.Percent(1e20f).Resolve(1e20f).Unwrap()));
        }

        [Theory]
        [InlineData(YGFlexDirection.Row)]
        [InlineData(YGFlexDirection.RowReverse)]
        public void JustifyEndUsesTheLogicalEnd(YGFlexDirection direction)
        {
            var row = YGNodeNew();
            YGNodeStyleSetFlexDirection(row, direction);
            YGNodeStyleSetJustifyContent(row, YGJustify.End);
            var child = YGNodeNew();
            YGNodeStyleSetWidth(child, 20);
            YGNodeInsertChild(row, child, 0);

            YGNodeCalculateLayout(row, 100, 10, YGDirection.LTR);

            Assert.Equal(80f, YGNodeLayoutGetLeft(child));
        }

        [Fact]
        public void WrappingCountsOnlyTheAdmittedItemsAutoMargins()
        {
            var row = YGNodeNew();
            YGNodeStyleSetFlexDirection(row, YGFlexDirection.Row);
            YGNodeStyleSetFlexWrap(row, YGWrap.Wrap);
            var first = YGNodeNew();
            var second = YGNodeNew();
            foreach (var child in new[] { first, second })
            {
                YGNodeStyleSetWidth(child, 60);
                YGNodeStyleSetHeight(child, 20);
                YGNodeStyleSetMarginAuto(child, YGEdge.Left);
                YGNodeInsertChild(row, child, YGNodeGetChildCount(row));
            }

            YGNodeCalculateLayout(row, 100, float.NaN, YGDirection.LTR);

            Assert.Equal(40f, YGNodeLayoutGetLeft(first));
            Assert.Equal(40f, YGNodeLayoutGetLeft(second));
        }

        [Fact]
        public void WrappedLinePlacementHonorsCrossAxisAutoMargins()
        {
            var row = YGNodeNew();
            YGNodeStyleSetFlexDirection(row, YGFlexDirection.Row);
            YGNodeStyleSetFlexWrap(row, YGWrap.Wrap);
            YGNodeStyleSetAlignItems(row, YGAlign.FlexStart);
            var tall = YGNodeNew();
            var shortItem = YGNodeNew();
            YGNodeStyleSetWidth(tall, 20);
            YGNodeStyleSetHeight(tall, 40);
            YGNodeStyleSetWidth(shortItem, 20);
            YGNodeStyleSetHeight(shortItem, 20);
            YGNodeStyleSetMarginAuto(shortItem, YGEdge.Top);
            YGNodeInsertChild(row, tall, 0);
            YGNodeInsertChild(row, shortItem, 1);

            YGNodeCalculateLayout(row, 100, float.NaN, YGDirection.LTR);

            Assert.Equal(20f, YGNodeLayoutGetTop(shortItem));
        }

        [Fact]
        public void AbsoluteVerticalPercentageMarginUsesContainingBlockWidth()
        {
            var owner = YGNodeNew();
            var child = YGNodeNew();
            YGNodeStyleSetPositionType(child, YGPositionType.Absolute);
            YGNodeStyleSetPosition(child, YGEdge.Top, 0);
            YGNodeStyleSetMarginPercent(child, YGEdge.Top, 10);
            YGNodeStyleSetWidth(child, 10);
            YGNodeStyleSetHeight(child, 10);
            YGNodeInsertChild(owner, child, 0);

            YGNodeCalculateLayout(owner, 200, 100, YGDirection.LTR);

            Assert.Equal(20f, YGNodeLayoutGetTop(child));
        }

        [Fact]
        public void GrowStartsFromUnclampedBasesOfUnfrozenItems()
        {
            var row = YGNodeNew();
            YGNodeStyleSetFlexDirection(row, YGFlexDirection.Row);
            var a = YGNodeNew();
            var b = YGNodeNew();
            foreach (var child in new[] { a, b })
            {
                YGNodeStyleSetFlexBasis(child, 50);
                YGNodeStyleSetFlexGrow(child, 1);
            }
            YGNodeStyleSetMinWidth(a, 100);
            YGNodeInsertChild(row, a, 0);
            YGNodeInsertChild(row, b, 1);

            YGNodeCalculateLayout(row, 250, 10, YGDirection.LTR);

            Assert.Equal(125f, YGNodeLayoutGetWidth(a));
            Assert.Equal(125f, YGNodeLayoutGetWidth(b));
        }

        [Fact]
        public void AspectRatioKeepsDefiniteCrossSize()
        {
            var row = YGNodeNew();
            YGNodeStyleSetFlexDirection(row, YGFlexDirection.Row);
            YGNodeStyleSetAlignItems(row, YGAlign.FlexStart);
            var child = YGNodeNew();
            YGNodeStyleSetWidth(child, 100);
            YGNodeStyleSetHeight(child, 40);
            YGNodeStyleSetAspectRatio(child, 1);
            YGNodeInsertChild(row, child, 0);

            YGNodeCalculateLayout(row, 300, 300, YGDirection.LTR);

            Assert.Equal(100f, YGNodeLayoutGetWidth(child));
            Assert.Equal(40f, YGNodeLayoutGetHeight(child));
        }

        [Fact]
        public void LayoutChildCountFollowsDisplayChangeOfAttachedChild()
        {
            var root = YGNodeNew();
            var wrapper = YGNodeNew();
            YGNodeInsertChild(wrapper, YGNodeNew(), 0);
            YGNodeInsertChild(wrapper, YGNodeNew(), 1);
            YGNodeInsertChild(root, wrapper, 0);
            Assert.Equal((nuint)1, root.GetLayoutChildCount());

            YGNodeStyleSetDisplay(wrapper, YGDisplay.Contents);

            Assert.Equal((nuint)2, root.GetLayoutChildCount());
        }
    }
}
