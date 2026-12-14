#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ -z "${JAVA_HOME:-}" ]; then
    for cand in /opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home \
                /opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home \
                /opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home; do
        if [ -x "$cand/bin/javac" ]; then
            export JAVA_HOME="$cand"
            export PATH="$JAVA_HOME/bin:$PATH"
            break
        fi
    done
fi
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-"$HOME/Library/Android/sdk"}}
bt="$sdk/build-tools/${ANDROID_BUILD_TOOLS:-34.0.0}"
platform="$sdk/platforms/android-34/android.jar"
out=".build/android"
rm -rf "$out"
mkdir -p "$out/classes" "$out/dex" "$out/res/mipmap-xxxhdpi" "$out/assets"
if [ ! -f mobile/pwa/index.html ]; then
    (cd desktop && npm run build:pwa)
fi
cp mobile/pwa/index.html mobile/pwa/mobile.js mobile/pwa/mobile.css mobile/pwa/manifest.webmanifest mobile/pwa/onecode-192.png mobile/pwa/onecode-512.png "$out/assets/"
cp Sources/HarnessDesk/Resources/AgentIcons/LICENSE.txt "$out/assets/agent-icons-license.txt"
cp mobile/web/onecode-192.png "$out/res/mipmap-xxxhdpi/onecode.png"
cp -R android/res/. "$out/res/"
"$bt/aapt2" compile --dir "$out/res" -o "$out/resources.zip"
"$bt/aapt2" link -I "$platform" --manifest android/AndroidManifest.xml -o "$out/base.apk" -A "$out/assets" "$out/resources.zip"
javac -source 8 -target 8 -encoding UTF-8 -classpath "$platform" -d "$out/classes" android/src/com/qingchanghan/harnessdesk/DeskActivity.java
jar cf "$out/classes.jar" -C "$out/classes" .
"$bt/d8" --min-api 26 --lib "$platform" --output "$out/dex" "$out/classes.jar"
cp "$out/base.apk" "$out/unsigned.apk"
(cd "$out/dex" && zip -q -0 ../unsigned.apk classes.dex)
"$bt/zipalign" -f 4 "$out/unsigned.apk" "$out/aligned.apk"
key=${ANDROID_DEBUG_KEYSTORE:-"$HOME/.android/debug.keystore"}
if [ ! -f "$key" ]; then
    mkdir -p "$(dirname "$key")"
    keytool -genkeypair -keystore "$key" -storepass android -keypass android -alias androiddebugkey -keyalg RSA -dname "CN=Android Debug" -validity 10000
fi
"$bt/apksigner" sign --ks "$key" --ks-key-alias androiddebugkey --ks-pass pass:android --out "$out/OneCode.apk" "$out/aligned.apk"
"$bt/apksigner" verify "$out/OneCode.apk"
