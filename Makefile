.PHONY: app
app: .build/HarnessDesk.icns
	swift build -c release --jobs 2
	mkdir -p .build/HarnessDesk.app/Contents/MacOS .build/HarnessDesk.app/Contents/Resources/Engine
	cp .build/release/HarnessDesk .build/HarnessDesk.app/Contents/MacOS/
	cp Sources/HarnessDesk/Resources/*.py Sources/HarnessDesk/Resources/*.mjs .build/HarnessDesk.app/Contents/Resources/Engine/
	rsync -a --delete Sources/HarnessDesk/Resources/AgentIcons/ .build/HarnessDesk.app/Contents/Resources/AgentIcons/
	cp .build/HarnessDesk.icns .build/HarnessDesk.app/Contents/Resources/
	cp Info.plist .build/HarnessDesk.app/Contents/
	codesign --force --sign - --timestamp=none .build/HarnessDesk.app

.build/HarnessDesk.icns: ios/HarnessDeskPhone/Assets.xcassets/AppIcon.appiconset/AppIcon.png
	mkdir -p .build/HarnessDesk.iconset
	for size in 16 32 128 256 512; do \
		sips -z $$size $$size "$<" --out ".build/HarnessDesk.iconset/icon_$${size}x$${size}.png" >/dev/null && \
		sips -z $$((size * 2)) $$((size * 2)) "$<" --out ".build/HarnessDesk.iconset/icon_$${size}x$${size}@2x.png" >/dev/null || exit 1; \
	done
	iconutil -c icns .build/HarnessDesk.iconset -o "$@"
