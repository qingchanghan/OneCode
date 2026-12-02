import SwiftUI
import AppKit
import CoreImage.CIFilterBuiltins

/// Light, dark, or the system's choice; stored as "system" / "light" / "dark".
enum AppAppearance {
    static let key = "appearance"
    static func apply(_ value: String? = nil) {
        let choice = value ?? UserDefaults.standard.string(forKey: key) ?? "system"
        NSApp.appearance = choice == "light" ? NSAppearance(named: .aqua) : choice == "dark" ? NSAppearance(named: .darkAqua) : nil
    }
    static func set(_ value: String) { UserDefaults.standard.set(value, forKey: key); apply(value) }
}

/// Menu bar commands. They post to the same command bus the views already
/// listen on, so menus, shortcuts and scripted tours share one code path.
struct OneCodeCommands: Commands {
    private func post(_ command: String, _ argument: String = "") {
        NotificationCenter.default.post(name: .oneCodeTour, object: nil, userInfo: ["command": command, "argument": argument])
    }
    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("新会话") { post("new") }.keyboardShortcut("n")
        }
        CommandGroup(after: .sidebar) {
            Button("搜索会话") { post("focusSearch") }.keyboardShortcut("f", modifiers: [.command, .shift])
            Button("在会话中查找") { post("find") }.keyboardShortcut("f")
            Button("跳转到会话…") { post("quickOpen") }.keyboardShortcut("k")
            Divider()
            Button("放大文字") { ReadingSize.step(1) }.keyboardShortcut("+")
            Button("缩小文字") { ReadingSize.step(-1) }.keyboardShortcut("-")
            Button("实际大小") { ReadingSize.reset() }.keyboardShortcut("0")
            Divider()
            Button("显示或隐藏会话详情") { post("toggleDetails") }.keyboardShortcut("i", modifiers: [.command, .option])
            Button("显示或隐藏 Git 变更") { post("changes") }.keyboardShortcut("d", modifiers: [.command, .shift])
            Divider()
            Button("按时间浏览") { post("mode", SidebarMode.recent.rawValue) }.keyboardShortcut("1")
            Button("按项目分组") { post("mode", SidebarMode.projects.rawValue) }.keyboardShortcut("2")
            Button("多级分组") { post("mode", SidebarMode.tree.rawValue) }.keyboardShortcut("3")
            Divider()
            Menu("外观") {
                Button("跟随系统") { AppAppearance.set("system") }
                Button("浅色") { AppAppearance.set("light") }.keyboardShortcut("l", modifiers: [.command, .control])
                Button("深色") { AppAppearance.set("dark") }.keyboardShortcut("d", modifiers: [.command, .control])
            }
        }
        CommandMenu("会话") {
            Button("列表中的上一条") { post("step", "-1") }.keyboardShortcut(.upArrow, modifiers: [.command, .option])
            Button("列表中的下一条") { post("step", "1") }.keyboardShortcut(.downArrow, modifiers: [.command, .option])
            Divider()
            Button("后退") { post("back") }.keyboardShortcut("[")
            Button("前进") { post("forward") }.keyboardShortcut("]")
            Divider()
            Button("刷新会话列表") { post("refresh") }.keyboardShortcut("r")
            Divider()
            Button("连接 SSH 开发机…") { post("addHost") }
            Button("手机连接…") { post("pair") }
        }
    }
}

struct OneCodeSettings: View {
    @AppStorage("settings.tab") private var tab = "general"
    var body: some View {
        TabView(selection: $tab) {
            GeneralSettings().tabItem { Label("通用", systemImage: "gearshape") }.tag("general")
            MachinesSettings().tabItem { Label("机器", systemImage: "server.rack") }.tag("machines")
            PhoneSettings().tabItem { Label("手机", systemImage: "iphone") }.tag("phone")
        }.frame(width: 520, height: 500)
    }
}

