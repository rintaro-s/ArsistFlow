// ==============================================
// ArsistFlow - サーバーとのやりとり (UnityEngine に依存しない。裏のスレッドで呼ぶ)
// Runtime/FlowClient.cs
//
//   GET  <server>/api/apps/<package>/check?apk=<sha256>&channel=…   この APK に合う最新の中身と、新しい APK があるか
//   GET  <content.url>                                                中身の束 { format, id, bake, files: { "scripts.json": "…" } }
// 手元の写し: <persistentDataPath>/arsist-flow/
//   apk.json                 自分の APK の sha256 (APK のサイズ・更新時刻が同じなら計算し直さない)
//   content-<apk sha>.json   最後に取った中身の束。別の APK (入れ直した後) のものは使わずに消す
// ==============================================

using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using Arsist.Runtime.Inference;

namespace Arsist.Extensions.Flow
{
    public sealed class FlowCheckResult
    {
        public bool Ok;
        public string Error;
        public bool ApkKnown;
        public string ContentId;
        public string ContentUrl;
        public string ApkUpdateVersion;
        public string ApkUpdateSha;
        public string ApkUpdateUrl;
        /// <summary>今回のぶんで新しい中身を手元に取った (次の起動で使われる、または今回の起動で使った)。</summary>
        public bool Downloaded;
    }

    public sealed class FlowClient
    {
        public const string Format = "arsist-flow.content/1";

        private readonly string _server;
        private readonly string _token;
        private readonly string _channel;
        private readonly string _package;
        private readonly string _apkPath;
        private readonly string _dir;
        private readonly Dictionary<string, string> _device;

        public string ApkSha { get; private set; }

        public FlowClient(string server, string token, string channel, string package, string apkPath, string persistentDir, Dictionary<string, string> device)
        {
            _server = (server ?? "").Trim().TrimEnd('/');
            _token = token ?? "";
            _channel = string.IsNullOrEmpty(channel) ? "main" : channel;
            _package = package;
            _apkPath = apkPath;
            _dir = Path.Combine(persistentDir, "arsist-flow");
            _device = device;
        }

        // ---- 自分の APK ----

        /// <summary>動いている APK の sha256。サイズと更新時刻が前と同じなら、前に計算したものを使う。</summary>
        public string ComputeApkSha()
        {
            if (ApkSha != null) return ApkSha;
            if (string.IsNullOrEmpty(_apkPath) || !File.Exists(_apkPath)) return ApkSha = "";
            Directory.CreateDirectory(_dir);
            var info = new FileInfo(_apkPath);
            var key = $"{info.FullName}|{info.Length}|{info.LastWriteTimeUtc.Ticks}";
            var cacheFile = Path.Combine(_dir, "apk.json");
            try
            {
                var c = MiniJson.ParseObject(File.ReadAllText(cacheFile));
                if (MiniJson.Text(c, "key", null) == key)
                {
                    var sha = MiniJson.Text(c, "sha256", "");
                    if (sha.Length == 64) return ApkSha = sha;
                }
            }
            catch (Exception) { /* 無い・壊れている: 計算し直す */ }

            using (var sha256 = SHA256.Create())
            using (var stream = File.OpenRead(_apkPath))
            {
                ApkSha = Hex(sha256.ComputeHash(stream));
            }
            File.WriteAllText(cacheFile, MiniJson.Write(new Dictionary<string, object> { { "key", key }, { "sha256", ApkSha } }));
            return ApkSha;
        }

        // ---- 手元の写し ----

        private string CachePath => Path.Combine(_dir, $"content-{ApkSha}.json");

        /// <summary>この APK のために前に取った中身の束 (名前 → 中身)。無ければ null。別の APK のものは消す。</summary>
        public Dictionary<string, string> LoadCached(out string contentId)
        {
            contentId = null;
            if (string.IsNullOrEmpty(ApkSha) || !Directory.Exists(_dir)) return null;
            foreach (var f in Directory.GetFiles(_dir, "content-*.json"))
            {
                if (!string.Equals(Path.GetFullPath(f), Path.GetFullPath(CachePath), StringComparison.Ordinal))
                {
                    try { File.Delete(f); } catch (Exception) { }
                }
            }
            if (!File.Exists(CachePath)) return null;
            try
            {
                return ParseBundle(File.ReadAllText(CachePath), out contentId);
            }
            catch (Exception)
            {
                try { File.Delete(CachePath); } catch (Exception) { }
                return null;
            }
        }

        public string CachedContentId()
        {
            if (string.IsNullOrEmpty(ApkSha) || !File.Exists(CachePath)) return null;
            try
            {
                return MiniJson.Text(MiniJson.ParseObject(File.ReadAllText(CachePath)), "id", null);
            }
            catch (Exception) { return null; }
        }

        /// <summary>サーバーが「この APK には中身の更新が無い」と言った: 手元の写しも捨てる (取り消された更新を使い続けない)。</summary>
        public void ForgetCached()
        {
            try { if (!string.IsNullOrEmpty(ApkSha) && File.Exists(CachePath)) File.Delete(CachePath); } catch (Exception) { }
        }

