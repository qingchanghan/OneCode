import SwiftUI

private enum Meter: String, CaseIterable, Identifiable {
    case activity = "会话统计"
    case tokens = "Token 用量"
    case context = "上下文占用"
    var id: Self { self }
    var icon: String {
        switch self {
        case .activity: return "speedometer"
        case .tokens: return "cylinder"
        case .context: return "circle.dashed"
        }
    }
}

private enum MetricFormat {
    static func number(_ value: Double, digits: Int = 1) -> String {
        value.formatted(.number.precision(.fractionLength(0...digits)))
    }
    static func compact(_ n: Int) -> String {
        for (scale, suffix) in [(1_000_000_000, "B"), (1_000_000, "M"), (1000, "K")] where n >= scale {
            let value = Double(n) / Double(scale)
            return number(value, digits: value < 10 ? 1 : 0) + suffix
        }
        return n.formatted()
    }
    static func money(_ value: Double, _ currency: String) -> String {
        value.formatted(.currency(code: currency).locale(Locale(identifier: "zh_CN"))
            .precision(.fractionLength(value > 0 && value < 0.01 ? 4 : 2)))
    }
    static func duration(_ ms: Int) -> String {
        if ms < 60_000 { return number(Double(ms) / 1000) + " 秒" }
        if ms < 3_600_000 { return "\(ms / 60_000) 分 \((ms / 1000) % 60) 秒" }
        if ms < 86_400_000 { return "\(ms / 3_600_000) 小时 \((ms / 60_000) % 60) 分" }
        return "\(ms / 86_400_000) 天 \((ms / 3_600_000) % 24) 小时"
    }
    static func percent(_ ratio: Double) -> String {
        if ratio > 0 && ratio < 0.005 { return "<1%" }
        if ratio < 1 && ratio >= 0.995 { return ">99%" }
        return number(ratio * 100, digits: 0) + "%"
    }
}

struct ConversationStatusBar: View {
    let metrics: SessionMetrics?
    let loading: Bool
    var agent: String = ""
    @Environment(\.colorScheme) private var scheme
    @State private var opened: Meter?
    @State private var hovering: Meter?
    @State private var showAll = false
    @State private var hoveringBar = false

    private var costText: String? {
        guard let tokens = metrics?.tokens, let cost = tokens.cost, let currency = tokens.currency else { return nil }
        return ((tokens.unpriced ?? 0) > 0 ? "≥ " : "") + MetricFormat.money(cost, currency)
    }
    /// Consistent second metric: cost when priced, otherwise explain why tokens are shown instead.
    private var billingText: String? {
        if let money = costText { return money }
        guard let n = metrics?.tokens?.total else { return nil }
        let reason = ["Codex", "Claude Code", "Antigravity"].contains(agent) ? "订阅制" : "未计价"
        return "\(reason) · \(MetricFormat.compact(n)) tok"
    }

