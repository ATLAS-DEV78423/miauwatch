using System;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Threading;
using System.Threading.Tasks;
using Miauwatch.Native.Js;
using Xunit;

namespace Miauwatch.Native.Tests
{
    public class FetchRegressionTests
    {
        [Fact]
        public async Task FetchUsesUpdatedQueryAndRejectsUndecodableResponse()
        {
            using var handler = new InvalidCharsetHandler();
            var result = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            var clock = new StopwatchClock();
            var tree = new ShadowTree(null, null, null, clock, 1920, 1080, _ => { });
            var host = new JsHost(null, clock, () => tree, System.IO.Path.GetTempPath(), message =>
            {
                if (message.StartsWith("console.log: ") || message.StartsWith("js error: "))
                    result.TrySetResult(message);
            }, handler);
            host.Start(@"
                var url = new URL('https://example.test/media?start=0&label=a+b&remove=yes#part');
                url.searchParams.set('start', '12');
                url.searchParams.append('track', '1');
                url.searchParams.delete('remove');
                if (url.search !== '?start=12&label=a+b&track=1' ||
                    url.href !== 'https://example.test/media?start=12&label=a+b&track=1#part' ||
                    url.toJSON() !== url.href || url.toString() !== url.href)
                    throw new Error('URL serialization did not reflect searchParams');
                fetch(url).then(
                    function () { console.log('unexpected resolution'); },
                    function (error) { console.log(error.name + ': ' + error.message); });
            ", "fetch-test.js", "test");

            Assert.StartsWith("console.log: TypeError: Failed to fetch ", await result.Task.WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.Equal("?start=12&label=a+b&track=1", handler.RequestUri.Query);
        }

        sealed class InvalidCharsetHandler : HttpMessageHandler
        {
            public Uri RequestUri { get; private set; }

            protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            {
                RequestUri = request.RequestUri;
                var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("body") };
                response.Content.Headers.ContentType = new MediaTypeHeaderValue("text/plain") { CharSet = "made-up-charset" };
                return Task.FromResult(response);
            }
        }
    }
}
