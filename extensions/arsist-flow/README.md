# ArsistFlow (配信・更新) — `arsist-flow`

ArsistFlow サーバー (既定 `https://mirai.xn--nbks.com/arssit` = mirai.りん.com/arssit) から更新を受け取る拡張機能。
エンジンの置き換えられる部品 **`content-source`** (起動時に読む中身の出どころ) を置き換える。

| 変えたもの | 端末に届く方法 |
|---|---|
| スクリプト (`scripts.json`) | **APK はそのまま**。起動時にサーバーから取って使う |
| Layster.Spatial の物・ルール・Mind・パネル・data (`spatial.json`) | **APK はそのまま** (同上) |
| シーンの物・UI・モデル・アセット・拡張機能・エンジン・端末 | 新しい APK。端末の **ArsistFlow アプリ**が adb 無しで入れる (Android 12+ で前に ArsistFlow が入れたものなら確認無し) |

どちらになるかは CI (`flow push`) が「焼いた中身」(bake) の指紋で自動で決める。中身の束は bake ごとに置かれ、
サーバーは **同じ bake の APK にだけ** 配る (シーンが古い APK に新しいスクリプトを渡さない)。サーバーが知らない APK
(手元でビルドして adb で入れたものなど) は更新を受けず、APK の中身で動く。

## どこで動くか

`requires` 無し。通信は Android の APK のときだけ (エディタ・シミュレーターでは何もしない = APK の中身)。
権限 `android.permission.INTERNET` を足す。

## 起動の流れ

1. エンジンが初めてスクリプト / `spatial.json` を読む直前に `ReplaceEngineParts` が呼ばれ、裏で問い合わせを始める
   (`GET /api/apps/<package>/check?apk=<この APK の sha256>`)。APK の sha256 は初回だけ計算し、APK が変わるまで覚える
2. 最初の読み込みで `startupWaitMs` (既定 2.5 秒) まで待つ。間に合えば今回から新しい中身、間に合わなければ
   前に取った写し (`persistentDataPath/arsist-flow/content-<apk>.json`、無ければ APK の中身) を使い、新しいものは次の起動で
3. 起動後は `checkEverySeconds` ごとに確かめる。新しい中身を取ったら `flow:contentReady`、新しい APK が出ていれば `flow:apkAvailable`

中身の束はサーバーと同じ式の SHA-256 で確かめてから置く。壊れたもの・別の APK 用のものは使わない。

## 設定

| 欄 | 既定 | 意味 |
|---|---|---|
| `server` | `https://mirai.xn--nbks.com/arssit` | サーバーの URL。LAN なら `http://192.168.x.x:8787/arssit` も可 |
| `readToken` | `""` | サーバーの `READ_TOKEN` (あれば)。APK に焼かれる |
| `channel` | `main` | 受け取る系統 (`main` / `dev` …)。`flow push --channel` と合わせる |
| `hotUpdate` | `true` | スクリプト等を入れ直さずに更新する。オフなら APK の中身だけ (APK の更新の知らせは来る) |
| `startupWaitMs` | `2500` | 起動時にサーバーを待つ長さ |
| `checkEverySeconds` | `300` | 起動後に確かめる間隔 (0 = 起動時だけ) |
| `apkUpdate` | `notify` | 新しい APK が出たら: `notify` 出来事だけ / `open` ArsistFlow を開いて入れる / `ignore` |
| `reportDevice` | `true` | 端末の ID (ハッシュ)・機種・使っている APK と中身をサーバーに知らせる (`flow status` に出る) |

## スクリプト

```js
flow.status();       // { enabled, server, channel, apk, content, contentFrom ("apk"/"server"/"cache"), online, checking,
                     //   error, pendingContent, apkUpdate, lastCheck }
flow.check();        // 今すぐ確かめる (結果は下の出来事と store)
flow.restart();      // 起動し直す (取った新しい中身を使う)。ArsistFlow アプリが入っていればそれが開き直す
flow.openInstaller();// ArsistFlow アプリでこのアプリの更新を始める。入っていなければ false

ui.on('flow:contentReady', function () { store.set('updateBanner', true); });  // 新しい中身を取った (次の起動から)
ui.on('flow:apkAvailable', function () { flow.openInstaller(); });              // 新しい APK がある
```

store (UI の bind に使える): `flow.content` 今の中身の ID、`flow.contentFrom`、`flow.online`、`flow.error`、
`flow.pendingContent` 取ったがまだ使っていない中身の ID、`flow.apkUpdate` 新しい APK の版。

## 仕組み

| ファイル | 中身 |
|---|---|
| `Runtime/FlowExtension.cs` | 入口・`content-source` の実装・起動後の定期確認・Android の呼び出し (ArsistFlow を開く、起動し直す) |
| `Runtime/FlowClient.cs` | サーバーとのやりとりと手元の写し (UnityEngine 無し、裏のスレッドで動く) |
| `Runtime/FlowScriptApi.cs` | `flow.*` |

## 状態

- C# は Unity 6 の DLL に対してコンパイルを確認。`FlowClient` はローカルのサーバーに対して .NET で動かして確認
  (問い合わせ・取得・チェックサム・2 回目は取り直さない)
- 実機 (Quest / XREAL / スマホ) では未確認
