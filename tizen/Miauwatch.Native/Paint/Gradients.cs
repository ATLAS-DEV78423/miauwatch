using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;

namespace Miauwatch.Native.Paint
{
    // Gradient layers rasterized once into a PNG (like the main app's hero shade, painted once into a
    // texture at half resolution), then drawn as an image the GPU stretches; frames pay nothing.
    //
    // Spec, from packages/react-native-tizen (gradients.ts): layers separated by ';', each "kind geometry [rect]|stop|stop…".
    //   linear: "L x0 y0 x1 y1"      (canvas createLinearGradient, in the node's pixels)
    //   radial: "R cx cy rx ry"      (an ellipse: canvas radial gradient scaled to rx × ry)
    //   rect (optional, 4 more numbers): left top width height the layer fills; default all.
    //   stop: "offset r g b a" (a in 0..1). Painted in order, source-over, like a canvas.
    public static class Gradients
    {
        class Layer
        {
            public bool Radial;
            public double A, B, C, D;
            public double RectLeft, RectTop, RectWidth = double.MaxValue, RectHeight = double.MaxValue;
            public readonly List<double[]> Stops = new List<double[]>();
        }

        static double N(string s) => double.Parse(s, CultureInfo.InvariantCulture);

        static List<Layer> Parse(string spec)
        {
            var layers = new List<Layer>();
            foreach (var layerText in spec.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                var parts = layerText.Split('|');
                var head = parts[0].Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                var layer = new Layer { Radial = head[0] == "R", A = N(head[1]), B = N(head[2]), C = N(head[3]), D = N(head[4]) };
                if (head.Length >= 9)
                {
                    layer.RectLeft = N(head[5]);
                    layer.RectTop = N(head[6]);
                    layer.RectWidth = N(head[7]);
                    layer.RectHeight = N(head[8]);
                }
                for (var i = 1; i < parts.Length; i++)
                {
                    var v = parts[i].Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                    // Premultiplied, so stops between a colour and transparent blend like a canvas.
                    var a = N(v[4]);
                    layer.Stops.Add(new[] { N(v[0]), N(v[1]) / 255 * a, N(v[2]) / 255 * a, N(v[3]) / 255 * a, a });
                }
                layers.Add(layer);
            }
            return layers;
        }

        // Writes the PNG for `spec` at `width × height` (the node's size) scaled by `scale`.
        public static void Render(string spec, int width, int height, double scale, string path)
        {
            var w = Math.Max(1, (int)Math.Round(width * scale));
            var h = Math.Max(1, (int)Math.Round(height * scale));
            var pixels = new double[w * h * 4]; // premultiplied r g b a
            var color = new double[4];
            foreach (var layer in Parse(spec))
            {
                if (layer.Stops.Count == 0) continue;
                for (var py = 0; py < h; py++)
                {
                    var y = (py + 0.5) / scale;
                    if (y < layer.RectTop || y > layer.RectTop + layer.RectHeight) continue;
                    for (var px = 0; px < w; px++)
                    {
                        var x = (px + 0.5) / scale;
                        if (x < layer.RectLeft || x > layer.RectLeft + layer.RectWidth) continue;
                        double t;
                        if (layer.Radial)
                        {
                            var dx = (x - layer.A) / layer.C;
                            var dy = (y - layer.B) / layer.D;
                            t = Math.Sqrt(dx * dx + dy * dy);
                        }
                        else
                        {
                            var vx = layer.C - layer.A;
                            var vy = layer.D - layer.B;
                            var len = vx * vx + vy * vy;
                            t = len == 0 ? 0 : ((x - layer.A) * vx + (y - layer.B) * vy) / len;
                        }
                        Sample(layer.Stops, t, color);
                        var i = (py * w + px) * 4;
                        var inv = 1 - color[3];
                        pixels[i] = color[0] + pixels[i] * inv;
                        pixels[i + 1] = color[1] + pixels[i + 1] * inv;
                        pixels[i + 2] = color[2] + pixels[i + 2] * inv;
                        pixels[i + 3] = color[3] + pixels[i + 3] * inv;
                    }
                }
            }
            WritePng(path, w, h, pixels);
        }

        // Pads with the end colours outside the stops, like a canvas.
        static void Sample(List<double[]> stops, double t, double[] into)
        {
            if (t <= stops[0][0]) { Copy(stops[0], into); return; }
            var last = stops[stops.Count - 1];
            if (t >= last[0]) { Copy(last, into); return; }
            for (var i = 1; i < stops.Count; i++)
            {
                var b = stops[i];
                if (t > b[0]) continue;
                var a = stops[i - 1];
                var f = b[0] == a[0] ? 1 : (t - a[0]) / (b[0] - a[0]);
                for (var c = 0; c < 4; c++) into[c] = a[c + 1] + (b[c + 1] - a[c + 1]) * f;
                return;
            }
            Copy(last, into);
        }

        static void Copy(double[] stop, double[] into)
        {
            for (var c = 0; c < 4; c++) into[c] = stop[c + 1];
        }

        // A white rounded rectangle (stroke 0) or ring (stroke > 0) for 9-slice drawing: corners of
        // `radius`, a 2 px stretchable middle. Antialiased by 4×4 supersampling; tinted by Evas color.
        public static int RoundedSize(int radius) => radius * 2 + 2;

