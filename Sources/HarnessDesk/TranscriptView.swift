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
        let steps = ActivityStep.group(block)
        let positions = block.id..<(block.id + block.events.count)
        let open = !expanded.isDisjoint(with: positions)
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                if open { expanded.subtract(positions) } else { expanded.formUnion(positions) }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "list.bullet.indent")
                    Text("执行过程").fontWeight(.medium)
                    Text("\(steps.count) 项").foregroundStyle(.secondary)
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
                    ForEach(steps) { step in
                        let visible = details.contains(step.id)
                        Button {
                            if !details.insert(step.id).inserted { details.remove(step.id) }
                        } label: {
                            HStack(spacing: 7) {
                                Image(systemName:step.symbol).frame(width:16)
                                Text(verbatim:step.title).lineLimit(1).truncationMode(.tail)
                                Spacer(minLength:0)
                                Image(systemName:visible ? "chevron.down" : "chevron.right").font(.system(size:9))
                            }.foregroundStyle(.secondary).padding(.vertical,5).contentShape(Rectangle())
                        }.buttonStyle(.plain).accessibilityValue(visible ? "已展开" : "已收起")
                        if visible {
                            if step.event.activityType == "diff" { CodePanel(fenced:"diff\n"+step.event.text) }
                            else {
                                VStack(alignment:.leading,spacing:7) {
                                    HStack {
                                        Text(step.event.toolName ?? step.event.activityLabel).foregroundStyle(.secondary)
                                        Spacer()
                                        if let status=step.status { Text(status).foregroundStyle(.secondary) }
                                    }
                                    if let command=step.event.command { Text(verbatim:"$ "+command).textSelection(.enabled) }
                                    if !step.output.isEmpty {
                                        ScrollView(.vertical) {
                                            Text(verbatim:step.output).textSelection(.enabled)
                                                .frame(maxWidth:.infinity,alignment:.leading)
                                        }.frame(maxHeight:185).fixedSize(horizontal:false,vertical:true)
                                    }
                                    if step.event.truncated || step.results.contains(where: { $0.truncated }) {
                                        Text("原生记录预览已截断").foregroundStyle(.secondary)
                                    }
                                }.padding(10).frame(maxWidth:.infinity,alignment:.leading)
                                 .background(Color.primary.opacity(0.045),in:RoundedRectangle(cornerRadius:6))
                                 .overlay { RoundedRectangle(cornerRadius:6).strokeBorder(Color.primary.opacity(0.10)) }
                            }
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
