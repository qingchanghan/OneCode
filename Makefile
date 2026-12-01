# A stable signing identity keeps keychain approvals valid across rebuilds.
# Uses the first Apple Development certificate when present, else ad-hoc.
SIGN_IDENTITY ?= $(shell security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Apple Development:[^"]*\)".*/\1/p' | head -n 1)
ifeq ($(strip $(SIGN_IDENTITY)),)
SIGN_IDENTITY := -
endif

.PHONY: app
app: .build/OneCode.icns
	swift build -c release --jobs 2
	mkdir -p .build/OneCode.app/Contents/MacOS .build/OneCode.app/Contents/Resources/Engine
	cp .build/release/OneCode .build/OneCode.app/Contents/MacOS/
	cp Sources/HarnessDesk/Resources/*.py Sources/HarnessDesk/Resources/*.mjs .build/OneCode.app/Contents/Resources/Engine/
	mkdir -p .build/OneCode.app/Contents/Resources/MobileHost
	cp mobile/host.py .build/OneCode.app/Contents/Resources/MobileHost/
	rsync -a --delete Sources/HarnessDesk/Resources/AgentIcons/ .build/OneCode.app/Contents/Resources/AgentIcons/
	cp .build/OneCode.icns .build/OneCode.app/Contents/Resources/
	cp Info.plist .build/OneCode.app/Contents/
	codesign --force --sign "$(SIGN_IDENTITY)" --timestamp=none .build/OneCode.app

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

# Offscreen PNGs of the shared conversation views (markdown, steps, model picker).
.PHONY: snapshots
snapshots:
	mkdir -p .build/snapshot-bin
	swiftc -O -parse-as-library Sources/HarnessDesk/ConversationModels.swift Sources/HarnessDesk/ConversationBrowser.swift \
		Sources/HarnessDesk/MessageRow.swift Sources/HarnessDesk/TranscriptView.swift Sources/HarnessDesk/LibraryViews.swift \
		Sources/HarnessDesk/ConversationStatusBar.swift Sources/HarnessDesk/TurnOptions.swift Sources/HarnessDesk/MacChrome.swift \
		tools/snapshot.swift -o .build/snapshot-bin/snapshot
	rsync -a Sources/HarnessDesk/Resources/ .build/snapshot-bin/Resources/
	cd .build/snapshot-bin && ./snapshot ../snapshots
