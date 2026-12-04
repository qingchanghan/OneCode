import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Lightweight reference holder for the active draft text so typing keystrokes never trigger
/// SwiftUI `Conversation.body` re-evaluations; only programmatic writes bump `version`.
final class DraftController {
    var text: String
    private(set) var version: Int = 0
    init(_ initial: String = "") { self.text = initial }
    func setProgrammatically(_ newText: String) {
        text = newText
        version &+= 1
    }
    var hasNonEmptyText: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

/// Multi-line message editor: Return sends, Shift/Option-Return inserts a line
/// break, Return while an input method is composing (pinyin) is left alone, and
/// Cmd+V pastes screenshots, copied web images, or copied Finder image files.
struct ComposerEditor: NSViewRepresentable {
    var controller: DraftController
    var version: Int
    var placeholder: String
    @Binding var height: CGFloat
    var fontSize: CGFloat = 14
    var focus: Int = 0
    /// Whether the text view has keyboard focus (for the focus ring around the card).
    var focused: Binding<Bool>? = nil
    var onTextChanged: ((String) -> Void)? = nil
    var onSubmit: () -> Void
    var onPasteImage: ((NSImage) -> Void)? = nil
    var onPasteImageData: ((Data, String) -> Void)? = nil
    var onPasteImageFiles: (([URL]) -> Void)? = nil

    final class TextView: NSTextView {
        var placeholder = ""
        var submit: (() -> Void)?
        var pasteImage: ((NSImage) -> Void)?
        var pasteImageData: ((Data, String) -> Void)?
        var pasteImageFiles: (([URL]) -> Void)?
        var focusChanged: ((Bool) -> Void)?

        private static let imageTypes: [NSPasteboard.PasteboardType] = [
            .png,
            NSPasteboard.PasteboardType("public.jpeg"),
            NSPasteboard.PasteboardType("org.webmproject.webp"),
            NSPasteboard.PasteboardType("com.compuserve.gif"),
            .tiff
        ]

        override func resignFirstResponder() -> Bool {
            let done = super.resignFirstResponder()
            if done { focusChanged?(false) }
            return done
        }

        /// Plain-text NSTextView (`isRichText == false`) normally disables Edit → Paste (⌘V) when the
        /// pasteboard contains only an image (e.g. macOS ⌃⇧⌘4 screenshots). Keep Paste enabled for images!
        override func validateUserInterfaceItem(_ item: NSValidatedUserInterfaceItem) -> Bool {
            if item.action == #selector(paste(_:)) || item.action == #selector(pasteAsPlainText(_:)) {
                if pasteboardHasImage(NSPasteboard.general) { return true }
            }
            return super.validateUserInterfaceItem(item)
        }

        override func performKeyEquivalent(with event: NSEvent) -> Bool {
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if flags == .command && event.charactersIgnoringModifiers?.lowercased() == "v" {
                if window?.firstResponder === self && handleImagePaste(NSPasteboard.general) { return true }
            }
            return super.performKeyEquivalent(with: event)
        }

        override func keyDown(with event: NSEvent) {
            let isReturn = event.keyCode == 36 || event.keyCode == 76
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if isReturn && !hasMarkedText() && !flags.contains(.shift) && !flags.contains(.option) && !flags.contains(.command) {
                submit?(); return
            }
            if isReturn && (flags.contains(.shift) || flags.contains(.option)) && !hasMarkedText() {
                insertNewlineIgnoringFieldEditor(nil); return
            }
            super.keyDown(with: event)
        }

        override func paste(_ sender: Any?) {
            if handleImagePaste(NSPasteboard.general) { return }
            super.paste(sender)
        }

        override func pasteAsPlainText(_ sender: Any?) {
            if handleImagePaste(NSPasteboard.general) { return }
            super.pasteAsPlainText(sender)
        }

        private func imageFileURLs(in board: NSPasteboard) -> [URL] {
            let options: [NSPasteboard.ReadingOptionKey: Any] = [.urlReadingFileURLsOnly: true]
            guard let urls = board.readObjects(forClasses: [NSURL.self], options: options) as? [URL], !urls.isEmpty else { return [] }
            let imgs = urls.filter { url in
                if let type = UTType(filenameExtension: url.pathExtension) { return type.conforms(to: .image) }
                return false
            }
            return imgs.count == urls.count ? imgs : []
        }

        /// True when the pasteboard carries real image files or direct screenshot/copied-image pixels
        /// (even if macOS / Chrome / WeChat also placed a filename or URL string on `.string`).
        private func pasteboardHasImage(_ board: NSPasteboard) -> Bool {
            guard pasteImage != nil || pasteImageData != nil || pasteImageFiles != nil else { return false }
            if !imageFileURLs(in: board).isEmpty { return true }
            let hasDirectPixels = Self.imageTypes.contains { board.data(forType: $0) != nil }
            guard hasDirectPixels else { return false }
            guard let text = board.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else {
                return true
            }
            // If `.string` is just an image filename (e.g. "image.png" / "截屏.png") or single URL (Chrome Copy Image),
            // treat the paste as an image; multi-word copied prose stays text.
            let singleLine = !text.contains("\n")
            let looksLikeFilename = singleLine && ["png", "jpg", "jpeg", "webp", "gif", "heic", "tiff", "bmp"].contains((text as NSString).pathExtension.lowercased())
            let looksLikeSingleURL = singleLine && (text.hasPrefix("http://") || text.hasPrefix("https://") || text.hasPrefix("file://")) && !text.contains(" ")
            return looksLikeFilename || looksLikeSingleURL
        }

