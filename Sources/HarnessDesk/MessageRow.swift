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
extension EnvironmentValues {
    var sessionImage: ((ImageReference) async throws -> ImageBytes)? {
        get { self[ImageLoaderKey.self] }
        set { self[ImageLoaderKey.self] = newValue }
    }
}
private struct InlineImage: View {
    let reference: ImageReference
    @Environment(\.sessionImage) private var load
    @State private var image: CGImage?
    @State private var issue: String?
    @State private var retry = 0
    var body: some View {
        Group {
            if let image {
                Image(decorative: image, scale: 1).resizable().scaledToFit()
                    .frame(maxWidth: 420, maxHeight: 280).accessibilityLabel(reference.name)
            } else if let issue {
                Button("重新加载图片") { self.issue = nil; retry += 1 }.help(issue)
            } else if load != nil { ProgressView().controlSize(.small) }
        }.task(id: retry) {
            guard let load, image == nil else { return }
            do {
                let value = try await load(reference)
                guard let data = Data(base64Encoded: value.data), data.count <= 6 * 1024 * 1024,
                      let src = CGImageSourceCreateWithData(data as CFData, nil),
                      let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, [
                        kCGImageSourceCreateThumbnailFromImageAlways: true,
                        kCGImageSourceCreateThumbnailWithTransform: true,
                        kCGImageSourceThumbnailMaxPixelSize: 1024] as CFDictionary)
                else { throw CocoaError(.fileReadCorruptFile) }
                if !Task.isCancelled { image = cg }
            } catch { if !Task.isCancelled { issue = error.localizedDescription } }
        }
    }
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
    func makeCoordinator() -> PreviewPolicy { PreviewPolicy() }
    private func make(_ policy: PreviewPolicy) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = policy
        let escaped = html.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;").replacingOccurrences(of: "<", with: "&lt;")
        let page = """
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; frame-src about:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
        <style>body{margin:0}iframe{display:block;width:100vw;height:100vh;border:0}</style>
        <iframe sandbox="" referrerpolicy="no-referrer" srcdoc="\(escaped)"></iframe>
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

struct MessageRow: View {
    let event: Event
    var body: some View {
        if event.kind == "user" {
            HStack {
                Spacer(minLength: 28)
                Text(verbatim: event.displayText).textSelection(.enabled)
                    .padding(.vertical, 10).padding(.horizontal, 14)
                    .background(Color.primary.opacity(0.065), in: RoundedRectangle(cornerRadius: 16))
            }
        } else if event.kind == "attachment" {
            Label(event.text, systemImage: "paperclip").font(.callout).foregroundStyle(.secondary)
        } else {
            let parts = event.text.components(separatedBy: "```")
            VStack(alignment: .leading, spacing: 10) {
                ForEach(parts.indices, id: \.self) { index in
                    if index.isMultiple(of: 2) {
                        let prose = parts[index].trimmingCharacters(in: .newlines)
                        if !prose.isEmpty {
                            ForEach(Array(Self.parts(prose).enumerated()), id: \.offset) { _, block in
                                switch block {
                                case .text(let line, let heading):
                                    Text(Self.inline(line)).font(heading ? .headline : .body).lineSpacing(4)
                                case .table(let rows):
                                    MessageTable(rows: rows)
                                }
                            }
                        }
                    } else { CodePanel(fenced: parts[index]) }
                }
            }.textSelection(.enabled)
            .environment(\.openURL, OpenURLAction { url in
                ["https", "http"].contains(url.scheme?.lowercased() ?? "") ? .systemAction : .discarded
            })
        }
        if let images = event.images {
            ForEach(images, id: \.self) { InlineImage(reference: $0) }
        }
        if event.truncated { Text("内容已截断").font(.caption).foregroundStyle(.secondary) }
    }

    static func inline(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
    }

    enum Block { case text(String, Bool), table([[String]]) }

    static func parts(_ text: String) -> [Block] {
        let source = text.components(separatedBy: .newlines)
        var result: [Block] = [], prose: [String] = []
        func flush() {
            if !prose.isEmpty { result.append(.text(prose.joined(separator: "\n"), false)); prose.removeAll() }
        }
        func cells(_ line: String) -> [String] {
            var value = line.trimmingCharacters(in: .whitespaces)
            if value.first == "|" { value.removeFirst() }
            if value.last == "|" { value.removeLast() }
            return value.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
        }
        var i = 0
        while i < source.count {
            let raw = source[i]
            if raw.contains("|"), i+1 < source.count {
                let header = cells(raw), separator = cells(source[i+1])
                if header.count > 1, separator.count == header.count,
                   separator.allSatisfy({ $0.range(of: "^:?-{3,}:?$", options: .regularExpression) != nil }) {
                    flush()
                    var table = [header]; i += 2
                    while i < source.count, source[i].contains("|"), cells(source[i]).count == header.count {
                        table.append(cells(source[i])); i += 1
                    }
                    result.append(.table(table)); continue
                }
            }
            let hashes = raw.prefix(while: { $0 == "#" })
            if (1...6).contains(hashes.count), raw.dropFirst(hashes.count).hasPrefix(" ") {
                flush(); result.append(.text(String(raw.dropFirst(hashes.count + 1)),true))
            } else if raw.isEmpty { flush() }
            else { prose.append(raw.hasPrefix("- ") ? "• " + raw.dropFirst(2) : raw) }
            i += 1
        }
        flush(); return result
    }
}

private struct MessageTable: View {
    let rows: [[String]]
    var body: some View {
        ScrollView(.horizontal) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                ForEach(rows.indices, id: \.self) { row in
                    GridRow {
                        ForEach(rows[row].indices, id: \.self) { column in
                            Text(MessageRow.inline(rows[row][column])).font(.callout.weight(row == 0 ? .semibold : .regular))
                                .monospacedDigit().padding(.horizontal, 11).padding(.vertical, 7)
                        }
                    }.background(row == 0 ? Color.primary.opacity(0.055) : .clear)
                    if row < rows.count - 1 { Divider().gridCellUnsizedAxes(.horizontal) }
                }
            }.overlay(RoundedRectangle(cornerRadius: 6).stroke(DeskInk.edge))
        }
    }
}

struct CodePanel: View {
    let fenced: String
    @State private var preview = false
    var body: some View {
        let pieces = fenced.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
        let tag = pieces.count > 1 ? String(pieces[0]).trimmingCharacters(in: .whitespaces) : ""
        let code = pieces.count > 1 ? String(pieces[1]).trimmingCharacters(in: .newlines) : fenced
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(tag.isEmpty ? "代码" : tag).font(.caption.monospaced())
                Spacer()
                if ["html","htm"].contains(tag.lowercased()) {
                    Button(preview ? "源码" : "预览") { preview.toggle() }.buttonStyle(.borderless)
                }
                Button {
                    #if os(macOS)
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(code, forType: .string)
                    #else
                    UIPasteboard.general.string = code
                    #endif
                } label: { Image(systemName: "doc.on.doc") }.buttonStyle(.plain).accessibilityLabel("复制代码")
            }.foregroundStyle(.secondary).padding(.horizontal, 12).padding(.vertical, 7)
            Divider()
            if preview { StaticHTMLPage(html: code).id(code).frame(height: 260) } else {
            ScrollView(.horizontal) {
                Group {
                    if ["diff", "patch"].contains(tag.lowercased()) {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(Array(code.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
                                Text(verbatim: line).foregroundStyle(line.hasPrefix("+") ? Color.green : line.hasPrefix("-") ? .red : .primary)
                            }
                        }
                    } else { Text(verbatim: code) }
                }.font(.system(.callout, design: .monospaced))
                    .fixedSize(horizontal: true, vertical: false).textSelection(.enabled).padding(12)
            }
            }
        }.background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(DeskInk.edge))
    }
}
