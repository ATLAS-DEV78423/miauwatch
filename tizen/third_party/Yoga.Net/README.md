# Yoga.Net (vendored)

[Yoga.Net](https://github.com/chenrensong/Yoga.Net) at `baf14fcd6cbf21d8930a297e32ef3b76674c37bd`:
a line-by-line C# port of [Meta's Yoga](https://github.com/facebook/yoga) 3.2.1, the layout engine
React Native uses. MIT, see `LICENSE`.

Why vendored and not a native Yoga: Samsung TVs refuse to map native libraries shipped in a
third-party app (`dlopen`: "failed to map segment from shared object", seen on a Tizen 5.5
UE55TU8072 for both Yoga and Flutter's engine). Managed code runs, so layout runs as C#.

Why vendored and not the NuGet package: the package targets .NET 8+; Tizen apps target
netstandard2.0 (`tizen40`). Changes from upstream, all for netstandard2.0:

- `Yoga.Net.csproj` targets netstandard2.0, with `Microsoft.Bcl.HashCode` and `System.Memory`.
- `src/NetStandardShims.cs` replaces `BitConverter.Int32BitsToSingle`/`SingleToInt32Bits`
  (`Style/StyleValuePool.cs`) and `BitOperations.LeadingZeroCount` (`Enums/YogaEnums.cs`).

The vendored copy also fixes flex redistribution, measurement cache invalidation, RTL margin
sizing, dimension bounds, indexed size keywords, and node and style ownership. When updating
the vendor, retain fixes that upstream does not yet include and run the native regression tests
with `dotnet test tizen/Miauwatch.Native.Tests`.
