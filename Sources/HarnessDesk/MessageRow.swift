import SwiftUI
import WebKit
import ImageIO
#if os(macOS)
import AppKit
#else
import UIKit
#endif

private struct ImageLoaderKey: EnvironmentKey {
    static let defaultValue: ((ImageReference) async throws -> ImageBytes)? = nil
}
private struct MainWidthKey: EnvironmentKey {
    static let defaultValue: CGFloat = 760
}
extension EnvironmentValues {
    var sessionImage: ((ImageReference) async throws -> ImageBytes)? {
        get { self[ImageLoaderKey.self] }
        set { self[ImageLoaderKey.self] = newValue }
    }
    /// Full width of the conversation pane so wide tables can expand beyond the reading column before scrolling.
    var transcriptMainWidth: CGFloat {
        get { self[MainWidthKey.self] }
        set { self[MainWidthKey.self] = newValue }
    }
}
/// Decoded attachment thumbnails, so a row scrolling back into view does not fetch again.
private final class ImageMemo: @unchecked Sendable {
    static let shared = ImageMemo()
    private final class Entry { let image: CGImage; let data: Data; init(_ i: CGImage, _ d: Data) { image = i; data = d } }
    private let cache: NSCache<NSString, Entry> = { let c = NSCache<NSString, Entry>(); c.countLimit = 60; return c }()
    func get(_ key: String) -> (CGImage, Data)? { cache.object(forKey: key as NSString).map { ($0.image, $0.data) } }
    func set(_ key: String, _ image: CGImage, _ data: Data) { cache.setObject(Entry(image, data), forKey: key as NSString) }
}

struct InlineImage: View {
    let reference: ImageReference
    /// Compact 72×72 right-aligned thumbnail for user-uploaded screenshots above the user bubble.
    var compact: Bool = false
    @Environment(\.sessionImage) private var load
    @State private var image: CGImage?
    @State private var original: Data?
    /// Only content-addressed attachments are shared (an index alone is not unique across conversations).
    private var memoKey: String? { reference.nativeId }
    @State private var issue: String?
    @State private var retry = 0
    @State private var zoomed = false
    @Environment(\.colorScheme) private var scheme

    private var caption: String? {
        if compact { return nil }
        let name = reference.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let generic = name.isEmpty || ["image.png", "image.jpg", "image.webp", "图片", "attachment"].contains(name.lowercased())
        if !generic { return name }
        if let image { return "\(image.width) × \(image.height)" }
        return nil
    }

    var body: some View {
        Group {
            if let image {
                let size = compact ? CGSize(width: 72, height: 72) : InlineImageSize.fit(width: image.width, height: image.height)
                VStack(alignment: .leading, spacing: 4) {
                    Button { zoomed = true } label: {
                        Image(decorative: image, scale: 1).resizable().scaledToFill()
                            .frame(width: size.width, height: size.height)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 1) }
                    }.buttonStyle(.plain).accessibilityLabel(reference.name).help("点按放大查看")
                    if let caption {
                        Text(verbatim: caption).font(.system(size: 11)).foregroundStyle(Theme.text3(scheme))
                            .lineLimit(1).truncationMode(.middle).frame(maxWidth: size.width, alignment: .leading)
                    }
                }
            } else if let issue {
                Button { self.issue = nil; retry += 1 } label: {
                    Label(compact ? "重试" : "图片加载失败，点按重试", systemImage: "photo.badge.exclamationmark")
                }.buttonStyle(.borderless).font(.caption).help(issue)
            } else if load != nil {
                RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.primary.opacity(0.05))
                    .frame(width: compact ? 72 : 160, height: compact ? 72 : 110).overlay { ProgressView().controlSize(.small) }
            }
        }.task(id: retry) {
            guard let load, image == nil else { return }
            if let key = memoKey, let (cached, data) = ImageMemo.shared.get(key) { image = cached; original = data; return }
            do {
                let value = try await load(reference)
                guard let data = Data(base64Encoded: value.data), data.count <= 6 * 1024 * 1024,
                      let src = CGImageSourceCreateWithData(data as CFData, nil),
                      let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, [
                        kCGImageSourceCreateThumbnailFromImageAlways: true,
                        kCGImageSourceCreateThumbnailWithTransform: true,
                        kCGImageSourceThumbnailMaxPixelSize: 1024] as CFDictionary)
                else { throw CocoaError(.fileReadCorruptFile) }
                if let key = memoKey { ImageMemo.shared.set(key, cg, data) }
                if !Task.isCancelled { image = cg; original = data }
            } catch { if !Task.isCancelled { issue = error.localizedDescription } }
        }
        #if os(macOS)
        .sheet(isPresented: $zoomed) {
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Text(verbatim: reference.name.isEmpty ? "图片预览" : reference.name)
                        .font(.system(size: 13, weight: .medium)).lineLimit(1).truncationMode(.middle)
                    if let image {
                        Text("\(image.width) × \(image.height)").font(.system(size: 11.5)).foregroundStyle(.secondary).monospacedDigit()
                    }
                    Spacer()
                    Button("在预览中打开") { openInPreview() }.controlSize(.small)
                    Button("关闭") { zoomed = false }.keyboardShortcut(.cancelAction).controlSize(.small)
                }.padding(.horizontal, 16).padding(.vertical, 10)
                Divider()
                ScrollView([.horizontal, .vertical]) {
                    if let original, let ns = NSImage(data: original) {
                        Image(nsImage: ns).resizable().scaledToFit()
                            .frame(maxWidth: 960, maxHeight: 680)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.border(scheme), lineWidth: 1) }
                            .padding(20)
                    } else if let image {
                        Image(decorative: image, scale: 1).resizable().scaledToFit().frame(maxWidth: 960, maxHeight: 680).padding(20)
                    }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            }.frame(minWidth: 640, idealWidth: 920, maxWidth: 1040, minHeight: 460, idealHeight: 680, maxHeight: 780)
        }
        #else
        .fullScreenCover(isPresented: $zoomed) {
            ZStack(alignment: .topTrailing) {
                Color.black.ignoresSafeArea()
                if let original, let ui = UIImage(data: original) {
                    Image(uiImage: ui).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                HStack {
                    if let original, let ui = UIImage(data: original) {
                        ShareLink(item: Image(uiImage: ui), preview: SharePreview(reference.name, image: Image(uiImage: ui))) {
                            Image(systemName: "square.and.arrow.up")
                        }
                    }
                    Button { zoomed = false } label: { Image(systemName: "xmark") }.accessibilityLabel("关闭")
                }.font(.title3).foregroundStyle(.white).padding(20)
            }
        }
        #endif
    }

    #if os(macOS)
    private func openInPreview() {
        guard let original else { return }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("OneCode-" + UUID().uuidString.prefix(8) + "-" + (reference.name.isEmpty ? "image" : reference.name))
        let file = url.pathExtension.isEmpty ? url.appendingPathExtension("png") : url
        do { try original.write(to: file); NSWorkspace.shared.open(file) } catch { issue = error.localizedDescription }
    }
    #endif
}

private final class PreviewPolicy: NSObject, WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url?.absoluteString
        decisionHandler(url == "about:blank" || url == "about:srcdoc" ? .allow : .cancel)
    }
}
#if os(macOS)
private typealias NativeHTMLView = NSViewRepresentable
#else
private typealias NativeHTMLView = UIViewRepresentable
#endif
private struct StaticHTMLPage: NativeHTMLView {
    let html: String
    var allowInlineScripts = false
    func makeCoordinator() -> PreviewPolicy { PreviewPolicy() }
    private func make(_ policy: PreviewPolicy) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = allowInlineScripts
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 760, height: 440), configuration: config)
        web.navigationDelegate = policy
        let scriptSrc = allowInlineScripts ? " script-src 'unsafe-inline';" : ""
        let csp = "default-src 'none'; img-src data:; style-src 'unsafe-inline';\(scriptSrc) font-src data:; form-action 'none'; base-uri 'none'"
        let hasDoc = html.lowercased().contains("<html")
        let page = hasDoc ? html : """
        <!doctype html>
        <html style="color-scheme:light dark">
        <head>
        <meta charset="utf-8">
        <meta name="color-scheme" content="light dark">
        <meta http-equiv="Content-Security-Policy" content="\(csp)">
        <style>html,body{margin:0;padding:12px;background:Canvas;color:CanvasText;font-family:-apple-system,BlinkMacSystemFont,sans-serif}</style>
        </head>
        <body>\(html)</body>
        </html>
        """
        web.loadHTMLString(page, baseURL: nil)
        return web
    }
    #if os(macOS)
    func makeNSView(context: Context) -> WKWebView { make(context.coordinator) }
    func updateNSView(_ view: WKWebView, context: Context) {}
    #else
    func makeUIView(context: Context) -> WKWebView { make(context.coordinator) }
    func updateUIView(_ view: WKWebView, context: Context) {}
    #endif
}

enum Clipboard {
    static func copy(_ text: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #else
        UIPasteboard.general.string = text
        #endif
    }
}

