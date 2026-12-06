// ==============================================
// ArsistFlow - スクリプトの flow.*
// Runtime/FlowScriptApi.cs
// ==============================================

using System;
using System.Collections.Generic;
using UnityEngine;

namespace Arsist.Extensions.Flow
{
    public sealed class FlowApi
    {
        private readonly Func<FlowState> _state;

        internal FlowApi(Func<FlowState> state)
        {
            _state = state;
        }

        /// <summary>今の状態: { server, channel, apk, content, contentFrom, online, error, pendingContent, apkUpdate, lastCheck }。</summary>
        public Dictionary<string, object> status()
        {
            var s = _state();
            if (s == null) return new Dictionary<string, object> { { "enabled", false } };
            var r = s.Last;
            return new Dictionary<string, object>
            {
                { "enabled", true },
                { "server", s.Server },
                { "channel", s.Channel },
                { "apk", s.Client.ApkSha ?? "" },
                { "content", s.ActiveContentId ?? "" },
                { "contentFrom", s.ActiveFrom == "apk-checked" ? "apk" : s.ActiveFrom },
                { "online", r != null && r.Ok },
                { "checking", s.Checking },
                { "error", r?.Error ?? "" },
                { "pendingContent", r != null && r.Ok && r.ContentId != null && r.ContentId != s.ActiveContentId ? r.ContentId : "" },
                { "apkUpdate", r?.ApkUpdateSha != null ? (string.IsNullOrEmpty(r.ApkUpdateVersion) ? r.ApkUpdateSha.Substring(0, 12) : r.ApkUpdateVersion) : "" },
                { "lastCheck", s.LastCheckUtc == default ? "" : s.LastCheckUtc.ToString("o") },
            };
        }

        /// <summary>今すぐサーバーに問い合わせる (結果は flow:contentReady / flow:apkAvailable と store の flow.*)。</summary>
        public void check()
        {
            UnityEngine.Object.FindFirstObjectByType<FlowUpdater>()?.CheckNow();
        }

        /// <summary>アプリを起動し直す (手元に取った新しい中身を使う)。</summary>
        public void restart()
        {
            var s = _state();
            if (s != null) FlowAndroid.Restart(s.Context);
        }

        /// <summary>ArsistFlow アプリでこのアプリの更新画面を開く。ArsistFlow が無ければ false。</summary>
        public bool openInstaller()
        {
            var s = _state();
            return s != null && FlowAndroid.OpenInstaller(s.Context);
        }
    }
}
