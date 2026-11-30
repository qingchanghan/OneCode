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
        }.background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(DeskInk.edge))
    }
}
