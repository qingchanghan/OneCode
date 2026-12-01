#if os(macOS)
import AppKit
import SwiftUI

/// A whole reply in one native text view, so a drag selects across paragraphs,
/// lists, tables and code like in a browser. SwiftUI `Text` only selects within
/// one paragraph, which made copying part of a long answer impossible.
struct SelectableMarkdown: NSViewRepresentable {
    let blocks: [Markdown.Block]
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
        view.linkTextAttributes = [.foregroundColor: NSColor.linkColor, .cursor: NSCursor.pointingHand]
        view.delegate = context.coordinator
        view.setAccessibilityRole(.staticText)
        return view
    }

    func updateNSView(_ view: ReplyTextView, context: Context) {
        let key = MarkdownAttributed.Key(blocks: blocks, size: size, dark: scheme == .dark)
        if view.renderedKey != key {
            view.textStorage?.setAttributedString(MarkdownAttributed.make(key))
            view.renderedKey = key
            view.invalidateIntrinsicContentSize()
            view.needsLayout = true
        }
        view.extraMenu = menu
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView view: ReplyTextView, context: Context) -> CGSize? {
        let width = max(80, proposal.width ?? 640)
        guard let container = view.textContainer, let layout = view.layoutManager else { return nil }
        if container.size.width != width { container.size = NSSize(width: width, height: .greatestFiniteMagnitude) }
        layout.ensureLayout(for: container)
        let height = ceil(layout.usedRect(for: container).height)
        return CGSize(width: width, height: max(height, ceil(size * 1.3)))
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
    var extraMenu: [(String, () -> Void)] = []

    // Scrolling belongs to the transcript, not to this view.
    override func scrollWheel(with event: NSEvent) { nextResponder?.scrollWheel(with: event) }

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

    /// Plain text on the pasteboard alongside rich text, so pasting into a terminal or editor is clean.
    /// Table rows come out tab-separated, one row per line, so they paste into a spreadsheet.
    override func writeSelection(to board: NSPasteboard, types: [NSPasteboard.PasteboardType]) -> Bool {
        let range = selectedRange()
        guard range.length > 0, let storage = textStorage else { return false }
        let slice = storage.attributedSubstring(from: range)
        board.clearContents()
        board.writeObjects([slice])
        board.setString(Self.plain(slice), forType: .string)
        return true
    }

    static func plain(_ text: NSAttributedString) -> String {
        let ns = text.string as NSString
        var lines = [String](), row: (ObjectIdentifier, Int)?, cells = [String]()
        func flush() { if !cells.isEmpty { lines.append(cells.joined(separator: "\t")); cells = [] }; row = nil }
        var location = 0
        while location < ns.length {
            let paragraph = ns.paragraphRange(for: NSRange(location: location, length: 0))
            let line = ns.substring(with: paragraph).trimmingCharacters(in: .newlines)
            let style = text.attribute(.paragraphStyle, at: paragraph.location, effectiveRange: nil) as? NSParagraphStyle
            if let cell = style?.textBlocks.compactMap({ $0 as? NSTextTableBlock }).last {
                let key = (ObjectIdentifier(cell.table), cell.startingRow)
                if let current = row, current != key { flush() }
                row = key; cells.append(line)
            } else {
                // List markers are separated from the text by a layout tab; code keeps its own tabs.
                let code = text.attribute(.codeBlock, at: paragraph.location, effectiveRange: nil) != nil
                flush(); lines.append(code ? line : line.replacingOccurrences(of: "\t", with: " "))
            }
            location = NSMaxRange(paragraph)
        }
        flush()
        return lines.joined(separator: "\n")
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
            button.frame.origin = NSPoint(x: bounds.width - 28, y: rect.minY - 4)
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

final class CodeBlockMark: NSObject {
    let code: String
    init(_ code: String) { self.code = code }
}

extension NSAttributedString.Key {
    static let codeBlock = NSAttributedString.Key("OneCodeCodeBlock")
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
        builder.append(key.blocks, indent: 0, quote: nil, into: out)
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
                        attrs[.backgroundColor] = NSColor.labelColor.withAlphaComponent(0.075)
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

        mutating func append(_ blocks: [Markdown.Block], indent: CGFloat, quote: NSTextBlock?, into out: NSMutableAttributedString) {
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
                    out.append(line)
                case .paragraph(let text):
                    let line = inline(text, font: body, color: color)
                    line.append(NSAttributedString(string: "\n"))
                    line.addAttribute(.paragraphStyle, value: style(indent: indent, blocks: wrap), range: NSRange(location: 0, length: line.length))
                    out.append(line)
                case .code(let language, let code):
                    let block = NSTextBlock()
                    block.backgroundColor = NSColor.labelColor.withAlphaComponent(dark ? 0.07 : 0.045)
                    block.setWidth(12, type: .absoluteValueType, for: .padding)
                    block.setWidth(8, type: .absoluteValueType, for: .padding, edge: .minY)
                    block.setWidth(8, type: .absoluteValueType, for: .padding, edge: .maxY)
                    block.setWidth(0.5, type: .absoluteValueType, for: .border)
                    block.setBorderColor(NSColor.separatorColor)
                    block.setWidth(indent, type: .absoluteValueType, for: .margin, edge: .minX)
                    block.setWidth(10, type: .absoluteValueType, for: .margin, edge: .maxY)
                    let text = NSMutableAttributedString(string: code + "\n", attributes: [.font: mono, .foregroundColor: NSColor.labelColor,
                                                                                         .codeBlock: CodeBlockMark(code)])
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
                    let p = style(indent: 0, after: 0, blocks: [block] + wrap)
                    p.lineSpacing = 2
                    text.addAttribute(.paragraphStyle, value: p, range: NSRange(location: 0, length: text.length))
                    out.append(text)
                case .quote(let inner):
                    append(inner, indent: indent, quote: quoteBlock(), into: out)
                case .rule:
                    let b = NSTextBlock()
                    b.setWidth(1, type: .absoluteValueType, for: .border, edge: .maxY)
                    b.setBorderColor(NSColor.separatorColor, for: .maxY)
                    b.setWidth(10, type: .absoluteValueType, for: .margin, edge: .maxY)
                    let line = NSMutableAttributedString(string: "\n", attributes: [.font: NSFont.systemFont(ofSize: 4)])
                    line.addAttribute(.paragraphStyle, value: style(indent: indent, after: 0, blocks: [b]), range: NSRange(location: 0, length: 1))
                    out.append(line)
                case .image(let alt, let source):
                    let line = NSMutableAttributedString(string: "🖼 " + (alt.isEmpty ? (source as NSString).lastPathComponent : alt) + "\n",
                                                         attributes: [.font: body, .foregroundColor: NSColor.secondaryLabelColor])
                    line.addAttribute(.paragraphStyle, value: style(indent: indent, blocks: wrap), range: NSRange(location: 0, length: line.length))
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
                        var rest = item.blocks
                        // The first paragraph carries the marker on its first line.
                        if case .paragraph(let text) = rest.first {
                            rest.removeFirst()
                            let line = NSMutableAttributedString(string: bullet + "\t", attributes: [.font: body, .foregroundColor: NSColor.secondaryLabelColor])
                            line.append(inline(text, font: body, color: color))
                            line.append(NSAttributedString(string: "\n"))
                            line.addAttribute(.paragraphStyle, value: style(indent: inner, first: indent, after: 4, blocks: wrap, tabs: [inner]),
                                              range: NSRange(location: 0, length: line.length))
                            out.append(line)
                        } else {
                            let line = NSMutableAttributedString(string: bullet + "\n", attributes: [.font: body, .foregroundColor: NSColor.secondaryLabelColor])
                            line.addAttribute(.paragraphStyle, value: style(indent: indent, after: 2, blocks: wrap), range: NSRange(location: 0, length: line.length))
                            out.append(line)
                        }
                        append(rest, indent: inner, quote: quote, into: out)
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
                    for (r, cells) in ([header] + rows).enumerated() {
                        for column in 0..<table.numberOfColumns {
                            let cell = NSTextTableBlock(table: table, startingRow: r, rowSpan: 1, startingColumn: column, columnSpan: 1)
                            cell.setWidth(0.5, type: .absoluteValueType, for: .border)
                            cell.setBorderColor(NSColor.separatorColor)
                            cell.setWidth(8, type: .absoluteValueType, for: .padding)
                            cell.setWidth(5, type: .absoluteValueType, for: .padding, edge: .minY)
                            cell.setWidth(5, type: .absoluteValueType, for: .padding, edge: .maxY)
                            if r == 0 { cell.backgroundColor = NSColor.labelColor.withAlphaComponent(0.05) }
                            let font = r == 0 ? NSFont.systemFont(ofSize: size - 0.5, weight: .semibold) : NSFont.systemFont(ofSize: size - 0.5)
                            let text = inline(column < cells.count ? cells[column] : "", font: font, color: color)
                            text.append(NSAttributedString(string: "\n"))
                            let p = style(indent: 0, after: 0, blocks: [cell] + wrap)
                            let align = column < alignments.count ? alignments[column] : 0
                            p.alignment = align == 1 ? .center : align == 2 ? .right : .left
                            text.addAttribute(.paragraphStyle, value: p, range: NSRange(location: 0, length: text.length))
                            out.append(text)
                        }
                    }
                    // Breathing room below the table (table margins are not drawn by TextKit).
                    out.append(NSAttributedString(string: "\n", attributes: [.font: NSFont.systemFont(ofSize: 6),
                                                                              .paragraphStyle: style(indent: indent, after: 0, blocks: wrap)]))
                }
            }
        }
    }
}
#endif
