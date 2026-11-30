import AVFoundation
import SwiftUI
import VisionKit

struct PairingView: View {
    @ObservedObject var model: WorkspaceModel
    var completed: () -> Void = {}
    @State private var link = ""
    @State private var scanning = false
    @State private var busy = false
    @State private var error: String?
    @State private var attempt: Task<Void, Never>?

    @Environment(\.colorScheme) private var scheme
    var body: some View {
        ScrollView {
            VStack(spacing: 26) {
                VStack(spacing: 12) {
                    Image("Brand").resizable().frame(width: 76, height: 76)
                        .clipShape(RoundedRectangle(cornerRadius: 18))
                        .overlay { RoundedRectangle(cornerRadius: 18).strokeBorder(Color.primary.opacity(0.08)) }
                        .accessibilityHidden(true)
                    Text("连接你的开发机").font(.title2.weight(.bold))
                    Text("在手机上继续 Mac 和 SSH 开发机里的 Codex、DeepSeek Harness、Claude Code 与 Antigravity 会话。")
                        .font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }.padding(.top, 36)
                VStack(alignment: .leading, spacing: 14) {
                    step(1, "在 Mac 上打开 OneCode", "侧栏底部点手机图标，或打开 设置 → 手机。")
                    step(2, "扫描显示的二维码", "也可以复制连接令牌，粘贴到下面。")
                }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
                    .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 16))
                if DataScannerViewController.isSupported {
                    Button {
                        Task {
                            if await AVCaptureDevice.requestAccess(for: .video), DataScannerViewController.isAvailable { scanning = true }
                            else { error = "相机不可用。可在系统设置中允许相机访问，或粘贴连接令牌。" }
                        }
                    } label: {
                        Label("扫描配对二维码", systemImage: "qrcode.viewfinder").font(.body.weight(.semibold))
                            .frame(maxWidth: .infinity).frame(height: 50)
                            .background(DeskInk.jade, in: RoundedRectangle(cornerRadius: 14)).foregroundStyle(.white)
                    }.buttonStyle(.plain)
                }
                VStack(alignment: .leading, spacing: 8) {
                    Text("或粘贴连接令牌").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    HStack(spacing: 8) {
                        SecureField("HD1.… 或 https://…", text: $link)
                            .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.asciiCapable)
                        if link.isEmpty, UIPasteboard.general.hasStrings {
                            Button("粘贴") { link = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "" }
                                .font(.subheadline.weight(.medium))
                        }
                    }.padding(.horizontal, 14).frame(height: 48)
                        .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 12))
                    if let pairing = try? Pairing(link: link), let host = pairing.endpoint.host {
                        Label("中转 " + host, systemImage: "checkmark.seal").font(.caption).foregroundStyle(.secondary)
                    }
                    Button { connect() } label: {
                        Group { if busy { ProgressView() } else { Text("连接") } }
                            .font(.body.weight(.semibold)).frame(maxWidth: .infinity).frame(height: 48)
                            .background(Color.primary.opacity(link.isEmpty ? 0.06 : 0.12), in: RoundedRectangle(cornerRadius: 12))
                    }.buttonStyle(.plain).disabled(busy || link.isEmpty)
                }
                if let message = error ?? (model.relay == nil ? model.issue : nil) {
                    Label(message, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.orange)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                Text("令牌只保存在这台设备的钥匙串里，下次打开会自动连接。").font(.caption).foregroundStyle(.tertiary)
                    .multilineTextAlignment(.center)
            }.padding(.horizontal, 22).padding(.bottom, 30)
        }
        .background(DeskInk.shelf(scheme))
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle("").navigationBarTitleDisplayMode(.inline)
        .onDisappear { attempt?.cancel() }
        .sheet(isPresented: $scanning) {
            NavigationStack {
                Scanner { value in
                    scanning = false
                    switch value {
                    case .success(let text): link = text; error = nil; connect()
                    case .failure: error = "无法打开相机。请检查相机权限，或粘贴连接令牌。"
                    }
                }
                .navigationTitle("扫描配对二维码").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("关闭") { scanning = false } }
            }
        }
    }

    private func step(_ n: Int, _ title: String, _ detail: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text("\(n)").font(.footnote.weight(.bold)).foregroundStyle(.white)
                .frame(width: 22, height: 22).background(DeskInk.jade, in: Circle())
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.semibold))
                Text(detail).font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    private func connect() {
        guard !busy, !link.isEmpty else { return }
        busy = true
        error = nil
        attempt = Task {
            defer { busy = false }
            do { try await model.pair(link); link = ""; completed() }
            catch { if !Task.isCancelled { self.error = error.localizedDescription } }
        }
    }
}

private struct Scanner: UIViewControllerRepresentable {
    var result: (Result<String, Error>) -> Void

    func makeUIViewController(context: Context) -> ScanController {
        ScanController(result: result)
    }

    func updateUIViewController(_ controller: ScanController, context: Context) {}

    @MainActor final class ScanController: UIViewController, DataScannerViewControllerDelegate {
        private let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
                                                       isHighlightingEnabled: true)
        private let result: (Result<String, Error>) -> Void
        private var finished = false

        init(result: @escaping (Result<String, Error>) -> Void) {
            self.result = result
            super.init(nibName: nil, bundle: nil)
        }
        required init?(coder: NSCoder) { nil }

        override func viewDidLoad() {
            super.viewDidLoad()
            scanner.delegate = self
            addChild(scanner)
            scanner.view.frame = view.bounds
            scanner.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            view.addSubview(scanner.view)
            scanner.didMove(toParent: self)
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard !finished else { return }
            do { try scanner.startScanning() } catch { finish(.failure(error)) }
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            scanner.stopScanning()
        }

        func finish(_ value: Result<String, Error>) {
            guard !finished else { return }
            finished = true
            result(value)
        }
        func dataScanner(_ scanner: DataScannerViewController, didAdd addedItems: [RecognizedItem],
                         allItems: [RecognizedItem]) {
            for case .barcode(let item) in addedItems {
                if let link = item.payloadStringValue, (try? Pairing(link: link)) != nil {
                    scanner.stopScanning()
                    finish(.success(link))
                    return
                }
            }
        }
        func dataScanner(_ scanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            finish(.failure(error))
        }
    }
}
