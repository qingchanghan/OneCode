#if os(macOS)
import AppKit
import SwiftUI

/// A whole reply in one native text view, so a drag selects across paragraphs,
/// lists, tables and code like in a browser. SwiftUI `Text` only selects within
/// one paragraph, which made copying part of a long answer impossible.
struct SelectableMarkdown: NSViewRepresentable {
    let blocks: [Markdown.Block]
    /// Original Markdown, when these blocks are the whole reply.
    var source: String? = nil
    var size: CGFloat = 13
    var menu: [(String, () -> Void)] = []
    @Environment(\.colorScheme) private var scheme

    func makeNSView(context: Context) -> ReplyTextView {
        let view = ReplyTextView(frame: .zero)
        view.isEditable = false
        view.isSelectable = true
        view.drawsBackground = false
        view.textContainerInset = .zero
        view.textContainer?.lineFragmentPadding = 0
        view.textContainer?.widthTracksTextView = true
        view.isVerticallyResizable = false
        view.isHorizontallyResizable = false
        view.linkTextAttributes = [.foregroundColor: Theme.inkNS, .cursor: NSCursor.pointingHand,
                                   .underlineStyle: NSUnderlineStyle.single.rawValue, .underlineColor: Theme.inkNS.withAlphaComponent(0.3)]
        view.delegate = context.coordinator
        view.setAccessibilityRole(.staticText)
        return view
    }

    func updateNSView(_ view: ReplyTextView, context: Context) {
        let key = MarkdownAttributed.Key(blocks: blocks, size: size, dark: scheme == .dark)
        if view.renderedKey != key {
            view.textStorage?.setAttributedString(MarkdownAttributed.make(key))
            view.renderedKey = key
            view.source = source
            view.invalidateIntrinsicContentSize()
            view.needsLayout = true
        }
        view.extraMenu = menu
    }

    /// Measured once per width and content. Text with tables could report a slightly different
    /// height on a second pass, which kept SwiftUI re-laying out the transcript forever (100% CPU).
    func sizeThatFits(_ proposal: ProposedViewSize, nsView view: ReplyTextView, context: Context) -> CGSize? {
        // Without a proposed width, keep the last real one instead of guessing.
        let width = (max(80, (proposal.width ?? view.measuredWidth ?? 640)) * 2).rounded() / 2
        if let cached = view.measured[width], view.measuredKey == view.renderedKey { return CGSize(width: width, height: cached) }
        guard let container = view.textContainer, let layout = view.layoutManager else { return nil }
        if container.size.width != width { container.size = NSSize(width: width, height: .greatestFiniteMagnitude) }
        layout.ensureLayout(for: container)
        var height = ceil(layout.usedRect(for: container).height)
        // A reply ending in code needs room for the panel's bottom padding.
        if let storage = view.textStorage, storage.length > 0, storage.attribute(.codeBlock, at: storage.length - 1, effectiveRange: nil) != nil {
            height += 12
        }
        height = max(height, ceil(size * 1.3))
        if view.measuredKey != view.renderedKey { view.measured = [:]; view.measuredKey = view.renderedKey }
        view.measured[width] = height
        if proposal.width != nil { view.measuredWidth = width }
        return CGSize(width: width, height: height)
    }

    func makeCoordinator() -> Coordinator { Coordinator() }
    final class Coordinator: NSObject, NSTextViewDelegate {
        func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
            let url = (link as? URL) ?? (link as? String).flatMap(URL.init(string:))
            if let url, ["http", "https"].contains(url.scheme?.lowercased() ?? "") { NSWorkspace.shared.open(url) }
            return true
        }
    }
}

final class ReplyTextView: NSTextView {
    var renderedKey: MarkdownAttributed.Key?
    /// Heights already measured for the current content, by width.
    var measured = [CGFloat: CGFloat]()
    var measuredKey: MarkdownAttributed.Key?
    var measuredWidth: CGFloat?
    var extraMenu: [(String, () -> Void)] = []

    // Scrolling belongs to the transcript, not to this view.
    override func scrollWheel(with event: NSEvent) { nextResponder?.scrollWheel(with: event) }

    // MARK: table row hover

