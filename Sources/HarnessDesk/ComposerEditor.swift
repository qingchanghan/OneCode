import AppKit
import SwiftUI
import UniformTypeIdentifiers

enum ComposerFormatAction {
    case bold, italic, code, codeBlock, link, bullet, quote, table
}

/// Lightweight reference holder for the active draft text so typing keystrokes never trigger
/// SwiftUI `Conversation.body` re-evaluations; only programmatic writes bump `version`.
final class DraftController {
    var text: String
    private(set) var version: Int = 0
    weak var activeTextView: ComposerEditor.TextView?
    init(_ initial: String = "") { self.text = initial }
    func setProgrammatically(_ newText: String) {
        text = newText
        version &+= 1
    }
    var hasNonEmptyText: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    func applyFormat(_ action: ComposerFormatAction) {
        guard let tv = activeTextView else { return }
        tv.window?.makeFirstResponder(tv)
        switch action {
        case .bold: tv.wrapSelection("**", "**")
        case .italic: tv.wrapSelection("*", "*")
        case .code: tv.wrapSelection("`", "`")
        case .codeBlock: tv.insertCodeFence()
        case .link: tv.insertMarkdownLink()
        case .bullet: tv.insertBlockPrefix("- ")
        case .quote: tv.insertBlockPrefix("> ")
        case .table: tv.insertSnippet("| 列 1 | 列 2 |\n|---|---|\n| 内容 | 内容 |")
        }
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
    var onTogglePreview: (() -> Void)? = nil
    var onSubmit: () -> Void
    var onPasteImage: ((NSImage) -> Void)? = nil
    var onPasteImageData: ((Data, String) -> Void)? = nil
    var onPasteImageFiles: (([URL]) -> Void)? = nil

    final class TextView: NSTextView {
        var placeholder = ""
        var baseFontSize: CGFloat = 14
        private var hasMarkdownStyles = false
        var submit: (() -> Void)?
        var pasteImage: ((NSImage) -> Void)?
        var pasteImageData: ((Data, String) -> Void)?
        var pasteImageFiles: (([URL]) -> Void)?
        var focusChanged: ((Bool) -> Void)?
        var togglePreview: (() -> Void)?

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
            guard window?.firstResponder === self else { return super.performKeyEquivalent(with: event) }
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            let key = event.charactersIgnoringModifiers?.lowercased() ?? ""
            if flags == .command && key == "v" {
                if handleImagePaste(NSPasteboard.general) { return true }
            }
            if flags == .command && key == "b" { wrapSelection("**", "**"); return true }
            if flags == .command && key == "i" { wrapSelection("*", "*"); return true }
            if flags == .command && (key == "e" || key == "`") { wrapSelection("`", "`"); return true }
            if flags == .command && key == "k" { insertMarkdownLink(); return true }
            if flags == [.command, .shift] && key == "c" { insertCodeFence(); return true }
            if flags == [.command, .shift] && key == "p" { togglePreview?(); return true }
            // Cmd+Return always sends immediately, even inside an open fenced code block.
            if flags == .command && (event.keyCode == 36 || event.keyCode == 76) && !hasMarkedText() {
                submit?(); return true
            }
            return super.performKeyEquivalent(with: event)
        }

        /// True when the caret sits inside an unclosed triple-backtick code fence before the cursor.
        private func isInsideOpenCodeFence() -> Bool {
            let ns = string as NSString
            let loc = min(selectedRange().location, ns.length)
            let prefix = ns.substring(to: loc)
            var open = false
            for line in prefix.split(separator: "\n", omittingEmptySubsequences: false) {
                let t = line.trimmingCharacters(in: .whitespaces)
                if t.hasPrefix("```") || t.hasPrefix("~~~") { open.toggle() }
            }
            return open
        }

        override func keyDown(with event: NSEvent) {
            let isReturn = event.keyCode == 36 || event.keyCode == 76
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if isReturn && !hasMarkedText() {
                if flags.contains(.command) {
                    submit?(); return
                }
                if !flags.contains(.shift) && !flags.contains(.option) {
                    // Inside an open ``` code block, plain Return inserts a newline instead of prematurely sending!
                    if isInsideOpenCodeFence() {
                        insertNewlineIgnoringFieldEditor(nil); return
                    }
                    submit?(); return
                }
                if flags.contains(.shift) || flags.contains(.option) {
                    if !handleSmartListNewline() {
                        insertNewlineIgnoringFieldEditor(nil)
                    }
                    return
                }
            }
            // Tab / Shift-Tab indents or outdents lines by 2 spaces inside Markdown lists / code blocks.
            if event.keyCode == 48 && !hasMarkedText() && !flags.contains(.command) && !flags.contains(.control) {
                if handleIndent(outdent: flags.contains(.shift)) { return }
            }
            super.keyDown(with: event)
        }

        // MARK: - Markdown Editing Actions

        func wrapSelection(_ left: String, _ right: String) {
            let range = selectedRange()
            let ns = string as NSString
            let selected = ns.substring(with: range)
            // Toggle off if already wrapped with the same delimiters.
            let leftLen = (left as NSString).length, rightLen = (right as NSString).length
            if range.location >= leftLen && range.location + range.length + rightLen <= ns.length {
                let before = ns.substring(with: NSRange(location: range.location - leftLen, length: leftLen))
                let after = ns.substring(with: NSRange(location: range.location + range.length, length: rightLen))
                if before == left && after == right {
                    let outer = NSRange(location: range.location - leftLen, length: leftLen + range.length + rightLen)
                    if shouldChangeText(in: outer, replacementString: selected) {
                        replaceCharacters(in: outer, with: selected)
                        didChangeText()
                        setSelectedRange(NSRange(location: outer.location, length: range.length))
                    }
                    return
                }
            }
            let replacement = left + selected + right
            if shouldChangeText(in: range, replacementString: replacement) {
                replaceCharacters(in: range, with: replacement)
                didChangeText()
                setSelectedRange(NSRange(location: range.location + leftLen, length: range.length))
            }
        }

        func insertCodeFence() {
            let range = selectedRange()
            let ns = string as NSString
            let selected = ns.substring(with: range)
            let needLeadingNewline = range.location > 0 && ns.character(at: range.location - 1) != 10
            let prefix = (needLeadingNewline ? "\n" : "") + "```\n"
            let suffix = "\n```"
            let replacement = prefix + selected + suffix
            if shouldChangeText(in: range, replacementString: replacement) {
                replaceCharacters(in: range, with: replacement)
                didChangeText()
                setSelectedRange(NSRange(location: range.location + (prefix as NSString).length, length: (selected as NSString).length))
            }
        }

        func insertMarkdownLink() {
            let range = selectedRange()
            let ns = string as NSString
            let selected = ns.substring(with: range)
            let clip = NSPasteboard.general.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let clipURL = (clip.hasPrefix("https://") || clip.hasPrefix("http://")) && !clip.contains(" ") ? clip : "https://"
            let label = selected.isEmpty ? "链接" : selected
            let replacement = "[\(label)](\(clipURL))"
            if shouldChangeText(in: range, replacementString: replacement) {
                replaceCharacters(in: range, with: replacement)
                didChangeText()
                if selected.isEmpty {
                    setSelectedRange(NSRange(location: range.location + 1, length: (label as NSString).length))
                } else {
                    let urlStart = range.location + 1 + (label as NSString).length + 2
                    setSelectedRange(NSRange(location: urlStart, length: (clipURL as NSString).length))
                }
            }
        }

        func insertBlockPrefix(_ prefix: String) {
            let range = selectedRange()
            let ns = string as NSString
            let lineRange = ns.lineRange(for: NSRange(location: range.location, length: 0))
            if shouldChangeText(in: NSRange(location: lineRange.location, length: 0), replacementString: prefix) {
                replaceCharacters(in: NSRange(location: lineRange.location, length: 0), with: prefix)
                didChangeText()
                setSelectedRange(NSRange(location: range.location + (prefix as NSString).length, length: range.length))
            }
        }

        func insertSnippet(_ snippet: String) {
            let range = selectedRange()
            let ns = string as NSString
            let needNL = range.location > 0 && ns.character(at: range.location - 1) != 10
            let full = (needNL ? "\n" : "") + snippet
            if shouldChangeText(in: range, replacementString: full) {
                replaceCharacters(in: range, with: full)
                didChangeText()
                setSelectedRange(NSRange(location: range.location + (full as NSString).length, length: 0))
            }
        }

        private func handleSmartListNewline() -> Bool {
            let range = selectedRange()
            guard range.length == 0 else { return false }
            let ns = string as NSString
            let lineRange = ns.lineRange(for: NSRange(location: range.location, length: 0))
            let rawLine = ns.substring(with: lineRange).trimmingCharacters(in: .newlines)
            // Match `- [ ] `, `- [x] `, `- `, `* `, `+ `, `1. `, `> ` with optional leading indent.
            let patterns: [(String, (NSTextCheckingResult, NSString) -> String)] = [
                (#"^(\s*[-*+]\s+\[[ xX]\]\s+)(.*)$"#, { m, s in s.substring(with: m.range(at: 1)).replacingOccurrences(of: "[x]", with: "[ ]").replacingOccurrences(of: "[X]", with: "[ ]") }),
                (#"^(\s*[-*+]\s+)(.*)$"#, { m, s in s.substring(with: m.range(at: 1)) }),
                (#"^(\s*)(\d+)(\.\s+)(.*)$"#, { m, s in
                    let indent = s.substring(with: m.range(at: 1))
                    let num = (Int(s.substring(with: m.range(at: 2))) ?? 1) + 1
                    return "\(indent)\(num). "
                }),
                (#"^(\s*>\s+)(.*)$"#, { m, s in s.substring(with: m.range(at: 1)) })
            ]
            let lineNS = rawLine as NSString
            let fullRange = NSRange(location: 0, length: lineNS.length)
            for (pat, nextPrefix) in patterns {
                guard let re = try? NSRegularExpression(pattern: pat),
                      let match = re.firstMatch(in: rawLine, range: fullRange) else { continue }
                let bodyGroup = match.numberOfRanges - 1
                let body = lineNS.substring(with: match.range(at: bodyGroup)).trimmingCharacters(in: .whitespaces)
                if body.isEmpty {
                    // Empty bullet/quote: remove the marker to exit the list cleanly.
                    let cleanRange = NSRange(location: lineRange.location, length: lineNS.length)
                    if shouldChangeText(in: cleanRange, replacementString: "") {
                        replaceCharacters(in: cleanRange, with: "")
                        didChangeText()
                    }
                    return true
                }
                let insert = "\n" + nextPrefix(match, lineNS)
                if shouldChangeText(in: range, replacementString: insert) {
                    replaceCharacters(in: range, with: insert)
                    didChangeText()
                }
                return true
            }
            return false
        }

        private func handleIndent(outdent: Bool) -> Bool {
            let range = selectedRange()
            let ns = string as NSString
            let lineRange = ns.lineRange(for: NSRange(location: range.location, length: 0))
            let line = ns.substring(with: lineRange)
            if outdent {
                let drop = line.hasPrefix("  ") ? 2 : (line.hasPrefix("\t") || line.hasPrefix(" ") ? 1 : 0)
                guard drop > 0 else { return true }
                let del = NSRange(location: lineRange.location, length: drop)
                if shouldChangeText(in: del, replacementString: "") {
                    replaceCharacters(in: del, with: "")
                    didChangeText()
                    setSelectedRange(NSRange(location: max(lineRange.location, range.location - drop), length: range.length))
                }
                return true
            } else {
                // Only hijack Tab when inside a list, quote, or code fence; otherwise insert 2 spaces.
                let ins = NSRange(location: lineRange.location, length: 0)
                if shouldChangeText(in: ins, replacementString: "  ") {
                    replaceCharacters(in: ins, with: "  ")
                    didChangeText()
                    setSelectedRange(NSRange(location: range.location + 2, length: range.length))
                }
                return true
            }
        }

        /// Lightweight live Markdown syntax highlighting directly on NSTextStorage (< 0.3 ms; skipped during IME).
        func applyMarkdownHighlighting() {
            guard !hasMarkedText(), let storage = textStorage else { return }
            let full = storage.string
            let len = (full as NSString).length
            let base = NSFont.systemFont(ofSize: baseFontSize)
            let mono = NSFont.monospacedSystemFont(ofSize: max(11, baseFontSize - 0.5), weight: .regular)
            let bold = NSFont.systemFont(ofSize: baseFontSize, weight: .semibold)
            let italic = NSFontManager.shared.convert(base, toHaveTrait: .italicFontMask)
            let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let accent = dark ? NSColor(red: 0.56, green: 0.63, blue: 0.90, alpha: 1) : NSColor(red: 0.20, green: 0.24, blue: 0.42, alpha: 1)
            let muted = NSColor.tertiaryLabelColor
            let codeBg = dark ? NSColor.white.withAlphaComponent(0.075) : NSColor.black.withAlphaComponent(0.055)
            let fullRange = NSRange(location: 0, length: len)

            typingAttributes = [.font: base, .foregroundColor: NSColor.labelColor]
            guard len > 0 else { return }

            // Fast path: plain prose with no Markdown punctuation skips NSTextStorage mutations completely.
            let hasMarkdownChars = full.contains { "#*`>~[-+.".contains($0) }
            guard hasMarkdownChars else {
                if hasMarkdownStyles {
                    hasMarkdownStyles = false
                    storage.beginEditing()
                    storage.setAttributes([.font: base, .foregroundColor: NSColor.labelColor], range: fullRange)
                    storage.endEditing()
                }
                return
            }
            hasMarkdownStyles = true

            storage.beginEditing()
            storage.setAttributes([.font: base, .foregroundColor: NSColor.labelColor], range: fullRange)

            let ns = full as NSString
            // 1. Line-level pass: fenced code blocks, headings, quotes, list markers.
            var offset = 0, inFence = false
            while offset < len {
                let lineRange = ns.lineRange(for: NSRange(location: offset, length: 0))
                let line = ns.substring(with: lineRange)
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                    inFence.toggle()
                    storage.addAttributes([.font: mono, .foregroundColor: muted], range: lineRange)
                } else if inFence {
                    storage.addAttributes([.font: mono, .backgroundColor: codeBg], range: lineRange)
                } else if trimmed.hasPrefix("#"), let sp = line.range(of: #"^\s*#{1,6}\s+"#, options: .regularExpression) {
                    let prefixLen = (String(line[sp]) as NSString).length
                    storage.addAttributes([.font: bold, .foregroundColor: NSColor.labelColor], range: lineRange)
                    storage.addAttribute(.foregroundColor, value: accent.withAlphaComponent(0.75),
                                         range: NSRange(location: lineRange.location, length: min(prefixLen, lineRange.length)))
                } else if let q = line.range(of: #"^\s*>\s?"#, options: .regularExpression) {
                    let prefixLen = (String(line[q]) as NSString).length
                    storage.addAttribute(.foregroundColor, value: NSColor.secondaryLabelColor, range: lineRange)
                    storage.addAttribute(.foregroundColor, value: accent,
                                         range: NSRange(location: lineRange.location, length: min(prefixLen, lineRange.length)))
                } else if let m = line.range(of: #"^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)"#, options: .regularExpression) {
                    let prefixLen = (String(line[m]) as NSString).length
                    storage.addAttribute(.foregroundColor, value: accent,
                                         range: NSRange(location: lineRange.location, length: min(prefixLen, lineRange.length)))
                }
                offset = NSMaxRange(lineRange)
            }

            // 2. Inline spans (skip on huge pastes > 20K chars to keep editing instantaneous).
            if len <= 20_000 {
                let applyRegex: (String, (NSTextCheckingResult) -> Void) -> Void = { pattern, body in
                    guard let re = try? NSRegularExpression(pattern: pattern) else { return }
                    for m in re.matches(in: full, range: fullRange) { body(m) }
                }
                // Bold **text**
                applyRegex(#"(\*\*)([^\n*]+?)(\*\*)"#) { m in
                    storage.addAttribute(.font, value: bold, range: m.range(at: 2))
                    storage.addAttribute(.foregroundColor, value: muted, range: m.range(at: 1))
                    storage.addAttribute(.foregroundColor, value: muted, range: m.range(at: 3))
                }
                // Italic *text*
                applyRegex(#"(?<!\*)(\*)([^\n*]+?)(\*)(?!\*)"#) { m in
                    storage.addAttribute(.font, value: italic, range: m.range(at: 2))
                    storage.addAttribute(.foregroundColor, value: muted, range: m.range(at: 1))
                    storage.addAttribute(.foregroundColor, value: muted, range: m.range(at: 3))
                }
                // Strikethrough ~~text~~
                applyRegex(#"(~~)([^\n~]+?)(~~)"#) { m in
                    storage.addAttributes([.strikethroughStyle: NSUnderlineStyle.single.rawValue, .foregroundColor: muted], range: m.range(at: 2))
                    storage.addAttribute(.foregroundColor, value: muted, range: m.range(at: 1))
                    storage.addAttribute(.foregroundColor, value: muted, range: m.range(at: 3))
                }
                // Links [label](url)
                applyRegex(#"(\[)([^\n\]]+)(\]\()([^\n)]+)(\))"#) { m in
                    storage.addAttribute(.foregroundColor, value: accent, range: m.range(at: 2))
                    storage.addAttribute(.foregroundColor, value: muted, range: m.range(at: 1))
                    storage.addAttribute(.foregroundColor, value: muted, range: m.range(at: 3))
                    storage.addAttribute(.foregroundColor, value: muted, range: m.range(at: 4))
                    storage.addAttribute(.foregroundColor, value: muted, range: m.range(at: 5))
                }
                // Inline code `code` (applied last so code wins over bold/italic markers inside it)
                applyRegex(#"(`)([^`\n]+?)(`)"#) { m in
                    storage.addAttributes([.font: mono, .backgroundColor: codeBg, .foregroundColor: NSColor.labelColor], range: m.range)
                    storage.addAttribute(.foregroundColor, value: muted, range: m.range(at: 1))
                    storage.addAttribute(.foregroundColor, value: muted, range: m.range(at: 3))
                }
            }
            storage.endEditing()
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
            // Keep IME composition zero-latency: never touch SwiftUI state or re-style while Pinyin marked text is active.
            guard !view.hasMarkedText() else { return }
            let next = view.string
            scheduleStyle(view)
            if parent.controller.text != next {
                parent.controller.text = next
                parent.onTextChanged?(next)
            }
        }
        private var stylePending = false
        func scheduleStyle(_ view: TextView) {
            guard !stylePending else { return }
            stylePending = true
            DispatchQueue.main.async { [weak self, weak view] in
                guard let self else { return }
                self.stylePending = false
                if let view { view.applyMarkdownHighlighting() }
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
        view.baseFontSize = fontSize
        view.submit = onSubmit
        view.togglePreview = onTogglePreview
        view.pasteImage = onPasteImage
        view.pasteImageData = onPasteImageData
        view.pasteImageFiles = onPasteImageFiles
        view.focusChanged = { [focused] value in DispatchQueue.main.async { if focused?.wrappedValue != value { focused?.wrappedValue = value } } }
        view.string = controller.text
        controller.activeTextView = view
        view.applyMarkdownHighlighting()
        scroll.documentView = view
        context.coordinator.scheduleMeasure(view)
        DispatchQueue.main.async { view.window?.makeFirstResponder(view) }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let view = scroll.documentView as? TextView else { return }
        controller.activeTextView = view
        view.submit = onSubmit
        view.togglePreview = onTogglePreview
        view.pasteImage = onPasteImage
        view.pasteImageData = onPasteImageData
        view.pasteImageFiles = onPasteImageFiles
        view.focusChanged = { [focused] value in DispatchQueue.main.async { if focused?.wrappedValue != value { focused?.wrappedValue = value } } }
        if view.baseFontSize != fontSize {
            view.baseFontSize = fontSize
            let newFont = NSFont.systemFont(ofSize: fontSize)
            view.font = newFont
            view.typingAttributes[.font] = newFont
            view.applyMarkdownHighlighting()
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
                view.applyMarkdownHighlighting()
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
