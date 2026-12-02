import AppKit
import SwiftUI

/// Multi-line message editor: Return sends, Shift/Option-Return inserts a line
/// break, and Return while an input method is composing (pinyin) is left alone.
struct ComposerEditor: NSViewRepresentable {
    @Binding var text: String
    var placeholder: String
    @Binding var height: CGFloat
    var fontSize: CGFloat = 14
    var focus: Int = 0
    /// Whether the text view has keyboard focus (for the focus ring around the card).
    var focused: Binding<Bool>? = nil
    var onSubmit: () -> Void
    var onPasteImage: ((NSImage) -> Void)? = nil

    final class TextView: NSTextView {
        var placeholder = ""
        var submit: (() -> Void)?
        var pasteImage: ((NSImage) -> Void)?
        var focusChanged: ((Bool) -> Void)?
        override func resignFirstResponder() -> Bool {
            let done = super.resignFirstResponder()
            if done { focusChanged?(false) }
            return done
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
            let board = NSPasteboard.general
            if let pasteImage, board.string(forType: .string) == nil,
               let image = NSImage(pasteboard: board) { pasteImage(image); return }
            super.paste(sender)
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
        init(_ parent: ComposerEditor) { self.parent = parent }
        func textDidChange(_ notification: Notification) {
            guard let view = notification.object as? TextView else { return }
            parent.text = view.string
            measure(view)
        }
        func measure(_ view: NSTextView) {
            guard let manager = view.layoutManager, let container = view.textContainer else { return }
            manager.ensureLayout(for: container)
            let minH = max(22, ceil(parent.fontSize * 1.65))
            let used = manager.usedRect(for: container).height + view.textContainerInset.height * 2
            let next = min(max(used, minH), 220)
            if abs(next - parent.height) > 0.5 { DispatchQueue.main.async { self.parent.height = next } }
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
        view.focusChanged = { [focused] value in DispatchQueue.main.async { if focused?.wrappedValue != value { focused?.wrappedValue = value } } }
        view.string = text
        scroll.documentView = view
        context.coordinator.measure(view)
        DispatchQueue.main.async { view.window?.makeFirstResponder(view) }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let view = scroll.documentView as? TextView else { return }
        view.submit = onSubmit
        view.pasteImage = onPasteImage
        view.focusChanged = { [focused] value in DispatchQueue.main.async { if focused?.wrappedValue != value { focused?.wrappedValue = value } } }
        if view.font?.pointSize != fontSize {
            let newFont = NSFont.systemFont(ofSize: fontSize)
            view.font = newFont
            view.typingAttributes[.font] = newFont
            if let storage = view.textStorage, storage.length > 0 {
                storage.addAttribute(.font, value: newFont, range: NSRange(location: 0, length: storage.length))
            }
            view.needsDisplay = true
            context.coordinator.measure(view)
        }
        if view.placeholder != placeholder { view.placeholder = placeholder; view.needsDisplay = true }
        if view.string != text {
            view.string = text
            view.needsDisplay = true
            context.coordinator.measure(view)
        }
        if focus != context.coordinator.lastFocus {
            context.coordinator.lastFocus = focus
            DispatchQueue.main.async { view.window?.makeFirstResponder(view) }
        }
    }
}