    private var hoverRow: NSRect? { didSet { if oldValue != hoverRow { needsDisplay = true } } }
    private var tracking: NSTrackingArea?
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        addTrackingArea(area); tracking = area
    }
    override func mouseExited(with event: NSEvent) { super.mouseExited(with: event); hoverRow = nil }
    override func mouseMoved(with event: NSEvent) {
        super.mouseMoved(with: event)
        hoverRow = tableRow(at: convert(event.locationInWindow, from: nil))
    }
    /// The laid-out rectangle of the body row under the point (not the header).
    private func tableRow(at point: NSPoint) -> NSRect? {
        guard let storage = textStorage, let layout = layoutManager, let container = textContainer, storage.length > 0 else { return nil }
        let local = NSPoint(x: point.x - textContainerOrigin.x, y: point.y - textContainerOrigin.y)
        let index = layout.characterIndex(for: local, in: container, fractionOfDistanceBetweenInsertionPoints: nil)
        guard index < storage.length, storage.attribute(.tableHeader, at: index, effectiveRange: nil) == nil,
              let style = storage.attribute(.paragraphStyle, at: index, effectiveRange: nil) as? NSParagraphStyle,
              let cell = style.textBlocks.compactMap({ $0 as? NSTextTableBlock }).last else { return nil }
        var row = NSRect.null
        let ns = storage.string as NSString
        var location = 0
        while location < storage.length {
            let paragraph = ns.paragraphRange(for: NSRange(location: location, length: 0))
            defer { location = NSMaxRange(paragraph) }
            guard let other = (storage.attribute(.paragraphStyle, at: paragraph.location, effectiveRange: nil) as? NSParagraphStyle)?
                    .textBlocks.compactMap({ $0 as? NSTextTableBlock }).last,
                  other.table === cell.table, other.startingRow == cell.startingRow else { continue }
            let glyphs = layout.glyphRange(forCharacterRange: paragraph, actualCharacterRange: nil)
            row = row.union(layout.boundsRect(for: other, glyphRange: glyphs))
        }
        guard !row.isNull, row.offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y).contains(point) else { return nil }
        return row.offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        let menu = NSMenu()
        let copy = NSMenuItem(title: "复制", action: #selector(copy(_:)), keyEquivalent: "")
        copy.isEnabled = selectedRange().length > 0
        menu.addItem(copy)
        menu.addItem(NSMenuItem(title: "全选这条回复", action: #selector(selectAll(_:)), keyEquivalent: ""))
        if !extraMenu.isEmpty { menu.addItem(.separator()) }
        for (title, action) in extraMenu {
            let item = MenuAction(title: title, run: action)
            menu.addItem(item)
        }
        return menu
    }

    /// The reply's Markdown source, used when the whole reply is selected.
    var source: String?

    /// Copies Markdown (tables, links, emphasis, lists, code fences intact) as the plain-text
    /// flavour, plus rich text for editors that take it.
    override func writeSelection(to board: NSPasteboard, types: [NSPasteboard.PasteboardType]) -> Bool {
        let range = selectedRange()
        guard range.length > 0, let storage = textStorage else { return false }
        let slice = storage.attributedSubstring(from: range)
        let whole = range.location == 0 && range.length >= storage.length - 1
        board.clearContents()
        board.writeObjects([slice])
        board.setString(whole ? (source ?? Self.markdown(slice)) : Self.markdown(slice), forType: .string)
        return true
    }

    /// Rebuilds Markdown from the rendered text using the marks the renderer left on each paragraph.
    static func markdown(_ text: NSAttributedString) -> String {
        let ns = text.string as NSString
        var out = [String]()
        var previous = ""          // kind of the last emitted block: p, list, table, code
        var code: (mark: CodeBlockMark, lines: [String], prefix: String)?
        var row: (ObjectIdentifier, Int)?, cells = [String](), aligns = [NSTextAlignment](), rowPrefix = "", tableRows = 0, table: ObjectIdentifier?

        func separate(_ kind: String) {
            if !out.isEmpty && !(kind == "list" && previous == "list") && !(kind == "table" && previous == "table") { out.append("") }
            previous = kind
        }
        func flushRow() {
            guard !cells.isEmpty else { return }
            separate("table")
            out.append(rowPrefix + "| " + cells.map { $0.replacingOccurrences(of: "|", with: "\\|") }.joined(separator: " | ") + " |")
            tableRows += 1
            if tableRows == 1 {
                out.append(rowPrefix + "|" + aligns.map { $0 == .right ? " ---: |" : $0 == .center ? " :---: |" : " --- |" }.joined())
            }
            cells = []; aligns = []; row = nil
        }
        func flushCode() {
            guard let block = code else { return }
            separate("code")
            out.append(block.prefix + "```" + block.mark.language)
            out.append(contentsOf: block.lines.map { block.prefix + $0 })
            out.append(block.prefix + "```")
            code = nil
        }
        func inline(_ range: NSRange) -> String {
            var result = ""
            let plainBold = text.attribute(.mdPlainBold, at: range.location, effectiveRange: nil) != nil
            text.enumerateAttributes(in: range) { attrs, run, _ in
                if attrs[.mdSkip] != nil { return }
                var piece = ns.substring(with: run).replacingOccurrences(of: "\n", with: "")
                guard !piece.isEmpty else { return }
                let font = attrs[.font] as? NSFont
                let traits = font?.fontDescriptor.symbolicTraits ?? []
                if font?.isFixedPitch == true && attrs[.mdFileChip] == nil {
                    piece = "`" + piece + "`"
                } else {
                    if traits.contains(.italic) { piece = "*" + piece + "*" }
                    if traits.contains(.bold) && !plainBold { piece = "**" + piece + "**" }
                    if attrs[.strikethroughStyle] != nil { piece = "~~" + piece + "~~" }
                }
                if let link = attrs[.link] {
                    let url = (link as? URL)?.absoluteString ?? (link as? String) ?? ""
                    if !url.isEmpty && url != ns.substring(with: run) { piece = "[" + piece + "](" + url + ")" }
                }
                result += piece
            }
            return result
        }

        var location = 0
        while location < ns.length {
            let paragraph = ns.paragraphRange(for: NSRange(location: location, length: 0))
            defer { location = NSMaxRange(paragraph) }
            let attrs = text.attributes(at: paragraph.location, effectiveRange: nil)
            let prefix = attrs[.mdPrefix] as? String ?? ""
            if let mark = attrs[.codeBlock] as? CodeBlockMark {
                flushRow()
                let line = ns.substring(with: paragraph).trimmingCharacters(in: .newlines)
                if let current = code, current.mark === mark { code?.lines.append(line) }
                else { flushCode(); code = (mark, [line], prefix) }
                continue
            }
            flushCode()
            let style = attrs[.paragraphStyle] as? NSParagraphStyle
            if let cell = style?.textBlocks.compactMap({ $0 as? NSTextTableBlock }).last {
                let key = (ObjectIdentifier(cell.table), cell.startingRow)
                if table != ObjectIdentifier(cell.table) { flushRow(); table = ObjectIdentifier(cell.table); tableRows = 0 }
                if let current = row, current != key { flushRow() }
                row = key; rowPrefix = prefix
                cells.append(inline(paragraph).trimmingCharacters(in: .whitespaces))
                aligns.append(style?.alignment ?? .left)
                continue
            }
            flushRow(); table = nil
            if attrs[.mdSkip] != nil && attrs[.mdPrefix] == nil { continue }
            if let raw = attrs[.mdRaw] as? String { separate("p"); out.append(raw); continue }
            let body = inline(paragraph)
            if body.trimmingCharacters(in: .whitespaces).isEmpty && prefix.isEmpty { continue }
            separate(attrs[.mdList] != nil ? "list" : "p")
            out.append(prefix + body)
        }
        flushRow(); flushCode()
        return out.joined(separator: "\n")
    }

    // MARK: code panels

    override func drawBackground(in rect: NSRect) {
        super.drawBackground(in: rect)
        guard let storage = textStorage, let layout = layoutManager, let container = textContainer else { return }
        let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        // Inline code: a rounded chip around the glyphs of each line, not the whole line height.
        storage.enumerateAttribute(.inlineCode, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard value != nil else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            let font = storage.attribute(.font, at: range.location, effectiveRange: nil) as? NSFont ?? .monospacedSystemFont(ofSize: 12, weight: .regular)
            // Per line, the tight bounds of just these glyphs (enclosing rects start at the line's indent).
            var pieces = [NSRect]()
            layout.enumerateLineFragments(forGlyphRange: glyphs) { _, _, _, lineGlyphs, _ in
                let part = NSIntersectionRange(lineGlyphs, glyphs)
                if part.length > 0 { pieces.append(layout.boundingRect(forGlyphRange: part, in: container)) }
            }
            for rect in pieces {
                // Keep the chip to the font's own height, centred on the glyphs' baseline area.
                let height = ceil(font.ascender - font.descender) + 3
                let chip = NSRect(x: rect.minX - 2.5, y: rect.maxY - height - (rect.height - height) * 0.35, width: rect.width + 5, height: height)
                    .offsetBy(dx: self.textContainerOrigin.x, dy: self.textContainerOrigin.y)
                NSColor.labelColor.withAlphaComponent(dark ? 0.09 : 0.055).setFill()
                NSBezierPath(roundedRect: chip, xRadius: 4, yRadius: 4).fill()
            }
        }
        if let hoverRow {
            Theme.inkNS.withAlphaComponent(dark ? 0.10 : 0.05).setFill()
            hoverRow.insetBy(dx: 1, dy: 0.5).fill()
        }
        // Quotes: a callout with a soft fill and an accent bar.
        storage.enumerateAttribute(.quoteBlock, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard value is QuoteMark else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            var box = NSRect.null
            layout.enumerateLineFragments(forGlyphRange: glyphs) { _, used, _, _, _ in box = box.union(used) }
            guard !box.isNull else { return }
            let style = storage.attribute(.paragraphStyle, at: range.location, effectiveRange: nil) as? NSParagraphStyle
            let left = max(0, (style?.headIndent ?? 14) - 14)
            let card = NSRect(x: left, y: box.minY - 7, width: container.size.width - left, height: box.height + 14)
                .offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
            let path = NSBezierPath(roundedRect: card, xRadius: 8, yRadius: 8)
            Theme.inkNS.withAlphaComponent(dark ? 0.10 : 0.05).setFill(); path.fill()
            NSGraphicsContext.saveGraphicsState(); path.addClip()
            Theme.inkNS.withAlphaComponent(0.75).setFill()
            NSRect(x: card.minX, y: card.minY, width: 3, height: card.height).fill()
            NSGraphicsContext.restoreGraphicsState()
        }
        // Tables: one rounded card around all the cells.
        var tables = [ObjectIdentifier: (frame: NSRect, header: NSRect)]()
        var location = 0
        while location < storage.length {
            var range = NSRange()
            let mark = storage.attribute(.tableFrame, at: location, effectiveRange: &range) as? TableMark
            defer { location = NSMaxRange(range) }
            guard let mark, let style = storage.attribute(.paragraphStyle, at: range.location, effectiveRange: nil) as? NSParagraphStyle else { continue }
            // Each cell is its own paragraph; take every cell block's laid-out bounds (padding included).
            var cellStart = range.location
            while cellStart < NSMaxRange(range) {
                let paragraph = (storage.string as NSString).paragraphRange(for: NSRange(location: cellStart, length: 0))
                defer { cellStart = NSMaxRange(paragraph) }
                guard let cellStyle = storage.attribute(.paragraphStyle, at: paragraph.location, effectiveRange: nil) as? NSParagraphStyle,
                      let cell = cellStyle.textBlocks.compactMap({ $0 as? NSTextTableBlock }).last else { continue }
                let glyphs = layout.glyphRange(forCharacterRange: paragraph, actualCharacterRange: nil)
                let bounds = layout.boundsRect(for: cell, glyphRange: glyphs)
                var entry = tables[ObjectIdentifier(mark)] ?? (.null, .null)
                entry.frame = entry.frame.union(bounds)
                if storage.attribute(.tableHeader, at: paragraph.location, effectiveRange: nil) != nil { entry.header = entry.header.union(bounds) }
                tables[ObjectIdentifier(mark)] = entry
            }
            _ = style
        }
        for entry in tables.values where !entry.frame.isNull {
            let card = entry.frame.offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y).insetBy(dx: 0.5, dy: 0.5)
            let path = NSBezierPath(roundedRect: card, xRadius: 10, yRadius: 10)
            if !entry.header.isNull {
                NSGraphicsContext.saveGraphicsState(); path.addClip()
                NSColor.labelColor.withAlphaComponent(dark ? 0.06 : 0.035).setFill()
                entry.header.offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y).fill()
                NSGraphicsContext.restoreGraphicsState()
            }
            NSColor.separatorColor.setStroke(); path.lineWidth = 0.8; path.stroke()
            if SnapshotTour.requested { print("tour table", Int(card.minX), Int(card.minY), Int(card.width), Int(card.height), "header h", Int(entry.header.height)) }
        }
        storage.enumerateAttribute(.codeBlock, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard value is CodeBlockMark else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            // Used rects exclude paragraph spacing, which TextKit drops after the last paragraph of the text.
            var box = NSRect.null
            layout.enumerateLineFragments(forGlyphRange: glyphs) { _, used, _, _, _ in box = box.union(used) }
            guard !box.isNull else { return }
            let style = storage.attribute(.paragraphStyle, at: range.location, effectiveRange: nil) as? NSParagraphStyle
            let left = max(0, (style?.headIndent ?? 14) - 14)
            let header: CGFloat = 28
            let panel = NSRect(x: left, y: box.minY - 10 - header, width: container.size.width - left, height: box.height + 20 + header)
                .offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
            let path = NSBezierPath(roundedRect: panel, xRadius: 10, yRadius: 10)
            NSColor.labelColor.withAlphaComponent(dark ? 0.06 : 0.03).setFill(); path.fill()
            // Header strip: a slightly deeper band with the language, divided from the code by a hairline.
            NSGraphicsContext.saveGraphicsState()
            path.addClip()
            NSColor.labelColor.withAlphaComponent(dark ? 0.05 : 0.035).setFill()
            NSRect(x: panel.minX, y: panel.minY, width: panel.width, height: header).fill()
            NSColor.separatorColor.withAlphaComponent(0.6).setFill()
            NSRect(x: panel.minX, y: panel.minY + header - 0.5, width: panel.width, height: 0.5).fill()
            NSGraphicsContext.restoreGraphicsState()
            let mark = value as! CodeBlockMark
            let label = mark.language.isEmpty ? "代码" : mark.language
            (label as NSString).draw(at: NSPoint(x: panel.minX + 14, y: panel.minY + 7),
                                     withAttributes: [.font: NSFont.systemFont(ofSize: 11, weight: .medium), .foregroundColor: NSColor.secondaryLabelColor])
            NSColor.separatorColor.setStroke(); path.lineWidth = 0.5; path.stroke()
            if SnapshotTour.requested {
                let firstLine = layout.lineFragmentUsedRect(forGlyphAt: glyphs.location, effectiveRange: nil).offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
                let button = copyButtons.first { $0.identifier?.rawValue == mark.code }?.frame
                print("tour codepanel", label, "panel y", Int(panel.minY), "h", Int(panel.height), "code top", Int(firstLine.minY),
                      "code inset", Int(firstLine.minX - panel.minX + 14), "last bottom", Int(box.maxY + textContainerOrigin.y),
                      "button y", button.map { Int($0.minY) } ?? -1)
            }
        }
    }

    // MARK: code copy buttons

    private var copyButtons = [NSButton]()
    override func layout() { super.layout(); placeCopyButtons() }
    override func setFrameSize(_ size: NSSize) { super.setFrameSize(size); placeCopyButtons() }

    /// A small copy button on the top-right of each code block, as before the switch to one text view.
    func placeCopyButtons() {
        guard let storage = textStorage, let layout = layoutManager, let container = textContainer else { return }
        var marks = [(NSRange, String)]()
        storage.enumerateAttribute(.codeBlock, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            if let mark = value as? CodeBlockMark { marks.append((range, mark.code)) }
        }
        while copyButtons.count > marks.count { copyButtons.removeLast().removeFromSuperview() }
        while copyButtons.count < marks.count {
            let button = NSButton(image: NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: "复制代码") ?? NSImage(),
                                  target: self, action: #selector(copyCode(_:)))
            button.isBordered = false
            button.contentTintColor = .secondaryLabelColor
            button.toolTip = "复制代码"
            button.frame.size = NSSize(width: 22, height: 22)
            addSubview(button); copyButtons.append(button)
        }
        for (index, (range, code)) in marks.enumerated() {
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            let rect = layout.boundingRect(forGlyphRange: glyphs, in: container)
            let button = copyButtons[index]
            button.identifier = NSUserInterfaceItemIdentifier(code)
            var used = NSRect.null
            layout.enumerateLineFragments(forGlyphRange: glyphs) { _, u, _, _, _ in used = used.union(u) }
            // Centred in the header strip.
            button.frame.origin = NSPoint(x: bounds.width - 30, y: (used.isNull ? rect.minY : used.minY) - 10 - 28 + 3)
        }
    }

    @objc private func copyCode(_ sender: NSButton) {
        guard let code = sender.identifier?.rawValue else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(code, forType: .string)
        sender.image = NSImage(systemSymbolName: "checkmark", accessibilityDescription: "已复制")
        sender.contentTintColor = .systemGreen
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { [weak sender] in
            sender?.image = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: "复制代码")
            sender?.contentTintColor = .secondaryLabelColor
        }
    }
}

