// ==============================================
// ArsistFlow - 拡張機能の入口
// Runtime/FlowExtension.cs
//
// 起動: エンジンが初めて "content-source" を使うとき (スクリプト / spatial.json を読む直前) に ReplaceEngineParts が呼ばれる。
//   そこでサーバーへの問い合わせを裏で始め、最初の TryRead で startupWaitMs まで待つ。
//   間に合えば今回の起動から新しい中身、間に合わなければ前に取った写し (無ければ APK の中身) を使う。
// 起動後: checkEverySeconds ごとに問い合わせ、新しい中身を手元に取ったら flow:contentReady、
//   新しい APK が出ていれば flow:apkAvailable (設定で ArsistFlow を開く)。store の flow.* に状態を書く。
// ==============================================

using System;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Arsist.Runtime.Data;
using Arsist.Runtime.Extensions;
using UnityEngine;

namespace Arsist.Extensions.Flow
{
    public sealed class FlowExtension : ArsistRuntimeExtension
    {
        public const string ExtensionId = "arsist-flow";
        public const string InstallerPackage = "com.arsist.flow";

        internal static FlowState State { get; private set; }

        public override string Id => ExtensionId;

        public override void ReplaceEngineParts(ArsistEngineParts.Replacer parts, ArsistExtensionContext context)
        {
            EnsureState(context);
            parts.Replace<IArsistContentSource>(ArsistEngineParts.ContentSource, new FlowContentSource(State));
        }

        public override void RegisterScriptGlobals(ArsistScriptBridge script, ArsistExtensionContext context)
        {
            EnsureState(context);
            script.Set("flow", new FlowApi(() => State));
        }

        public override void OnStart(ArsistExtensionContext context)
        {
            EnsureState(context);
            var go = new GameObject("[ArsistFlow]");
            UnityEngine.Object.DontDestroyOnLoad(go);
            go.AddComponent<FlowUpdater>().Init(State);
        }

        private static void EnsureState(ArsistExtensionContext context)
        {
            if (State == null) State = new FlowState(context);
        }
    }

    /// <summary>この起動の状態 (メインスレッドで作る。裏のスレッドは Client と Task だけを触る)。</summary>
    internal sealed class FlowState
    {
        public readonly ArsistExtensionContext Context;
        public readonly FlowClient Client;
        public readonly bool HotUpdate;
        public readonly int StartupWaitMs;
        public readonly float CheckEverySeconds;
        public readonly string ApkUpdateMode;
        public readonly string Server;
        public readonly string Channel;

        /// <summary>起動時の問い合わせ (APK の sha の計算 + check + 取得)。</summary>
        public Task<FlowCheckResult> Startup;

        /// <summary>今回の起動で使っている中身 (TryRead が返したもの)。</summary>
        public Dictionary<string, string> Active;
        public string ActiveContentId;
        public string ActiveFrom = "apk"; // "apk" / "server" / "cache"
        public FlowCheckResult Last;
        public DateTime LastCheckUtc;
        public bool Checking;

        public FlowState(ArsistExtensionContext context)
        {
            Context = context;
            Server = context.GetString("server", "https://mirai.xn--nbks.com/arssit");
            Channel = context.GetString("channel", "main");
            HotUpdate = context.GetBool("hotUpdate", true);
            StartupWaitMs = Mathf.Clamp((int)context.GetFloat("startupWaitMs", 2500), 0, 30000);
            CheckEverySeconds = Mathf.Max(0, context.GetFloat("checkEverySeconds", 300));
            ApkUpdateMode = context.GetString("apkUpdate", "notify");

            Dictionary<string, string> device = null;
            if (context.GetBool("reportDevice", true))
            {
                device = new Dictionary<string, string>
                {
                    // 端末の ID はそのまま送らない (ハッシュの頭だけ)
                    { "device", Short(SystemInfo.deviceUniqueIdentifier + "|" + Application.identifier) },
                    { "model", SystemInfo.deviceModel },
                    { "name", Application.version },
                };
            }
            // Android では Application.dataPath が動いている APK (base.apk) のパス。エディタ・PC では無い → APK の sha は空
            var apkPath = Application.platform == RuntimePlatform.Android ? Application.dataPath : null;
            Client = new FlowClient(Server, context.GetString("readToken", ""), Channel, Application.identifier, apkPath, Application.persistentDataPath, device);

            if (string.IsNullOrEmpty(apkPath))
            {
                context.Log("not running from an APK (editor / simulator): updates are off, the APK's own content is used");
                return;
            }
            Startup = Task.Run(() => Client.Check(Client.CachedContentIdSafe(), Math.Max(StartupWaitMs, 1000)));
        }