private struct MachinesSettings: View {
    @State private var hosts = UserDefaults.standard.stringArray(forKey: "hosts") ?? ["local"]
    @State private var alias = ""
    @State private var checks = [String: String]()
    var body: some View {
        Form {
            Section {
                ForEach(hosts, id: \.self) { host in
                    HStack(spacing: 10) {
                        Image(systemName: host == "local" ? "laptopcomputer" : "server.rack").foregroundStyle(.secondary).frame(width: 20)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(host == "local" ? "本机" : host)
                            if let state = checks[host] {
                                Text(state).font(.caption).foregroundStyle(state.hasPrefix("在线") ? Color.green : state == "检查中…" ? Color.secondary : Color.orange)
                                    .lineLimit(2)
                            }
                        }
                        Spacer()
                        Button("测试") { Task { await check(host) } }.buttonStyle(.borderless).disabled(checks[host] == "检查中…")
                        if host != "local" {
                            Button("移除", role: .destructive) { post("removeHost", host); hosts.removeAll { $0 == host }; checks[host] = nil }
                                .buttonStyle(.borderless)
                        }
                    }.padding(.vertical, 2)
                }
            } header: { Text("已连接的机器") } footer: {
                Text("OneCode 通过 SSH 读取开发机上的原生会话，需要能免密登录，且远端有 Node.js 22。").font(.caption).foregroundStyle(.secondary)
            }
            Section("添加开发机") {
                HStack {
                    TextField("SSH 主机别名", text: $alias, prompt: Text("例如 devbox")).onSubmit(add)
                    Button("添加", action: add).disabled(alias.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                Text("别名来自 ~/.ssh/config。可先在终端运行 ssh -o BatchMode=yes 别名 'node --version' 确认。")
                    .font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
            }
        }.formStyle(.grouped)
            .task { for host in hosts { await check(host) } }
    }
    private func check(_ host: String) async {
        checks[host] = "检查中…"
        let started = Date()
        do {
            let result: Index = try await Worker.call(["--host", host, "list"])
            let ms = Int(Date().timeIntervalSince(started) * 1000)
            checks[host] = result.warnings.isEmpty ? "在线 · \(result.sessions.count) 个会话 · \(ms) ms" : result.warnings.joined(separator: "；")
        } catch { checks[host] = error.localizedDescription }
    }
    private func add() {
        let name = alias.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        post("addHostNamed", name)
        if !hosts.contains(name) { hosts.append(name) }
        alias = ""
        Task { await check(name) }
    }
    private func post(_ command: String, _ argument: String) {
        NotificationCenter.default.post(name: .oneCodeTour, object: nil, userInfo: ["command": command, "argument": argument])
    }
}

private struct PhoneSettings: View {
    @State private var host = PhoneHost.State.notInstalled
    @State private var note = ""
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            PairingPanel(compact: true)
            if host != .notInstalled {
                Divider()
                HStack(alignment: .top, spacing: 10) {
                    Circle().fill(running ? Color.green : Color.orange).frame(width: 8, height: 8).padding(.top, 5)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(running ? "本机的手机服务正在运行" : "本机的手机服务未运行").font(.callout.weight(.medium))
                        Text(note.isEmpty ? "手机可通过中转访问这台 Mac 上的会话。OneCode 更新时会自动同步并重启它。" : note)
                            .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer()
                    Button("重启") { PhoneHost.restart(); note = "已重启"; Task { try? await Task.sleep(nanoseconds: 1_500_000_000); refresh() } }
                }
            }
            let remote = (UserDefaults.standard.dictionary(forKey: "phone.remoteSync") as? [String: String]) ?? [:]
            if !remote.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("开发机上的手机服务").font(.callout.weight(.medium))
                    ForEach(remote.keys.sorted(), id: \.self) { host in
                        HStack { Text(host); Spacer(); Text(remote[host] ?? "").foregroundStyle(.secondary) }.font(.caption)
                    }
                    Text("OneCode 启动时会把更新同步到这些机器，服务会自动重启。").font(.caption).foregroundStyle(.tertiary)
                }
            }
        }.padding(20).frame(maxHeight: .infinity, alignment: .top)
            .task { refresh() }
    }
    private var running: Bool { if case .running = host { return true }; return false }
    private func refresh() {
        // launchctl runs off the main thread; Settings must never stall the app.
        Task.detached(priority: .userInitiated) {
            let state = PhoneHost.state()
            await MainActor.run { apply(state) }
        }
    }
    @MainActor private func apply(_ state: PhoneHost.State) {
        host = state
        if case .stopped(let last) = host, !last.isEmpty { note = "最近日志：" + last }
    }
}

