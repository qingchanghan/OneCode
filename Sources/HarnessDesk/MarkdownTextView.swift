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
    @Environment(\.openLink) private var openLink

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
        view.clipsToBounds = true
        // Only the pointer cursor is forced here; web links add their own underline while file chips stay clean pills.
        view.linkTextAttributes = [.cursor: NSCursor.pointingHand]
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
        view.openLink = openLink
        context.coordinator.openLink = openLink
    }

    /// Measured once per width and content. Inside a VStack, SwiftUI also sends speculative probes
    /// (`width == 0`, `nil`, or `.infinity`): never let those overwrite `measuredWidth` or leave
    /// `textContainer.size.width` stuck at a tiny width (which caused narrow wrapping and text overlap).
    func sizeThatFits(_ proposal: ProposedViewSize, nsView view: ReplyTextView, context: Context) -> CGSize? {
        let raw = proposal.width
        let concrete: CGFloat? = (raw != nil && raw!.isFinite && raw! > 40) ? raw! : nil
        let fallback: CGFloat = view.measuredWidth ?? (view.bounds.width > 40 ? view.bounds.width : 724)
        let width = (max(80, concrete ?? fallback) * 2).rounded() / 2
        if let cached = view.measured[width], view.measuredKey == view.renderedKey {
            return CGSize(width: concrete ?? width, height: cached)
        }
        guard let container = view.textContainer, let layout = view.layoutManager else { return nil }
        let priorWidth = container.size.width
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
        if concrete != nil {
            view.measuredWidth = width
        } else if priorWidth > 40 && priorWidth.isFinite && container.size.width != priorWidth {
            container.size = NSSize(width: priorWidth, height: .greatestFiniteMagnitude)
        }
        return CGSize(width: concrete ?? width, height: height)
    }

    func makeCoordinator() -> Coordinator { Coordinator() }
    final class Coordinator: NSObject, NSTextViewDelegate {
        var openLink: ((String) -> Void)?
        func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
            (textView as? ReplyTextView)?.handledLinkInMouseDown = true
            let raw = (link as? URL)?.absoluteString ?? (link as? String) ?? ""
            guard !raw.isEmpty else { return false }
            if let openLink {
                openLink(raw)
                return true
            }
            if let url = Self.webURL(raw) { NSWorkspace.shared.open(url) }
            return true
        }
        static func webURL(_ raw: String) -> URL? {
            let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: "<> \t\n"))
            let candidate = trimmed.lowercased().hasPrefix("www.") ? "https://" + trimmed : trimmed
            let url = URL(string: candidate) ?? candidate.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed).flatMap(URL.init(string:))
            guard let url, ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") else { return nil }
            return url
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
    var openLink: ((String) -> Void)?
    var handledLinkInMouseDown = false

    // Scrolling belongs to the transcript, not to this view.
    override func scrollWheel(with event: NSEvent) { nextResponder?.scrollWheel(with: event) }

    /// AppKit's NSTextView skips `clickedOnLink` on a 1–3 pt trackpad micro-jiggle or when clicking
    /// an inline image attachment (the file-chip `📄` icon). Catch clean single-clicks on links here
    /// without interfering with drag-to-select.
    override func mouseDown(with event: NSEvent) {
        let downPt = convert(event.locationInWindow, from: nil)
        let downLink = linkAt(downPt)
        handledLinkInMouseDown = false
        super.mouseDown(with: event)
        guard !handledLinkInMouseDown, let downLink, selectedRange().length == 0 else { return }
        let upLoc = window?.mouseLocationOutsideOfEventStream ?? event.locationInWindow
        let upPt = convert(upLoc, from: nil)
        if hypot(upPt.x - downPt.x, upPt.y - downPt.y) <= 6 {
            if let openLink { openLink(downLink) }
            else if let url = SelectableMarkdown.Coordinator.webURL(downLink) { NSWorkspace.shared.open(url) }
        }
    }

    private func linkAt(_ point: NSPoint) -> String? {
        guard let storage = textStorage, let layout = layoutManager, let container = textContainer, storage.length > 0 else { return nil }
        let local = NSPoint(x: point.x - textContainerOrigin.x, y: point.y - textContainerOrigin.y)
        var fraction: CGFloat = 0
        let idx = layout.characterIndex(for: local, in: container, fractionOfDistanceBetweenInsertionPoints: &fraction)
        for probe in [idx, max(0, idx - 1)] where probe < storage.length {
            let glyph = layout.glyphIndexForCharacter(at: probe)
            let rect = layout.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: container)
            guard rect.insetBy(dx: -5, dy: -3).contains(local) else { continue }
            if let val = storage.attribute(.link, at: probe, effectiveRange: nil) {
                if let url = val as? URL { return url.absoluteString }
                if let s = val as? String, !s.isEmpty { return s }
            }
        }
        return nil
    }

    // MARK: table row hover

    private var hoverRow: NSRect? { didSet { if oldValue != hoverRow { needsDisplay = true } } }
    private var tracking: NSTrackingArea?
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        addTrackingArea(area); tracking = area
    }
    private var hoverCodeRects = [(NSRect, NSButton, Bool)]()
    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        hoverRow = nil
        updateHoverButtons(at: nil)
    }
    override func mouseMoved(with event: NSEvent) {
        super.mouseMoved(with: event)
        let pt = convert(event.locationInWindow, from: nil)
        hoverRow = tableRow(at: pt)
        updateHoverButtons(at: pt)
    }
    private func updateHoverButtons(at point: NSPoint?) {
        for (rect, button, compact) in hoverCodeRects where compact {
            button.isHidden = point.map { !rect.contains($0) } ?? true
        }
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
                var piece = ns.substring(with: run)
                    .replacingOccurrences(of: "\n", with: "")
                    .replacingOccurrences(of: "\u{2028}", with: "，")
                    .replacingOccurrences(of: "\u{2060}", with: "")
                    .replacingOccurrences(of: "\u{00A0}", with: " ")
                guard !piece.isEmpty else { return }
                let font = attrs[.font] as? NSFont
                let traits = font?.fontDescriptor.symbolicTraits ?? []
                if font?.isFixedPitch == true && attrs[.mdFileChip] == nil {
                    piece = "`" + piece + "`"
                } else {
                    if traits.contains(.italic) { piece = "*" + piece + "*" }
                    if (attrs[.mdStrong] != nil || traits.contains(.bold)) && !plainBold { piece = "**" + piece + "**" }
                    if attrs[.strikethroughStyle] != nil { piece = "~~" + piece + "~~" }
                }
                if let link = attrs[.link] {
                    let url = (link as? URL)?.absoluteString ?? (link as? String) ?? ""
                    let cleanRun = ns.substring(with: run).replacingOccurrences(of: "\u{2060}", with: "").replacingOccurrences(of: "\u{00A0}", with: " ")
                    if !url.isEmpty && url != cleanRun { piece = "[" + piece + "](" + url + ")" }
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
        // Helper: vertically centres a chip around the actual glyph baseline (excluding lineSpacing,
        // which Cocoa adds below the baseline — anchoring to rect.maxY used to drop chips downward like an ugly shadow).
        func chipRect(for part: NSRange, lineRect: NSRect, font: NSFont, padX: CGFloat, padY: CGFloat) -> NSRect {
            let bounds = layout.boundingRect(forGlyphRange: part, in: container)
            let baseline = lineRect.minY + layout.location(forGlyphAt: part.location).y
            let top = baseline - font.ascender - padY
            let height = ceil(font.ascender - font.descender) + padY * 2
            return NSRect(x: bounds.minX - padX, y: top, width: bounds.width + padX * 2, height: height)
                .offsetBy(dx: self.textContainerOrigin.x, dy: self.textContainerOrigin.y)
        }
        // Inline code: a quiet, tightly centred chip around the glyphs of each line.
        storage.enumerateAttribute(.inlineCode, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard value != nil else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            let font = storage.attribute(.font, at: range.location, effectiveRange: nil) as? NSFont ?? .monospacedSystemFont(ofSize: 12, weight: .regular)
            layout.enumerateLineFragments(forGlyphRange: glyphs) { lineRect, _, _, lineGlyphs, _ in
                let part = NSIntersectionRange(lineGlyphs, glyphs)
                guard part.length > 0 else { return }
                let chip = chipRect(for: part, lineRect: lineRect, font: font, padX: 3, padY: 1.5)
                NSColor.labelColor.withAlphaComponent(dark ? 0.075 : 0.048).setFill()
                NSBezierPath(roundedRect: chip, xRadius: 4, yRadius: 4).fill()
            }
        }
        // Local file links: one soft rounded chip wrapping the document icon and file name together.
        storage.enumerateAttribute(.mdFileChip, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard value != nil else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            let font = storage.attribute(.font, at: NSMaxRange(range) - 1, effectiveRange: nil) as? NSFont ?? .systemFont(ofSize: 12.5)
            layout.enumerateLineFragments(forGlyphRange: glyphs) { lineRect, _, _, lineGlyphs, _ in
                let part = NSIntersectionRange(lineGlyphs, glyphs)
                guard part.length > 0 else { return }
                let chip = chipRect(for: part, lineRect: lineRect, font: font, padX: 4, padY: 1.5)
                Theme.inkNS.withAlphaComponent(dark ? 0.14 : 0.07).setFill()
                NSBezierPath(roundedRect: chip, xRadius: 5, yRadius: 5).fill()
            }
        }
        // Grade pills (低 / 中 / 较高) inside tables: soft tinted pill behind the coloured word.
        storage.enumerateAttribute(.levelBadge, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard let bg = value as? NSColor else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            let font = storage.attribute(.font, at: range.location, effectiveRange: nil) as? NSFont ?? .systemFont(ofSize: 12, weight: .medium)
            layout.enumerateLineFragments(forGlyphRange: glyphs) { lineRect, _, _, lineGlyphs, _ in
                let part = NSIntersectionRange(lineGlyphs, glyphs)
                guard part.length > 0 else { return }
                let pill = chipRect(for: part, lineRect: lineRect, font: font, padX: 6, padY: 1.5)
                bg.setFill()
                NSBezierPath(roundedRect: pill, xRadius: 5, yRadius: 5).fill()
            }
        }
        if let hoverRow {
            Theme.inkNS.withAlphaComponent(dark ? 0.10 : 0.05).setFill()
            hoverRow.insetBy(dx: 1, dy: 0.5).fill()
        }
        // Horizontal rules (`---`): TextKit ignores plain NSTextBlock borders, so draw them here cleanly.
        storage.enumerateAttribute(.mdRule, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard value != nil else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            guard glyphs.location != NSNotFound, glyphs.length > 0 else { return }
            let rect = layout.lineFragmentRect(forGlyphAt: glyphs.location, effectiveRange: nil)
                .offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
            let style = storage.attribute(.paragraphStyle, at: range.location, effectiveRange: nil) as? NSParagraphStyle
            let left = style?.headIndent ?? 0
            let y = floor(rect.minY + 4) + 0.5
            NSColor.labelColor.withAlphaComponent(dark ? 0.16 : 0.12).setFill()
            NSRect(x: textContainerOrigin.x + left, y: y, width: max(20, container.size.width - left), height: 1).fill()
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
        // Tables: one rounded card around all the cells, soft header tint and subtle zebra rows.
        var tables = [ObjectIdentifier: (frame: NSRect, header: NSRect, zebra: [Int: NSRect])]()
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
                var entry = tables[ObjectIdentifier(mark)] ?? (.null, .null, [:])
                entry.frame = entry.frame.union(bounds)
                if storage.attribute(.tableHeader, at: paragraph.location, effectiveRange: nil) != nil {
                    entry.header = entry.header.union(bounds)
                } else if cell.startingRow > 0 && cell.startingRow.isMultiple(of: 2) {
                    entry.zebra[cell.startingRow] = (entry.zebra[cell.startingRow] ?? .null).union(bounds)
                }
                tables[ObjectIdentifier(mark)] = entry
            }
            _ = style
        }
        for entry in tables.values where !entry.frame.isNull {
            let card = entry.frame.offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y).insetBy(dx: 0.5, dy: 0.5)
            let path = NSBezierPath(roundedRect: card, xRadius: 10, yRadius: 10)
            NSGraphicsContext.saveGraphicsState(); path.addClip()
            if !entry.header.isNull {
                NSColor.labelColor.withAlphaComponent(dark ? 0.055 : 0.032).setFill()
                entry.header.offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y).fill()
            }
            NSColor.labelColor.withAlphaComponent(dark ? 0.024 : 0.014).setFill()
            for rowRect in entry.zebra.values where !rowRect.isNull {
                rowRect.offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y).fill()
            }
            NSGraphicsContext.restoreGraphicsState()
            NSColor.labelColor.withAlphaComponent(dark ? 0.13 : 0.09).setStroke(); path.lineWidth = 0.8; path.stroke()
            if SnapshotTour.requested { print("tour table", Int(card.minX), Int(card.minY), Int(card.width), Int(card.height), "header h", Int(entry.header.height)) }
        }
        storage.enumerateAttribute(.codeBlock, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard let mark = value as? CodeBlockMark else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            // Used rects exclude paragraph spacing, which TextKit drops after the last paragraph of the text.
            var box = NSRect.null
            layout.enumerateLineFragments(forGlyphRange: glyphs) { _, used, _, _, _ in box = box.union(used) }
            guard !box.isNull else { return }
            let style = storage.attribute(.paragraphStyle, at: range.location, effectiveRange: nil) as? NSParagraphStyle
            let left = max(0, (style?.headIndent ?? 14) - 14)
            if mark.compact {
                // Single-line untagged code block: compact rounded strip, no header bar, hover-only copy (Item 18).
                let panel = NSRect(x: left, y: box.minY - 8, width: container.size.width - left, height: box.height + 16)
                    .offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
                let path = NSBezierPath(roundedRect: panel, xRadius: 8, yRadius: 8)
                NSColor.labelColor.withAlphaComponent(dark ? 0.065 : 0.035).setFill(); path.fill()
                NSColor.labelColor.withAlphaComponent(dark ? 0.12 : 0.08).setStroke(); path.lineWidth = 0.6; path.stroke()
            } else {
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
    }

    // MARK: code copy buttons

    private var copyButtons = [NSButton]()
    private var lastButtonKey: MarkdownAttributed.Key?
    private var lastButtonWidth: CGFloat = -1
    override func layout() {
        if bounds.width > 40, let container = textContainer, abs(container.size.width - bounds.width) > 0.5 {
            container.size = NSSize(width: bounds.width, height: .greatestFiniteMagnitude)
            layoutManager?.ensureLayout(for: container)
        }
        super.layout()
        placeCopyButtons()
    }
    override func setFrameSize(_ size: NSSize) {
        super.setFrameSize(size)
        if size.width > 40, let container = textContainer, abs(container.size.width - size.width) > 0.5 {
            container.size = NSSize(width: size.width, height: .greatestFiniteMagnitude)
            layoutManager?.ensureLayout(for: container)
            needsDisplay = true
        }
        placeCopyButtons()
    }

    /// A small copy button on the top-right of each code block, as before the switch to one text view.
    func placeCopyButtons() {
        let w = bounds.width.rounded()
        if lastButtonKey == renderedKey && lastButtonWidth == w { return }
        lastButtonKey = renderedKey; lastButtonWidth = w
        guard let storage = textStorage, let layout = layoutManager, let container = textContainer else { return }
        var marks = [(NSRange, CodeBlockMark)]()
        storage.enumerateAttribute(.codeBlock, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            if let mark = value as? CodeBlockMark { marks.append((range, mark)) }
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
        hoverCodeRects.removeAll()
        for (index, (range, mark)) in marks.enumerated() {
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            let rect = layout.boundingRect(forGlyphRange: glyphs, in: container)
            let button = copyButtons[index]
            button.identifier = NSUserInterfaceItemIdentifier(mark.code)
            var used = NSRect.null
            layout.enumerateLineFragments(forGlyphRange: glyphs) { _, u, _, _, _ in used = used.union(u) }
            let box = used.isNull ? rect : used
            let style = storage.attribute(.paragraphStyle, at: range.location, effectiveRange: nil) as? NSParagraphStyle
            let left = max(0, (style?.headIndent ?? 14) - 14)
            if mark.compact {
                let panel = NSRect(x: left, y: box.minY - 8, width: container.size.width - left, height: box.height + 16)
                    .offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
                button.frame.origin = NSPoint(x: bounds.width - 28, y: panel.midY - 11)
                button.isHidden = true
                hoverCodeRects.append((panel, button, true))
            } else {
                let panel = NSRect(x: left, y: box.minY - 10 - 28, width: container.size.width - left, height: box.height + 48)
                    .offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
                button.frame.origin = NSPoint(x: bounds.width - 30, y: box.minY - 10 - 28 + 3)
                button.isHidden = false
                hoverCodeRects.append((panel, button, false))
            }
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
    /// Single-line untagged blocks skip the header bar and reveal copy only on hover (Item 18).
    let compact: Bool
    init(_ code: String, language: String = "") {
        self.code = code; self.language = language
        let untagged = language.isEmpty || ["text", "plain", "plaintext"].contains(language.lowercased())
        self.compact = untagged && !code.contains("\n")
    }
}

extension NSAttributedString.Key {
    static let codeBlock = NSAttributedString.Key("OneCodeCodeBlock")
    static let tableFrame = NSAttributedString.Key("OneCodeTableFrame")
    static let quoteBlock = NSAttributedString.Key("OneCodeQuote")
    static let mdRule = NSAttributedString.Key("OneCodeRule")
    static let tableHeader = NSAttributedString.Key("OneCodeTableHeader")
    static let inlineCode = NSAttributedString.Key("OneCodeInlineCode")
    static let levelBadge = NSAttributedString.Key("OneCodeLevelBadge")
    /// Strong emphasis (rendered as Semibold/Medium rather than heavy Bold); restored as ** on copy.
    static let mdStrong = NSAttributedString.Key("OneCodeMarkdownStrong")
    /// A file link shown as a pill; copied back as a plain link, not code.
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

    private static let rxLinkStrip = try! NSRegularExpression(pattern: #"\[([^\]]+)\]\([^)]+\)"#)
    private static let rxFastDelta = try! NSRegularExpression(pattern: #"^快\s*[\d.]+\s*%"#)
    private static let rxSlowDelta = try! NSRegularExpression(pattern: #"^慢\s*[\d.]+\s*%"#)
    private static let rxNumericCell = try! NSRegularExpression(pattern: #"^[-+−~≈]?[\d.,]+\s*(?:%|ms|s|x|×|GB|MB|KB|K|M|B|tok/s)?(?:\s*(?:→|->)\s*[-+−~≈]?[\d.,]+\s*(?:%|ms|s|x|×|GB|MB|KB|K|M|B|tok/s)?)?(?:\s*\([+-−]?[\d.]+%?\))?$"#)
    private static let rxMultiSpace = try! NSRegularExpression(pattern: #" {2,}"#)
    private static var docIcons = [String: NSImage]()
    private static func docIcon(pointSize: CGFloat, dark: Bool) -> NSImage? {
        let key = "\(Int(pointSize * 2))-\(dark)"
        if let hit = docIcons[key] { return hit }
        let iconTint = dark ? NSColor(red: 0.56, green: 0.63, blue: 0.90, alpha: 0.85)
                            : NSColor(red: 0.20, green: 0.24, blue: 0.42, alpha: 0.78)
        let img = NSImage(systemSymbolName: "doc.text", accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: pointSize, weight: .regular)
                .applying(.init(paletteColors: [iconTint])))
        if let img { docIcons[key] = img }
        return img
    }

    /// Display width of a cell: CJK counts double, Markdown syntax does not count.
    static func displayWidth(_ text: String) -> Int {
        var plain = text.replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "`", with: "")
        if plain.contains("](") {
            plain = rxLinkStrip.stringByReplacingMatches(in: plain, range: NSRange(plain.startIndex..., in: plain), withTemplate: "$1")
        }
        return plain.unicodeScalars.reduce(0) { $0 + ($1.value > 0x2E80 ? 2 : 1) }
    }

    /// Percentage width per column from its content:
    /// - short columns (all cells ≤ 6 Chinese chars / 12 display units, e.g. 成本: 低/中/较高) shrink tightly to fit;
    /// - column 0 never takes more than 28 % when other columns exist;
    /// - wider columns share the remaining width proportionally to their content.
    static func columnShares(_ rows: [[String]], columns: Int) -> [Double] {
        guard columns > 0 else { return [] }
        if columns == 1 { return [100] }
        let widths = (0..<columns).map { c in
            rows.map { c < $0.count ? displayWidth($0[c].trimmingCharacters(in: .whitespaces)) : 0 }.max() ?? 0
        }
        let compact = widths.map { $0 <= 12 }
        var shares = [Double](repeating: 0, count: columns)
        let hasWide = compact.contains(false)
        if hasWide {
            var used = 0.0
            for c in 0..<columns where compact[c] {
                // Just enough room for the text plus cell padding, never a third of the table.
                let pct = min(max(Double(widths[c]) * 1.1 + 4.0, 8.0), 17.0)
                shares[c] = pct; used += pct
            }
            let remaining = max(20.0, 100.0 - used)
            let wideTotal = (0..<columns).filter { !compact[$0] }.reduce(0.0) { $0 + Double(min(max(widths[$1], 12), 110)) }
            for c in 0..<columns where !compact[c] {
                shares[c] = remaining * Double(min(max(widths[c], 12), 110)) / max(wideTotal, 1)
            }
        } else {
            let total = widths.reduce(0.0) { $0 + Double(max($1, 4)) }
            shares = widths.map { Double(max($0, 4)) / max(total, 1) * 100.0 }
        }
        // Guarantee every column has enough share for its longest unbreakable Latin token (so e.g. "Draft decode 1" never splits "decode").
        let maxWords = (0..<columns).map { c in
            rows.flatMap { r -> [Int] in
                guard c < r.count else { return [] }
                let clean = r[c].replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "`", with: "")
                return clean.split(whereSeparator: { $0 == " " || $0 == "/" || $0 == "，" || $0 == "," }).map { displayWidth(String($0)) }
            }.max() ?? 0
        }
        for c in 0..<columns {
            let floorPct = min(24.0, max(10.0, Double(maxWords[c]) * 1.9 + 8.0))
            if shares[c] < floorPct { shares[c] = floorPct }
        }
        if shares[0] > 30 {
            let spare = shares[0] - 30
            shares[0] = 30
            let rest = shares.dropFirst().reduce(0, +)
            for i in 1..<columns { shares[i] += spare * shares[i] / max(rest, 1) }
        }
        let sum = shares.reduce(0, +)
        return sum > 0 ? shares.map { $0 / sum * 100.0 } : Array(repeating: 100.0 / Double(columns), count: columns)
    }

    static func levelBadge(_ text: String, dark: Bool) -> (fg: NSColor, bg: NSColor)? {
        let clean = text.replacingOccurrences(of: "**", with: "").trimmingCharacters(in: .whitespaces)
        switch clean {
        case "低", "较低", "小", "否", "✅", "通过", "正常", "推荐":
            let fg = dark ? NSColor(red: 0.42, green: 0.82, blue: 0.54, alpha: 1) : NSColor(red: 0.08, green: 0.52, blue: 0.25, alpha: 1)
            return (fg, fg.withAlphaComponent(dark ? 0.16 : 0.11))
        case "中", "中等", "一般", "待定":
            let fg = dark ? NSColor(red: 0.95, green: 0.72, blue: 0.35, alpha: 1) : NSColor(red: 0.74, green: 0.42, blue: 0.02, alpha: 1)
            return (fg, fg.withAlphaComponent(dark ? 0.16 : 0.11))
        case "高", "较高", "大", "❌", "失败", "阻塞", "Blocking":
            let fg = dark ? NSColor(red: 0.95, green: 0.46, blue: 0.46, alpha: 1) : NSColor(red: 0.78, green: 0.15, blue: 0.15, alpha: 1)
            return (fg, fg.withAlphaComponent(dark ? 0.16 : 0.10))
        default: return nil
        }
    }

    /// Speedup / regression cell colouring: "快 x%" green, "慢 x%" red (Item 16).
    static func deltaColor(_ text: String, dark: Bool) -> NSColor? {
        let clean = text.replacingOccurrences(of: "**", with: "").trimmingCharacters(in: .whitespaces)
        guard clean.hasPrefix("快") || clean.hasPrefix("慢") else { return nil }
        let range = NSRange(clean.startIndex..., in: clean)
        if rxFastDelta.firstMatch(in: clean, range: range) != nil {
            return dark ? NSColor(red: 0.42, green: 0.82, blue: 0.54, alpha: 1) : NSColor(red: 0.08, green: 0.52, blue: 0.25, alpha: 1)
        }
        if rxSlowDelta.firstMatch(in: clean, range: range) != nil {
            return dark ? NSColor(red: 0.95, green: 0.46, blue: 0.46, alpha: 1) : NSColor(red: 0.78, green: 0.15, blue: 0.15, alpha: 1)
        }
        return nil
    }

    /// Long first-column cells like "12 月 2 日，随机 token，固定输入 65,536 tokens" split cleanly
    /// into a primary headline + muted smaller subtitle on the next line (Item 16).
    static func splitColumnZero(_ text: String) -> (lead: String, detail: String)? {
        guard displayWidth(text) > 20, !text.contains("\n"), !text.contains("](") else { return nil }
        for sep in ["，", ", "] {
            if let range = text.range(of: sep) {
                let lead = String(text[..<range.lowerBound]).trimmingCharacters(in: .whitespaces)
                let detail = String(text[range.upperBound...]).trimmingCharacters(in: .whitespaces)
                let w = displayWidth(lead)
                if w >= 4 && w <= 22 && !detail.isEmpty { return (lead, detail) }
            }
        }
        return nil
    }

    private struct Builder {
        let size: CGFloat
        let dark: Bool
        var body: NSFont { .systemFont(ofSize: size) }
        var mono: NSFont { .monospacedSystemFont(ofSize: size - 1, weight: .regular) }

        func style(indent: CGFloat, first: CGFloat? = nil, before: CGFloat = 0, after: CGFloat = 14,
                   blocks: [NSTextBlock] = [], tabs: [CGFloat] = []) -> NSMutableParagraphStyle {
            let p = NSMutableParagraphStyle()
            // Generous ~1.62x visual line height for comfortable Chinese/Latin Markdown reading.
            p.lineSpacing = size * 0.52
            p.paragraphSpacing = after
            p.paragraphSpacingBefore = before
            p.headIndent = indent
            p.firstLineHeadIndent = first ?? indent
            p.textBlocks = blocks
            p.tabStops = tabs.map { NSTextTab(textAlignment: .left, location: $0) }
            return p
        }

        func inline(_ text: String, font: NSFont, color: NSColor = .labelColor, strongWeight: NSFont.Weight = .semibold) -> NSMutableAttributedString {
            let source = Markdown.inline(text)
            let out = NSMutableAttributedString()
            for run in source.runs {
                var piece = String(source[run.range].characters)
                var f = font
                var attrs: [NSAttributedString.Key: Any] = [.foregroundColor: color]
                if let intent = run.inlinePresentationIntent {
                    if intent.contains(.code) {
                        f = .monospacedSystemFont(ofSize: font.pointSize - 0.5, weight: .regular)
                        attrs[.inlineCode] = true   // drawn as a rounded chip by ReplyTextView
                        // URLs inside inline code (`https://...`) stay clickable (Item 9).
                        let trimmedCode = piece.trimmingCharacters(in: .whitespacesAndNewlines)
                        if (trimmedCode.hasPrefix("https://") || trimmedCode.hasPrefix("http://")),
                           !trimmedCode.contains(" "), let url = URL(string: trimmedCode), url.host != nil {
                            attrs[.link] = url
                            attrs[.foregroundColor] = Theme.inkNS
                        }
                    } else if intent.contains(.stronglyEmphasized) {
                        // PingFang Bold (700) looks heavy black in Chinese prose; use Semibold (600) or Medium (500).
                        f = .systemFont(ofSize: font.pointSize, weight: strongWeight)
                        attrs[.mdStrong] = true
                    }
                    if intent.contains(.emphasized) {
                        f = NSFontManager.shared.convert(f, toHaveTrait: .italicFontMask)
                    }
                    if intent.contains(.strikethrough) { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
                }
                if let link = run.link {
                    attrs[.link] = link
                    if ["http", "https", "mailto"].contains(link.scheme?.lowercased() ?? "") {
                        attrs[.foregroundColor] = Theme.inkNS
                        attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
                        attrs[.underlineColor] = Theme.inkNS.withAlphaComponent(0.30)
                    } else {
                        // Local file references: one unbreakable soft chip in sans-serif (Item 15), no underline.
                        // Glue any preceding "· " separator to this chip so "·" never strands at the end of a line.
                        if out.string.hasSuffix("· ") {
                            out.replaceCharacters(in: NSRange(location: out.length - 1, length: 1), with: "\u{00A0}\u{2060}")
                        } else if out.string.hasSuffix("·") {
                            out.append(NSAttributedString(string: "\u{2060}", attributes: [.font: font]))
                        }
                        f = .systemFont(ofSize: font.pointSize - 0.5, weight: .regular)
                        attrs[.foregroundColor] = Theme.inkNS
                        attrs[.mdFileChip] = true
                        // Collapse stray double spaces (e.g. "SBO  调度代码").
                        let cleaned = piece.contains("  ")
                            ? MarkdownAttributed.rxMultiSpace.stringByReplacingMatches(in: piece, range: NSRange(piece.startIndex..., in: piece), withTemplate: " ")
                            : piece
                        if cleaned.count <= 30 {
                            // Word joiner keeps short CJK/Latin file chips on one line as a single unit.
                            piece = cleaned.map { $0 == " " ? "\u{00A0}" : String($0) }.joined(separator: "\u{2060}")
                        } else {
                            piece = cleaned
                        }
                        if let symbol = MarkdownAttributed.docIcon(pointSize: font.pointSize - 2, dark: dark) {
                            let attachment = NSTextAttachment()
                            attachment.image = symbol
                            attachment.bounds = NSRect(x: 0, y: floor((f.capHeight - symbol.size.height) / 2),
                                                       width: symbol.size.width, height: symbol.size.height)
                            let icon = NSMutableAttributedString(attachment: attachment)
                            icon.append(NSAttributedString(string: "\u{2060}\u{00A0}\u{2060}"))
                            icon.addAttributes([.mdSkip: true, .mdFileChip: true, .link: link, .font: f],
                                               range: NSRange(location: 0, length: icon.length))
                            out.append(icon)
                        }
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
                    // H3/H4 at least 16 pt with generous top breathing room (Item 10).
                    let floorSize: CGFloat = level == 1 ? 20 : level == 2 ? 18 : 16
                    let scale: CGFloat = [1: 1.48, 2: 1.32, 3: 1.24][level] ?? 1.23
                    let font = NSFont.systemFont(ofSize: max(size * scale, floorSize), weight: .semibold)
                    let line = inline(title, font: font, color: color)
                    line.append(NSAttributedString(string: "\n"))
                    line.addAttribute(.paragraphStyle, value: style(indent: indent, before: index == 0 ? 0 : (level <= 2 ? 18 : 14), after: 6, blocks: wrap),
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
                    let mark = CodeBlockMark(code, language: language)
                    let text = NSMutableAttributedString(string: code + "\n", attributes: [.font: mono, .foregroundColor: NSColor.labelColor,
                                                                                         .codeBlock: mark])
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
                    // The panel itself is drawn by ReplyTextView; compact single-line blocks omit the header padding.
                    let lines = (code as NSString).components(separatedBy: "\n").count
                    var offset = 0
                    for (n, line) in (code + "\n").split(separator: "\n", omittingEmptySubsequences: false).dropLast().enumerated() {
                        let before: CGFloat = n == 0 ? (mark.compact ? 12 : 42) : 0
                        let after: CGFloat = n == lines - 1 ? (mark.compact ? 16 : 20) : 0
                        let p = style(indent: indent + 14, before: before, after: after, blocks: wrap)
                        p.tailIndent = mark.compact ? -32 : -14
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
                    // Use a zero-width space so TextKit always allocates a glyph and trailing-\n trimming keeps it.
                    let line = NSMutableAttributedString(string: "\u{200B}\n", attributes: [
                        .font: NSFont.systemFont(ofSize: 8), .mdRule: true, .mdRaw: lead + "---"
                    ])
                    line.addAttribute(.paragraphStyle, value: style(indent: indent, before: 8, after: 14, blocks: wrap),
                                      range: NSRange(location: 0, length: line.length))
                    out.append(line)
                case .image(let alt, let source):
                    let line = NSMutableAttributedString(string: "🖼 " + (alt.isEmpty ? (source as NSString).lastPathComponent : alt) + "\n",
                                                         attributes: [.font: body, .foregroundColor: NSColor.secondaryLabelColor])
                    line.addAttribute(.paragraphStyle, value: style(indent: indent, blocks: wrap), range: NSRange(location: 0, length: line.length))
                    line.addAttribute(.mdRaw, value: lead + "![" + alt + "](" + source + ")", range: NSRange(location: 0, length: line.length))
                    out.append(line)
                case .codeComments(let comments):
                    for c in comments {
                        let head = (c.severity.map { "[\($0)] " } ?? "") + c.cleanTitle + " (" + c.shortLocation + ")\n"
                        let line = NSMutableAttributedString(string: head, attributes: [.font: body, .foregroundColor: color])
                        line.addAttribute(.paragraphStyle, value: style(indent: indent, after: 4, blocks: wrap), range: NSRange(location: 0, length: line.length))
                        out.append(line)
                    }
                case .visualize(let title, let path, _):
                    let line = NSMutableAttributedString(string: "✦ " + title + "\n", attributes: [.font: body, .foregroundColor: Theme.inkNS])
                    line.addAttribute(.paragraphStyle, value: style(indent: indent, after: 6, blocks: wrap), range: NSRange(location: 0, length: line.length))
                    line.addAttribute(.mdRaw, value: "[\(title)](\(path))", range: NSRange(location: 0, length: line.length))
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
                        // The first paragraph carries the marker on its first line; continuation lines
                        // inside the same item align cleanly under the text column (`inner`), not under the number.
                        if case .paragraph(let text) = rest.first {
                            rest.removeFirst()
                            let sublines = text.components(separatedBy: "\n")
                            for (subIdx, subtext) in sublines.enumerated() {
                                let isLastSub = subIdx == sublines.count - 1
                                let line = NSMutableAttributedString()
                                if subIdx == 0 {
                                    line.append(NSAttributedString(string: bullet + "\t",
                                                                   attributes: [.font: body, .foregroundColor: NSColor.secondaryLabelColor, .mdSkip: true]))
                                }
                                line.append(inline(subtext, font: body, color: color))
                                line.append(NSAttributedString(string: "\n"))
                                let p = style(indent: inner, first: subIdx == 0 ? indent : inner,
                                              after: isLastSub ? 8 : 4, blocks: wrap, tabs: subIdx == 0 ? [inner] : [])
                                let all = NSRange(location: 0, length: line.length)
                                line.addAttribute(.paragraphStyle, value: p, range: all)
                                line.addAttribute(.mdPrefix, value: subIdx == 0 ? (lead + source + check) : continuation, range: all)
                                line.addAttribute(.mdList, value: true, range: all)
                                out.append(line)
                            }
                        } else {
                            let line = NSMutableAttributedString(string: bullet + "\n", attributes: [.font: body, .foregroundColor: NSColor.secondaryLabelColor,
                                                                                                    .mdSkip: true, .mdPrefix: lead + source + check, .mdList: true])
                            line.addAttribute(.paragraphStyle, value: style(indent: indent, after: 4, blocks: wrap), range: NSRange(location: 0, length: line.length))
                            out.append(line)
                        }
                        append(rest, indent: inner, quote: quote, lead: continuation, inList: true, into: out)
                    }
                    if let last = out.string.last, last == "\n", out.length > 0 {
                        // Breathing room after the whole list.
                        var range = NSRange()
                        if let p = out.attribute(.paragraphStyle, at: out.length - 1, effectiveRange: &range) as? NSParagraphStyle,
                           let copy = p.mutableCopy() as? NSMutableParagraphStyle {
                            copy.paragraphSpacing = max(copy.paragraphSpacing, 14)
                            out.addAttribute(.paragraphStyle, value: copy, range: range)
                        }
                    }
                case .table(let header, let alignments, let rows):
                    let table = NSTextTable()
                    table.numberOfColumns = max(1, header.count)
                    table.collapsesBorders = true
                    table.layoutAlgorithm = .fixedLayoutAlgorithm
                    table.setValue(100, type: .percentageValueType, for: .width)
                    table.setWidth(indent, type: .absoluteValueType, for: .margin, edge: .minX)
                    table.setWidth(10, type: .absoluteValueType, for: .margin, edge: .maxY)
                    // Numeric & comparison columns (e.g. "97.32% → 97.28%", "40.46 ms") use tabular digits.
                    let numeric = (0..<table.numberOfColumns).map { column in
                        let values = rows.compactMap { column < $0.count ? $0[column].trimmingCharacters(in: .whitespaces) : nil }.filter { !$0.isEmpty }
                        return !values.isEmpty && values.allSatisfy {
                            MarkdownAttributed.rxNumericCell.firstMatch(in: $0, range: NSRange($0.startIndex..., in: $0)) != nil
                        }
                    }
                    // Hoist "≈" prefixes from numeric columns into the header so digits align cleanly (Item 16).
                    let hoistApprox = (0..<table.numberOfColumns).map { column in
                        numeric[column] && rows.contains { column < $0.count && $0[column].contains("≈") }
                    }
                    let mark = TableMark()
                    let all = [header] + rows
                    let widths = MarkdownAttributed.columnShares(all, columns: table.numberOfColumns)
                    for (r, cells) in all.enumerated() {
                        for column in 0..<table.numberOfColumns {
                            let cell = NSTextTableBlock(table: table, startingRow: r, rowSpan: 1, startingColumn: column, columnSpan: 1)
                            // Columns sized by their content, not split evenly.
                            cell.setValue(widths[column], type: .percentageValueType, for: .width)
                            // Light row lines only; the rounded frame is drawn around the whole table.
                            if r < all.count - 1 {
                                cell.setWidth(r == 0 ? 1.0 : 0.5, type: .absoluteValueType, for: .border, edge: .maxY)
                                cell.setBorderColor(NSColor.labelColor.withAlphaComponent(r == 0 ? (dark ? 0.14 : 0.10) : (dark ? 0.055 : 0.045)), for: .maxY)
                            }
                            cell.setWidth(12, type: .absoluteValueType, for: .padding)
                            cell.setWidth(7, type: .absoluteValueType, for: .padding, edge: .minY)
                            cell.setWidth(7, type: .absoluteValueType, for: .padding, edge: .maxY)

                            let number = r > 0 && numeric[column]
                            let font = r == 0 ? NSFont.systemFont(ofSize: size - 1, weight: .medium)
                                : number ? NSFont.monospacedDigitSystemFont(ofSize: size - 0.5, weight: .regular) : NSFont.systemFont(ofSize: size - 0.5)
                            var raw = column < cells.count ? cells[column].trimmingCharacters(in: .whitespaces) : ""
                            if raw.contains("<br") || raw.contains("<BR") {
                                raw = raw.replacingOccurrences(of: #"<br\s*/?>"#, with: "\u{2028}", options: [.regularExpression, .caseInsensitive])
                            }
                            if r == 0 && hoistApprox[column] && !raw.contains("≈") { raw += "（≈）" }
                            else if r > 0 && hoistApprox[column] { raw = raw.replacingOccurrences(of: "≈", with: "") }

                            let text: NSMutableAttributedString
                            if r > 0 && column == 0, let split = MarkdownAttributed.splitColumnZero(raw) {
                                text = inline(split.lead, font: font, color: color, strongWeight: .medium)
                                text.append(NSAttributedString(string: "\u{2028}", attributes: [.font: font]))
                                text.append(inline(split.detail, font: NSFont.systemFont(ofSize: size - 2), color: .secondaryLabelColor, strongWeight: .medium))
                            } else {
                                // Column 0 bold softens to Medium so the left column does not look heavy black.
                                text = inline(raw, font: font, color: r == 0 ? .secondaryLabelColor : color, strongWeight: column == 0 ? .medium : .semibold)
                            }
                            // Grades (低 / 中 / 较高) as pills; speedup/regression (快 x% / 慢 x%) in green/red (Item 16).
                            if r > 0, let badge = MarkdownAttributed.levelBadge(raw, dark: dark), text.length > 0 {
                                text.addAttributes([.foregroundColor: badge.fg, .levelBadge: badge.bg,
                                                    .font: NSFont.systemFont(ofSize: size - 1, weight: .medium)],
                                                   range: NSRange(location: 0, length: text.length))
                            } else if r > 0, let delta = MarkdownAttributed.deltaColor(raw, dark: dark), text.length > 0 {
                                text.addAttributes([.foregroundColor: delta,
                                                    .font: NSFont.monospacedDigitSystemFont(ofSize: size - 0.5, weight: .medium)],
                                                   range: NSRange(location: 0, length: text.length))
                            }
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