final class QuoteMark: NSObject {}

/// Identifies the cells of one table, so its rounded frame can be drawn around all of them.
final class TableMark: NSObject {}

final class CodeBlockMark: NSObject {
    let code: String
    let language: String
    init(_ code: String, language: String = "") { self.code = code; self.language = language }
}

extension NSAttributedString.Key {
    static let codeBlock = NSAttributedString.Key("OneCodeCodeBlock")
    static let tableFrame = NSAttributedString.Key("OneCodeTableFrame")
    static let quoteBlock = NSAttributedString.Key("OneCodeQuote")
    static let tableHeader = NSAttributedString.Key("OneCodeTableHeader")
    static let inlineCode = NSAttributedString.Key("OneCodeInlineCode")
    /// A file link shown in monospace; copied back as a plain link, not code.
    static let mdFileChip = NSAttributedString.Key("OneCodeFileChip")
    /// Markdown written before this paragraph's text when copied ("## ", "- ", "> 1. ").
    static let mdPrefix = NSAttributedString.Key("OneCodeMarkdownPrefix")
    /// Visual-only text (list bullets) left out of copied Markdown.
    static let mdSkip = NSAttributedString.Key("OneCodeMarkdownSkip")
    /// Paragraph belongs to a list, so no blank line separates it from its neighbours.
    static let mdList = NSAttributedString.Key("OneCodeMarkdownList")
    /// Paragraph text is already emphasised by its role (heading, table header); do not add **.
    static let mdPlainBold = NSAttributedString.Key("OneCodeMarkdownPlainBold")
    /// Literal Markdown for the paragraph (images).
    static let mdRaw = NSAttributedString.Key("OneCodeMarkdownRaw")
}