/// Small copy icon that confirms with a checkmark.
struct CopyButton: View {
    var label = "复制"
    var size: CGFloat = 11
    let text: () -> String
    @State private var copied = false
    @State private var hovering = false
    var body: some View {
        Button {
            Clipboard.copy(text())
            copied = true
            Task { try? await Task.sleep(nanoseconds: 1_400_000_000); copied = false }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: size, weight: .medium))
                .frame(width: size * 2.2, height: size * 2.1)
                .background(Color.primary.opacity(hovering ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 5))
                .contentShape(Rectangle())
        }.buttonStyle(.plain).foregroundStyle(copied ? Color.green : .secondary)
            .onHover { hovering = $0 }
            .help(copied ? "已复制" : label).accessibilityLabel(copied ? "已复制" : label)
    }
}

struct MessageRow: View {
    let event: Event
    /// Index of this message in the conversation, for multi-message copy.
    var position: Int? = nil
    @Environment(\.messageRange) private var messageRange
    #if os(iOS)
    @State private var selecting = false
    #endif
    @Environment(\.compose) private var compose
    /// Attachments sent by the user sit on the user's side of the column.
    var fromUser = false
    @State private var hovering = false
    @State private var chipHover = false

    var body: some View {
        VStack(alignment: trailing ? .trailing : .leading, spacing: 4) {
            if event.kind == "user" {
                HStack(alignment: .bottom, spacing: 4) {
                    #if os(macOS)
                    Spacer(minLength: 120)
                    #else
                    Spacer(minLength: 44)
                    #endif
                    #if os(macOS)
                    copy.padding(.bottom, 4)
                    #endif
                    if let round = event.goalRound {
                        // The native client continues a goal by itself; show it as a marker, not as something the user typed.
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.triangle.2.circlepath").font(.system(size: 10, weight: .semibold))
                            Text("自动继续目标" + (round.isEmpty ? "" : " · " + round))
                        }.font(.system(size: 11.5, weight: .medium)).foregroundStyle(.secondary)
                            .padding(.horizontal, 10).padding(.vertical, 4)
                            .background(Color.primary.opacity(0.05), in: Capsule(style: .circular))
                            .frame(maxWidth: .infinity)
                            .help(event.text).contextMenu { copyItems }
                    } else {
                        UserBubble(text: event.displayText).contextMenu { copyItems }
                    }
                }
            } else if event.kind == "attachment" {
                if event.images?.isEmpty ?? true {
                    Label(event.text, systemImage: "paperclip").font(.callout).foregroundStyle(.secondary)
                }
            } else {
                #if os(macOS)
                MarkdownView(text: event.text, menu: macMenu)
                #else
                MarkdownView(text: event.text).contextMenu { copyItems }
                #endif
            }
            if let images = event.images {
                if trailing {
                    HStack(spacing: 6) {
                        ForEach(images, id: \.self) { InlineImage(reference: $0, compact: true) }
                    }
                } else {
                    ForEach(images, id: \.self) { InlineImage(reference: $0) }
                }
            }
            if event.truncated { Text("内容已截断").font(.caption).foregroundStyle(.secondary) }
        }
        .frame(maxWidth: .infinity, alignment: trailing ? .trailing : .leading)
        #if os(iOS)
        .sheet(isPresented: $selecting) { SelectTextSheet(text: copyText) }
        .onAppear {
            // Development aid: open the sheet for the message containing ONECODE_SELECT.
            if let probe = ProcessInfo.processInfo.environment["ONECODE_SELECT"], !probe.isEmpty, event.kind == "assistant",
               copyText.contains(probe) { selecting = true }
        }
        #endif
        .contentShape(Rectangle())
        #if os(macOS)
        .onHover { hovering = $0 }
        #endif
    }

    private var trailing: Bool { event.kind == "user" || (event.kind == "attachment" && (fromUser || event.fromUser == true)) }
    private var copyText: String { event.kind == "user" ? event.displayText : event.text }

    #if os(macOS)
    /// Right-click items for the native text view (it shows its own menu, not SwiftUI's).
    private var macMenu: [(String, () -> Void)] {
        let source = copyText
        var items: [(String, () -> Void)] = [("复制整条回复（Markdown）", { Clipboard.copy(source) }),
                                             ("复制整条回复（纯文本）", { Clipboard.copy(Markdown.plainText(source)) })]
        if let compose {
            items.append(("引用到输入框", {
                compose(source.split(separator: "\n", omittingEmptySubsequences: false).map { "> " + $0 }.joined(separator: "\n") + "\n\n")
            }))
        }
        items += rangeMenu
        return items
    }
    #endif

    /// Copying several messages at once: mark one end, then copy up to another message.
    private var rangeMenu: [(String, () -> Void)] {
        guard let range = messageRange, let position else { return [] }
        var items: [(String, () -> Void)] = []
        if let anchor = range.anchor, anchor != position {
            let count = range.count(anchor, position)
            items.append(("复制从标记处到这里（\(count) 条消息）", { range.copy(anchor, position); range.setAnchor(nil) }))
            items.append(("取消选择起点", { range.setAnchor(nil) }))
        } else if range.anchor == position {
            items.append(("取消选择起点", { range.setAnchor(nil) }))
        } else {
            items.append(("从这条开始多选…", { range.setAnchor(position) }))
        }
        return items
    }

    @ViewBuilder private var copyItems: some View {
        Button("复制 Markdown 原文", systemImage: "doc.on.doc") { Clipboard.copy(copyText) }
        Button("复制纯文本", systemImage: "text.alignleft") { Clipboard.copy(Markdown.plainText(copyText)) }
        #if os(iOS)
        Button("选择文本", systemImage: "selection.pin.in.out") { selecting = true }
        #else
        if !rangeMenu.isEmpty {
            Divider()
            ForEach(Array(rangeMenu.enumerated()), id: \.offset) { _, item in Button(item.0) { item.1() } }
        }
        #endif
        if let compose {
            Divider()
            if event.kind == "user" {
                Button("重新编辑", systemImage: "pencil") { compose(copyText) }
            }
            Button("引用到输入框", systemImage: "text.quote") {
                compose(copyText.split(separator: "\n", omittingEmptySubsequences: false).map { "> " + $0 }.joined(separator: "\n") + "\n\n")
            }
        }
    }

    private var copy: some View {
        CopyButton(label: event.kind == "user" ? "复制消息" : "复制回复（Markdown 原文）") { copyText }
            .contextMenu { copyItems }
            #if os(macOS)
            .opacity(hovering ? 1 : 0).animation(.easeOut(duration: 0.12), value: hovering)
            #endif
    }

    // Kept for callers that render one-line markdown (tables, legacy views).
    static func inline(_ text: String) -> AttributedString { Markdown.inline(text) }
}

/// The user's own message: a bubble that stays narrower than the reading column,
/// collapsing very long pastes behind a "show more" control.
private struct UserBubble: View {
    let text: String
    @Environment(\.colorScheme) private var scheme
    @Environment(\.readingSize) private var readingSize
    @State private var expanded = false
    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var lines: [Substring] { trimmed.split(separator: "\n", omittingEmptySubsequences: false) }
    /// Pasted logs, commands and JSON read better in monospace, without word-justified wrapping.
    private var looksLikeCode: Bool { PastedText.isCodeLike(trimmed) }
    /// Folding goes by how tall the text will be on screen, not by its raw line count:
    /// a long line wraps into several. About 64 characters fit per line in the bubble.
    private var displayLines: Int {
        lines.reduce(0) { $0 + max(1, Int(ceil(Double($1.count) / (looksLikeCode ? 72 : 40)))) }
    }
    private var long: Bool { displayLines > 10 }
    private var preview: String {
        var budget = 6, out = [Substring]()
        for line in lines where budget > 0 {
            let rows = max(1, Int(ceil(Double(line.count) / (looksLikeCode ? 72 : 40))))
            if rows <= budget { out.append(line); budget -= rows }
            else { out.append(line.prefix(budget * (looksLikeCode ? 72 : 40))); budget = 0 }
        }
        return out.joined(separator: "\n")
    }
    /// True when the user intentionally wrote Markdown syntax (fenced code, headings, bold, lists, quotes, tables, links)
    /// rather than plain prose or raw pasted logs.
    private static func hasMarkdownSyntax(_ s: String) -> Bool {
        if s.contains("```") || s.contains("**") || s.contains("](") { return true }
        // Single inline code pair `x`
        if s.filter({ $0 == "`" }).count >= 2 { return true }
        for line in s.split(separator: "\n", omittingEmptySubsequences: false) {
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("# ") || t.hasPrefix("## ") || t.hasPrefix("### ")
                || t.hasPrefix("- ") || t.hasPrefix("* ") || t.hasPrefix("> ")
                || (t.hasPrefix("|") && t.hasSuffix("|") && t.count >= 5) {
                return true
            }
        }
        return false
    }