        private static string Short(string s)
        {
            using (var sha = SHA256.Create()) return FlowClient.Hex(sha.ComputeHash(Encoding.UTF8.GetBytes(s ?? ""))).Substring(0, 16);
        }

        /// <summary>起動時の中身を決める (最初の TryRead で 1 回)。</summary>
        public void ResolveStartup()
        {
            if (Active != null || ActiveFrom != "apk" || Startup == null) return;
            ActiveFrom = "apk-checked";
            if (!HotUpdate) return;
            try
            {
                if (Startup.Wait(StartupWaitMs))
                {
                    Last = Startup.Result;
                    LastCheckUtc = DateTime.UtcNow;
                    if (!Last.Ok) Context.Log($"server not reached at start-up ({Last.Error}); using the last copy");
                    else if (!Last.ApkKnown) Context.Log("the server does not know this APK (built elsewhere, or deleted): using the APK's own content");
                }
                else
                {
                    Context.Log($"server slower than {StartupWaitMs} ms: using the last copy, the new one next start");
                }
                if (Last != null && Last.Ok && !Last.ApkKnown) return;
                Active = Client.LoadCached(out ActiveContentId);
                if (Active != null) ActiveFrom = Last != null && Last.Ok ? "server" : "cache";
            }
            catch (Exception e)
            {
                Context.Log($"start-up check failed: {e.Message}");
            }
            if (Active == null) ActiveFrom = "apk";
            else Context.Log($"content {ActiveContentId} ({ActiveFrom}): {string.Join(", ", Active.Keys)}");
        }
    }

    internal static class FlowClientExtensions
    {
        public static string CachedContentIdSafe(this FlowClient c)
        {
            try { c.ComputeApkSha(); return c.CachedContentId(); }
            catch (Exception) { return null; }
        }
    }

    /// <summary>エンジンの "content-source"。</summary>
    internal sealed class FlowContentSource : IArsistContentSource
    {
        private readonly FlowState _state;

        public FlowContentSource(FlowState state)
        {
            _state = state;
        }

        public bool TryRead(string name, out string text)
        {
            text = null;
            _state.ResolveStartup();
            return _state.Active != null && _state.Active.TryGetValue(name, out text) && !string.IsNullOrEmpty(text);
        }
    }

    /// <summary>起動後の定期的な問い合わせ。結果は store の flow.* と出来事で知らせる。</summary>
    internal sealed class FlowUpdater : MonoBehaviour
    {
        private FlowState _state;
        private Task<FlowCheckResult> _running;
        private float _next;
        private string _announcedApk;

        public void Init(FlowState state)
        {
            _state = state;
            _next = state.CheckEverySeconds > 0 ? Time.realtimeSinceStartup + Mathf.Max(10, state.CheckEverySeconds) : float.MaxValue;
            Publish();
            // 起動時の問い合わせがまだ終わっていなければ、終わったときに結果を知らせる
            if (state.Startup != null && state.Last == null) _running = state.Startup;
            else if (state.Last != null) Handle(state.Last, startup: true);
        }

        public void CheckNow()
        {
            if (_running != null || _state?.Client == null || _state.Startup == null) return;
            _state.Checking = true;
            var running = _state.ActiveContentId;
            _running = Task.Run(() => _state.Client.Check(running, 15000));
        }

        private void Update()
        {
            if (_state == null) return;
            if (_running == null && Time.realtimeSinceStartup >= _next)
            {
                _next = Time.realtimeSinceStartup + Mathf.Max(10, _state.CheckEverySeconds);
                CheckNow();
            }
            if (_running != null && _running.IsCompleted)
            {
                var startup = _running == _state.Startup;
                var r = _running.Status == TaskStatus.RanToCompletion ? _running.Result : new FlowCheckResult { Ok = false, Error = _running.Exception?.GetBaseException().Message };
                _running = null;
                _state.Checking = false;
                _state.Last = r;
                _state.LastCheckUtc = DateTime.UtcNow;
                Handle(r, startup);
            }
        }

        private void Handle(FlowCheckResult r, bool startup)
        {
            Publish();
            if (!r.Ok) return;
            // 今使っているものより新しい中身を手元に取った → 次の起動で使われる
            if (r.ContentId != null && r.ContentId != _state.ActiveContentId && _state.HotUpdate)
            {
                _state.Context.Log($"new content {r.ContentId} downloaded; it is used from the next start (flow.restart())");
                _state.Context.FireEvent("flow:contentReady");
            }
            if (r.ApkUpdateSha != null && r.ApkUpdateSha != _announcedApk && _state.ApkUpdateMode != "ignore")
            {
                _announcedApk = r.ApkUpdateSha;
                _state.Context.Log($"a new APK {r.ApkUpdateVersion} ({r.ApkUpdateSha.Substring(0, 12)}) is on the server");
                _state.Context.FireEvent("flow:apkAvailable");
                if (_state.ApkUpdateMode == "open") FlowAndroid.OpenInstaller(_state.Context);
            }
        }

