import SwiftUI
import AppKit

/// Color theme. Same presets and rules as linux-app/ui/theme.ts: any picked color stays readable,
/// because filled surfaces and text colors are derived from it instead of used raw.
struct AppTheme: Equatable {
  var accent = "345E50"
  var accent2 = "788E7E"
  var tint = 0.0
  var radius = 9.0
  var gradient = false

  static let finishes: [(name: String, theme: AppTheme)] = [
    ("Sage", AppTheme()),
    ("Carbon", AppTheme(accent: "454847", accent2: "838684")),
    ("Walnut", AppTheme(accent: "70523F", accent2: "A78871")),
    ("Olive", AppTheme(accent: "596039", accent2: "90936E")),
    ("Merlot", AppTheme(accent: "783E4B", accent2: "AF818B")),
    ("Bronze", AppTheme(accent: "805E27", accent2: "B59969")),
  ]

  static let presets: [(name: String, accent: String, accent2: String, gradient: Bool)] = [
    ("Aurora", "5B57D9", "12B5CB", true), ("Ocean", "1668C7", "14B8A6", true), ("Sunset", "C2410C", "DB2777", true),
    ("Forest", "047857", "84CC16", true), ("Graphite", "475569", "94A3B8", true), ("Classic", "1758B8", "1758B8", false),
  ]
  static func earlier(_ preset: (name: String, accent: String, accent2: String, gradient: Bool)) -> AppTheme {
    AppTheme(accent:preset.accent, accent2:preset.accent2, tint:4, radius:8, gradient:preset.gradient)
  }
  var presetName: String {
    Self.finishes.first { $0.theme == self }?.name ?? Self.presets.first { Self.earlier($0) == self }?.name ?? "Custom"
  }

  /// Palettes are built far from the model; `Model.display` keeps this current.
  nonisolated(unsafe) static var current = DisplayPreferences.load().theme

  static func isHex(_ value: String) -> Bool { value.count == 6 && value.allSatisfy(\.isHexDigit) }
  private static func channels(_ hex: String) -> [Double] {
    let value = UInt32(hex, radix: 16) ?? 0
    return [Double((value >> 16) & 255), Double((value >> 8) & 255), Double(value & 255)]
  }
  private static func hex(_ channels: [Double]) -> String {
    channels.map { String(format: "%02X", Int(max(0, min(255, $0.rounded())))) }.joined()
  }
  private static func luminance(_ hex: String) -> Double {
    let c = channels(hex).map { $0 / 255 }.map { $0 <= 0.04045 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4) }
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  static func contrast(_ a: String, _ b: String) -> Double {
    let x = luminance(a), y = luminance(b)
    return (max(x, y) + 0.05) / (min(x, y) + 0.05)
  }
  static func mix(_ a: String, _ b: String, _ t: Double) -> String {
    hex(zip(channels(a), channels(b)).map { $0 + ($1 - $0) * t })
  }
  /// The nearest shade of `color` with a 4.5:1 contrast against `against`, moving toward black or white.
  static func readable(_ color: String, on against: String) -> String {
    let toward = luminance(against) > 0.2 ? "000000" : "FFFFFF"
    for step in 0..<25 {
      let shade = mix(color, toward, Double(step) * 0.04)
      if contrast(shade, against) >= 4.5 { return shade }
    }
    return toward
  }
  static func hex(_ color: Color) -> String? {
    guard let c = NSColor(color).usingColorSpace(.sRGB) else { return nil }
    return hex([c.redComponent * 255, c.greenComponent * 255, c.blueComponent * 255])
  }
}

/// A rounded outline: the theme gradient, or one solid color when gradients are off.
struct ThemedOutline: ViewModifier {
  let palette: SearchPalette
  var radius: Double? = nil
  var focused = false
  var solid: Color? = nil
  func body(content: Content) -> some View {
    let shape = RoundedRectangle(cornerRadius: radius ?? palette.theme.radius)
    return content
      .clipShape(shape)
      .overlay(shape.strokeBorder(palette.theme.gradient ? AnyShapeStyle(palette.edge)
        : AnyShapeStyle(solid ?? (focused ? palette.accentText : palette.border)), lineWidth: focused ? 1.5 : 1)
        .allowsHitTesting(false))
  }
}
extension View {
  func themedOutline(_ palette: SearchPalette, radius: Double? = nil, focused: Bool = false, solid: Color? = nil) -> some View {
    modifier(ThemedOutline(palette: palette, radius: radius, focused: focused, solid: solid))
  }
}
