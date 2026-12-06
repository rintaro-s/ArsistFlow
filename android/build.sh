#!/usr/bin/env bash
# ArsistFlow (Android) を Gradle 無しで作る。Unity に付いてくる Android SDK / JDK を使う。
#
#   ./build.sh                 → build/ArsistFlow.apk
#   ./build.sh --upload        → 作って ArsistFlow サーバーに置く (FLOW_SERVER / FLOW_TOKEN。端末の案内ページの「ArsistFlow をダウンロード」)
#
# 環境変数:
#   ANDROID_SDK   既定: Unity 6000.0.81f1 の AndroidPlayer/SDK
#   JAVA_HOME     既定: Unity の AndroidPlayer/OpenJDK
#   FLOW_KEYSTORE 署名の鍵 (既定 ./keystore/arsist-flow.jks。無ければ作る)。ArsistFlow 自身の更新には同じ鍵が要るので、なくさないこと
#   FLOW_KEYSTORE_PASS  既定 "arsistflow" (自分の鍵を使うなら変える)
set -euo pipefail
cd "$(dirname "$0")"

UNITY_ANDROID="${UNITY_ANDROID:-$HOME/Unity/Hub/Editor/6000.0.81f1/Editor/Data/PlaybackEngines/AndroidPlayer}"
SDK="${ANDROID_SDK:-$UNITY_ANDROID/SDK}"
JAVA_HOME="${JAVA_HOME:-$UNITY_ANDROID/OpenJDK}"
BT="$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)"
PLATFORM="$SDK/platforms/android-35/android.jar"
[ -f "$PLATFORM" ] || PLATFORM="$(ls "$SDK"/platforms/android-*/android.jar | sort -V | tail -1)"
KEYSTORE="${FLOW_KEYSTORE:-keystore/arsist-flow.jks}"
PASS="${FLOW_KEYSTORE_PASS:-arsistflow}"
export PATH="$JAVA_HOME/bin:$PATH"

for t in aapt2 d8 zipalign apksigner; do [ -x "$BT/$t" ] || { echo "missing $BT/$t" >&2; exit 1; }; done

rm -rf build && mkdir -p build/res build/classes build/dex
"$BT/aapt2" compile --dir res -o build/res/res.zip
"$BT/aapt2" link -I "$PLATFORM" --manifest AndroidManifest.xml -o build/unsigned.apk --java build/gen build/res/res.zip --auto-add-overlay
javac -source 11 -target 11 -encoding UTF-8 -Xlint:-options -classpath "$PLATFORM" -d build/classes \
  $(find src build/gen -name '*.java')
"$BT/d8" --release --min-api 26 --lib "$PLATFORM" --output build/dex $(find build/classes -name '*.class')
cp build/unsigned.apk build/with-dex.apk
(cd build/dex && zip -q -j ../with-dex.apk classes.dex)
"$BT/zipalign" -f -p 4 build/with-dex.apk build/aligned.apk

if [ ! -f "$KEYSTORE" ]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  keytool -genkeypair -keystore "$KEYSTORE" -storepass "$PASS" -keypass "$PASS" -alias arsist-flow \
    -keyalg RSA -keysize 3072 -validity 36500 -dname "CN=ArsistFlow" >/dev/null 2>&1
  echo "created signing key $KEYSTORE — keep it (ArsistFlow updates need the same key)"
fi
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass "pass:$PASS" --ks-key-alias arsist-flow --out build/ArsistFlow.apk build/aligned.apk
"$BT/apksigner" verify build/ArsistFlow.apk
echo "built $(pwd)/build/ArsistFlow.apk ($(du -h build/ArsistFlow.apk | cut -f1))"

if [ "${1:-}" = "--upload" ]; then
  VERSION="$(sed -n 's/.*android:versionName="\([^"]*\)".*/\1/p' AndroidManifest.xml | head -1)"
  node ../cli/flow.mjs upload-apk com.arsist.flow build/ArsistFlow.apk --name ArsistFlow --version "$VERSION"
fi