    var body: some View {
        let base = readingSize ?? 13
        let shown = expanded || !long ? trimmed : preview + " …"
        let renderMD = !looksLikeCode && Self.hasMarkdownSyntax(shown)
        VStack(alignment: .leading, spacing: 6) {
            if renderMD {
                MarkdownView(text: shown)
                    .font(.system(size: base))
                    .environment(\.readingSize, base)
            } else {
                Text(verbatim: shown)
                    .font(looksLikeCode ? .system(size: max(11, base - 1), design: .monospaced) : .system(size: base))
                    .lineSpacing(looksLikeCode ? 2 : max(4, base * 0.45))
                    .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
            if long {
                Button(expanded ? "收起" : "展开剩余约 \(max(1, displayLines - 6)) 行") { withAnimation(Theme.spring) { expanded.toggle() } }
                    .buttonStyle(.plain).font(.system(size: 11.5, weight: .medium)).foregroundStyle(Theme.accent(scheme))
            }
        }.padding(.vertical, 10).padding(.horizontal, 15)
            .foregroundStyle(Theme.text1(scheme))
            .background(Theme.accentSoft(scheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

}

extension Markdown {
    // MARK: inline

    private static let linkDetector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)
    private final class InlineBox { let value: AttributedString; init(_ v: AttributedString) { value = v } }
    private static let inlineCache: NSCache<NSString, InlineBox> = { let c = NSCache<NSString, InlineBox>(); c.countLimit = 3000; return c }()

    /// Escapes intra-word underscores (`use_psum_layout`, `m_indices`) outside inline code and link destinations
    /// so Foundation's Markdown parser never turns snake_case code identifiers into stray italics.
    private static func escapeSnakeCaseUnderscores(_ text: String) -> String {
        guard text.contains("_") else { return text }
        let chars = Array(text)
        var out = String(); out.reserveCapacity(text.count + 8)
        var i = 0, inCode = false, inLinkURL = false, linkBracket = false
        while i < chars.count {
            let c = chars[i]
            if c == "`" { inCode.toggle(); out.append(c); i += 1; continue }
            if !inCode {
                if c == "]" && i + 1 < chars.count && chars[i + 1] == "(" { linkBracket = true; out.append(c); i += 1; continue }
                if linkBracket && c == "(" { linkBracket = false; inLinkURL = true; out.append(c); i += 1; continue }
                if inLinkURL && c == ")" { inLinkURL = false; out.append(c); i += 1; continue }
                if !inLinkURL && c == "_" && i > 0 && i + 1 < chars.count {
                    let prev = chars[i - 1], next = chars[i + 1]
                    if prev.isASCII && (prev.isLetter || prev.isNumber) && next.isASCII && (next.isLetter || next.isNumber) {
                        out.append("\\_")
                        i += 1
                        continue
                    }
                }
            }
            out.append(c)
            i += 1
        }
        return out
    }

    static func inline(_ text: String) -> AttributedString {
        if let hit = inlineCache.object(forKey: text as NSString) { return hit.value }
        let safeText = escapeSnakeCaseUnderscores(text)
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace,
                                                              failurePolicy: .returnPartiallyParsedIfPossible)
        var value = (try? AttributedString(markdown: safeText, options: options)) ?? AttributedString(text)
        for run in value.runs {
            guard let intent = run.inlinePresentationIntent else { continue }
            if intent.contains(.code) { value[run.range].swiftUI.backgroundColor = Color.primary.opacity(0.075) }
        }
        // The parser autolinks bare URLs and keeps CJK punctuation that follows them; give it back to the text.
        let closingMarks = CharacterSet(charactersIn: "。，、；：！？）」』】》”’…")
        for run in value.runs.reversed() {
            guard let link = run.link else { continue }
            let shown = String(value[run.range].characters)
            var keep = shown
            // A bare URL ends at the first non-ASCII character (CJK text or full-width punctuation).
            if shown.hasPrefix("http"), let cut = shown.firstIndex(where: { !$0.isASCII }) { keep = String(shown[..<cut]) }
            while let last = keep.unicodeScalars.last, closingMarks.contains(last) { keep.removeLast() }
            guard keep.count < shown.count, !keep.isEmpty,
                  link.absoluteString.removingPercentEncoding?.hasSuffix(shown) == true || link.absoluteString == shown else { continue }
            let cut = value.index(run.range.lowerBound, offsetByCharacters: keep.count)
            value[cut..<run.range.upperBound].link = nil
            if let fixed = URL(string: keep) { value[run.range.lowerBound..<cut].link = fixed }
        }
        // Bare URLs become links too, unless they are inside code or already linked.
        let plain = String(value.characters)
        if let detector = linkDetector, plain.contains("://") || plain.contains("www.") {
            for match in detector.matches(in: plain, range: NSRange(plain.startIndex..., in: plain)) {
                // The detector swallows trailing CJK punctuation ("见 https://a.b/c。"); trim it off.
                var nsRange = match.range
                let closing = CharacterSet(charactersIn: "。，、；：！？）」』】》”’…")
                while nsRange.length > 0, let scalar = (plain as NSString).substring(with: NSRange(location: NSMaxRange(nsRange) - 1, length: 1)).unicodeScalars.first,
                      closing.contains(scalar) { nsRange.length -= 1 }
                guard nsRange.length > 0, let trimmed = Range(nsRange, in: plain), let url = URL(string: String(plain[trimmed])) ?? match.url,
                      ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
                      let range = Range(nsRange, in: plain),
                      let lower = AttributedString.Index(range.lowerBound, within: value),
                      let upper = AttributedString.Index(range.upperBound, within: value) else { continue }
                let slice = value[lower..<upper]
                if slice.runs.contains(where: { $0.link != nil || $0.inlinePresentationIntent?.contains(.code) == true }) { continue }
                value[lower..<upper].link = url
            }
        }
        inlineCache.setObject(InlineBox(value), forKey: text as NSString)
        return value
    }

    /// Markdown source reduced to readable plain text.
    static func plainText(_ text: String) -> String {
        func render(_ blocks: [Block], _ depth: Int) -> [String] {
            blocks.flatMap { block -> [String] in
                switch block {
                case .heading(_, let t), .paragraph(let t): return [String(inline(t).characters)]
                case .code(_, let code): return [code]
                case .quote(let inner): return render(inner, depth).map { "  " + $0 }
                case .rule: return []
                case .image(let alt, let source): return ["[" + (alt.isEmpty ? "图片" : alt) + "] " + source]
                case .codeComments(let comments):
                    return comments.map { c in
                        let tag = c.severity.map { "[\($0)] " } ?? ""
                        return "\(tag)\(c.cleanTitle) (\(c.shortLocation))\n\(c.body)"
                    }
                case .visualize(let title, let path, _):
                    return ["[可视化] \(title) (\(path))"]
                case .table(let header, _, let rows):
                    return ([header] + rows).map { $0.map { String(inline($0).characters) }.joined(separator: "\t") }
                case .list(let ordered, let start, let items):
                    return items.enumerated().flatMap { n, item -> [String] in
                        let lines = render(item.blocks, depth + 1)
                        let mark = ordered ? "\(start + n). " : "• "
                        let pad = String(repeating: "  ", count: depth)
                        return lines.enumerated().map { $0 == 0 ? pad + mark + $1 : pad + "   " + $1 }
                    }
                }
            }
        }
        return render(blocks(text), 0).joined(separator: "\n")
    }
}


private struct ComposeKey: EnvironmentKey { static let defaultValue: ((String) -> Void)? = nil }
extension EnvironmentValues {
    /// Puts text into the conversation's input box (quote or edit-and-resend).
    var compose: ((String) -> Void)? {
        get { self[ComposeKey.self] }
        set { self[ComposeKey.self] = newValue }
    }
}

private struct ReadingSizeKey: EnvironmentKey { static let defaultValue: CGFloat? = nil }
extension EnvironmentValues {
    /// Base point size chosen with ⌘+ / ⌘−; nil keeps the system text styles (Dynamic Type on iPhone).
    var readingSize: CGFloat? {
        get { self[ReadingSizeKey.self] }
        set { self[ReadingSizeKey.self] = newValue }
    }
}

private struct LocalFilesKey: EnvironmentKey { static let defaultValue = false }
private struct ProjectRootKey: EnvironmentKey { static let defaultValue = "" }
private struct OpenLinkKey: EnvironmentKey { static let defaultValue: ((String) -> Void)? = nil }
private struct OpenCodeCommentKey: EnvironmentKey { static let defaultValue: (([Markdown.CodeComment], Int) -> Void)? = nil }
extension EnvironmentValues {
    /// True when the conversation lives on this device, so absolute file paths in
    /// replies (screenshots, generated images) can be shown directly.
    var localFiles: Bool {
        get { self[LocalFilesKey.self] }
        set { self[LocalFilesKey.self] = newValue }
    }
    /// Working directory of the conversation so relative image links resolve on local sessions.
    var projectRoot: String {
        get { self[ProjectRootKey.self] }
        set { self[ProjectRootKey.self] = newValue }
    }
    /// Unified link opener for web URLs, local files/images, and remote SSH files/images.
    var openLink: ((String) -> Void)? {
        get { self[OpenLinkKey.self] }
        set { self[OpenLinkKey.self] = newValue }
    }
    /// Opens a Codex `::code-comment` group in the right split code sidebar at the selected comment index.
    var openCodeComment: (([Markdown.CodeComment], Int) -> Void)? {
        get { self[OpenCodeCommentKey.self] }
        set { self[OpenCodeCommentKey.self] = newValue }
    }
}

/// `![alt](path)` in a reply. Local files (absolute or workspace-relative) and HTTPS images
/// render inline with 1 px border, caption and click-to-enlarge preview.
private struct MarkdownImage: View {
    let alt: String
    let source: String
    @Environment(\.localFiles) private var localFiles
    @Environment(\.projectRoot) private var projectRoot
    @Environment(\.colorScheme) private var scheme
    @State private var zoomed = false

    private var fileURL: URL? {
        let trimmed = source.trimmingCharacters(in: CharacterSet(charactersIn: "<> "))
        if trimmed.hasPrefix("file://") { return URL(string: trimmed) }
        if trimmed.hasPrefix("/") { return URL(fileURLWithPath: trimmed.removingPercentEncoding ?? trimmed) }
        if !trimmed.contains("://"), !projectRoot.isEmpty {
            let base = URL(fileURLWithPath: projectRoot)
            return base.appendingPathComponent(trimmed.removingPercentEncoding ?? trimmed)
        }
        return nil
    }
    private var remoteURL: URL? {
        let trimmed = source.trimmingCharacters(in: CharacterSet(charactersIn: "<> "))
        guard trimmed.lowercased().hasPrefix("https://") || trimmed.lowercased().hasPrefix("http://") else { return nil }
        return URL(string: trimmed)
    }

    var body: some View {
        #if os(macOS)
        if localFiles, let url = fileURL, let image = NSImage(contentsOf: url) {
            let size = InlineImageSize.fit(width: Int(image.size.width), height: Int(image.size.height), maxWidth: 560, maxHeight: 380)
            VStack(alignment: .leading, spacing: 4) {
                Button { zoomed = true } label: {
                    Image(nsImage: image).resizable().scaledToFit().frame(width: size.width, height: size.height)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 1) }
                }.buttonStyle(.plain).help(alt.isEmpty ? url.lastPathComponent : alt)
                if !alt.isEmpty {
                    Text(verbatim: alt).font(.system(size: 11)).foregroundStyle(Theme.text3(scheme)).lineLimit(1)
                }
            }
            .padding(.vertical, 4)
            .sheet(isPresented: $zoomed) {
                VStack(spacing: 0) {
                    HStack(spacing: 10) {
                        Text(verbatim: alt.isEmpty ? url.lastPathComponent : alt).font(.system(size: 13, weight: .medium)).lineLimit(1)
                        Spacer()
                        Button("在预览中打开") { NSWorkspace.shared.open(url) }.controlSize(.small)
                        Button("关闭") { zoomed = false }.keyboardShortcut(.cancelAction).controlSize(.small)
                    }.padding(.horizontal, 16).padding(.vertical, 10)
                    Divider()
                    ScrollView([.horizontal, .vertical]) {
                        Image(nsImage: image).resizable().scaledToFit().frame(maxWidth: 1020, maxHeight: 720)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.border(scheme), lineWidth: 1) }
                            .padding(20)
                    }
                }.frame(minWidth: 680, idealWidth: 960, minHeight: 480, idealHeight: 700)
            }
        } else if let remoteURL {
            AsyncImage(url: remoteURL) { phase in
                if let img = phase.image {
                    VStack(alignment: .leading, spacing: 4) {
                        img.resizable().scaledToFit().frame(maxWidth: 560, maxHeight: 380)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 1) }
                        if !alt.isEmpty { Text(verbatim: alt).font(.system(size: 11)).foregroundStyle(Theme.text3(scheme)).lineLimit(1) }
                    }.padding(.vertical, 4)
                } else { reference }
            }
        } else { reference }
        #else
        if let remoteURL {
            AsyncImage(url: remoteURL) { phase in
                if let img = phase.image {
                    img.resizable().scaledToFit().frame(maxHeight: 300).clipShape(RoundedRectangle(cornerRadius: 10))
                } else { reference }
            }
        } else { reference }
        #endif
    }
    private var reference: some View {
        Label {
            Text(alt.isEmpty ? (fileURL?.lastPathComponent ?? "图片") : alt)
        } icon: { Image(systemName: "photo") }
        .font(.callout).foregroundStyle(.secondary).help(source)
    }
}