        // stroke < 0: the inverse, a corner cap (opaque outside the rounded rect, clear inside).
        public static void RenderRounded(int radius, int stroke, string path)
        {
            var size = RoundedSize(radius);
            var pixels = new double[size * size * 4];
            const int samples = 4;
            for (var py = 0; py < size; py++)
            {
                for (var px = 0; px < size; px++)
                {
                    var covered = 0;
                    for (var sy = 0; sy < samples; sy++)
                    {
                        for (var sx = 0; sx < samples; sx++)
                        {
                            var x = px + (sx + 0.5) / samples;
                            var y = py + (sy + 0.5) / samples;
                            var inside = InRounded(x, y, 0, size, radius);
                            if (inside && stroke > 0) inside = !InRounded(x, y, stroke, size, Math.Max(0, radius - stroke));
                            if (inside) covered++;
                        }
                    }
                    var a = covered / (double)(samples * samples);
                    if (stroke < 0) a = 1 - a;
                    var i = (py * size + px) * 4;
                    pixels[i] = pixels[i + 1] = pixels[i + 2] = a; // premultiplied white
                    pixels[i + 3] = a;
                }
            }
            WritePng(path, size, size, pixels);
        }

        // Inside the rounded rect inset by `inset` from a size × size square, with corner radius r.
        static bool InRounded(double x, double y, double inset, int size, double r)
        {
            var left = inset;
            var right = size - inset;
            if (x < left || x > right || y < left || y > right) return false;
            var cx = x < left + r ? left + r : x > right - r ? right - r : x;
            var cy = y < left + r ? left + r : y > right - r ? right - r : y;
            var dx = x - cx;
            var dy = y - cy;
            return dx * dx + dy * dy <= r * r;
        }

        // --- PNG (RGBA, straight alpha) ------------------------------------------------------------

        static void WritePng(string path, int w, int h, double[] pixels)
        {
            var raw = new byte[h * (w * 4 + 1)];
            for (var y = 0; y < h; y++)
            {
                var row = y * (w * 4 + 1);
                raw[row] = 0; // filter: none
                for (var x = 0; x < w; x++)
                {
                    var i = (y * w + x) * 4;
                    var a = pixels[i + 3];
                    var o = row + 1 + x * 4;
                    raw[o] = Byte(a > 0 ? pixels[i] / a : 0);
                    raw[o + 1] = Byte(a > 0 ? pixels[i + 1] / a : 0);
                    raw[o + 2] = Byte(a > 0 ? pixels[i + 2] / a : 0);
                    raw[o + 3] = Byte(a);
                }
            }
            var temp = path + ".part";
            using (var file = File.Create(temp))
            {
                file.Write(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }, 0, 8);
                var header = new byte[13];
                BigEndian(header, 0, (uint)w);
                BigEndian(header, 4, (uint)h);
                header[8] = 8;  // bit depth
                header[9] = 6;  // RGBA
                Chunk(file, "IHDR", header);
                Chunk(file, "IDAT", Zlib(raw));
                Chunk(file, "IEND", new byte[0]);
            }
            if (File.Exists(path)) File.Delete(path);
            File.Move(temp, path);
        }

        static byte Byte(double v) => (byte)Math.Max(0, Math.Min(255, Math.Round(v * 255)));

        static byte[] Zlib(byte[] data)
        {
            var output = new MemoryStream();
            output.WriteByte(0x78);
            output.WriteByte(0x01);
            try
            {
                using (var deflate = new DeflateStream(output, CompressionLevel.Fastest, true)) deflate.Write(data, 0, data.Length);
            }
            catch
            {
                // No native deflate: stored blocks are valid zlib too.
                output.SetLength(2);
                output.Position = 2;
                for (var at = 0; at < data.Length || at == 0; at += 65535)
                {
                    var len = Math.Min(65535, data.Length - at);
                    output.WriteByte((byte)(at + len >= data.Length ? 1 : 0));
                    output.WriteByte((byte)len);
                    output.WriteByte((byte)(len >> 8));
                    output.WriteByte((byte)~len);
                    output.WriteByte((byte)(~len >> 8));
                    output.Write(data, at, len);
                    if (len == 0) break;
                }
            }
            uint s1 = 1, s2 = 0;
            foreach (var b in data)
            {
                s1 = (s1 + b) % 65521;
                s2 = (s2 + s1) % 65521;
            }
            var adler = new byte[4];
            BigEndian(adler, 0, (s2 << 16) | s1);
            output.Write(adler, 0, 4);
            return output.ToArray();
        }

        static readonly uint[] CrcTable = MakeCrcTable();

        static uint[] MakeCrcTable()
        {
            var table = new uint[256];
            for (uint n = 0; n < 256; n++)
            {
                var c = n;
                for (var k = 0; k < 8; k++) c = (c & 1) != 0 ? 0xEDB88320 ^ (c >> 1) : c >> 1;
                table[n] = c;
            }
            return table;
        }

        static void Chunk(Stream stream, string type, byte[] data)
        {
            var head = new byte[8];
            BigEndian(head, 0, (uint)data.Length);
            for (var i = 0; i < 4; i++) head[4 + i] = (byte)type[i];
            stream.Write(head, 0, 8);
            stream.Write(data, 0, data.Length);
            var crc = 0xFFFFFFFFu;
            for (var i = 4; i < 8; i++) crc = CrcTable[(crc ^ head[i]) & 0xFF] ^ (crc >> 8);
            foreach (var b in data) crc = CrcTable[(crc ^ b) & 0xFF] ^ (crc >> 8);
            var tail = new byte[4];
            BigEndian(tail, 0, crc ^ 0xFFFFFFFFu);
            stream.Write(tail, 0, 4);
        }

        static void BigEndian(byte[] buffer, int at, uint value)
        {
            buffer[at] = (byte)(value >> 24);
            buffer[at + 1] = (byte)(value >> 16);
            buffer[at + 2] = (byte)(value >> 8);
            buffer[at + 3] = (byte)value;
        }
    }
}