        private void Publish()
        {
            var c = _state.Context;
            var r = _state.Last;
            c.SetStore("flow.content", _state.ActiveContentId ?? "");
            c.SetStore("flow.contentFrom", _state.ActiveFrom == "apk-checked" ? "apk" : _state.ActiveFrom);
            c.SetStore("flow.online", r != null && r.Ok);
            c.SetStore("flow.error", r?.Error ?? "");
            c.SetStore("flow.pendingContent", r != null && r.Ok && r.ContentId != null && r.ContentId != _state.ActiveContentId ? r.ContentId : "");
            c.SetStore("flow.apkUpdate", r?.ApkUpdateVersion != null && r.ApkUpdateSha != null ? (r.ApkUpdateVersion == "" ? r.ApkUpdateSha.Substring(0, 12) : r.ApkUpdateVersion) : "");
        }
    }

    /// <summary>Android の呼び出し (メインスレッドから)。</summary>
    internal static class FlowAndroid
    {
        /// <summary>ArsistFlow アプリを開き、このアプリの更新画面を出す。入っていなければ false。</summary>
        public static bool OpenInstaller(ArsistExtensionContext context)
        {
            return StartUri(context, $"arsistflow://update?package={Uri.EscapeDataString(Application.identifier)}");
        }

        /// <summary>
        /// 起動し直す (新しい中身を使う)。ArsistFlow が入っていれば、それに起動し直してもらう
        /// (自分を終えた後に自分を開くのは、Android 10 以降の「裏からアクティビティを開けない」決まりに当たるため)。
        /// 入っていなければ、自分の起動画面を開いてからプロセスを終える。
        /// </summary>
        public static void Restart(ArsistExtensionContext context)
        {
            if (Application.platform != RuntimePlatform.Android)
            {
                context.Log("flow.restart(): only on Android");
                return;
            }
            try
            {
                if (!StartUri(context, $"arsistflow://launch?package={Uri.EscapeDataString(Application.identifier)}&delay=600"))
                {
                    using (var player = new AndroidJavaClass("com.unity3d.player.UnityPlayer"))
                    using (var activity = player.GetStatic<AndroidJavaObject>("currentActivity"))
                    using (var pm = activity.Call<AndroidJavaObject>("getPackageManager"))
                    using (var intent = pm.Call<AndroidJavaObject>("getLaunchIntentForPackage", Application.identifier))
                    {
                        intent.Call<AndroidJavaObject>("addFlags", 0x10000000 | 0x00008000); // NEW_TASK | CLEAR_TASK
                        activity.Call("startActivity", intent);
                    }
                }
            }
            catch (Exception e)
            {
                context.Log($"restart: {e.Message}");
            }
            using (var process = new AndroidJavaClass("android.os.Process"))
            {
                process.CallStatic("killProcess", process.CallStatic<int>("myPid"));
            }
        }

        private static bool StartUri(ArsistExtensionContext context, string uri)
        {
            if (Application.platform != RuntimePlatform.Android) return false;
            try
            {
                using (var player = new AndroidJavaClass("com.unity3d.player.UnityPlayer"))
                using (var activity = player.GetStatic<AndroidJavaObject>("currentActivity"))
                using (var uriClass = new AndroidJavaClass("android.net.Uri"))
                using (var parsed = uriClass.CallStatic<AndroidJavaObject>("parse", uri))
                using (var intent = new AndroidJavaObject("android.content.Intent", "android.intent.action.VIEW", parsed))
                {
                    intent.Call<AndroidJavaObject>("setPackage", FlowExtension.InstallerPackage);
                    intent.Call<AndroidJavaObject>("addFlags", 0x10000000); // NEW_TASK
                    using (var pm = activity.Call<AndroidJavaObject>("getPackageManager"))
                    using (var info = intent.Call<AndroidJavaObject>("resolveActivity", pm))
                    {
                        if (info == null)
                        {
                            context.Log("the ArsistFlow app is not installed on this device");
                            return false;
                        }
                    }
                    activity.Call("startActivity", intent);
                    return true;
                }
            }
            catch (Exception e)
            {
                context.Log($"cannot open ArsistFlow: {e.Message}");
                return false;
            }
        }
    }
}