enum InlineImageSize {
    static func fit(width: Int, height: Int, maxWidth: CGFloat = 300, maxHeight: CGFloat = 220) -> CGSize {
        guard width > 0, height > 0 else { return CGSize(width: 160, height: 110) }
        let scale = min(maxWidth / CGFloat(width), maxHeight / CGFloat(height), 1)
        return CGSize(width: max(40, CGFloat(width) * scale), height: max(40, CGFloat(height) * scale))
    }
}

struct MarkdownView: View {
    let text: String
    var menu: [(String, () -> Void)] = []
    @Environment(\.readingSize) private var readingSize
    @Environment(\.openLink) private var openLink
    var body: some View {
        #if os(macOS)
        // One native text view per run of blocks, so selection spans the whole reply.
        VStack(alignment: .leading, spacing: 10) {
            let parts = Self.segments(Markdown.blocks(text))
            ForEach(Array(parts.enumerated()), id: \.offset) { _, segment in
                switch segment {
                case .text(let blocks): SelectableMarkdown(blocks: blocks, source: parts.count == 1 ? text : nil, size: readingSize ?? 13, menu: menu)
                case .block(let block): MarkdownBlocks(blocks: [block], depth: 0).textSelection(.enabled)
                }
            }
        }
        .environment(\.openURL, OpenURLAction { url in
            if let openLink { openLink(url.absoluteString); return .handled }
            return ["https", "http", "mailto"].contains(url.scheme?.lowercased() ?? "") ? .systemAction : .discarded
        })
        .frame(maxWidth: .infinity, alignment: .leading)
        #else
        MarkdownBlocks(blocks: Markdown.blocks(text), depth: 0)
            .textSelection(.enabled)
            .environment(\.openURL, OpenURLAction { url in
                if let openLink { openLink(url.absoluteString); return .handled }
                return ["https", "http", "mailto"].contains(url.scheme?.lowercased() ?? "") ? .systemAction : .discarded
            })
            .frame(maxWidth: .infinity, alignment: .leading)
        #endif
    }

    enum Segment { case text([Markdown.Block]), block(Markdown.Block) }
    /// True if this block (or any nested block inside a list/quote) needs native SwiftUI rendering
    /// (inline images, HTML live previews, or wide tables).
    private static func needsSwiftUI(_ block: Markdown.Block) -> Bool {
        switch block {
        case .image, .codeComments, .visualize: return true
        case .code(let language, _):
            return language.lowercased() == "html"
        case .table(let header, _, let rows): return MessageTable.needsWideLayout(header: header, rows: rows)
        case .quote(let inner): return inner.contains(where: needsSwiftUI)
        case .list(_, _, let items): return items.contains { $0.blocks.contains(where: needsSwiftUI) }
        default: return false
        }
    }

    /// Images, HTML (live preview) and wide tables (including inside lists/quotes) stay SwiftUI views.
    static func segments(_ blocks: [Markdown.Block]) -> [Segment] {
        var out = [Segment](), run = [Markdown.Block]()
        for block in blocks {
            if needsSwiftUI(block) {
                if !run.isEmpty { out.append(.text(run)); run = [] }
                out.append(.block(block))
            } else { run.append(block) }
        }
        if !run.isEmpty { out.append(.text(run)) }
        return out
    }
}

private struct MarkdownBlocks: View {
    let blocks: [Markdown.Block]
    let depth: Int
    var body: some View {
        VStack(alignment: .leading, spacing: depth == 0 ? 11 : 6) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                MarkdownBlock(block: block, depth: depth, first: index == 0)
            }
        }
    }
}

private struct MarkdownBlock: View {
    let block: Markdown.Block
    let depth: Int
    let first: Bool
    @Environment(\.readingSize) private var size
    var body: some View {
        switch block {
        case .heading(let level, let title):
            Text(Markdown.inline(title)).font(Self.font(level, base: size)).fixedSize(horizontal: false, vertical: true)
                .padding(.top, first ? 0 : (level <= 2 ? 16 : 12))
        case .paragraph(let text):
            Text(Markdown.inline(text)).lineSpacing(6).fixedSize(horizontal: false, vertical: true)
        case .code(let language, let code):
            CodePanel(language: language, code: code)
        case .quote(let inner):
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 1.5).fill(Color.secondary.opacity(0.35)).frame(width: 3)
                MarkdownBlocks(blocks: inner, depth: depth + 1).foregroundStyle(.secondary)
            }.fixedSize(horizontal: false, vertical: true)
        case .image(let alt, let source):
            MarkdownImage(alt: alt, source: source)
        case .codeComments(let comments):
            CodeCommentsCard(comments: comments)
        case .visualize(let title, let path, let mode):
            VisualizeCard(title: title, path: path, mode: mode)
        case .rule:
            Divider().padding(.vertical, 4)
        case .table(let header, let alignments, let rows):
            MessageTable(rows: [header] + rows, alignments: alignments)
        case .list(let ordered, let start, let items):
            let digits = String(start + items.count - 1).count
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(items.enumerated()), id: \.offset) { n, item in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Group {
                            if let checked = item.checked {
                                Image(systemName: checked ? "checkmark.square.fill" : "square")
                                    .foregroundStyle(checked ? Theme.ink : .secondary)
                            } else if ordered {
                                Text(verbatim: "\(start + n).").monospacedDigit().foregroundStyle(.secondary)
                            } else {
                                Text(verbatim: ["•", "◦", "▪︎"][depth % 3]).foregroundStyle(.secondary)
                            }
                        }.frame(minWidth: ordered ? CGFloat(digits) * 8 + 8 : 12, alignment: .trailing)
                        MarkdownBlocks(blocks: item.blocks, depth: depth + 1)
                    }
                }
            }
        }
    }
    static func font(_ level: Int, base: CGFloat? = nil) -> Font {
        if let base {
            let floorSize: CGFloat = level == 1 ? 20 : level == 2 ? 18 : 16
            let scale: CGFloat = [1: 1.48, 2: 1.32, 3: 1.24][level] ?? 1.23
            return .system(size: max(base * scale, floorSize), weight: .semibold)
        }
        switch level {
        case 1: return .title2.weight(.semibold)
        case 2: return .title3.weight(.semibold)
        default: return .system(size: 16, weight: .semibold)
        }
    }
}

