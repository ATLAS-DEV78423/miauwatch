using System;
using System.Collections.Generic;
using System.Globalization;
using Facebook.Yoga;
using static Facebook.Yoga.YGNodeStyleAPI;

namespace Miauwatch.Native.Layout
{
    /// <summary>
    /// React Native's layout styles, applied to a Yoga node. Only keys that changed are sent to
    /// Yoga; a key that disappears goes back to Yoga's default, which is React Native's.
    /// </summary>
    internal static class LayoutStyle
    {
        delegate void Apply(Node node, object value);

        static readonly Dictionary<string, Apply> Setters = new Dictionary<string, Apply>
        {
            ["width"] = (n, v) => Dimension(v, () => YGNodeStyleSetWidth(n, Points(v)), p => YGNodeStyleSetWidthPercent(n, p), () => YGNodeStyleSetWidthAuto(n)),
            ["height"] = (n, v) => Dimension(v, () => YGNodeStyleSetHeight(n, Points(v)), p => YGNodeStyleSetHeightPercent(n, p), () => YGNodeStyleSetHeightAuto(n)),
            ["minWidth"] = (n, v) => Dimension(v, () => YGNodeStyleSetMinWidth(n, Points(v)), p => YGNodeStyleSetMinWidthPercent(n, p), () => YGNodeStyleSetMinWidth(n, float.NaN)),
            ["minHeight"] = (n, v) => Dimension(v, () => YGNodeStyleSetMinHeight(n, Points(v)), p => YGNodeStyleSetMinHeightPercent(n, p), () => YGNodeStyleSetMinHeight(n, float.NaN)),
            ["maxWidth"] = (n, v) => Dimension(v, () => YGNodeStyleSetMaxWidth(n, Points(v)), p => YGNodeStyleSetMaxWidthPercent(n, p), () => YGNodeStyleSetMaxWidth(n, float.NaN)),
            ["maxHeight"] = (n, v) => Dimension(v, () => YGNodeStyleSetMaxHeight(n, Points(v)), p => YGNodeStyleSetMaxHeightPercent(n, p), () => YGNodeStyleSetMaxHeight(n, float.NaN)),
            ["flexBasis"] = (n, v) => Dimension(v, () => YGNodeStyleSetFlexBasis(n, Points(v)), p => YGNodeStyleSetFlexBasisPercent(n, p), () => YGNodeStyleSetFlexBasisAuto(n)),
            ["flex"] = (n, v) => YGNodeStyleSetFlex(n, Points(v)),
            ["flexGrow"] = (n, v) => YGNodeStyleSetFlexGrow(n, Points(v)),
            ["flexShrink"] = (n, v) => YGNodeStyleSetFlexShrink(n, Points(v)),
            ["aspectRatio"] = (n, v) => YGNodeStyleSetAspectRatio(n, Points(v)),

            ["flexDirection"] = (n, v) => YGNodeStyleSetFlexDirection(n, Enum(v, YGFlexDirection.Column, ("row", YGFlexDirection.Row), ("row-reverse", YGFlexDirection.RowReverse), ("column-reverse", YGFlexDirection.ColumnReverse))),
            ["flexWrap"] = (n, v) => YGNodeStyleSetFlexWrap(n, Enum(v, YGWrap.NoWrap, ("wrap", YGWrap.Wrap), ("wrap-reverse", YGWrap.WrapReverse))),
            ["justifyContent"] = (n, v) => YGNodeStyleSetJustifyContent(n, Enum(v, YGJustify.FlexStart, ("center", YGJustify.Center), ("flex-end", YGJustify.FlexEnd), ("space-between", YGJustify.SpaceBetween), ("space-around", YGJustify.SpaceAround), ("space-evenly", YGJustify.SpaceEvenly))),
            ["alignItems"] = (n, v) => YGNodeStyleSetAlignItems(n, AlignOf(v, YGAlign.Stretch)),
            ["alignSelf"] = (n, v) => YGNodeStyleSetAlignSelf(n, AlignOf(v, YGAlign.Auto)),
            ["alignContent"] = (n, v) => YGNodeStyleSetAlignContent(n, AlignOf(v, YGAlign.FlexStart)),
            ["position"] = (n, v) => YGNodeStyleSetPositionType(n, Enum(v, YGPositionType.Relative, ("absolute", YGPositionType.Absolute), ("static", YGPositionType.Static))),
            ["display"] = (n, v) => YGNodeStyleSetDisplay(n, Enum(v, YGDisplay.Flex, ("none", YGDisplay.None))),
            ["overflow"] = (n, v) => YGNodeStyleSetOverflow(n, Enum(v, YGOverflow.Visible, ("hidden", YGOverflow.Hidden), ("scroll", YGOverflow.Scroll))),
            ["direction"] = (n, v) => YGNodeStyleSetDirection(n, Enum(v, YGDirection.Inherit, ("ltr", YGDirection.LTR), ("rtl", YGDirection.RTL))),

            ["left"] = (n, v) => Position(n, YGEdge.Left, v),
            ["top"] = (n, v) => Position(n, YGEdge.Top, v),
            ["right"] = (n, v) => Position(n, YGEdge.Right, v),
            ["bottom"] = (n, v) => Position(n, YGEdge.Bottom, v),
            ["start"] = (n, v) => Position(n, YGEdge.Start, v),
            ["end"] = (n, v) => Position(n, YGEdge.End, v),

            ["margin"] = (n, v) => Margin(n, YGEdge.All, v),
            ["marginHorizontal"] = (n, v) => Margin(n, YGEdge.Horizontal, v),
            ["marginVertical"] = (n, v) => Margin(n, YGEdge.Vertical, v),
            ["marginLeft"] = (n, v) => Margin(n, YGEdge.Left, v),
            ["marginTop"] = (n, v) => Margin(n, YGEdge.Top, v),
            ["marginRight"] = (n, v) => Margin(n, YGEdge.Right, v),
            ["marginBottom"] = (n, v) => Margin(n, YGEdge.Bottom, v),
            ["marginStart"] = (n, v) => Margin(n, YGEdge.Start, v),
            ["marginEnd"] = (n, v) => Margin(n, YGEdge.End, v),

            ["padding"] = (n, v) => Padding(n, YGEdge.All, v),
            ["paddingHorizontal"] = (n, v) => Padding(n, YGEdge.Horizontal, v),
            ["paddingVertical"] = (n, v) => Padding(n, YGEdge.Vertical, v),
            ["paddingLeft"] = (n, v) => Padding(n, YGEdge.Left, v),
            ["paddingTop"] = (n, v) => Padding(n, YGEdge.Top, v),
            ["paddingRight"] = (n, v) => Padding(n, YGEdge.Right, v),
            ["paddingBottom"] = (n, v) => Padding(n, YGEdge.Bottom, v),
            ["paddingStart"] = (n, v) => Padding(n, YGEdge.Start, v),
            ["paddingEnd"] = (n, v) => Padding(n, YGEdge.End, v),

            ["borderWidth"] = (n, v) => YGNodeStyleSetBorder(n, YGEdge.All, Points(v)),
            ["borderLeftWidth"] = (n, v) => YGNodeStyleSetBorder(n, YGEdge.Left, Points(v)),
            ["borderTopWidth"] = (n, v) => YGNodeStyleSetBorder(n, YGEdge.Top, Points(v)),
            ["borderRightWidth"] = (n, v) => YGNodeStyleSetBorder(n, YGEdge.Right, Points(v)),
            ["borderBottomWidth"] = (n, v) => YGNodeStyleSetBorder(n, YGEdge.Bottom, Points(v)),
            ["borderStartWidth"] = (n, v) => YGNodeStyleSetBorder(n, YGEdge.Start, Points(v)),
            ["borderEndWidth"] = (n, v) => YGNodeStyleSetBorder(n, YGEdge.End, Points(v)),

            ["gap"] = (n, v) => YGNodeStyleSetGap(n, YGGutter.All, Points(v)),
            ["rowGap"] = (n, v) => YGNodeStyleSetGap(n, YGGutter.Row, Points(v)),
            ["columnGap"] = (n, v) => YGNodeStyleSetGap(n, YGGutter.Column, Points(v)),
        };