private final class MenuAction: NSMenuItem {
    private let run: () -> Void
    init(title: String, run: @escaping () -> Void) {
        self.run = run
        super.init(title: title, action: #selector(fire), keyEquivalent: "")
        target = self
    }
    required init(coder: NSCoder) { fatalError() }
    @objc private func fire() { run() }
}

/// Markdown blocks → one attributed string with real lists, quotes, code blocks and tables.
enum MarkdownAttributed {
    struct Key: Hashable { let blocks: [Markdown.Block]; let size: CGFloat; let dark: Bool }
    private final class Box { let value: NSAttributedString; init(_ v: NSAttributedString) { value = v } }
    private static let cache: NSCache<NSNumber, Box> = { let c = NSCache<NSNumber, Box>(); c.countLimit = 400; return c }()

    static func make(_ key: Key) -> NSAttributedString {
        let id = NSNumber(value: key.hashValue)
        if let hit = cache.object(forKey: id) { return hit.value }
        let out = NSMutableAttributedString()
        var builder = Builder(size: key.size, dark: key.dark)
        builder.append(key.blocks, indent: 0, quote: nil, lead: "", into: out)
        // No trailing paragraph gap at the very end.
        while out.string.hasSuffix("\n") { out.deleteCharacters(in: NSRange(location: out.length - 1, length: 1)) }
        cache.setObject(Box(out), forKey: id)
        return out
    }