/// Native wide/responsive table (Item 1):
/// - numeric cells never wrap (`fixedSize` nowrap + tabular digits),
/// - header cells wrap ONLY at word boundaries with minWidth >= max(longest word, widest numeric cell),
/// - expands beyond the reading column toward the main pane width first; if still wider, scrolls sideways
///   with Column 0 pinned on the left via GPU `.visualEffect` (zero layout loops).
private struct MessageTable: View {
    let rows: [[String]]
    var alignments: [Int] = []
    @Environment(\.colorScheme) private var scheme
    @Environment(\.transcriptMainWidth) private var mainWidth
    @Environment(\.readingSize) private var readingSize
    @State private var fullWidth = false

    private static let rxNumeric = try! NSRegularExpression(pattern: #"^[-+−~≈]?[\d.,]+\s*(?:%|ms|s|x|×|GB|MB|KB|K|M|B|tok/s|TFLOPS|GiB|MiB)?(?:\s*(?:→|->)\s*[-+−~≈]?[\d.,]+\s*(?:%|ms|s|x|×|GB|MB|KB|K|M|B|tok/s|TFLOPS|GiB|MiB)?)?(?:\s*\([+-−]?[\d.]+%?\))?$"#)
    private static let rxFast = try! NSRegularExpression(pattern: #"^快\s*[\d.]+\s*%"#)
    private static let rxSlow = try! NSRegularExpression(pattern: #"^慢\s*[\d.]+\s*%"#)

    private static func plainText(_ s: String) -> String {
        s.replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "`", with: "").trimmingCharacters(in: .whitespaces)
    }

    private static func textWidth(_ s: String, charPx: CGFloat = 7.6) -> CGFloat {
        s.unicodeScalars.reduce(0) { $0 + ($1.value > 0x2E80 ? charPx * 1.72 : charPx) }
    }

    /// Minimum width of each column so neither a header English word nor a numeric value is ever broken.
    static func columnMinWidths(header: [String], rows: [[String]]) -> (widths: [CGFloat], numeric: [Bool]) {
        let cols = max(1, header.count)
        let numeric: [Bool] = (0..<cols).map { c in
            let vals = rows.compactMap { c < $0.count ? plainText($0[c]) : nil }.filter { !$0.isEmpty && $0 != "-" && $0 != "—" }
            return !vals.isEmpty && vals.allSatisfy { rxNumeric.firstMatch(in: $0, range: NSRange($0.startIndex..., in: $0)) != nil }
        }
        let widths: [CGFloat] = (0..<cols).map { c in
            let h = c < header.count ? plainText(header[c]) : ""
            // Longest unbreakable token in header (split by spaces, slashes, commas).
            let longestWord = h.split(whereSeparator: { $0 == " " || $0 == "/" || $0 == "，" || $0 == "," })
                .map { textWidth(String($0), charPx: 7.4) }.max() ?? 0
            // Keep short headers on 1-2 clean lines without squishing.
            let headerNeed = max(longestWord, min(textWidth(h, charPx: 7.4) * 0.58, 160))
            let bodyMax = rows.map { c < $0.count ? textWidth(plainText($0[c]), charPx: 7.6) : 0 }.max() ?? 0
            if c == 0 {
                return min(max(max(headerNeed, bodyMax) + 26, 110), 210)
            }
            if numeric[c] {
                // Numeric columns never wrap: full widest number + padding.
                return max(max(headerNeed, bodyMax) + 26, 68)
            }
            return min(max(max(headerNeed, min(bodyMax, 220)) + 26, 76), 240)
        }
        return (widths, numeric)
    }

    static func needsWideLayout(header: [String], rows: [[String]]) -> Bool {
        if header.count >= 5 { return true }
        let (widths, _) = columnMinWidths(header: header, rows: rows)
        return widths.reduce(0, +) > 690
    }

    private func levelColor(_ text: String) -> Color? {
        switch Self.plainText(text) {
        case "低", "较低", "小", "否", "✅", "通过", "正常", "推荐": return Theme.ok(scheme)
        case "中", "中等", "一般", "待定": return Theme.warn(scheme)
        case "高", "较高", "大", "❌", "失败", "阻塞", "Blocking": return Theme.error(scheme)
        default: return nil
        }
    }

    private func deltaColor(_ text: String) -> Color? {
        let clean = Self.plainText(text)
        guard clean.hasPrefix("快") || clean.hasPrefix("慢") else { return nil }
        let r = NSRange(clean.startIndex..., in: clean)
        if Self.rxFast.firstMatch(in: clean, range: r) != nil { return Theme.ok(scheme) }
        if Self.rxSlow.firstMatch(in: clean, range: r) != nil { return Theme.error(scheme) }
        return nil
    }

    private var markdownSource: String {
        guard let head = rows.first else { return "" }
        let sep = head.indices.map { i in let a = i < alignments.count ? alignments[i] : 0; return a == 1 ? ":---:" : a == 2 ? "---:" : "---" }
        let lines = ([head, sep] + rows.dropFirst()).map { "| " + $0.joined(separator: " | ") + " |" }
        return lines.joined(separator: "\n")
    }

    private var tsvSource: String {
        rows.map { $0.map(Self.plainText).joined(separator: "\t") }.joined(separator: "\n")
    }

    private func stickySurface(row: Int) -> Color {
        if row == 0 {
            return scheme == .dark ? Color(red: 0.10, green: 0.115, blue: 0.15) : Color(red: 0.965, green: 0.969, blue: 0.98)
        }
        if row.isMultiple(of: 2) {
            return scheme == .dark ? Color(red: 0.075, green: 0.085, blue: 0.115) : Color(red: 0.985, green: 0.987, blue: 0.992)
        }
        return Theme.canvas(scheme)
    }

    @ViewBuilder
    private func cellView(row: Int, column: Int, shown: String, isNum: Bool, align: Alignment, textAlign: TextAlignment,
                          colW: CGFloat, scrolls: Bool) -> some View {
        let sticky = column == 0 && scrolls
        let base = readingSize ?? 13
        let innerW = max(36, colW - 24)
        // Always constrain wrapped Text to its exact concrete column width BEFORE `.fixedSize(vertical: true)`,
        // so ScrollView(.horizontal) never lets Text measure as 1 line at infinite width and overflow into the next row.
        Group {
            if row == 0 {
                Text(verbatim: Self.plainText(shown))
                    .font(.system(size: max(11, base - 1), weight: .medium))
                    .foregroundStyle(Theme.text2(scheme))
                    .frame(width: innerW, alignment: align)
                    .fixedSize(horizontal: false, vertical: true)
            } else if let level = levelColor(shown) {
                Text(Self.plainText(shown))
                    .font(.system(size: max(11, base - 1.5), weight: .medium)).foregroundStyle(level)
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .background(level.opacity(scheme == .dark ? 0.16 : 0.11), in: RoundedRectangle(cornerRadius: 5))
                    .fixedSize()
                    .frame(width: innerW, alignment: align)
            } else if let delta = deltaColor(shown) {
                Text(verbatim: Self.plainText(shown))
                    .font(.system(size: max(11, base - 0.5), weight: .medium)).monospacedDigit()
                    .foregroundStyle(delta).fixedSize()
                    .frame(width: innerW, alignment: align)
            } else if isNum {
                // Numeric cells never wrap (white-space: nowrap, tabular digits).
                Text(verbatim: Self.plainText(shown))
                    .font(.system(size: max(11, base - 0.5))).monospacedDigit()
                    .foregroundStyle(Theme.text1(scheme))
                    .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                    .frame(minWidth: innerW, alignment: align)
            } else {
                Text(Markdown.inline(shown))
                    .font(.system(size: max(11, base - 0.5), weight: column == 0 ? .medium : .regular))
                    .foregroundStyle(Theme.text1(scheme))
                    .frame(width: innerW, alignment: align)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .multilineTextAlignment(textAlign)
        .padding(.horizontal, 12).padding(.vertical, 8)
        .frame(width: colW, alignment: align)
        .frame(maxHeight: .infinity, alignment: align)
        .background(sticky ? stickySurface(row: row) : .clear)
        .overlay(alignment: .trailing) { if sticky { Theme.border(scheme).frame(width: 1) } }
        .modifier(StickyColumnModifier(enabled: sticky))
        .zIndex(sticky ? 2 : 0)
        .gridColumnAlignment(align.horizontal)
    }

    private struct StickyColumnModifier: ViewModifier {
        let enabled: Bool
        func body(content: Content) -> some View {
            if enabled {
                content.visualEffect { view, proxy in
                    view.offset(x: max(0, -proxy.frame(in: .named("wideTable")).minX))
                }
            } else {
                content
            }
        }
    }

    /// Resolves exact concrete widths for every column so the Grid matches `targetWidth` cleanly without
    /// bloating middle columns or clipping the trailing column.
    private static func resolvedColumnWidths(natural: [CGFloat], numeric: [Bool], target: CGFloat) -> [CGFloat] {
        let sum = natural.reduce(0, +)
        guard sum > 0, target > sum + 1 else { return natural }
        let spare = target - sum
        let flexIndices = natural.indices.filter { !numeric[$0] }
        let targets = flexIndices.isEmpty ? Array(natural.indices) : flexIndices
        let flexSum = targets.reduce(0) { $0 + natural[$1] }
        var out = natural
        for i in targets {
            out[i] += spare * (flexSum > 0 ? natural[i] / flexSum : 1 / CGFloat(targets.count))
        }
        return out
    }

    var body: some View {
        let header = rows.first ?? []
        let bodyRows = Array(rows.dropFirst())
        let metrics = Self.columnMinWidths(header: header, rows: bodyRows)
        let natural = metrics.widths.reduce(0, +)
        let hoistApprox: [Bool] = header.indices.map { c in
            metrics.numeric[c] && bodyRows.contains { c < $0.count && $0[c].contains("≈") }
        }
        #if os(macOS)
        // Expand beyond the 760 pt reading column toward the main pane width first; scroll only if still wider.
        // On wide windows (> 900 pt), users can also toggle full-pane expansion for any table.
        let paneLimit = max(240, mainWidth - 56)
        let baseCol = min(760, paneLimit)
        let targetWidth = fullWidth ? paneLimit : min(paneLimit, max(baseCol, natural))
        let extra = max(0, targetWidth - baseCol)
        let scrolls = natural > targetWidth + 1
        let canToggleWide = paneLimit > baseCol + 80 && (natural <= paneLimit || fullWidth || scrolls)
        let colWidths = Self.resolvedColumnWidths(natural: metrics.widths, numeric: metrics.numeric, target: targetWidth)
        #else
        let extra: CGFloat = 0
        let scrolls = natural > 340
        let canToggleWide = false
        let colWidths = metrics.widths
        #endif

        ZStack(alignment: .topTrailing) {
        ScrollView(.horizontal, showsIndicators: scrolls) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                ForEach(rows.indices, id: \.self) { row in
                    GridRow {
                        ForEach(header.indices, id: \.self) { column in
                            let isNum = column < metrics.numeric.count && metrics.numeric[column]
                            let explicit = column < alignments.count ? alignments[column] : 0
                            let align: Alignment = explicit == 1 ? .center : (explicit == 2 || isNum) ? .trailing : .leading
                            let textAlign: TextAlignment = explicit == 1 ? .center : (explicit == 2 || isNum) ? .trailing : .leading
                            let rawCell = (column < rows[row].count ? rows[row][column].trimmingCharacters(in: .whitespaces) : "")
                                .replacingOccurrences(of: #"<br\s*/?>"#, with: "\n", options: [.regularExpression, .caseInsensitive])
                            let shown: String = row == 0 && hoistApprox[column] && !rawCell.contains("≈")
                                ? rawCell + "（≈）"
                                : (row > 0 && hoistApprox[column] ? rawCell.replacingOccurrences(of: "≈", with: "") : rawCell)
                            cellView(row: row, column: column, shown: shown, isNum: isNum, align: align,
                                     textAlign: textAlign, colW: colWidths[column], scrolls: scrolls)
                        }
                    }
                    .background(row == 0 ? Theme.subtle(scheme) : row.isMultiple(of: 2) ? Color.primary.opacity(scheme == .dark ? 0.024 : 0.014) : .clear)
                    if row < rows.count - 1 {
                        Theme.border(scheme).opacity(row == 0 ? 1 : 0.45).frame(height: row == 0 ? 1 : 0.5)
                            .gridCellUnsizedAxes(.horizontal)
                    }
                }
            }
            .frame(width: colWidths.reduce(0, +))
            // Collapse hundreds of table-cell accessibility nodes into 1 node so macOS Chinese IME AX queries
            // never walk 600+ SwiftUI AccessibilityNodes on every keystroke.
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("表格，\(rows.count) 行 \(header.count) 列")
        }
        .coordinateSpace(name: "wideTable")
        #if os(macOS)
        .frame(maxWidth: targetWidth)
        #endif
        .background(Theme.canvas(scheme))
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 0.8))
        if canToggleWide {
            Button { withAnimation(Theme.spring) { fullWidth.toggle() } } label: {
                Image(systemName: fullWidth ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                    .font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.text3(scheme))
                    .frame(width: 22, height: 22)
                    .background(Theme.raised(scheme), in: RoundedRectangle(cornerRadius: 5))
                    .overlay { RoundedRectangle(cornerRadius: 5).strokeBorder(Theme.border(scheme), lineWidth: 0.6) }
            }.buttonStyle(.plain).padding(5).help(fullWidth ? "恢复正文列宽" : "展开至主区域全宽")
        }
        }
        .padding(.horizontal, -extra / 2)
        .contextMenu {
            Button("复制表格（Markdown）", systemImage: "doc.on.doc") { Clipboard.copy(markdownSource) }
            Button("复制表格（TSV / 电子表格）", systemImage: "tablecells") { Clipboard.copy(tsvSource) }
        }
    }
}

/// Codex `::code-comment{...}` review card: shows severity pills (`P0`/`P1`/`P2`), concise titles and
/// file:line ranges. On macOS clicking any row opens that exact file & line range in the right split
/// code sidebar with the full review callout; users can also expand comment bodies inline (especially on iOS).
struct CodeCommentsCard: View {
    let comments: [Markdown.CodeComment]
    @Environment(\.colorScheme) private var scheme
    @Environment(\.openCodeComment) private var openCodeComment
    @State private var collapsed = false
    @State private var expandedBodies = Set<String>()

