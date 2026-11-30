.PHONY: app
app: .build/OneCode.icns
	swift build -c release --jobs 2
	mkdir -p .build/OneCode.app/Contents/MacOS .build/OneCode.app/Contents/Resources/Engine
	cp .build/release/OneCode .build/OneCode.app/Contents/MacOS/
	cp Sources/HarnessDesk/Resources/*.py Sources/HarnessDesk/Resources/*.mjs .build/OneCode.app/Contents/Resources/Engine/
	rsync -a --delete Sources/HarnessDesk/Resources/AgentIcons/ .build/OneCode.app/Contents/Resources/AgentIcons/
	cp .build/OneCode.icns .build/OneCode.app/Contents/Resources/
	cp Info.plist .build/OneCode.app/Contents/
	codesign --force --sign - --timestamp=none .build/OneCode.app

.build/OneCode-mac.png: ios/HarnessDeskPhone/Assets.xcassets/AppIcon.appiconset/AppIcon.png tools/mac-icon.swift
	mkdir -p .build
	xcrun swift tools/mac-icon.swift "$<" "$@"

.build/OneCode.icns: .build/OneCode-mac.png
	mkdir -p .build/OneCode.iconset
	for size in 16 32 128 256 512; do \
		sips -z $$size $$size "$<" --out ".build/OneCode.iconset/icon_$${size}x$${size}.png" >/dev/null && \
		sips -z $$((size * 2)) $$((size * 2)) "$<" --out ".build/OneCode.iconset/icon_$${size}x$${size}@2x.png" >/dev/null || exit 1; \
	done
	iconutil -c icns .build/OneCode.iconset -o "$@"