    var body: some View {
        #if os(iOS)
        HStack(spacing: 3) {
            ForEach(Meter.allCases) { meter in
                Button { opened = meter } label: {
                    HStack(spacing: 5) {
                        if meter == .context { contextRing }
                        else { Image(systemName: meter.icon) }
                        Text(verbatim: summary(meter, width: 320)).lineLimit(1).monospacedDigit()
                    }.font(.caption).padding(.horizontal, 8).frame(minHeight: 40)
                        .contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityLabel(meter.rawValue)
                    .accessibilityValue(summary(meter, width: 1000))
            }
        }.foregroundStyle(.secondary)
         .sheet(item: $opened) { meter in
             ScrollView { panel(meter) }
                 .presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
         }
        #else
        // Two quiet figures — context and cost (or tokens) — and everything else one click away.
        Button { showAll.toggle() } label: {
            HStack(spacing: 10) {
                if metrics?.context?.ratio != nil || loading {
                    HStack(spacing: 5) {
                        contextRing
                        Text(verbatim: summary(.context, width: 1000)).monospacedDigit()
                    }
                }
                if let billing = billingText {
                    Text(verbatim: billing).monospacedDigit()
                }
                if metrics?.activity?.turns != nil {
                    Image(systemName: "chevron.up").font(.system(size: 8, weight: .semibold)).foregroundStyle(Theme.text3(scheme))
                }
            }
            .font(.system(size: 11)).foregroundStyle(Theme.text3(scheme))
            .padding(.horizontal, 8).frame(height: 22)
            .background(Theme.subtle(scheme).opacity(showAll || hoveringBar ? 1 : 0), in: Capsule(style: .circular))
            .contentShape(Capsule(style: .circular))
        }
        .buttonStyle(.plain)
        .onHover { hoveringBar = $0 }
        .help(Meter.allCases.map { summary($0, width: 1000) }.joined(separator: "  ·  "))
        .accessibilityLabel("会话统计")
        .accessibilityValue(Meter.allCases.map { summary($0, width: 1000) }.joined(separator: "，"))
        .popover(isPresented: $showAll, arrowEdge: .top) { summaryPopover }
        .onReceive(NotificationCenter.default.publisher(for: .oneCodeTour)) { note in
            if note.userInfo?["command"] as? String == "stats" { showAll = true }
        }
        .frame(maxWidth: .infinity).frame(height: 24)
        #endif
    }

    /// Meters that have something to show; the context ring is dropped when the
    /// native record gives no window or occupancy.
    private var visibleMeters: [Meter] {
        Meter.allCases.filter { $0 != .context || metrics?.context?.ratio != nil || loading }
    }

    /// Full grey donut track + distinct green/amber/red fill arc with flat ends — unmistakable as a
    /// capacity gauge and never looks like the indigo loading spinner (Item 6).
    private var contextRing: some View {
        ZStack {
            Circle().stroke(Color.primary.opacity(scheme == .dark ? 0.22 : 0.16), lineWidth: 2.5)
            if let ratio = metrics?.context?.ratio {
                let fill = ratio > 0.85 ? Theme.error(scheme) : ratio > 0.65 ? Theme.warn(scheme) : Theme.ok(scheme)
                Circle().trim(from: 0, to: max(0.04, ratio))
                    .stroke(fill, style: StrokeStyle(lineWidth: 2.5, lineCap: .butt))
                    .rotationEffect(.degrees(-90))
            }
        }.frame(width: 13, height: 13)
    }

    private func summary(_ meter: Meter, width: CGFloat) -> String {
        var parts = [String]()
        switch meter {
        case .activity:
            if let n = metrics?.activity?.turns { parts.append("\(n) 轮") }
            if let n = metrics?.activity?.steps, width >= 520 { parts.append("\(n) 步") }
            if let a = metrics?.activity, let tps = a.throughput, width >= 410 {
                parts.append((a.throughputIsEstimate ? "≈" : "") + MetricFormat.number(tps, digits: 0) + " tok/s")
            }
        case .tokens:
            if let tokens = metrics?.tokens {
                if let n = tokens.total { parts.append(MetricFormat.compact(n) + " tok") }
                if let ratio = tokens.hitRatio, width >= 520 { parts.append("缓存命中 " + MetricFormat.percent(ratio)) }
                if let cost = tokens.cost, let currency = tokens.currency, width >= 640 {
                    let partial = (tokens.unpriced ?? 0) > 0
                    parts.append(MetricFormat.money(cost, currency) + (partial ? "（部分未计入）" : ""))
                }
            }
        case .context:
            if let c = metrics?.context, let ratio = c.ratio { parts.append((c.source == "composition" ? "≈" : "") + MetricFormat.percent(ratio)) }
        }
        return parts.isEmpty ? meter.rawValue : parts.joined(separator: " · ")
    }

    private func panel(_ meter: Meter) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label(meter.rawValue, systemImage: meter.icon).font(.system(size: 13, weight: .semibold))
                Spacer(minLength: 12)
                if meter == .tokens, let n = metrics?.tokens?.total { Text(n.formatted() + " tok").monospacedDigit() }
                if meter == .context, let ratio = metrics?.context?.ratio { Text(MetricFormat.percent(ratio)).monospacedDigit() }
            }
            Divider()
            switch meter {
            case .activity: activityPanel
            case .tokens: tokensPanel
            case .context: contextPanel
            }
        }
        #if os(iOS)
        .font(.subheadline).foregroundStyle(.primary).padding(22).padding(.top, 10)
        #else
        .font(.system(size: 12)).foregroundStyle(.primary).padding(16)
            .frame(width: meter == .tokens ? 358 : 310, alignment: .leading)
            .background(scheme == .dark ? Color(white: 0.18) : Color(white: 0.985))
        #endif
    }

    #if os(macOS)
    /// One surface: the two figures people look for first, then each section under a hairline.
    private var summaryPopover: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .top, spacing: 0) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(costText != nil ? "估算费用" : ["Codex", "Claude Code", "Antigravity"].contains(agent) ? "订阅制用量" : "Token 用量")
                        .font(.system(size: 11)).foregroundStyle(Theme.text3(scheme))
                    Text(verbatim: costText ?? metrics?.tokens?.total.map { MetricFormat.compact($0) + " tok" } ?? "—")
                        .font(.system(size: 22, weight: .semibold)).monospacedDigit()
                }.frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .leading, spacing: 2) {
                    Text("上下文").font(.system(size: 11)).foregroundStyle(Theme.text3(scheme))
                    HStack(spacing: 6) {
                        contextRing.scaleEffect(1.5).frame(width: 18, height: 18)
                        Text(verbatim: metrics?.context?.ratio.map { MetricFormat.percent($0) } ?? "—")
                            .font(.system(size: 22, weight: .semibold)).monospacedDigit()
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            ForEach(visibleMeters) { meter in
                Divider()
                VStack(alignment: .leading, spacing: 9) {
                    HStack(spacing: 6) {
                        if meter == .context { contextRing } else { Image(systemName: meter.icon).font(.system(size: 11)) }
                        Text(meter.rawValue).font(.system(size: 12, weight: .semibold))
                        Spacer(minLength: 8)
                        if meter == .tokens, let n = metrics?.tokens?.total {
                            Text(MetricFormat.compact(n) + " tok").monospacedDigit().foregroundStyle(Theme.text2(scheme)).help(n.formatted() + " tok")
                        }
                    }.foregroundStyle(Theme.text1(scheme))
                    switch meter {
                    case .activity: activityPanel
                    case .tokens: tokensPanel
                    case .context: contextPanel
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .font(.system(size: 12)).padding(18).frame(width: 380, alignment: .leading)
    }
    #endif

    private func row(_ name: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(name).foregroundStyle(.secondary)
            Spacer(minLength: 4)
            Text(verbatim: value).monospacedDigit().textSelection(.enabled)
        }
    }

    private func empty(_ text: String) -> some View {
        Text(loading ? "正在读取会话记录…" : text).foregroundStyle(.secondary)
    }

    @ViewBuilder private var activityPanel: some View {
        if let a = metrics?.activity, a.turns != nil || a.steps != nil || a.llmMs != nil || a.toolMs != nil || a.turnMs != nil {
            if a.turns != nil || a.steps != nil {
                row("会话进度", [a.turns.map { "\($0) 轮" }, a.steps.map { "\($0) 步" }].compactMap { $0 }.joined(separator: " · "))
            }
            if let ms = a.turnMs { row("已记录轮次总用时", MetricFormat.duration(ms)) }
            if let ms = a.llmMs { row(a.throughputIsEstimate ? "模型请求用时" : "模型用时", MetricFormat.duration(ms)) }
            if let ms = a.toolMs { row("工具调用用时", MetricFormat.duration(ms)) }
            if let ttft = a.meanTTFT { row("平均首 Token 延迟（TTFT）", MetricFormat.number(ttft / 1000) + " 秒") }
            if let tps = a.throughput {
                row("输出速度（TPS）", (a.throughputIsEstimate ? "≈ " : "") + MetricFormat.number(tps) + " tok/s")
                if a.throughputIsEstimate {
                    Text("原生记录没有首 Token 时间，按每次模型请求从发出到最后一项输出的时长估算，包含首 Token 等待，会低于纯解码速度。")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
        } else { empty("原生记录暂未提供轮次或计时数据。") }
    }

    private static let tokenRows = [
        ("input", "未缓存输入"), ("cacheRead", "缓存读取"), ("cacheWrite", "缓存写入"),
        ("cacheWriteUnknown", "缓存写入 · 时长未知"), ("cacheWrite5m", "缓存写入 · 5 分钟"),
        ("cacheWrite1h", "缓存写入 · 60 分钟"), ("output", "输出")
    ]

    @ViewBuilder private var tokensPanel: some View {
        if let t = metrics?.tokens, t.total != nil || t.counts?.isEmpty == false {
            if let ratio = t.hitRatio { row("缓存命中", MetricFormat.percent(ratio)) }
            let availableRows = Self.tokenRows.filter { key, _ in
                guard let n = t.counts?[key] else { return false }
                return n > 0 || key == "input" || key == "output"
            }
            Grid(horizontalSpacing: 12, verticalSpacing: 8) {
                ForEach(availableRows, id: \.0) { key, title in
                    GridRow {
                        Text(title).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
                        Text(MetricFormat.compact(t.counts?[key] ?? 0) + " tok").gridColumnAlignment(.trailing)
                            .help((t.counts?[key] ?? 0).formatted() + " tok")
                        if let f = t.fees?[key], let currency = t.currency {
                            Text(MetricFormat.money(f, currency) + (t.missing?.contains(key) == true ? "*" : "")).gridColumnAlignment(.trailing)
                        } else if t.missing?.contains(key) == true {
                            Text("未计价").foregroundStyle(.secondary).gridColumnAlignment(.trailing)
                        }
                    }
                }
            }.monospacedDigit().textSelection(.enabled)
            if let cost = t.cost, let currency = t.currency {
                if let fees = t.fees, cost > 0 { feeShare(fees, total: cost, currency: currency) }
                row("估算费用", MetricFormat.money(cost, currency) + ((t.unpriced ?? 0) > 0 ? "（部分未计入）" : ""))
            }
            if let count = t.unpriced, count > 0 {
                Text("\(count) 次调用缺少完整计价数据。").font(.caption).foregroundStyle(.secondary)
            }
            if availableRows.isEmpty { Text("原生记录仅提供累计 Token 总数。").foregroundStyle(.secondary) }
        } else { empty("原生记录暂未提供 Token 用量。") }
    }

    private static let feeColors: [String: Color] = [
        "input": Color(red: 0.45, green: 0.52, blue: 0.70), "cacheRead": Color(red: 0.55, green: 0.70, blue: 0.62),
        "cacheWrite": Color(red: 0.86, green: 0.62, blue: 0.35), "cacheWriteUnknown": Color(red: 0.86, green: 0.62, blue: 0.35),
        "cacheWrite5m": Color(red: 0.86, green: 0.62, blue: 0.35), "cacheWrite1h": Color(red: 0.78, green: 0.50, blue: 0.30),
        "output": Color(red: 0.42, green: 0.40, blue: 0.68)]

    /// Where the money goes: one bar split by fee, the largest share named under it.
    private func feeShare(_ fees: [String: Double], total: Double, currency: String) -> some View {
        let parts = Self.tokenRows.compactMap { key, title in fees[key].flatMap { $0 > 0 ? (key, title, $0) : nil } }
        let top = parts.max { $0.2 < $1.2 }
        return VStack(alignment: .leading, spacing: 5) {
            GeometryReader { geo in
                HStack(spacing: 1) {
                    ForEach(parts, id: \.0) { key, title, fee in
                        (Self.feeColors[key] ?? .gray).frame(width: max(1, geo.size.width * fee / total - 1)).help(title + " " + MetricFormat.money(fee, currency))
                    }
                }.clipShape(Capsule(style: .circular))
            }.frame(height: 6)
            if let top {
                Text("主要来自\(top.1)：\(MetricFormat.money(top.2, currency))，约 \(MetricFormat.percent(top.2 / total))")
                    .font(.system(size: 11)).foregroundStyle(Theme.text2(scheme))
            }
        }
    }

    private var contextColors: [Color] {
        [Color(red: 0.55, green: 0.60, blue: 0.70), Color(red: 0.60, green: 0.49, blue: 0.87), Theme.accent(scheme), Color(red: 0.80, green: 0.62, blue: 0.40)]
    }

    @ViewBuilder private var contextPanel: some View {
        if let c = metrics?.context, c.used != nil || c.window != nil {
            // The native split rarely covers everything (tool output, images, reasoning…); the rest is shown as 其他.
            let known = [c.systemTokens, c.toolsTokens, c.messageTokens].compactMap { $0 }.reduce(0, +)
            let rest: Int? = known > 0 ? c.used.map { $0 - known }.flatMap { $0 > 0 ? $0 : nil } : nil
            let values = [c.systemTokens, c.toolsTokens, c.messageTokens, rest]
            let names = ["系统提示词", "工具定义", "对话消息", "其他（工具输出、图片等）"]
            if let used = c.used {
                let prefix = c.projected == true || c.source == "composition" ? "≈ " : ""
                row(c.source == "composition" ? "按当前分项估算" : c.source == "previous" ? "最近有效输入" : c.projected == true ? "预计下次输入" : "最近一次输入",
                    prefix + MetricFormat.compact(used) + (c.window.map { " / " + MetricFormat.compact($0) } ?? "") + " tok")
            } else if let window = c.window { row("上下文窗口", window.formatted() + " tok") }
            if let ratio = c.ratio {
                // Segments add up to the occupied share of the window.
                GeometryReader { geo in
                    let sum = values.compactMap { $0 }.reduce(0, +)
                    ZStack(alignment: .leading) {
                        Capsule(style: .circular).fill(Color.secondary.opacity(0.16))
                        HStack(spacing: 0) {
                            if sum > 0 {
                                ForEach(0..<4) { i in
                                    contextColors[i].frame(width: geo.size.width * min(1, ratio) * Double(values[i] ?? 0) / Double(sum))
                                }
                            } else { contextColors[2].frame(width: geo.size.width * min(1, ratio)) }
                        }
                    }.clipShape(Capsule(style: .circular))
                }.frame(height: 6)
            }
            ForEach(0..<4) { i in
                if let value = values[i] {
                    HStack(spacing: 7) {
                        RoundedRectangle(cornerRadius: 2).fill(contextColors[i]).frame(width: 7, height: 7)
                        row(names[i], "≈ " + MetricFormat.compact(value) + " tok").help(value.formatted() + " tok")
                    }
                }
            }
            if values.contains(where: { $0 != nil }) {
                Text(c.source == "composition" ? "本次缺少有效用量，按分项估算。" : "分项为原生估算值；「其他」为总量减去已知分项。").font(.caption).foregroundStyle(.secondary)
            }
        } else { empty("原生记录暂未提供上下文窗口或占用量。") }
    }
}