    private func badgeColors(_ sev: String) -> (fg: Color, bg: Color) {
        switch sev {
        case "P0": return (Theme.error(scheme), Theme.error(scheme).opacity(scheme == .dark ? 0.18 : 0.12))
        case "P1": return (Theme.warn(scheme), Theme.warn(scheme).opacity(scheme == .dark ? 0.18 : 0.12))
        case "P2": return (Theme.accent(scheme), Theme.accentSoft(scheme))
        default:   return (Theme.text2(scheme), Theme.subtle(scheme))
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Card header
            HStack(spacing: 7) {
                Image(systemName: "text.bubble").font(.system(size: 12)).foregroundStyle(Theme.text2(scheme))
                Text("\(comments.count) 条代码评论").font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Theme.text1(scheme))
                Spacer()
                Button {
                    withAnimation(Theme.spring) { collapsed.toggle() }
                } label: {
                    HStack(spacing: 3) {
                        Text(collapsed ? "展开评论" : "收起评论").font(.system(size: 11.5))
                        Image(systemName: "chevron.up").font(.system(size: 9, weight: .semibold))
                            .rotationEffect(.degrees(collapsed ? 180 : 0))
                    }.foregroundStyle(Theme.text3(scheme))
                }.buttonStyle(.plain)
            }
            .padding(.horizontal, 14).padding(.vertical, 10)

            if !collapsed {
                Divider().opacity(0.6)
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(comments.enumerated()), id: \.element.id) { idx, c in
                        VStack(alignment: .leading, spacing: 0) {
                            HStack(spacing: 9) {
                                if let sev = c.severity {
                                    let colors = badgeColors(sev)
                                    Text(sev)
                                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(colors.fg)
                                        .padding(.horizontal, 5.5).frame(height: 18)
                                        .background(colors.bg, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                                        .fixedSize()
                                }
                                Text(verbatim: c.cleanTitle)
                                    .font(.system(size: 12.5, weight: .medium))
                                    .foregroundStyle(Theme.text1(scheme))
                                    .lineLimit(1).truncationMode(.tail)
                                    .layoutPriority(1)
                                Spacer(minLength: 8)
                                Text(verbatim: c.shortLocation)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(Theme.text3(scheme))
                                    .lineLimit(1).truncationMode(.head)
                                #if os(macOS)
                                Button {
                                    withAnimation(Theme.spring) {
                                        if !expandedBodies.insert(c.id).inserted { expandedBodies.remove(c.id) }
                                    }
                                } label: {
                                    Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
                                        .foregroundStyle(Theme.text3(scheme))
                                        .rotationEffect(.degrees(expandedBodies.contains(c.id) ? 180 : 0))
                                        .frame(width: 20, height: 20).contentShape(Rectangle())
                                }.buttonStyle(.plain).help(expandedBodies.contains(c.id) ? "收起详情" : "展开详情")
                                #endif
                            }
                            .padding(.horizontal, 14).padding(.vertical, 9)
                            .contentShape(Rectangle())
                            .onTapGesture {
                                #if os(macOS)
                                if let openCodeComment {
                                    openCodeComment(comments, idx)
                                } else {
                                    withAnimation(Theme.spring) {
                                        if !expandedBodies.insert(c.id).inserted { expandedBodies.remove(c.id) }
                                    }
                                }
                                #else
                                withAnimation(Theme.spring) {
                                    if !expandedBodies.insert(c.id).inserted { expandedBodies.remove(c.id) }
                                }
                                #endif
                            }
                            .help("点击在右侧边栏打开 \(c.shortLocation)")

                            if expandedBodies.contains(c.id) && !c.body.isEmpty {
                                Text(verbatim: c.body)
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(Theme.text2(scheme))
                                    .lineSpacing(5)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .padding(.horizontal, 14).padding(.bottom, 10)
                            }
                        }
                        if idx < comments.count - 1 { Divider().opacity(0.45).padding(.leading, 14) }
                    }
                }
            }
        }
        .background(Theme.raised(scheme), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 0.8) }
        .padding(.vertical, 4)
    }
}

