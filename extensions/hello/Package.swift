// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "hello",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "hello-extension", targets: ["Hello"])],
    dependencies: [.package(url: "https://github.com/burinworks/slashlight", exact: "0.4.6")],
    targets: [
        .executableTarget(name: "Hello", dependencies: [.product(name: "SlashlightSDK", package: "slashlight")], path: ".",
                          exclude: ["manifest.json", "catalog.json"], sources: ["main.swift"]),
    ]
)
