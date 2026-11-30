// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "HarnessDesk",
    platforms: [.macOS(.v13)],
    targets: [.executableTarget(name: "HarnessDesk", resources: [.copy("Resources")])]
)
