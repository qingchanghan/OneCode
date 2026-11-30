// Prepare a transparent Dock tile from the full-bleed iOS master.
import AppKit

guard CommandLine.arguments.count == 3,
      let source = NSImage(contentsOfFile: CommandLine.arguments[1]),
      let pixels = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 1024,
                                    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
      let context = NSGraphicsContext(bitmapImageRep: pixels) else {
    fatalError("Expected an app icon image and an output PNG path")
}
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = context
NSColor.clear.setFill()
NSRect(x: 0, y: 0, width: 1024, height: 1024).fill(using: .copy)
let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
NSBezierPath(roundedRect: tile, xRadius: 181, yRadius: 181).addClip()
context.imageInterpolation = .high
source.draw(in: tile)
NSGraphicsContext.restoreGraphicsState()
guard let png = pixels.representation(using: .png, properties: [:]) else { fatalError("Could not encode the Dock icon") }
try png.write(to: URL(fileURLWithPath: CommandLine.arguments[2]), options: .atomic)
