import SwiftUI

struct TranscriptView: View {
    let events: [Event]
    let start: Int
    let agent: String
    @State private var expanded = Set<Int>()
    @State private var details = Set<Int>()

    var body: some View {
        ForEach(ActivityBlock.timeline(events, start: start)) { block in
            if block.isProcess {
                let positions = block.id..<(block.id + block.events.count)
                let open = !expanded.isDisjoint(with: positions)
                VStack(alignment: .leading, spacing: 8) {
                    Button {
                        if open { expanded.subtract(positions) } else { expanded.formUnion(positions) }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "point.3.connected.trianglepath.dotted")
                            Text("执行过程").fontWeight(.medium)
                            Text("\(block.events.count) 项").monospacedDigit().foregroundStyle(.secondary)
                            Image(systemName: open ? "chevron.down" : "chevron.right").font(.caption2.weight(.semibold))
                        }.font(.subheadline).padding(.vertical, 6).contentShape(Rectangle())
                    }.buttonStyle(.plain).foregroundStyle(.secondary)
                        .accessibilityValue(open ? "已展开" : "已收起")
                    if open {
                        VStack(alignment: .leading, spacing: 12) {
                            ForEach(block.events.indices, id: \.self) { index in
                                let event = block.events[index]
                                let key = block.id + index
                                let kind = event.activityType == "environment" ? "运行环境" : event.activityType == "diff" ? "文件修改" : event.activityType == "result" ? "工具结果" : event.kind == "summary" ? "思考摘要" : event.kind == "tool" ? "工具调用" : "进展"
                                VStack(alignment: .leading, spacing: 6) {
                                    Button {
                                        if !details.insert(key).inserted { details.remove(key) }
                                    } label: {
                                        HStack(spacing: 7) {
                                            Image(systemName: details.contains(key) ? "chevron.down" : "chevron.right")
                                            Text(kind).fontWeight(.medium)
                                            Text(verbatim: String(event.text.prefix(120))).lineLimit(1)
                                        }.font(.caption).foregroundStyle(.secondary)
                                    }.buttonStyle(.plain).accessibilityValue(details.contains(key) ? "已展开" : "已收起")
                                    if details.contains(key) {
                                        if event.activityType == "diff" { CodePanel(fenced: "diff\n" + event.text) }
                                        else { Text(verbatim: event.text).font(event.kind == "tool" ? .system(.caption, design: .monospaced) : .callout).textSelection(.enabled) }
                                        if event.truncated { Text("内容已截断").font(.caption2).foregroundStyle(.secondary) }
                                    }
                                }
                            }
                        }.padding(.leading, 12).overlay(alignment: .leading) { Rectangle().fill(DeskInk.edge).frame(width: 2) }
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            } else if let event = block.events.first {
                VStack(alignment: .leading, spacing: 8) {
                    if event.kind == "assistant" {
                        HStack(spacing: 7) {
                            AgentMark(agent: agent, size: 22)
                            Text(agent).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        }
                    }
                    MessageRow(event: event)
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}