        private func handleImagePaste(_ board: NSPasteboard) -> Bool {
            guard pasteboardHasImage(board) else { return false }
            // 1. Copied image file(s) from Finder.
            let files = imageFileURLs(in: board)
            if !files.isEmpty, let pasteImageFiles {
                pasteImageFiles(files)
                return true
            }
            // 2. Direct encoded image data (PNG / JPEG / WebP / GIF / TIFF from screenshots, Preview, Chrome, WeChat).
            let rawName = board.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let fallbackName = (!rawName.isEmpty && !rawName.contains("/") && !rawName.contains("\n") && rawName.count <= 80) ? rawName : "粘贴的图片.png"
            for type in Self.imageTypes {
                if let data = board.data(forType: type), !data.isEmpty {
                    if let pasteImageData { pasteImageData(data, fallbackName); return true }
                    if let pasteImage, let img = NSImage(data: data) { pasteImage(img); return true }
                }
            }
            if let pasteImage, let img = NSImage(pasteboard: board) {
                pasteImage(img)
                return true
            }
            return false
        }
        override func draw(_ dirtyRect: NSRect) {
            super.draw(dirtyRect)
            if string.isEmpty && !placeholder.isEmpty {
                let attributes: [NSAttributedString.Key: Any] = [.font: font ?? NSFont.systemFont(ofSize: 14),
                                                                 .foregroundColor: NSColor.placeholderTextColor]
                NSString(string: placeholder).draw(at: NSPoint(x: textContainerInset.width + 5, y: textContainerInset.height), withAttributes: attributes)
            }
        }
        override func becomeFirstResponder() -> Bool {
            needsDisplay = true
            let done = super.becomeFirstResponder()
            if done { focusChanged?(true) }
            return done
        }
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: ComposerEditor
        var lastFocus = 0
        var lastVersion: Int
        private var measurePending = false

        init(_ parent: ComposerEditor) {
            self.parent = parent
            self.lastVersion = parent.version
        }
        func textDidChange(_ notification: Notification) {
            guard let view = notification.object as? TextView else { return }
            scheduleMeasure(view)
            // Keep IME composition zero-latency: never touch SwiftUI state while Pinyin/Japanese marked text is active.
            guard !view.hasMarkedText() else { return }
            let next = view.string
            if parent.controller.text != next {
                parent.controller.text = next
                parent.onTextChanged?(next)
            }
        }
        func scheduleMeasure(_ view: NSTextView) {
            guard !measurePending else { return }
            measurePending = true
            DispatchQueue.main.async { [weak self, weak view] in
                guard let self else { return }
                self.measurePending = false
                if let view { self.measure(view) }
            }
        }
        func measure(_ view: NSTextView) {
            guard let manager = view.layoutManager, let container = view.textContainer else { return }
            manager.ensureLayout(for: container)
            let minH = max(22, ceil(parent.fontSize * 1.65))
            let used = manager.usedRect(for: container).height + view.textContainerInset.height * 2
            let next = min(max(used, minH), 220)
            if abs(next - parent.height) > 0.5 { parent.height = next }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder
        let view = TextView()
        view.delegate = context.coordinator
        view.isRichText = false
        view.allowsUndo = true
        view.font = .systemFont(ofSize: fontSize)
        view.textColor = .labelColor
        view.drawsBackground = false
        view.textContainerInset = NSSize(width: 0, height: 2)
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.isVerticallyResizable = true
        view.autoresizingMask = [.width]
        view.textContainer?.widthTracksTextView = true
        view.placeholder = placeholder
        view.submit = onSubmit
        view.pasteImage = onPasteImage
        view.pasteImageData = onPasteImageData
        view.pasteImageFiles = onPasteImageFiles
        view.focusChanged = { [focused] value in DispatchQueue.main.async { if focused?.wrappedValue != value { focused?.wrappedValue = value } } }
        view.string = controller.text
        scroll.documentView = view
        context.coordinator.scheduleMeasure(view)
        DispatchQueue.main.async { view.window?.makeFirstResponder(view) }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let view = scroll.documentView as? TextView else { return }
        view.submit = onSubmit
        view.pasteImage = onPasteImage
        view.pasteImageData = onPasteImageData
        view.pasteImageFiles = onPasteImageFiles
        view.focusChanged = { [focused] value in DispatchQueue.main.async { if focused?.wrappedValue != value { focused?.wrappedValue = value } } }
        if view.font?.pointSize != fontSize {
            let newFont = NSFont.systemFont(ofSize: fontSize)
            view.font = newFont
            view.typingAttributes[.font] = newFont
            if let storage = view.textStorage, storage.length > 0 {
                storage.addAttribute(.font, value: newFont, range: NSRange(location: 0, length: storage.length))
            }
            view.needsDisplay = true
            context.coordinator.scheduleMeasure(view)
        }
        if view.placeholder != placeholder { view.placeholder = placeholder; view.needsDisplay = true }
        // Only overwrite NSTextView when programmatic `version` advanced (clear-after-send, quote, tour).
        if version != context.coordinator.lastVersion && !view.hasMarkedText() {
            context.coordinator.lastVersion = version
            let next = controller.text
            if view.string != next {
                view.string = next
                view.needsDisplay = true
                context.coordinator.scheduleMeasure(view)
            }
        }
        if focus != context.coordinator.lastFocus {
            context.coordinator.lastFocus = focus
            DispatchQueue.main.async {
                if view.window?.firstResponder !== view { view.window?.makeFirstResponder(view) }
            }
        }
    }
}
