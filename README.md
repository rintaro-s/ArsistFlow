# ArsistFlow

Arsist アプリの **CI/CD 配信**。adb を使わずに Android 端末 (スマホ・Quest・XREAL をつなぐスマホなど) へアプリを送り、
スクリプトやルールだけの変更なら **APK を入れ直さずに** 端末に届ける。

```
 CI / 自分の PC                      Raspberry Pi                          端末
 ─────────────                       ───────────────                       ──────────────────────────
 flow push <project>  ── APK ──▶     server/server.mjs      ◀── 一覧 ──     ArsistFlow アプリ (android/)
   ├ 焼いた中身が同じ: 中身だけ ──▶   https://mirai.りん.com/arssit  ── APK ─▶   提供元不明のアプリとして入れる・更新する
   └ 変わった: Unity でビルド ─▶                              ◀─ check ─    Arsist アプリ + 拡張機能 arsist-flow
                                                              ── 中身 ─▶     起動時にスクリプト / spatial.json を差し替え
```

| フォルダ | 中身 |
|---|---|
| `server/` | 配信サーバー (Node.js 18+、依存なし)。ラズパイで動かす。`deploy/` に systemd と nginx の例 |
| `android/` | 端末に入れる ArsistFlow アプリ (`com.arsist.flow`)。`build.sh` で Gradle 無しに作る |
| `extensions/arsist-flow/` | Arsist の拡張機能。アプリに入れておくと起動時にサーバーから更新を取る ([README](extensions/arsist-flow/README.md)) |
| `cli/flow.mjs` | CI から送るコマンド (`flow push`) |
| `ci/` | GitHub Actions の例 |

URL について: **mirai.りん.com** は国際化ドメインで、ASCII では **`mirai.xn--nbks.com`**。アプリ・CLI の既定は
`https://mirai.xn--nbks.com/arssit`。パスは依頼どおり `/arssit` にしてあるが、`/arsist` の打ち間違いなら
サーバーの `BASE_PATH`・拡張機能の `server`・ArsistFlow アプリの設定・`FLOW_SERVER` を変えるだけでよい。

## 何が「入れ直し不要」か

Arsist のビルドは、シーンの物・UI をシーンに焼く。起動時に読み直すのはスクリプトと (Spatial なら) `spatial.json` だけ。

| 変更 | `flow push` がすること | 端末 |
|---|---|---|
| スクリプト、Spatial のルール・Mind・パネル・`data/*.json` | 中身の束だけ送る (数秒、Unity 不要) | 次の起動で使う (起動時 2.5 秒まで待つ。`flow.restart()` で即) |
| シーン・UI・アセット・モデル・拡張機能・エンジン・端末の種類 | Unity でビルドして APK と中身を送る | ArsistFlow が更新を入れる |

どちらかは「焼いた中身」(**bake**) の指紋で決まる: `arsist lower` の出力 (manifest からその時刻とスクリプトを除いたもの、
`scenes.json`、`ui_layouts.json`)、使う機能、プロジェクトの `Assets/`、エンジン (`Assets/Arsist`)・`Adapters/`・拡張機能のコード。
サーバーは中身の束を bake ごとに持ち、同じ bake の APK にしか配らない。

## 1. サーバー (ラズパイ)

```bash
# Node.js 18 以上。このフォルダの server/ だけをコピーすればよい
scp -r server pi@raspberrypi:~/ArsistFlow/
ssh pi@raspberrypi
cd ~/ArsistFlow/server
PUSH_TOKEN=$(openssl rand -hex 32) node server.mjs      # 試すだけ: http://<pi>:8787/arssit/
```

常駐: `deploy/arsist-flow.service` (systemd)、HTTPS: `deploy/nginx-arsist-flow.conf` (`/arssit/` を 127.0.0.1:8787 へ)。
合言葉は `/etc/arsist-flow.env` に `PUSH_TOKEN=…` (送る側。必須) と、必要なら `READ_TOKEN=…` (取る側)。