        /// <summary>Whether <paramref name="key"/> is a layout style.</summary>
        public static bool IsLayoutKey(string key) => Setters.ContainsKey(key);

        /// <summary>
        /// Sends the layout keys of <paramref name="props"/> that changed since
        /// <paramref name="previous"/> to Yoga, and resets the ones that are gone.
        /// </summary>
        public static void Update(Node node, Dictionary<string, object> previous, Dictionary<string, object> props, HashSet<string> setKeys)
        {
            foreach (var entry in props)
            {
                if (!Setters.TryGetValue(entry.Key, out var set)) continue;
                if (previous != null && previous.TryGetValue(entry.Key, out var old) && Equals(old, entry.Value) && setKeys.Contains(entry.Key)) continue;
                set(node, entry.Value);
                setKeys.Add(entry.Key);
            }
            if (setKeys.Count == 0) return;
            List<string> gone = null;
            foreach (var key in setKeys)
            {
                if (!props.ContainsKey(key)) (gone ?? (gone = new List<string>())).Add(key);
            }
            if (gone == null) return;
            foreach (var key in gone)
            {
                Setters[key](node, null);
                setKeys.Remove(key);
            }
        }

        // null (a removed key) resets to Yoga's undefined, which is React Native's default.
        static float Points(object v) => v is double d ? (float)d : float.NaN;