    private struct Builder {
        let size: CGFloat
        let dark: Bool
        var body: NSFont { .systemFont(ofSize: size) }
        var mono: NSFont { .monospacedSystemFont(ofSize: size - 1, weight: .regular) }

        func style(indent: CGFloat, first: CGFloat? = nil, before: CGFloat = 0, after: CGFloat = 10,
                   blocks: [NSTextBlock] = [], tabs: [CGFloat] = []) -> NSMutableParagraphStyle {
            let p = NSMutableParagraphStyle()
            p.lineSpacing = size * 0.3
            p.paragraphSpacing = after
            p.paragraphSpacingBefore = before
            p.headIndent = indent
            p.firstLineHeadIndent = first ?? indent
            p.textBlocks = blocks
            p.tabStops = tabs.map { NSTextTab(textAlignment: .left, location: $0) }
            return p
        }

        func inline(_ text: String, font: NSFont, color: NSColor = .labelColor) -> NSMutableAttributedString {
            let source = Markdown.inline(text)
            let out = NSMutableAttributedString()
            for run in source.runs {
                let piece = String(source[run.range].characters)
                var f = font
                var attrs: [NSAttributedString.Key: Any] = [.foregroundColor: color]
                if let intent = run.inlinePresentationIntent {
                    if intent.contains(.code) {
                        f = .monospacedSystemFont(ofSize: font.pointSize - 0.5, weight: .regular)
                        attrs[.inlineCode] = true   // drawn as a rounded chip by ReplyTextView
                    }
                    var traits: NSFontDescriptor.SymbolicTraits = []
                    if intent.contains(.stronglyEmphasized) { traits.insert(.bold) }
                    if intent.contains(.emphasized) { traits.insert(.italic) }
                    if intent.contains(.strikethrough) { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
                    if !traits.isEmpty {
                        let d = f.fontDescriptor.withSymbolicTraits(f.fontDescriptor.symbolicTraits.union(traits))
                        f = NSFont(descriptor: d, size: f.pointSize) ?? f
                    }
                }
                if let link = run.link { attrs[.link] = link }
                // Local file references read as files: a document glyph and monospaced name.
                if let link = run.link, !["http", "https", "mailto"].contains(link.scheme?.lowercased() ?? "") {
                    f = .monospacedSystemFont(ofSize: font.pointSize - 1, weight: .regular)
                    attrs[.foregroundColor] = Theme.inkNS
                    attrs[.mdFileChip] = true
                    if let symbol = NSImage(systemSymbolName: "doc.text", accessibilityDescription: nil)?
                        .withSymbolConfiguration(.init(pointSize: font.pointSize - 2, weight: .regular)) {
                        let attachment = NSTextAttachment(); attachment.image = symbol
                        let icon = NSMutableAttributedString(attachment: attachment)
                        icon.append(NSAttributedString(string: "\u{2009}"))
                        icon.addAttributes([.mdSkip: true, .foregroundColor: NSColor.secondaryLabelColor,
                                            .baselineOffset: -1], range: NSRange(location: 0, length: icon.length))
                        out.append(icon)
                    }
                }
                attrs[.font] = f
                out.append(NSAttributedString(string: piece, attributes: attrs))
            }
            return out
        }

        func quoteBlock() -> NSTextBlock {
            let b = NSTextBlock()
            b.setWidth(3, type: .absoluteValueType, for: .border, edge: .minX)
            b.setBorderColor(NSColor.secondaryLabelColor.withAlphaComponent(0.35), for: .minX)
            b.setWidth(12, type: .absoluteValueType, for: .padding, edge: .minX)
            b.setWidth(2, type: .absoluteValueType, for: .margin, edge: .maxY)
            return b
        }

        mutating func append(_ blocks: [Markdown.Block], indent: CGFloat, quote: NSTextBlock?, lead: String, inList: Bool = false,
                             into out: NSMutableAttributedString) {
            func tag(_ line: NSMutableAttributedString, _ prefix: String, plainBold: Bool = false) {
                let all = NSRange(location: 0, length: line.length)
                line.addAttribute(.mdPrefix, value: prefix, range: all)
                if inList { line.addAttribute(.mdList, value: true, range: all) }
                if plainBold { line.addAttribute(.mdPlainBold, value: true, range: all) }
            }
            let wrap = quote.map { [$0] } ?? []
            let color: NSColor = quote == nil ? .labelColor : .secondaryLabelColor
            for (index, block) in blocks.enumerated() {
                switch block {
                case .heading(let level, let title):
                    let scale: CGFloat = [1: 1.45, 2: 1.25, 3: 1.1][level] ?? 1.0
                    let font = NSFont.systemFont(ofSize: size * scale, weight: level <= 1 ? .bold : .semibold)
                    let line = inline(title, font: font, color: color)
                    line.append(NSAttributedString(string: "\n"))
                    line.addAttribute(.paragraphStyle, value: style(indent: indent, before: index == 0 ? 0 : (level <= 2 ? 8 : 4), after: 6, blocks: wrap),
                                      range: NSRange(location: 0, length: line.length))
                    tag(line, lead + String(repeating: "#", count: max(1, level)) + " ", plainBold: true)
                    out.append(line)
                case .paragraph(let text):
                    let line = inline(text, font: body, color: color)
                    line.append(NSAttributedString(string: "\n"))
                    line.addAttribute(.paragraphStyle, value: style(indent: indent, blocks: wrap), range: NSRange(location: 0, length: line.length))
                    tag(line, lead)
                    out.append(line)
                case .code(let language, let code):
                    let text = NSMutableAttributedString(string: code + "\n", attributes: [.font: mono, .foregroundColor: NSColor.labelColor,
                                                                                         .codeBlock: CodeBlockMark(code, language: language)])
                    let highlighted = CodePanel.highlighted(code, language: language, dark: dark)
                    for run in highlighted.runs {
                        guard let color = run.swiftUI.foregroundColor else { continue }
                        let lower = highlighted.characters.distance(from: highlighted.startIndex, to: run.range.lowerBound)
                        let length = highlighted.characters.distance(from: run.range.lowerBound, to: run.range.upperBound)
                        let range = NSRange(String(code.prefix(lower)).utf16.count..<String(code.prefix(lower + length)).utf16.count)
                        text.addAttribute(.foregroundColor, value: NSColor(color), range: range)
                        if run.font != nil {
                            let italic = NSFontManager.shared.convert(mono, toHaveTrait: .italicFontMask)
                            text.addAttribute(.font, value: italic, range: range)
                        }
                    }
                    // The panel itself is drawn by ReplyTextView (TextKit ignores plain text blocks here);
                    // indents leave room for its padding.
                    let lines = (code as NSString).components(separatedBy: "\n").count
                    var offset = 0
                    for (n, line) in (code + "\n").split(separator: "\n", omittingEmptySubsequences: false).dropLast().enumerated() {
                        // The first line leaves room above for the panel's header strip (language + copy).
                        let p = style(indent: indent + 14, before: n == 0 ? 42 : 0, after: n == lines - 1 ? 20 : 0, blocks: wrap)
                        p.tailIndent = -14
                        p.lineSpacing = 2
                        let length = (String(line) as NSString).length + 1
                        text.addAttribute(.paragraphStyle, value: p, range: NSRange(location: offset, length: min(length, text.length - offset)))
                        offset += length
                    }
                    tag(text, lead)
                    out.append(text)
                case .quote(let inner):
                    // Drawn by ReplyTextView as a callout: soft fill and an accent bar on the left.
                    let start = out.length
                    append(inner, indent: indent + 14, quote: nil, lead: lead + "> ", inList: inList, into: out)
                    if out.length > start {
                        let mark = QuoteMark()
                        out.addAttribute(.quoteBlock, value: mark, range: NSRange(location: start, length: out.length - start))
                        out.enumerateAttribute(.paragraphStyle, in: NSRange(location: start, length: out.length - start)) { value, range, _ in
                            guard let style = (value as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle else { return }
                            style.tailIndent = -12
                            out.addAttribute(.paragraphStyle, value: style, range: range)
                        }
                    }
                case .rule:
                    let b = NSTextBlock()
                    b.setWidth(1, type: .absoluteValueType, for: .border, edge: .maxY)
                    b.setBorderColor(NSColor.separatorColor, for: .maxY)
                    b.setWidth(10, type: .absoluteValueType, for: .margin, edge: .maxY)
                    let line = NSMutableAttributedString(string: "\n", attributes: [.font: NSFont.systemFont(ofSize: 4), .mdRaw: lead + "---"])
                    line.addAttribute(.paragraphStyle, value: style(indent: indent, after: 0, blocks: [b]), range: NSRange(location: 0, length: 1))
                    out.append(line)
                case .image(let alt, let source):
                    let line = NSMutableAttributedString(string: "🖼 " + (alt.isEmpty ? (source as NSString).lastPathComponent : alt) + "\n",
                                                         attributes: [.font: body, .foregroundColor: NSColor.secondaryLabelColor])
                    line.addAttribute(.paragraphStyle, value: style(indent: indent, blocks: wrap), range: NSRange(location: 0, length: line.length))
                    line.addAttribute(.mdRaw, value: lead + "![" + alt + "](" + source + ")", range: NSRange(location: 0, length: line.length))
                    out.append(line)
                case .list(let ordered, let start, let items):
                    let digits = String(start + items.count - 1).count
                    let marker: CGFloat = ordered ? CGFloat(digits) * size * 0.62 + size * 0.9 : size * 1.2
                    for (n, item) in items.enumerated() {
                        let bullet: String
                        if let checked = item.checked { bullet = checked ? "☑" : "☐" }
                        else if ordered { bullet = "\(start + n)." }
                        else { bullet = ["•", "◦", "▪"][Int(indent / 18) % 3] }
                        let inner = indent + marker
                        let source = ordered ? "\(start + n). " : "- "
                        let check = item.checked.map { $0 ? "[x] " : "[ ] " } ?? ""
                        let continuation = lead + String(repeating: " ", count: source.count)
                        var rest = item.blocks
                        // The first paragraph carries the marker on its first line.
                        if case .paragraph(let text) = rest.first {
                            rest.removeFirst()
                            let line = NSMutableAttributedString(string: bullet + "\t", attributes: [.font: body, .foregroundColor: NSColor.secondaryLabelColor,
                                                                                                    .mdSkip: true])
                            line.append(inline(text, font: body, color: color))
                            line.append(NSAttributedString(string: "\n"))
                            line.addAttribute(.paragraphStyle, value: style(indent: inner, first: indent, after: 4, blocks: wrap, tabs: [inner]),
                                              range: NSRange(location: 0, length: line.length))
                            let all = NSRange(location: 0, length: line.length)
                            line.addAttribute(.mdPrefix, value: lead + source + check, range: all)
                            line.addAttribute(.mdList, value: true, range: all)
                            out.append(line)
                        } else {
                            let line = NSMutableAttributedString(string: bullet + "\n", attributes: [.font: body, .foregroundColor: NSColor.secondaryLabelColor,
                                                                                                    .mdSkip: true, .mdPrefix: lead + source + check, .mdList: true])
                            line.addAttribute(.paragraphStyle, value: style(indent: indent, after: 2, blocks: wrap), range: NSRange(location: 0, length: line.length))
                            out.append(line)
                        }
                        append(rest, indent: inner, quote: quote, lead: continuation, inList: true, into: out)
                    }
                    if let last = out.string.last, last == "\n", out.length > 0 {
                        // A little air after the whole list.
                        var range = NSRange()
                        if let p = out.attribute(.paragraphStyle, at: out.length - 1, effectiveRange: &range) as? NSParagraphStyle,
                           let copy = p.mutableCopy() as? NSMutableParagraphStyle {
                            copy.paragraphSpacing = max(copy.paragraphSpacing, 10)
                            out.addAttribute(.paragraphStyle, value: copy, range: range)
                        }
                    }
                case .table(let header, let alignments, let rows):
                    let table = NSTextTable()
                    table.numberOfColumns = max(1, header.count)
                    table.collapsesBorders = true
                    table.setWidth(indent, type: .absoluteValueType, for: .margin, edge: .minX)
                    table.setWidth(10, type: .absoluteValueType, for: .margin, edge: .maxY)
                    // Columns whose body cells are all numbers are right-aligned with tabular digits.
                    let numeric = (0..<table.numberOfColumns).map { column in
                        let values = rows.compactMap { column < $0.count ? $0[column].trimmingCharacters(in: .whitespaces) : nil }.filter { !$0.isEmpty }
                        return !values.isEmpty && values.allSatisfy { $0.range(of: #"^[-+−~≈]?[\d.,]+\s*(%|ms|s|x|×|GB|MB|KB|K|M|B|tok/s)?$"#, options: .regularExpression) != nil }
                    }
                    let mark = TableMark()
                    let all = [header] + rows
                    for (r, cells) in all.enumerated() {
                        for column in 0..<table.numberOfColumns {
                            let cell = NSTextTableBlock(table: table, startingRow: r, rowSpan: 1, startingColumn: column, columnSpan: 1)
                            // Row lines only; the rounded frame is drawn around the whole table.
                            if r < all.count - 1 {
                                cell.setWidth(0.5, type: .absoluteValueType, for: .border, edge: .maxY)
                                cell.setBorderColor(NSColor.separatorColor.withAlphaComponent(r == 0 ? 0.9 : 0.55), for: .maxY)
                            }
                            cell.setWidth(12, type: .absoluteValueType, for: .padding)
                            cell.setWidth(7, type: .absoluteValueType, for: .padding, edge: .minY)
                            cell.setWidth(7, type: .absoluteValueType, for: .padding, edge: .maxY)

                            let number = r > 0 && numeric[column]
                            let font = r == 0 ? NSFont.systemFont(ofSize: size - 1, weight: .medium)
                                : number ? NSFont.monospacedDigitSystemFont(ofSize: size - 0.5, weight: .regular) : NSFont.systemFont(ofSize: size - 0.5)
                            let text = inline(column < cells.count ? cells[column] : "", font: font, color: r == 0 ? .secondaryLabelColor : color)
                            text.addAttribute(.tableFrame, value: mark, range: NSRange(location: 0, length: text.length))
                            if r == 0 { text.addAttribute(.tableHeader, value: true, range: NSRange(location: 0, length: text.length)) }
                            text.append(NSAttributedString(string: "\n"))
                            let p = style(indent: 0, after: 0, blocks: [cell] + wrap)
                            if r == 0 { text.addAttribute(.mdPlainBold, value: true, range: NSRange(location: 0, length: text.length)) }
                            text.addAttribute(.mdPrefix, value: lead, range: NSRange(location: 0, length: text.length))
                            let align = column < alignments.count ? alignments[column] : 0
                            p.alignment = align == 1 ? .center : align == 2 || numeric[column] ? .right : .left
                            text.addAttribute(.paragraphStyle, value: p, range: NSRange(location: 0, length: text.length))
                            out.append(text)
                        }
                    }
                    // Breathing room below the table (table margins are not drawn by TextKit).
                    out.append(NSAttributedString(string: "\n", attributes: [.font: NSFont.systemFont(ofSize: 6), .mdSkip: true,
                                                                              .paragraphStyle: style(indent: indent, after: 0, blocks: wrap)]))
                }
            }
        }
    }
}
#endif