| 環境変数 | 既定 | |
|---|---|---|
| `PORT` / `HOST` | `8787` / `0.0.0.0` | |
| `BASE_PATH` | `/arssit` | 付いていても外れていても受ける (プロキシがどちらで渡してもよい) |
| `DATA_DIR` | `server/data` | APK と中身の置き場 |
| `PUSH_TOKEN` | (無し) | CI が送るときの合言葉。無いとアップロードできない |
| `READ_TOKEN` | (無し) | 端末が取るときの合言葉。無ければ誰でも取れる |
| `KEEP_APKS` | `10` | アプリごとに残す APK の数 (各チャンネルの最新は消さない) |
| `MAX_UPLOAD_MB` | `2048` | |

### サーバーの API

| | |
|---|---|
| `GET /` | 案内のページ (端末のブラウザで開く: ArsistFlow のダウンロード・アプリ一覧) |
| `GET /installer.apk` | ArsistFlow アプリの最新 APK |
| `GET /api/health` | |
| `GET /api/apps?channel=` | アプリ一覧 (各チャンネルの最新 APK と中身) |
| `GET /api/apps/<pkg>` | APK・中身・端末の一覧 |
| `GET /api/apps/<pkg>/apk[/<sha256>]` | APK (Range 対応) |
| `GET /api/apps/<pkg>/check?apk=<sha256>&channel=` | 端末から: この APK に合う最新の中身と、新しい APK があるか |
| `GET /api/apps/<pkg>/content/<id>` | 中身の束 `{ format: "arsist-flow.content/1", bake, files: { "scripts.json": "…" }, sha256 }` |
| `POST /api/apps/<pkg>/apk?channel=&version=&bake=&name=&note=` | APK を置く (本文 = APK、PUSH_TOKEN) |
| `POST /api/apps/<pkg>/content` | 中身を置く `{ bake, channel, files, note }` (PUSH_TOKEN。その bake の APK が先に要る) |
| `GET /api/apps/<pkg>/bakes/<bake>?channel=` | CI から: その bake の APK はあるか (PUSH_TOKEN) |
| `POST /api/apps/<pkg>/promote` | `{ sha256, channel }` 既にある APK を別のチャンネルにも出す |

合言葉は `Authorization: Bearer <token>` (か `?token=`)。

## 2. 端末に ArsistFlow を入れる (最初の 1 回)

```bash
cd android && ./build.sh --upload     # 作ってサーバーに置く (FLOW_SERVER / FLOW_TOKEN)
```

端末のブラウザで `https://mirai.xn--nbks.com/arssit/` を開き、「ArsistFlow.apk をダウンロード」から入れる
(Quest: 開発者モードで、ブラウザから入れる / 最初の 1 回だけ adb でもよい)。ArsistFlow を開いて上の帯をタップし、
**「提供元不明のアプリのインストール」を許可**する。以後は一覧の「入れる」「更新」で、adb 無しに入る。

- Android 12 以上では、**ArsistFlow が前に入れたアプリ**の更新は確認無しで入る (裏の自動更新も)。最初の 1 回と、
  別の方法で入れたアプリの更新は確認の画面が出る
- 裏で 30 分ごとに更新を確かめる (設定でオフ)。アプリの拡張機能から `arsistflow://update?package=…` で開かれると、そのアプリの更新を始める
- 署名は設定不要。この PC の Android のデバッグ鍵 (`~/.android/debug.keystore`、Unity が Arsist のアプリに使うのと同じ) で署名する

### ArsistFlow の APK はリリースからも取れる

GitHub のリリースに `ArsistFlow.apk` が付く (`.github/workflows/release.yml`)。端末のブラウザで
`https://github.com/rintaro-s/ArsistFlow/releases/latest/download/ArsistFlow.apk` を開けば最新が入る (サーバー不要)。

- 出し方: タグを push する (`git tag v1.0.1 && git push origin v1.0.1`)、または Actions → release → Run workflow でタグを入力。
  タグ `v1.2.3` → versionName `1.2.3`、versionCode `10203`
