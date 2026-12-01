using System.Collections.Generic;
using Jint;
using Jint.Native;

namespace Miauwatch.Native
{
    // The batches packages/react-native-tizen sends with host.commit(), one per React commit (and
    // one per microtask for animations started outside a commit). Each operation is an array whose
    // first element is its kind (see bridge.ts):
    //
    //   ['c', id, type, props]          create a node
    //   ['p', id, props]                replace a node's props
    //   ['a', parent, child]            append (or move) child as the last child
    //   ['i', parent, child, before]    insert (or move) child before another
    //   ['r', parent, child]            remove child and destroy it with its descendants
    //   ['v', value, initial]           create an animated value
    //   ['x', value, number]            set an animated value (stops its animation)
    //   ['d', value]                    drop an animated value
    //   ['t', animation, value, to, durationMs, frames, delayMs]
    //                                   animate a value: frames are the eased progress sampled
    //                                   every 1/60 s, as React Native's native driver sends them
    //   ['s', value]                    stop the value's animation
    //   ['m', id, callback]             measure a node's frame
    //
    // The root is node 0. Props are flat: numbers, strings and booleans (style and the component's
    // own props merged by the renderer); "@<value>" binds a number to an animated value.
    public sealed class NativeOp
    {
        public char Kind;
        public int Id, A, B;
        public double Number, Number2, Number3;
        public string Type;
        public double[] Frames;
        public Dictionary<string, object> Props;

        // Runs on the JS thread: copies a batch out of Jint into plain values that can cross to the
        // main loop.
        public static List<NativeOp> FromJs(JsValue batch)
        {
            var ops = batch.AsArray();
            var list = new List<NativeOp>((int)ops.Length);
            for (uint i = 0; i < ops.Length; i++)
            {
                var op = ops.Get(i).AsArray();
                var o = new NativeOp { Kind = op.Get(0).AsString()[0], Id = (int)op.Get(1).AsNumber() };
                switch (o.Kind)
                {
                    case 'c':
                        o.Type = op.Get(2).AsString();
                        o.Props = PropsFromJs(op.Get(3));
                        break;
                    case 'p':
                        o.Props = PropsFromJs(op.Get(2));
                        break;
                    case 'a':
                    case 'r':
                    case 'm':
                        o.A = (int)op.Get(2).AsNumber();
                        break;
                    case 'i':
                        o.A = (int)op.Get(2).AsNumber();
                        o.B = (int)op.Get(3).AsNumber();
                        break;
                    case 'v':
                    case 'x':
                        o.Number = op.Get(2).AsNumber();
                        break;
                    case 't':
                        o.A = (int)op.Get(2).AsNumber();
                        o.Number = op.Get(3).AsNumber();
                        o.Number2 = op.Get(4).AsNumber();
                        var frames = op.Get(5).AsArray();
                        o.Frames = new double[frames.Length];
                        for (uint f = 0; f < frames.Length; f++) o.Frames[f] = frames.Get(f).AsNumber();
                        o.Number3 = op.Get(6).IsNumber() ? op.Get(6).AsNumber() : 0;
                        break;
                }
                list.Add(o);
            }
            return list;
        }

        static Dictionary<string, object> PropsFromJs(JsValue value)
        {
            var props = new Dictionary<string, object>();
            if (!value.IsObject()) return props;
            var obj = value.AsObject();
            foreach (var key in obj.GetOwnPropertyKeys())
            {
                var v = obj.Get(key);
                if (v.IsNumber()) props[key.ToString()] = v.AsNumber();
                else if (v.IsString()) props[key.ToString()] = v.AsString();
                else if (v.IsBoolean()) props[key.ToString()] = v.AsBoolean();
            }
            return props;
        }
    }
}
