// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "OneCode",
    platforms: [.macOS(.v13)],
    products: [.executable(name: "OneCode", targets: ["HarnessDesk"])],
    targets: [.executableTarget(name: "HarnessDesk", resources: [.copy("Resources")])]
)
