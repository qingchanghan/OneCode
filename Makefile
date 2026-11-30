.PHONY: app
app:
	swift build -c release --jobs 2
	mkdir -p .build/HarnessDesk.app/Contents/MacOS .build/HarnessDesk.app/Contents/Resources/Engine
	cp .build/release/HarnessDesk .build/HarnessDesk.app/Contents/MacOS/
	cp Sources/HarnessDesk/Resources/*.py Sources/HarnessDesk/Resources/*.mjs .build/HarnessDesk.app/Contents/Resources/Engine/
	cp Info.plist .build/HarnessDesk.app/Contents/
	codesign --force --sign - --timestamp=none .build/HarnessDesk.app