/// Phone pairing: shows a QR code the iPhone app can scan, plus copy and import.
struct PairingPanel: View {
    var compact = false
    @State private var token: ConnectionToken?
    @State private var notice = ""
    @State private var reveal = false
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !compact {
                HStack(spacing: 10) {
                    Image(systemName: "iphone.radiowaves.left.and.right").font(.system(size: 20)).foregroundStyle(.secondary)
                        .frame(width: 38, height: 38).background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 9))
                    VStack(alignment: .leading, spacing: 2) {
                        Text("手机连接").font(.headline)
                        Text("用 iPhone 或 Android 上的 OneCode 继续这些会话").font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            if let token {
                HStack(alignment: .top, spacing: 18) {
                    ZStack {
                        // The real code is drawn only after the user asks, so screenshots and screen sharing do not leak it.
                        if reveal, let image = Self.qr(token.portable) {
                            Image(nsImage: image).interpolation(.none).resizable().frame(width: 150, height: 150)
                        } else {
                            Image(systemName: "qrcode").resizable().scaledToFit().frame(width: 120, height: 120)
                                .foregroundStyle(Color.black.opacity(0.08))
                        }
                        if !reveal {
                            Button { reveal = true } label: {
                                Label("显示二维码", systemImage: "eye").font(.callout.weight(.medium))
                                    .padding(.horizontal, 10).padding(.vertical, 6)
                                    .background(.regularMaterial, in: Capsule(style: .circular))
                            }.buttonStyle(.plain)
                        }
                    }.frame(width: 166, height: 166)
                        .background(Color.white, in: RoundedRectangle(cornerRadius: 12))
                        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(MacChrome.outline) }
                    VStack(alignment: .leading, spacing: 8) {
                        Label("1. 在手机上打开 OneCode", systemImage: "iphone")
                        Label("2. 点「扫描配对二维码」", systemImage: "qrcode.viewfinder")
                        Label("3. 对准左侧二维码", systemImage: "checkmark.circle")
                        Text("中转：" + token.origin).font(.caption.monospaced()).foregroundStyle(.secondary).padding(.top, 4)
                        Button("复制连接令牌") {
                            Clipboard.copy(token.portable); notice = "令牌已复制，可在手机上粘贴。"
                        }.padding(.top, 2)
                    }.font(.callout)
                }
                Text("二维码和令牌等同于访问这些会话的钥匙，只给自己的设备使用。").font(.caption).foregroundStyle(.secondary)
            } else {
                Text("先在中转服务器上用 mobile/pair.py 生成配对，再导入其中的 phone.url。导入后这里会显示二维码。")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if !notice.isEmpty { Text(notice).font(.caption).foregroundStyle(.secondary) }
            HStack {
                Button(token == nil ? "导入配对文件…" : "更换配对文件…") {
                    let panel = NSOpenPanel()
                    panel.canChooseDirectories = false
                    guard panel.runModal() == .OK, let url = panel.url else { return }
                    do { try MacPairing.save(String(contentsOf: url, encoding: .utf8)); token = try MacPairing.read(); notice = "" }
                    catch { notice = error.localizedDescription }
                }
                Spacer()
            }
        }.onAppear {
            // Scripted tours must never trigger a keychain prompt; preview with a sample token.
            if SnapshotTour.requested {
                token = ConnectionToken("HD1." + ConnectionToken.encode(Data("https://relay.example.com".utf8)) + "." +
                                        String(repeating: "A", count: 43) + "." + String(repeating: "B", count: 43))
                return
            }
            do { token = try MacPairing.read() } catch { notice = error.localizedDescription }
        }
    }

    static func qr(_ text: String) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)) else { return nil }
        let rep = NSCIImageRep(ciImage: output)
        let image = NSImage(size: rep.size)
        image.addRepresentation(rep)
        return image
    }
}

/// Conversation text size, 11–20 pt, shared through @AppStorage("reading.size").
enum ReadingSize {
    static func step(_ delta: Double) {
        let now = UserDefaults.standard.object(forKey: "reading.size") as? Double ?? 13
        UserDefaults.standard.set(min(20, max(11, now + delta)), forKey: "reading.size")
    }
    static func reset() { UserDefaults.standard.set(13.0, forKey: "reading.size") }
}

private struct GeneralSettings: View {
    @AppStorage("reading.size") private var readingSize = 13.0
    @AppStorage(AppAppearance.key) private var appearance = "system"
    @AppStorage("notify.replies") private var notify = true
    @AppStorage("dock.badge") private var badge = true
    @AppStorage("sidebar.showEmpty") private var showEmpty = false
    @AppStorage("sidebar.showHidden") private var showHidden = false
    @AppStorage("sidebar.hidden") private var hiddenRaw = ""
    @State private var cleared = false
    var body: some View {
        Form {
            Section("外观") {
                Picker("主题", selection: $appearance) {
                    Text("跟随系统").tag("system"); Text("浅色").tag("light"); Text("深色").tag("dark")
                }.pickerStyle(.segmented).frame(width: 260)
                    .onChange(of: appearance) { _, value in AppAppearance.apply(value) }
                Text("也可以在菜单栏「显示 → 外观」中切换：⌃⌘L 浅色，⌃⌘D 深色。").font(.caption).foregroundStyle(.secondary)
            }
            Section("对话") {
                LabeledContent("文字大小") {
                    HStack(spacing: 10) {
                        Text("A").font(.system(size: 11))
                        Slider(value: $readingSize, in: 11...20, step: 1).frame(width: 180)
                        Text("A").font(.system(size: 17))
                        Text("\(Int(readingSize)) pt").monospacedDigit().foregroundStyle(.secondary).frame(width: 40, alignment: .trailing)
                    }
                }
                Text("也可以用 ⌘+ / ⌘− / ⌘0 调整。").font(.caption).foregroundStyle(.secondary)
            }
            Section("回复完成时") {
                Toggle("发送系统通知", isOn: $notify)
                Toggle("在 Dock 图标上显示进行中的会话数", isOn: $badge)
            }
            Section("会话列表") {
                Toggle("显示没有消息的会话", isOn: $showEmpty)
                Toggle("显示已隐藏的会话", isOn: $showHidden)
                if !hiddenRaw.isEmpty {
                    Button("取消隐藏全部（\(hiddenRaw.split(separator: "\n").count) 条）") { hiddenRaw = "" }
                }
            }
            Section("本地数据") {
                HStack {
                    Text("会话列表和草稿缓存在本机，用于秒开。")
                    Spacer()
                    Button(cleared ? "已清除" : "清除缓存") {
                        if let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
                            try? FileManager.default.removeItem(at: base.appendingPathComponent("OneCode/sessions.json"))
                        }
                        cleared = true
                    }.disabled(cleared)
                }
            }
        }.formStyle(.grouped)
    }
}
