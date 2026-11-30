import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

struct MessageRow: View {
    let event: Event
    var body: some View {
        if event.kind == "user" {
            HStack {
                Spacer(minLength: 28)
                Text(verbatim: event.text).textSelection(.enabled)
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
                            ForEach(Array(Self.paragraphs(prose).enumerated()), id: \.offset) { _, paragraph in
                                Text(Self.inline(paragraph.text))
                                    .font(paragraph.heading ? .headline : .body).lineSpacing(4)
                            }
                        }
                    } else { CodePanel(fenced: parts[index]) }
                }
            }.textSelection(.enabled)
            .environment(\.openURL, OpenURLAction { url in
                ["https", "http"].contains(url.scheme?.lowercased() ?? "") ? .systemAction : .discarded
            })
        }
        if event.truncated { Text("内容已截断").font(.caption).foregroundStyle(.secondary) }
    }

    static func inline(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
    }

    private static func paragraphs(_ text: String) -> [(heading: Bool, text: String)] {
        var rows: [(Bool, String)] = [], lines: [String] = []
        func flush() {
            if !lines.isEmpty { rows.append((false, lines.joined(separator: "\n"))); lines.removeAll() }
        }
        for raw in text.components(separatedBy: .newlines) {
            let hashes = raw.prefix(while: { $0 == "#" })
            if (1...6).contains(hashes.count), raw.dropFirst(hashes.count).hasPrefix(" ") {
                flush(); rows.append((true, String(raw.dropFirst(hashes.count + 1))))
            } else if raw.isEmpty { flush() }
            else { lines.append(raw.hasPrefix("- ") ? "• " + raw.dropFirst(2) : raw) }
        }
        flush()
        return rows
    }
}

private struct CodePanel: View {
    let fenced: String
    var body: some View {
        let pieces = fenced.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
        let tag = pieces.count > 1 ? String(pieces[0]).trimmingCharacters(in: .whitespaces) : ""
        let code = pieces.count > 1 ? String(pieces[1]).trimmingCharacters(in: .newlines) : fenced
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(tag.isEmpty ? "代码" : tag).font(.caption.monospaced())
                Spacer()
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
            ScrollView(.horizontal) {
                Text(verbatim: code).font(.system(.callout, design: .monospaced))
                    .fixedSize(horizontal: true, vertical: false).textSelection(.enabled).padding(12)
            }
        }.background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(DeskInk.edge))
    }
}
