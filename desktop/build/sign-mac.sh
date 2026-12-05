#!/bin/sh
set -e
APP="dist/mac-arm64/OneCode.app"
# Compile native macOS UNUserNotificationCenter N-API module into Resources/Engine/
clang++ -O2 -fobjc-arc -bundle -undefined dynamic_lookup \
  -framework Foundation -framework UserNotifications \
  build/onecode_notify.mm -o "$APP/Contents/Resources/Engine/onecode_notify.node"

# Prefer an available Apple Development / Developer ID cert in local Keychain (required by macOS 15/26 usernoted),
# falling back cleanly to ad-hoc signing on CI/fresh machines without leaking any identity into source files.
IDENTITY=$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/Apple Development|Developer ID Application/{print $2; exit}')
if [ -n "$IDENTITY" ]; then
  echo "Signing $APP with Keychain identity: $IDENTITY"
  codesign --force --deep --sign "$IDENTITY" "$APP"
else
  echo "No Apple signing identity found; ad-hoc signing $APP"
  codesign --force --deep --sign - "$APP"
fi
