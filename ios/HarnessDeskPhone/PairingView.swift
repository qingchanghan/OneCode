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

    var body: some View {
        Form {
            Section {
                Label("HarnessDesk", systemImage: "terminal.fill").font(.title2.bold())
                Text("在 Mac 的 HarnessDesk 点侧栏底部的手机按钮，复制连接令牌。首次连接后将存入这部 iPhone 的钥匙串。")
                    .foregroundStyle(.secondary)
            }
            Section("开发机配对") {
                if DataScannerViewController.isSupported {
                    Button("扫描配对二维码", systemImage: "qrcode.viewfinder") {
                        Task {
                            if await AVCaptureDevice.requestAccess(for: .video), DataScannerViewController.isAvailable {
                                scanning = true
                            } else {
                                error = "相机不可用。可在系统设置中允许相机访问，或粘贴配对链接。"
                            }
                        }
                    }
                }
                SecureField("连接令牌或配对链接", text: $link)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.asciiCapable)
                if let pairing = try? Pairing(link: link), let host = pairing.endpoint.host {
                    LabeledContent("中转", value: host)
                }
                Button {
                    busy = true
                    error = nil
                    attempt = Task {
                        defer { busy = false }
                        do { try await model.pair(link); link = ""; completed() }
                        catch { if !Task.isCancelled { self.error = error.localizedDescription } }
                    }
                } label: {
                    if busy { ProgressView() } else { Text("连接开发机") }
                }.disabled(busy || link.isEmpty)
            }
            if let message = error ?? (model.relay == nil ? model.issue : nil) {
                Text(message).foregroundStyle(.secondary)
            }
        }
        .navigationTitle("连接开发机")
        .onDisappear { attempt?.cancel() }
        .sheet(isPresented: $scanning) {
            NavigationStack {
                Scanner { value in
                    scanning = false
                    switch value {
                    case .success(let text): link = text; error = nil
                    case .failure: error = "无法打开相机。请检查相机权限，或粘贴配对链接。"
                    }
                }
                .navigationTitle("扫描配对二维码").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("关闭") { scanning = false } }
            }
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
