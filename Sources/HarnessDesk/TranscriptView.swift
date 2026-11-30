import SwiftUI

struct TranscriptView: View {
    let events: [Event]
    let start: Int
    let agent: String
    @State private var expanded = Set<Int>()
    @State private var details = Set<Int>()
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        ForEach(ActivityBlock.timeline(events, start: start)) { block in
            if block.isProcess {
                processCard(block)
            } else if let event = block.events.first {
                VStack(alignment: .leading, spacing: 8) {
                    if event.kind == "assistant" {
                        HStack(spacing: 6) {
                            AgentMark(agent: agent, size: 19)
                            Text(agent).font(.system(size: 12, weight: .semibold))
                        }
                    }
                    MessageRow(event: event)
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func processCard(_ block: ActivityBlock) -> some View {
        let positions = block.id..<(block.id + block.events.count)
        let open = !expanded.isDisjoint(with: positions)
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                if open { expanded.subtract(positions) } else { expanded.formUnion(positions) }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "list.bullet.indent")
                    Text("执行过程").fontWeight(.medium)
                    Text("\(block.events.count) 项").foregroundStyle(.secondary)
                    Spacer(minLength: 8)
                    if let duration = block.durationText {
                        Label(duration, systemImage: "clock").foregroundStyle(.secondary)
                    }
                    Image(systemName: open ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
                }.padding(.horizontal, 12).frame(minHeight: 36).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityValue(open ? "已展开" : "已收起")
            if open {
                Divider()
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(block.events.indices, id: \.self) { index in
                        let event = block.events[index]
                        let key = block.id + index
                        let visible = details.contains(key)
                        Button {
                            if !details.insert(key).inserted { details.remove(key) }
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: visible ? "chevron.down" : "chevron.right")
                                    .font(.system(size: 9, weight: .medium)).frame(width: 10)
                                Text(event.activityLabel).fontWeight(.medium)
                                Text(verbatim: String(event.text.prefix(120))).foregroundStyle(.secondary).lineLimit(1)
                                Spacer(minLength: 0)
                            }.padding(.vertical, 4).contentShape(Rectangle())
                        }.buttonStyle(.plain).accessibilityValue(visible ? "已展开" : "已收起")
                        if visible {
                            if event.activityType == "diff" { CodePanel(fenced: "diff\n" + event.text) }
                            else { Text(verbatim: event.text).lineSpacing(3).textSelection(.enabled).padding(.leading, 18) }
                            if event.truncated { Text("内容已截断").foregroundStyle(.secondary) }
                        }
                    }
                }.padding(.horizontal, 12).padding(.vertical, 8)
            }
        }.font(.system(size: 12, design: .monospaced))
            .background(MacChrome.processSurface(scheme), in: RoundedRectangle(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Color.primary.opacity(0.12), lineWidth: 1).allowsHitTesting(false) }
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
