// Miauwatch: .NET Core 2.1+/3.0 APIs the port uses, for netstandard2.0 (the TV runs .NET Core 3.0
// but its apps target tizen40, netstandard2.0's API).
namespace Facebook.Yoga
{
    internal static class NetStandardShims
    {
        public static unsafe float Int32BitsToSingle(int value) => *(float*)&value;

        public static unsafe int SingleToInt32Bits(float value) => *(int*)&value;

        public static int LeadingZeroCount(uint value)
        {
            if (value == 0) return 32;
            var count = 0;
            while ((value & 0x80000000u) == 0)
            {
                value <<= 1;
                count++;
            }
            return count;
        }
    }
}
