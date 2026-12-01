using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Miauwatch.Tv
{
    /// <summary>Downloads images into the app's data folder once; later uses read the file.</summary>
    sealed class ImageCache
    {
        static readonly HttpClient Http = new HttpClient { Timeout = TimeSpan.FromSeconds(30) };
        static readonly SemaphoreSlim Downloads = new SemaphoreSlim(6);
        // A backdrop is a few hundred KB; anything this big isn't an image we want in memory.
        const long MaxBytes = 16 * 1024 * 1024;
        static readonly TimeSpan BodyTimeout = TimeSpan.FromSeconds(60);
        // The folder is trimmed to this at startup, oldest files first (a backdrop is ~300 KB,
        // so it holds about a thousand).
        const long MaxCacheBytes = 300L * 1024 * 1024;

        readonly string _dir;
        readonly Action<string> _log;

        public ImageCache(string dataDir, Action<string> log)
        {
            _dir = Path.Combine(dataDir, "images");
            Directory.CreateDirectory(_dir);
            _log = log;
            Task.Run(Trim);
        }

        // Left-over .part files (the app was closed mid-download) go, then the oldest images
        // until the folder is under MaxCacheBytes.
        void Trim()
        {
            try
            {
                var files = new DirectoryInfo(_dir).GetFiles();
                long total = 0;
                var images = new List<FileInfo>();
                foreach (var file in files)
                {
                    if (file.Name.EndsWith(".part", StringComparison.Ordinal))
                    {
                        if (DateTime.UtcNow - file.LastWriteTimeUtc > TimeSpan.FromMinutes(5)) TryDelete(file.FullName);
                        continue;
                    }
                    images.Add(file);
                    total += file.Length;
                }
                if (total <= MaxCacheBytes) return;
                images.Sort((a, b) => a.LastWriteTimeUtc.CompareTo(b.LastWriteTimeUtc));
                var removed = 0;
                foreach (var file in images)
                {
                    if (total <= MaxCacheBytes) break;
                    // A file that won't go is skipped: the next oldest goes instead.
                    if (!TryDelete(file.FullName)) continue;
                    total -= file.Length;
                    removed++;
                }
                _log("image cache trimmed: " + removed + " files");
            }
            catch (Exception e)
            {
                _log("image cache trim failed: " + e.Message);
            }
        }

        /// <summary>The image's local path, or null if it couldn't be downloaded.</summary>
        public Task<string> Get(string uri)
        {
            var path = Path.Combine(_dir, Hash(uri));
            if (File.Exists(path)) return Task.FromResult(path);
            lock (_inFlight)
            {
                if (_inFlight.TryGetValue(path, out var running)) return running;
                var task = Fetch(uri, path);
                _inFlight[path] = task;
                // Gone once done, failed or not, so a later Get downloads again if it must.
                task.ContinueWith(_ =>
                {
                    lock (_inFlight) _inFlight.Remove(path);
                }, TaskScheduler.Default);
                return task;
            }
        }

        Task<string> Fetch(string uri, string path)
        {
            return Task.Run(async () =>
            {
                await Downloads.WaitAsync();
                var temp = path + "." + Guid.NewGuid().ToString("N") + ".part";
                try
                {
                    if (File.Exists(path)) return path;
                    await Download(uri, temp);
                    try
                    {
                        File.Move(temp, path);
                    }
                    catch (IOException) when (File.Exists(path))
                    {
                        // Another download of the same image published it first.
                    }
                    return path;
                }
                catch (Exception e)
                {
                    _log("image failed " + uri + ": " + e.GetBaseException().Message);
                    return null;
                }
                finally
                {
                    // Gone once published; left behind by a failed write or move otherwise.
                    TryDelete(temp);
                    Downloads.Release();
                }
            });
        }

        /// <summary>Drops a cached file the decoder rejected, so the next Get downloads it again.</summary>
        public void Forget(string path) => TryDelete(path);

        // Downloads in flight by path: cards showing the same image share one.
        readonly Dictionary<string, Task<string>> _inFlight = new Dictionary<string, Task<string>>();

        // Streamed to the file, up to MaxBytes, with a deadline for the body too (HttpClient's
        // Timeout ends with the headers here).
        static async Task Download(string uri, string temp)
        {
            using (var deadline = new CancellationTokenSource(BodyTimeout))
            using (var response = await Http.GetAsync(uri, HttpCompletionOption.ResponseHeadersRead, deadline.Token))
            {
                response.EnsureSuccessStatusCode();
                if (response.Content.Headers.ContentLength > MaxBytes) throw new IOException("over " + MaxBytes + " bytes");
                using (var body = await response.Content.ReadAsStreamAsync())
                using (var file = File.Create(temp))
                {
                    var buffer = new byte[81920];
                    long total = 0;
                    int read;
                    while ((read = await body.ReadAsync(buffer, 0, buffer.Length, deadline.Token)) > 0)
                    {
                        total += read;
                        if (total > MaxBytes) throw new IOException("over " + MaxBytes + " bytes");
                        await file.WriteAsync(buffer, 0, read, deadline.Token);
                    }
                }
            }
        }

        static bool TryDelete(string path)
        {
            try
            {
                File.Delete(path);
                return true;
            }
            catch (IOException)
            {
                return false;
            }
            catch (UnauthorizedAccessException)
            {
                return false;
            }
        }

        public static string Hash(string text)
        {
            using (var sha = SHA1.Create())
            {
                return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(text))).Replace("-", "").Substring(0, 20);
            }
        }
    }
}