/// Interactive Codex HTML visualization card (`\u{E200}visualize\u{E202}{...}\u{E201}`).
/// Embeds a live WKWebView preview on local Mac when the HTML file exists, widening cleanly on `mode == "wide"`.
struct VisualizeCard: View {
    let title: String
    let path: String
    let mode: String
    @Environment(\.localFiles) private var localFiles
    @Environment(\.colorScheme) private var scheme
    @Environment(\.transcriptMainWidth) private var mainWidth
    @Environment(\.openLink) private var openLink
    @State private var collapsed = false

    private var localHTML: String? {
        #if os(macOS)
        guard localFiles, FileManager.default.fileExists(atPath: path) else { return nil }
        return try? String(contentsOfFile: path, encoding: .utf8)
        #else
        return nil
        #endif
    }

    var body: some View {
        #if os(macOS)
        let paneLimit = max(240, mainWidth - 56)
        let baseCol = min(760, paneLimit)
        let extra: CGFloat = (mode == "wide" && !collapsed && localHTML != nil && paneLimit > baseCol + 60)
            ? min(paneLimit - baseCol, 360) : 0
        #else
        let extra: CGFloat = 0
        #endif
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "sparkles.rectangle.stack").font(.system(size: 12.5)).foregroundStyle(Theme.accent(scheme))
                Text(verbatim: title).font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text1(scheme))
                    .lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 6)
                #if os(macOS)
                if localFiles && FileManager.default.fileExists(atPath: path) {
                    Button { NSWorkspace.shared.open(URL(fileURLWithPath: path)) } label: {
                        HStack(spacing: 3) {
                            Text("浏览器打开").font(.system(size: 11))
                            Image(systemName: "arrow.up.forward").font(.system(size: 9.5))
                        }
                        .foregroundStyle(Theme.accent(scheme))
                        .padding(.horizontal, 7).frame(height: 22)
                        .background(Theme.accentSoft(scheme), in: RoundedRectangle(cornerRadius: 5))
                    }.buttonStyle(.plain)
                }
                if let openLink {
                    Button("源码") { openLink(path) }
                        .buttonStyle(.plain).font(.system(size: 11.5)).foregroundStyle(Theme.text2(scheme))
                }
                if localHTML != nil {
                    Button { withAnimation(Theme.spring) { collapsed.toggle() } } label: {
                        Image(systemName: "chevron.up").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.text3(scheme))
                            .rotationEffect(.degrees(collapsed ? 180 : 0))
                    }.buttonStyle(.plain).help(collapsed ? "展开可视化" : "收起可视化")
                }
                #endif
            }
            .padding(.horizontal, 13).padding(.vertical, 9)

            #if os(macOS)
            if !collapsed, let html = localHTML {
                Divider().opacity(0.6)
                StaticHTMLPage(html: html, allowInlineScripts: true).id(path).frame(height: 460)
            } else if localHTML == nil {
                Divider().opacity(0.5)
                HStack(spacing: 6) {
                    Text(verbatim: path).font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(Theme.text3(scheme)).lineLimit(1).truncationMode(.middle)
                    Spacer()
                }.padding(.horizontal, 13).padding(.vertical, 7)
            }
            #else
            Divider().opacity(0.5)
            Text(verbatim: path).font(.system(size: 11, design: .monospaced))
                .foregroundStyle(Theme.text3(scheme)).lineLimit(1).truncationMode(.middle)
                .padding(.horizontal, 13).padding(.vertical, 7)
            #endif
        }
        .background(Theme.raised(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 0.8) }
        .padding(.horizontal, -extra / 2)
        .padding(.vertical, 4)
    }
}

/// Docked live task panel above the composer (DeepSeek Harness `todo_write`, Claude Code `TodoWrite`,
/// and Codex `update_plan`). Auto-expands while tasks remain active; folds cleanly once all complete.
struct TaskDockCard: View {
    let tasks: [TodoTask]
    var isRunning: Bool = false
    var compact: Bool = false
    @Environment(\.colorScheme) private var scheme
    @State private var manualExpanded: Bool? = nil

    private var hasIncomplete: Bool { tasks.contains { !$0.isCompleted } }
    private var expanded: Bool {
        if let manualExpanded { return manualExpanded }
        if ProcessInfo.processInfo.environment["ONECODE_TOUR_EXPAND"] != nil { return true }
        if compact { return isRunning && hasIncomplete && tasks.count <= 4 }
        return hasIncomplete
    }

    var body: some View {
        if !tasks.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Button {
                    withAnimation(Theme.spring) { manualExpanded = !expanded }
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: "checklist").font(.system(size: 11.5, weight: .medium)).foregroundStyle(Theme.text2(scheme))
                        Text("任务").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text1(scheme))
                        Text(TodoTask.summary(tasks)).font(.system(size: 11.5)).foregroundStyle(Theme.text3(scheme)).monospacedDigit()
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.down").font(.system(size: 9.5, weight: .semibold)).foregroundStyle(Theme.text3(scheme))
                            .rotationEffect(.degrees(expanded ? 0 : -90))
                    }
                    .padding(.horizontal, 13).padding(.vertical, 8)
                    .contentShape(Rectangle())
                }.buttonStyle(.plain)

                if expanded {
                    Divider().opacity(0.55)
                    let list = VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(tasks.enumerated()), id: \.offset) { _, task in
                            HStack(alignment: .top, spacing: 9) {
                                Group {
                                    if task.isCompleted {
                                        Circle().fill(Theme.ok(scheme)).frame(width: 6, height: 6).padding(.top, 5.5)
                                    } else if task.isInProgress {
                                        #if os(macOS)
                                        if isRunning {
                                            AccentSpinner(size: 10, lineWidth: 1.5).padding(.top, 3.5)
                                        } else {
                                            Circle().stroke(Theme.accent(scheme), lineWidth: 1.6).frame(width: 8, height: 8).padding(.top, 4.5)
                                        }
                                        #else
                                        Circle().stroke(Theme.accent(scheme), lineWidth: 1.6).frame(width: 8, height: 8).padding(.top, 4.5)
                                        #endif
                                    } else {
                                        Circle().stroke(Theme.text3(scheme).opacity(0.65), lineWidth: 1.2).frame(width: 6.5, height: 6.5).padding(.top, 5)
                                    }
                                }.frame(width: 12, alignment: .center)
                                Text(verbatim: task.content)
                                    .font(.system(size: compact ? 12 : 12.5, weight: task.isInProgress ? .medium : .regular))
                                    .foregroundStyle(task.isInProgress ? Theme.text1(scheme) : Theme.text2(scheme))
                                    .lineLimit(2).truncationMode(.tail)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 0)
                            }
                        }
                    }.padding(.horizontal, 13).padding(.vertical, 9)
                    if tasks.count > (compact ? 4 : 6) {
                        ScrollView(.vertical, showsIndicators: true) { list }
                            .frame(height: compact ? 140 : 196)
                    } else {
                        list
                    }
                }
            }
            .background(Theme.raised(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 0.8) }
        }
    }
}

struct CodePanel: View {
    let tag: String
    let code: String
    @Environment(\.readingSize) private var size
    @Environment(\.colorScheme) private var scheme
    @Environment(\.transcriptMainWidth) private var mainWidth

    /// A soft GitHub-style palette: low saturation so long code does not vibrate against the page.
    static let lightCode: [CodeTokens.Kind: Color] = [
        .keyword: Color(red: 0.81, green: 0.24, blue: 0.44), .string: Color(red: 0.04, green: 0.39, blue: 0.35),
        .comment: Color(red: 0.42, green: 0.45, blue: 0.50), .number: Color(red: 0.03, green: 0.31, blue: 0.63),
        .type: Color(red: 0.43, green: 0.24, blue: 0.53)]
    static let darkCode: [CodeTokens.Kind: Color] = [
        .keyword: Color(red: 0.95, green: 0.55, blue: 0.66), .string: Color(red: 0.62, green: 0.81, blue: 0.72),
        .comment: Color(red: 0.53, green: 0.57, blue: 0.62), .number: Color(red: 0.62, green: 0.74, blue: 0.95),
        .type: Color(red: 0.78, green: 0.66, blue: 0.90)]

    private final class HighlightBox { let value: AttributedString; init(_ v: AttributedString) { value = v } }
    private static let highlightCache: NSCache<NSString, HighlightBox> = {
        let c = NSCache<NSString, HighlightBox>(); c.countLimit = 400; return c
    }()

