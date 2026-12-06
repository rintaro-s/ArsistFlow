#!/usr/bin/env bash
# ArsistFlow (Android) を Gradle 無しで作る。Unity に付いてくる Android SDK / JDK を使う。
#
#   ./build.sh                 → build/ArsistFlow.apk
#   ./build.sh --upload        → 作って ArsistFlow サーバーに置く (FLOW_SERVER / FLOW_TOKEN。端末の案内ページの「ArsistFlow をダウンロード」)
#
# 環境変数:
#   ANDROID_SDK   既定: Unity 6000.0.81f1 の AndroidPlayer/SDK
#   JAVA_HOME     既定: Unity の AndroidPlayer/OpenJDK
#   署名: 既定はこの PC の Android のデバッグ鍵 ~/.android/debug.keystore (Unity が Arsist のアプリに使うのと同じ。
#         無ければ Android Studio と同じ決まりで作る)。設定は要らない。別の鍵にするなら
#   FLOW_KEYSTORE / FLOW_KEYSTORE_PASS / FLOW_KEY_ALIAS
#   FLOW_VERSION_NAME / FLOW_VERSION_CODE  AndroidManifest.xml の版を上書き (リリースの Action がタグから渡す)
set -euo pipefail
cd "$(dirname "$0")"

UNITY_ANDROID="${UNITY_ANDROID:-$HOME/Unity/Hub/Editor/6000.0.81f1/Editor/Data/PlaybackEngines/AndroidPlayer}"
SDK="${ANDROID_SDK:-$UNITY_ANDROID/SDK}"
JAVA_HOME="${JAVA_HOME:-$UNITY_ANDROID/OpenJDK}"
BT="$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)"
PLATFORM="$SDK/platforms/android-35/android.jar"
[ -f "$PLATFORM" ] || PLATFORM="$(ls "$SDK"/platforms/android-*/android.jar | sort -V | tail -1)"
KEYSTORE="${FLOW_KEYSTORE:-$HOME/.android/debug.keystore}"
PASS="${FLOW_KEYSTORE_PASS:-android}"
ALIAS="${FLOW_KEY_ALIAS:-androiddebugkey}"
export PATH="$JAVA_HOME/bin:$PATH"

for t in aapt2 d8 zipalign apksigner; do [ -x "$BT/$t" ] || { echo "missing $BT/$t" >&2; exit 1; }; done

rm -rf build && mkdir -p build/res build/classes build/dex
"$BT/aapt2" compile --dir res -o build/res/res.zip
VERSION_ARGS=()
[ -n "${FLOW_VERSION_NAME:-}" ] && VERSION_ARGS+=(--version-name "$FLOW_VERSION_NAME" --replace-version)
[ -n "${FLOW_VERSION_CODE:-}" ] && VERSION_ARGS+=(--version-code "$FLOW_VERSION_CODE" --replace-version)
"$BT/aapt2" link -I "$PLATFORM" --manifest AndroidManifest.xml -o build/unsigned.apk --java build/gen build/res/res.zip --auto-add-overlay "${VERSION_ARGS[@]}"
javac -source 11 -target 11 -encoding UTF-8 -Xlint:-options -classpath "$PLATFORM" -d build/classes \
  $(find src build/gen -name '*.java')
"$BT/d8" --release --min-api 26 --lib "$PLATFORM" --output build/dex $(find build/classes -name '*.class')
cp build/unsigned.apk build/with-dex.apk
(cd build/dex && zip -q -j ../with-dex.apk classes.dex)
"$BT/zipalign" -f -p 4 build/with-dex.apk build/aligned.apk

if [ ! -f "$KEYSTORE" ]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  keytool -genkeypair -keystore "$KEYSTORE" -storepass "$PASS" -keypass "$PASS" -alias "$ALIAS" \
    -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Android Debug,O=Android,C=US" >/dev/null 2>&1
  echo "created $KEYSTORE (Android debug key)"
fi
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass "pass:$PASS" --ks-key-alias "$ALIAS" --out build/ArsistFlow.apk build/aligned.apk
"$BT/apksigner" verify build/ArsistFlow.apk
echo "built $(pwd)/build/ArsistFlow.apk ($(du -h build/ArsistFlow.apk | cut -f1))"

if [ "${1:-}" = "--upload" ]; then
  VERSION="${FLOW_VERSION_NAME:-$(sed -n 's/.*android:versionName="\([^"]*\)".*/\1/p' AndroidManifest.xml | head -1)}"
  node ../cli/flow.mjs upload-apk com.arsist.flow build/ArsistFlow.apk --name ArsistFlow --version "$VERSION"
fi
