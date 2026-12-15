using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace XenoSuite
{
    /// <summary>
    /// Updates XenoSuite from the latest GitHub release: check, download (SHA-256 checked against GitHub's digest),
    /// unpack, then a small script waits for the app to close, copies the new files over this folder and reopens it.
    /// The installer only replaces packaged files. Settings under AppData and reports
    /// under Documents remain outside the update. Checks and installs are user initiated.
    /// </summary>
    public static class Updater
    {
        public const string Repo = "Ragnarlothx/XenoSuite";
        public static string Base => Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory);
        public static readonly string Dir = Path.Combine(AppContext.BaseDirectory, "_selfupdate");
        const string InstallEvent = @"Local\XenoSuite.Update.v1";
        static readonly HttpClient Http = MakeClient();

        static HttpClient MakeClient()
        {
            var h = new HttpClient { Timeout = TimeSpan.FromMinutes(30) };
            h.DefaultRequestHeaders.UserAgent.ParseAdd("XenoSuite-updater");
            return h;
        }

        public sealed class Info
        {
            public string Current { get; set; }
            public string Latest { get; set; }
            public bool Newer { get; set; }
            public string Notes { get; set; }
            public string Url { get; set; }
            public string Published { get; set; }
            public string Asset { get; set; }
            public long Size { get; set; }
            public string Digest { get; set; }
            public string DownloadUrl { get; set; }
            public bool CanInstall { get; set; }
            public string Why { get; set; }
        }

        static Version V(string s) => Version.TryParse(s, out var v) ? v : throw new InvalidDataException("Invalid release version.");

        public static string CurrentVersion() =>
            FileVersionInfo.GetVersionInfo(Path.Combine(Base, "XenoSuite.dll")).ProductVersion?.Split('+')[0]
            ?? typeof(Updater).Assembly.GetName().Version?.ToString() ?? "0.0";

        public static async Task<Info> Check(CancellationToken ct = default)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(20));
            var json = await Http.GetStringAsync($"https://api.github.com/repos/{Repo}/releases/latest", timeout.Token);
            return ReadRelease(JsonNode.Parse(json), CurrentVersion());
        }

        internal static Info ReadRelease(JsonNode j, string current)
        {
            var tag = (string)j["tag_name"] ?? "";
            if (!Regex.IsMatch(tag, @"\A[vV]?\d+\.\d+\.\d+\z") || (bool?)j["prerelease"] == true || (bool?)j["draft"] == true)
                throw new InvalidDataException("GitHub did not return a stable XenoSuite release.");
            var latest = tag.TrimStart('v', 'V');
            var asset = (j["assets"] as JsonArray)?.FirstOrDefault(a =>
                Regex.IsMatch((string)a?["name"] ?? "", $@"\AXenoSuite-v?{Regex.Escape(latest)}-win-x64\.zip\z", RegexOptions.IgnoreCase));
            var i = new Info
            {
                Current = current, Latest = latest, Newer = V(latest) > V(current),
                Notes = (string)j["body"] ?? "", Url = (string)j["html_url"], Published = (string)j["published_at"],
                Asset = (string)asset?["name"], Size = (long?)asset?["size"] ?? 0, Digest = (string)asset?["digest"],
                DownloadUrl = (string)asset?["browser_download_url"],
            };
            if (asset == null || i.Size <= 0) i.Why = "The release has no matching Windows x64 download.";
            else if (!Regex.IsMatch(i.Digest ?? "", @"\Asha256:[0-9a-fA-F]{64}\z"))
                i.Why = "GitHub has no SHA-256 checksum for this download. Installation is disabled.";
            else if (i.DownloadUrl != $"https://github.com/{Repo}/releases/download/{tag}/{i.Asset}")
                i.Why = "The download is outside the expected XenoSuite release.";
            else if (i.Newer && !Writable()) i.Why = "The install folder is read-only. Download the ZIP from the release page instead.";
            i.CanInstall = i.Why == null;
            return i;
        }

        static void EnsureWorkspace()
        {
            if ((Directory.CreateDirectory(Dir).Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException("The update directory cannot be a link.");
        }

        static bool Writable()
        {
            try
            {
                EnsureWorkspace();
                using var test = new FileStream(Path.Combine(Dir, Path.GetRandomFileName()), FileMode.CreateNew,
                    FileAccess.Write, FileShare.None, 1, FileOptions.DeleteOnClose);
                return true;
            }
            catch { return false; }
        }

        /// <summary>Downloads the zip, checks its SHA-256 against GitHub's digest, unpacks it, and returns the folder holding the new XenoSuite.exe.</summary>
        public static async Task<string> DownloadAndStage(Info i, Action<int> progress, CancellationToken ct = default)
        {
            if (!i.Newer || !i.CanInstall) throw new InvalidOperationException(i.Why ?? "No update available.");
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromMinutes(15));
            ct = timeout.Token;
            EnsureWorkspace();
            var zip = Path.Combine(Dir, Path.GetRandomFileName());
            using var dst = new FileStream(zip, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 65536,
                FileOptions.DeleteOnClose | FileOptions.Asynchronous);
            using (var resp = await Http.GetAsync(i.DownloadUrl, HttpCompletionOption.ResponseHeadersRead, ct))
            {
                resp.EnsureSuccessStatusCode();
                var total = i.Size;
                using var src = await resp.Content.ReadAsStreamAsync(ct);
                using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                var buf = new byte[1 << 16]; long done = 0; int last = -1, n;
                while ((n = await src.ReadAsync(buf, ct)) > 0)
                {
                    if (done + n > total) throw new InvalidDataException("Download exceeded the published file size.");
                    await dst.WriteAsync(buf.AsMemory(0, n), ct);
                    sha.AppendData(buf, 0, n);
                    done += n;
                    var pct = total > 0 ? (int)(done * 100 / total) : 0;
                    if (pct != last) { last = pct; progress?.Invoke(pct); }
                }
                var hash = "sha256:" + Convert.ToHexString(sha.GetHashAndReset()).ToLowerInvariant();
                if (done != total || !string.Equals(hash, i.Digest, StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidDataException("Download failed the size or SHA-256 check. Try again later.");
                }
            }
            dst.Position = 0;
            return Stage(dst, i.Latest);
        }

        internal static string Stage(Stream zip, string latest)
        {
            EnsureWorkspace();
            var stage = Path.Combine(Dir, "new");
            if (Directory.Exists(stage))
            {
                if ((File.GetAttributes(stage) & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("The staging directory cannot be a link.");
                Directory.Delete(stage, true);
            }
            ZipFile.ExtractToDirectory(zip, stage);   // throws on entries that would escape the folder
            var exes = Directory.GetFiles(stage, "XenoSuite.exe", SearchOption.AllDirectories);
            if (exes.Length != 1) throw new InvalidDataException("Expected one XenoSuite.exe in the download.");
            var root = Path.GetDirectoryName(exes[0]);
            if (root != stage && Path.GetDirectoryName(root) != stage)
                throw new InvalidDataException("The package contains too many nested folders.");
            var dll = Path.Combine(root, "XenoSuite.dll");
            foreach (var file in new[] { "XenoSuite.dll", "XenoSuite.runtimeconfig.json", "XenoSuite.deps.json", "coreclr.dll",
                                        "hostfxr.dll", "WebView2Loader.dll", @"web\mon\index.html", @"web\disk\index.html", @"web\audit\index.html" })
                if (!File.Exists(Path.Combine(root, file))) throw new InvalidDataException($"The download is incomplete ({file} missing).");
            var got = FileVersionInfo.GetVersionInfo(dll).ProductVersion?.Split('+')[0];
            if (V(got) != V(latest)) throw new InvalidDataException($"The download is version {got}, expected {latest}.");
            if (Directory.Exists(Path.Combine(root, "_selfupdate"))) throw new InvalidDataException("Unexpected updater directory in package.");
            return root;
        }

        // A kernel event is held by both processes during hand-off and released by Windows
        // even after a crash. A stale file can no longer block all subsequent launches.
        public static bool Installing
        {
            get
            {
                if (!EventWaitHandle.TryOpenExisting(InstallEvent, out var handle)) return false;
                handle.Dispose();
                return true;
            }
        }

        public static void LaunchInstaller(string staged)
        {
            using var ready = new EventWaitHandle(false, EventResetMode.ManualReset, InstallEvent, out bool created);
            if (!created) throw new InvalidOperationException("An update is already in progress.");
            using var stream = typeof(Updater).Assembly.GetManifestResourceStream("XenoSuite.InstallUpdate.ps1");
            using var reader = new StreamReader(stream);
            var script = Convert.ToBase64String(Encoding.Unicode.GetBytes(reader.ReadToEnd()));
            var shell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
            var psi = new ProcessStartInfo(shell) { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Dir };
            foreach (var arg in new[] { "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", script })
                psi.ArgumentList.Add(arg);
            psi.Environment["XENO_SOURCE"] = staged;
            psi.Environment["XENO_TARGET"] = Base;
            psi.Environment["XENO_PARENT"] = Environment.ProcessId.ToString();
            psi.Environment["XENO_READY"] = InstallEvent;
            using var child = Process.Start(psi);
            for (int n = 0; n < 150 && !child.HasExited; n++)
                if (ready.WaitOne(100)) return;
            throw new InvalidOperationException("The installer could not start. XenoSuite will remain open.");
        }
    }
}