    static func highlighted(_ code: String, language: String, dark: Bool) -> AttributedString {
        let key = "\(dark ? 1 : 0):\(language):\(code.utf8.count):\(code.hashValue):\(code.prefix(32))" as NSString
        if let hit = highlightCache.object(forKey: key) { return hit.value }
        var value = AttributedString(code)
        let palette: [CodeTokens.Kind: Color] = dark ? Self.darkCode : Self.lightCode
        for token in CodeTokens.tokens(code, language: language) {
            guard let lower = AttributedString.Index(token.range.lowerBound, within: value),
                  let upper = AttributedString.Index(token.range.upperBound, within: value) else { continue }
            value[lower..<upper].foregroundColor = palette[token.kind]
            if token.kind == .comment { value[lower..<upper].font = .system(.callout, design: .monospaced).italic() }
        }
        highlightCache.setObject(HighlightBox(value), forKey: key)
        return value
    }
    @State private var preview = false
    @State private var wrap = false
    @State private var wide = false
    init(language: String, code: String) { tag = language; self.code = code }
    init(fenced: String) {
        let pieces = fenced.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
        tag = pieces.count > 1 ? String(pieces[0]).trimmingCharacters(in: .whitespaces) : ""
        code = pieces.count > 1 ? String(pieces[1]).trimmingCharacters(in: .newlines) : fenced
    }
    var body: some View {
        #if os(macOS)
        let paneLimit = max(240, mainWidth - 56)
        let baseCol = min(760, paneLimit)
        let canExpand = paneLimit > baseCol + 80
        let extra: CGFloat = (wide && canExpand) ? (paneLimit - baseCol) : 0
        #else
        let canExpand = false
        let extra: CGFloat = 0
        #endif
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text(tag.isEmpty ? "代码" : tag).font(.caption.monospaced())
                Spacer()
                if ["html","htm"].contains(tag.lowercased()) {
                    Button(preview ? "源码" : "预览") { preview.toggle() }.buttonStyle(.borderless).font(.caption)
                }
                if !preview && canExpand {
                    Button { withAnimation(Theme.spring) { wide.toggle() } } label: {
                        HStack(spacing: 3) {
                            Image(systemName: wide ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right").font(.system(size: 9.5))
                            Text(wide ? "标准宽" : "宽屏").font(.system(size: 11))
                        }
                        .foregroundStyle(wide ? Theme.accent(scheme) : Theme.text3(scheme))
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(wide ? Theme.accentSoft(scheme) : .clear, in: RoundedRectangle(cornerRadius: 5))
                    }.buttonStyle(.plain).help(wide ? "恢复正文列宽" : "展开到主区域全宽")
                }
                if !preview {
                    Button { wrap.toggle() } label: {
                        Text(wrap ? "已换行" : "自动换行").font(.system(size: 11))
                            .foregroundStyle(wrap ? Theme.accent(scheme) : Theme.text3(scheme))
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(wrap ? Theme.accentSoft(scheme) : .clear, in: RoundedRectangle(cornerRadius: 5))
                    }.buttonStyle(.plain)
                }
                CopyButton(label: "复制代码") { code }
            }.foregroundStyle(.secondary).padding(.leading, 12).padding(.trailing, 6).padding(.vertical, 4)
            Divider()
            if preview { StaticHTMLPage(html: code).id(code).frame(height: 260) } else {
            let content = Group {
                if ["diff", "patch"].contains(tag.lowercased()) {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(code.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
                            Text(verbatim: line).foregroundStyle(line.hasPrefix("+") ? Theme.ok(scheme) : line.hasPrefix("-") ? Theme.error(scheme) : Theme.text1(scheme))
                        }
                    }
                } else { Text(Self.highlighted(code, language: tag, dark: scheme == .dark)) }
            }.font(size.map { .system(size: $0 - 1, design: .monospaced) } ?? .system(.callout, design: .monospaced))
                .textSelection(.enabled).padding(12)
            if wrap {
                content.fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ScrollView(.horizontal) { content.fixedSize(horizontal: true, vertical: false) }
            }
            }
        }.background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.border(scheme)))
            .padding(.horizontal, -extra / 2)
    }
}

#if os(iOS)
/// "选择文本": the message in a native text view where any part can be selected and copied.
/// Toggles between the rendered text and the Markdown source.
private struct SelectTextSheet: View {
    let text: String
    @State private var source = false
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            SelectableUIText(text: source ? text : Markdown.plainText(text), monospaced: source)
                .padding(.horizontal, 12)
                .navigationTitle("选择文本").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Picker("显示", selection: $source) { Text("文本").tag(false); Text("Markdown").tag(true) }
                            .pickerStyle(.segmented).frame(width: 170)
                    }
                    ToolbarItem(placement: .topBarTrailing) { Button("完成") { dismiss() }.fontWeight(.semibold) }
                }
        }.presentationDragIndicator(.visible)
    }
}

private struct SelectableUIText: UIViewRepresentable {
    let text: String
    let monospaced: Bool
    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = true
        view.backgroundColor = .clear
        view.dataDetectorTypes = [.link]
        view.textContainerInset = UIEdgeInsets(top: 12, left: 0, bottom: 24, right: 0)
        return view
    }
    func updateUIView(_ view: UITextView, context: Context) {
        let font: UIFont = monospaced ? .monospacedSystemFont(ofSize: 14, weight: .regular) : .preferredFont(forTextStyle: .body)
        let style = NSMutableParagraphStyle(); style.lineSpacing = 4
        view.attributedText = NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: UIColor.label, .paragraphStyle: style])
    }
}
#endif

/// Multi-message copy: the transcript holds the start marker and knows how to join messages.
struct MessageRange {
    let anchor: Int?
    let setAnchor: (Int?) -> Void
    let count: (Int, Int) -> Int
    let copy: (Int, Int) -> Void
}
private struct MessageRangeKey: EnvironmentKey { static let defaultValue: MessageRange? = nil }
extension EnvironmentValues {
    var messageRange: MessageRange? {
        get { self[MessageRangeKey.self] }
        set { self[MessageRangeKey.self] = newValue }
    }
}

/// Docked list of queued next-turn / next-step messages shown directly above the composer,
/// matching DeepSeek Harness: supports inline Edit, Delete, and immediate Steer injection.
struct QueuedMessagesDock: View {
    let items: [QueuedMessage]
    let running: Bool
    var compact: Bool = false
    let onEdit: (QueuedMessage, String) -> Void
    let onRemove: (QueuedMessage) -> Void
    let onSteer: (QueuedMessage) -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var editingId: String? = nil
    @State private var editDraft = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                if idx > 0 { Divider().opacity(0.55) }
                row(item)
            }
        }
        .background(Theme.raised(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Theme.border(scheme), lineWidth: 0.9)
        }
    }

    @ViewBuilder private func row(_ item: QueuedMessage) -> some View {
        let isEditing = editingId == item.id
        let canSteer = running && item.target != "next-step"
        if isEditing {
            HStack(spacing: 8) {
                Image(systemName: "bubble.left").font(.system(size: 11.5)).foregroundStyle(Theme.accent(scheme))
                TextField("编辑排队消息", text: $editDraft, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.system(size: compact ? 13 : 12.5))
                    .lineLimit(1...4)
                    .onSubmit { commitEdit(item) }
                Button("保存") { commitEdit(item) }
                    .buttonStyle(.plain).font(.system(size: 11.5, weight: .semibold)).foregroundStyle(Theme.accent(scheme))
                    .disabled(editDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button("取消") { editingId = nil; editDraft = "" }
                    .buttonStyle(.plain).font(.system(size: 11.5)).foregroundStyle(Theme.text3(scheme))
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
        } else {
            HStack(spacing: 8) {
                Image(systemName: "bubble.left").font(.system(size: 11.5)).foregroundStyle(Theme.text3(scheme))
                Text(verbatim: item.text)
                    .font(.system(size: compact ? 13 : 12.5))
                    .foregroundStyle(Theme.text1(scheme))
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if item.target == "next-step" {
                    Text("下一步").font(.system(size: 10, weight: .medium))
                        .foregroundStyle(Theme.accent(scheme))
                        .padding(.horizontal, 5).frame(height: 17)
                        .background(Theme.accentSoft(scheme), in: RoundedRectangle(cornerRadius: 4))
                }
                HStack(spacing: 4) {
                    Button {
                        editingId = item.id; editDraft = item.text
                    } label: {
                        Image(systemName: "square.and.pencil").font(.system(size: 11.5))
                            .foregroundStyle(Theme.text2(scheme))
                            .frame(width: 24, height: 24).contentShape(Rectangle())
                    }.buttonStyle(.plain).help("编辑排队消息").accessibilityLabel("编辑排队消息")

                    Button {
                        onRemove(item)
                    } label: {
                        Image(systemName: "trash").font(.system(size: 11.5))
                            .foregroundStyle(Theme.text2(scheme))
                            .frame(width: 24, height: 24).contentShape(Rectangle())
                    }.buttonStyle(.plain).help("删除排队消息").accessibilityLabel("删除排队消息")

                    if canSteer {
                        Button {
                            onSteer(item)
                        } label: {
                            Image(systemName: "arrow.up").font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(Theme.accent(scheme))
                                .frame(width: 24, height: 24)
                                .background(Theme.accentSoft(scheme), in: RoundedRectangle(cornerRadius: 6))
                                .contentShape(Rectangle())
                        }.buttonStyle(.plain).help("立即引导（插话发送）").accessibilityLabel("立即引导发送")
                    }
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
        }
    }

    private func commitEdit(_ item: QueuedMessage) {
        let trimmed = editDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        editingId = nil; editDraft = ""
        onEdit(item, trimmed)
    }
}