        static void Dimension(object v, Action points, Action<float> percent, Action auto)
        {
            if (v is double) points();
            else if (v is string s && s.EndsWith("%", StringComparison.Ordinal) && float.TryParse(s.Substring(0, s.Length - 1), NumberStyles.Float, CultureInfo.InvariantCulture, out var p)) percent(p);
            else auto();
        }

        static void Position(Node n, YGEdge edge, object v)
        {
            if (v is string s && s.EndsWith("%", StringComparison.Ordinal) && float.TryParse(s.Substring(0, s.Length - 1), NumberStyles.Float, CultureInfo.InvariantCulture, out var p)) YGNodeStyleSetPositionPercent(n, edge, p);
            else YGNodeStyleSetPosition(n, edge, Points(v));
        }

        static void Margin(Node n, YGEdge edge, object v)
        {
            if (v as string == "auto") YGNodeStyleSetMarginAuto(n, edge);
            else if (v is string s && s.EndsWith("%", StringComparison.Ordinal) && float.TryParse(s.Substring(0, s.Length - 1), NumberStyles.Float, CultureInfo.InvariantCulture, out var p)) YGNodeStyleSetMarginPercent(n, edge, p);
            else YGNodeStyleSetMargin(n, edge, Points(v));
        }

        static void Padding(Node n, YGEdge edge, object v)
        {
            if (v is string s && s.EndsWith("%", StringComparison.Ordinal) && float.TryParse(s.Substring(0, s.Length - 1), NumberStyles.Float, CultureInfo.InvariantCulture, out var p)) YGNodeStyleSetPaddingPercent(n, edge, p);
            else YGNodeStyleSetPadding(n, edge, Points(v));
        }

        static YGAlign AlignOf(object v, YGAlign fallback) => Enum(v, fallback, ("auto", YGAlign.Auto), ("flex-start", YGAlign.FlexStart), ("center", YGAlign.Center), ("flex-end", YGAlign.FlexEnd),
            ("stretch", YGAlign.Stretch), ("baseline", YGAlign.Baseline), ("space-between", YGAlign.SpaceBetween), ("space-around", YGAlign.SpaceAround), ("space-evenly", YGAlign.SpaceEvenly));

        static T Enum<T>(object v, T fallback, params (string name, T value)[] names)
        {
            var s = v as string;
            if (s == null) return fallback;
            foreach (var (name, value) in names)
            {
                if (name == s) return value;
            }
            return fallback;
        }
    }
}