        private static Dictionary<string, string> ParseBundle(string text, out string contentId)
        {
            var b = MiniJson.ParseObject(text);
            if (b == null || MiniJson.Text(b, "format", null) != Format) throw new InvalidDataException("not an ArsistFlow content bundle");
            contentId = MiniJson.Text(b, "id", null);
            var files = MiniJson.Obj(b, "files");
            if (files == null) throw new InvalidDataException("bundle has no files");
            var result = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var kv in files)
            {
                if (kv.Value is string s) result[kv.Key] = s;
            }
            // 中身が書き換わっていないこと (サーバーと同じ計算: 名前の順に [名前, 中身] の配列の JSON)
            var expected = MiniJson.Text(b, "sha256", null);
            if (!string.IsNullOrEmpty(expected))
            {
                var keys = new List<string>(result.Keys);
                keys.Sort(StringComparer.Ordinal);
                var sb = new StringBuilder("[");
                for (int i = 0; i < keys.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    sb.Append('[').Append(JsString(keys[i])).Append(',').Append(JsString(result[keys[i]])).Append(']');
                }
                sb.Append(']');
                using (var sha = SHA256.Create())
                {
                    if (Hex(sha.ComputeHash(Encoding.UTF8.GetBytes(sb.ToString()))) != expected) throw new InvalidDataException("bundle checksum does not match");
                }
            }
            return result;
        }

        // ---- サーバー ----

        /// <summary>問い合わせて、新しい中身があれば手元に取る。例外は投げずに結果に書く。</summary>
        public FlowCheckResult Check(string runningContentId, int timeoutMs)
        {
            var r = new FlowCheckResult();
            try
            {
                if (string.IsNullOrEmpty(_server)) throw new InvalidOperationException("no server URL");
                ComputeApkSha();
                var q = new StringBuilder();
                q.Append("apk=").Append(ApkSha).Append("&channel=").Append(Uri.EscapeDataString(_channel));
                if (_device != null)
                {
                    foreach (var kv in _device) q.Append('&').Append(kv.Key).Append('=').Append(Uri.EscapeDataString(kv.Value ?? ""));
                    if (!string.IsNullOrEmpty(runningContentId)) q.Append("&content=").Append(Uri.EscapeDataString(runningContentId));
                }
                var json = MiniJson.ParseObject(Get($"{_server}/api/apps/{_package}/check?{q}", timeoutMs));
                r.ApkKnown = MiniJson.Bool(json, "apkKnown", false);
                var content = MiniJson.Obj(json, "content");
                if (content != null)
                {
                    r.ContentId = MiniJson.Text(content, "id", null);
                    r.ContentUrl = MiniJson.Text(content, "url", null);
                }
                var upd = MiniJson.Obj(json, "apkUpdate");
                if (upd != null)
                {
                    r.ApkUpdateSha = MiniJson.Text(upd, "sha256", null);
                    r.ApkUpdateVersion = MiniJson.Text(upd, "version", "");
                    r.ApkUpdateUrl = MiniJson.Text(upd, "url", null);
                }

                if (r.ApkKnown && r.ContentId == null) ForgetCached();
                if (r.ContentId != null && r.ContentId != CachedContentId() && !string.IsNullOrEmpty(r.ContentUrl))
                {
                    var text = Get(r.ContentUrl, Math.Max(timeoutMs, 15000));
                    ParseBundle(text, out var gotId); // 確かめてから置く
                    Directory.CreateDirectory(_dir);
                    var tmp = CachePath + ".tmp";
                    File.WriteAllText(tmp, text);
                    if (File.Exists(CachePath)) File.Delete(CachePath);
                    File.Move(tmp, CachePath);
                    r.Downloaded = true;
                    r.ContentId = gotId ?? r.ContentId;
                }
                r.Ok = true;
            }
            catch (Exception e)
            {
                r.Ok = false;
                r.Error = e is WebException we && we.Response is HttpWebResponse hr ? $"HTTP {(int)hr.StatusCode}" : e.Message;
            }
            return r;
        }

        private string Get(string url, int timeoutMs)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "GET";
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.UserAgent = "ArsistFlow-Extension/1.0";
            if (!string.IsNullOrEmpty(_token)) req.Headers[HttpRequestHeader.Authorization] = "Bearer " + _token;
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var reader = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
            {
                return reader.ReadToEnd();
            }
        }

        // ---- 道具 ----

        public static string Hex(byte[] bytes)
        {
            var sb = new StringBuilder(bytes.Length * 2);
            foreach (var b in bytes) sb.Append(b.ToString("x2"));
            return sb.ToString();
        }

        /// <summary>JSON.stringify と同じ文字列の書き方 (チェックサムをサーバーと合わせる)。</summary>
        public static string JsString(string s)
        {
            var sb = new StringBuilder(s.Length + 2);
            sb.Append('"');
            foreach (var c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
            return sb.ToString();
        }
    }
}
