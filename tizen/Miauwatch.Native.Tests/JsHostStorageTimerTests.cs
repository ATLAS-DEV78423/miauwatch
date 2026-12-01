using System;
using System.IO;
using System.Threading.Tasks;
using Miauwatch.Native.Js;
using Xunit;

namespace Miauwatch.Native.Tests
{
    public class JsHostStorageTimerTests
    {
        static Task<string> RunScript(string dataDir, string script, bool ignoreErrors = false)
        {
            var result = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            var clock = new StopwatchClock();
            var tree = new ShadowTree(null, null, null, clock, 1920, 1080, _ => { });
            var host = new JsHost(null, clock, () => tree, dataDir, message =>
            {
                if (message.StartsWith("console.log: ")) result.TrySetResult(message.Substring("console.log: ".Length));
                else if (!ignoreErrors && message.StartsWith("js error: ")) result.TrySetResult(message);
            });
            host.Start(script, "test.js", "test");
            return result.Task.WaitAsync(TimeSpan.FromSeconds(5));
        }

        static string NewDataDir()
        {
            var dir = Path.Combine(Path.GetTempPath(), "miauwatch-storage-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            return dir;
        }

        [Fact]
        public async Task FailedRemoveKeepsTheEntry()
        {
            var dir = NewDataDir();
            File.WriteAllText(Path.Combine(dir, "localStorage.json"), "{\"a\":\"1\"}");
            // A directory where the temp file goes makes every save fail.
            Directory.CreateDirectory(Path.Combine(dir, "localStorage.json.tmp"));

            // The failed save ends the task with a host error; the timer reads the entry afterwards.
            var result = await RunScript(dir, @"
                setTimeout(function () { console.log(localStorage.getItem('a')); }, 0);
                localStorage.removeItem('a');
            ", ignoreErrors: true);

            Assert.Equal("1", result);
            Assert.Equal("{\"a\":\"1\"}", File.ReadAllText(Path.Combine(dir, "localStorage.json")));
        }

        [Fact]
        public async Task CompleteTempFileIsRecoveredWhenStorageFileIsMissing()
        {
            var dir = NewDataDir();
            File.WriteAllText(Path.Combine(dir, "localStorage.json.tmp"), "{\"a\":\"2\"}");

            var result = await RunScript(dir, "console.log(localStorage.getItem('a'));");

            Assert.Equal("2", result);
            Assert.True(File.Exists(Path.Combine(dir, "localStorage.json")));
        }

        [Fact]
        public async Task SlowIntervalDoesNotQueueABacklog()
        {
            // A 20 ms callback on a 5 ms interval: with one callback queued per tick, a timeout
            // scheduled later would wait behind hundreds of milliseconds of interval callbacks.
            var result = await RunScript(NewDataDir(), @"
                var interval = setInterval(function () {
                    var start = performance.now();
                    while (performance.now() - start < 20) {}
                }, 5);
                setTimeout(function () {
                    var scheduled = performance.now();
                    setTimeout(function () {
                        clearInterval(interval);
                        console.log(Math.round(performance.now() - scheduled));
                    }, 0);
                }, 200);
            ");

            Assert.True(double.Parse(result) < 100, "timeout waited " + result + " ms");
        }
    }
}
