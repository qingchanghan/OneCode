import SwiftUI

struct MessageRow: View {
    let event: Event
    @State private var expanded = false

    var body: some View {
        switch event.kind {
        case "tool", "summary":
            DisclosureGroup(isExpanded: $expanded) {
                Text(verbatim: event.text)
                    .font(event.kind == "tool" ? .system(.caption, design: .monospaced) : .callout)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 6)
            } label: {
                Label(event.kind == "tool" ? "工具 · " + preview : "思考摘要", systemImage: event.kind == "tool" ? "terminal" : "text.alignleft")
                    .lineLimit(1).font(.callout).foregroundStyle(.secondary)
            }
        case "user":
            Text(verbatim: event.text)
                .textSelection(.enabled).padding(.vertical, 9).padding(.horizontal, 14)
                .background(.primary.opacity(0.08), in: RoundedRectangle(cornerRadius: 15))
                .frame(maxWidth: .infinity, alignment: .trailing)
        default:
            VStack(alignment: .leading, spacing: 8) {
                let parts = event.text.components(separatedBy: "```")
                ForEach(parts.indices, id: \.self) { index in
                    if index.isMultiple(of: 2) {
                        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
                        Text((try? AttributedString(markdown: parts[index], options: options)) ?? AttributedString(parts[index]))
                            .lineSpacing(3)
                    } else {
                        Text(verbatim: parts[index].trimmingCharacters(in: .newlines))
                            .font(.system(.callout, design: .monospaced)).padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
                    }
                }
            }.textSelection(.enabled)
            .environment(\.openURL, OpenURLAction { url in
                ["https", "http"].contains(url.scheme?.lowercased() ?? "") ? .systemAction : .discarded
            })
        }
        if event.truncated { Text("内容已截断").font(.caption).foregroundStyle(.secondary) }
    }

    private var preview: String {
        String(event.text.split(separator: "\n", maxSplits: 1).first?.prefix(66) ?? "")
    }
}