- 署名: リリースは毎回同じ鍵で署名する (でないと端末の ArsistFlow を上書き更新できない)。鍵は Secrets に置く:
  `FLOW_KEYSTORE_B64` (鍵ファイルを `base64 -w0` したもの) と `FLOW_KEYSTORE_PASS`。別名 (alias) は `arsist-flow`。
  無ければ Action は止まる
- 手元で同じ鍵で作るなら `FLOW_KEYSTORE=… FLOW_KEYSTORE_PASS=… FLOW_KEY_ALIAS=arsist-flow ./build.sh`
  (鍵を指定しない `./build.sh` は PC のデバッグ鍵で署名するので、リリースから入れた ArsistFlow には上書きできない)

## 3. アプリに拡張機能を入れる

Arsist の CLI / エディタに `extensions/` を登録する (エディタなら 拡張機能 → 読み込み、または):

```bash
cd /mnt/github/Arsist-EN && npm run ext:link -- /mnt/github/ArsistFlow/extensions
```

プロジェクトの 拡張機能 タブで「ArsistFlow (配信・更新)」を有効にし、必要なら設定 (`server`・`channel`・`readToken`) を変える。
有効にした APK を一度 ArsistFlow で入れれば、以後スクリプトの変更は入れ直し不要になる。

**署名は何もしなくてよい。** Arsist も ArsistFlow も、ビルドした PC の `~/.android/debug.keystore` で署名する。
Android は同じ鍵で署名された APK でないと上書き更新しないので、気にするのは **ビルドする PC を変えたとき** だけ
(別の PC で作った APK は「署名が違う」で入らない → アプリを一度削除して入れ直すか、前の PC の
`~/.android/debug.keystore` をコピーする)。複数の PC・CI で作り続けるなら、同じ鍵を次の環境変数で渡す:

```bash
export ARSIST_ANDROID_KEYSTORE=/path/app.jks ARSIST_ANDROID_KEY_ALIAS=app ARSIST_ANDROID_KEYSTORE_PASS=… # ARSIST_ANDROID_KEY_PASS (無ければ同じ)
```

## 4. CI から送る

```bash
export FLOW_SERVER=https://mirai.xn--nbks.com/arssit FLOW_TOKEN=<PUSH_TOKEN> ARSIST_DIR=/mnt/github/Arsist-EN
node cli/flow.mjs push <project> [--channel main] [--note "…"] [--ext-folder /mnt/github/ArsistFlow/extensions]
node cli/flow.mjs bake <project>          # 指紋だけ (サーバーに触らない)
node cli/flow.mjs apps                    # 一覧
node cli/flow.mjs status <package>        # APK・中身・端末 (どの端末がどの版か)
node cli/flow.mjs upload-apk <package> <file.apk> [--version V]
node cli/flow.mjs promote <package> <sha256> --channel main    # dev で試した APK を main にも
```

`push` は Arsist の CLI (`arsist lower` / `arsist build`) を呼ぶので、Arsist で `npm run build:main` を済ませておく。
Unity でのビルドが要るときは Arsist の CLI と同じ設定 (`ARSIST_UNITY_PATH` など) を使う。`--content-only` は
APK が要る変更なら失敗する (Unity の無い CI 用)、`--force-apk` はいつもビルドする。

GitHub Actions の例: `ci/github-actions.yml` (Unity の入ったセルフホストのランナー)。

## 状態

- サーバー・CLI: ローカルで通しで確認 (APK を置く → 中身だけの push → 同じ中身は "unchanged" → 古い APK には新しい APK を知らせ中身は渡さない → 知らない APK には何も渡さない → Range・合言葉)
- 拡張機能: C# は Unity 6 の DLL に対してコンパイル確認、`FlowClient` は .NET でサーバーに対して確認
- ArsistFlow アプリ: ビルド・署名・`apksigner verify` まで。**実機には入れていない** (Quest でのインストールの許可の出方、裏の自動更新は未確認)
- Unity での APK ビルドを含む `flow push` は未実行 (中身だけの経路のみ確認)
