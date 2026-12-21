// Renders a 1024px app icon: an SF Symbol in white on a rounded gradient square.
// usage: swift make-icon.swift <symbol> <out.png> <hexTop> <hexBottom>
import AppKit
let a = CommandLine.arguments
func color(_ h: String) -> NSColor {
    let v = UInt32(h, radix: 16) ?? 0
    return NSColor(red: CGFloat((v >> 16) & 255) / 255, green: CGFloat((v >> 8) & 255) / 255, blue: CGFloat(v & 255) / 255, alpha: 1)
}
let size = 1024.0
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 1024, bitsPerSample: 8, samplesPerPixel: 4,
                           hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
let inset = 100.0, r = NSRect(x: inset, y: inset, width: size - 2 * inset, height: size - 2 * inset)
let path = NSBezierPath(roundedRect: r, xRadius: 185, yRadius: 185)
NSGradient(starting: color(a[3]), ending: color(a[4]))!.draw(in: path, angle: -90)
let cfg = NSImage.SymbolConfiguration(pointSize: 440, weight: .semibold).applying(.init(paletteColors: [.white]))
let sym = NSImage(systemSymbolName: a[1], accessibilityDescription: nil)!.withSymbolConfiguration(cfg)!
let s = sym.size
sym.draw(in: NSRect(x: (size - s.width) / 2, y: (size - s.height) / 2, width: s.width, height: s.height))
NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: a[2]))
