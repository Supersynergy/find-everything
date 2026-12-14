// Color theme proof: production SwiftUI views rendered offscreen with synthetic files.
// Creates no visible window, runs no bootstrap and captures no screen.
import AppKit
import SwiftUI
import Foundation

private func check(_ ok: Bool, _ what: String) {
  guard ok else { FileHandle.standardError.write(Data("FAIL: \(what)\n".utf8)); exit(1) }
  print("ok  \(what)")
}

/// The rendering drawn once into sRGB, row 0 at the top.
struct Pixels {
  let width: Int, height: Int, bytes: [UInt8]
  init(_ bitmap: NSBitmapImageRep) {
    let image = bitmap.cgImage!
    let w = image.width, h = image.height
    var buffer = [UInt8](repeating: 0, count: w * h * 4)
    buffer.withUnsafeMutableBytes {
      let context = CGContext(data: $0.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
        space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
      context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    }
    width = w; height = h; bytes = buffer
  }
}

@main struct ThemePreview {
  @MainActor static func main() async throws {
    let app = NSApplication.shared
    _ = app.setActivationPolicy(.prohibited)
    UserDefaults.standard.setVolatileDomain(["scope": "documents", "showDetail": false, "autoUpdate": false, "instantSearch.v1": true], forName: UserDefaults.argumentDomain)
    let output = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
    defer { UserDefaults.standard.removeObject(forKey: DisplayPreferences.key) }

    // ---------- stored settings ----------
    let legacy = try JSONDecoder().decode(DisplayPreferences.self, from: Data(#"{"appearance":"dark","fontSize":15}"#.utf8))
    check(legacy.theme == AppTheme() && legacy.fontSize == 15 && legacy.appearance == "dark", "settings from 0.3.60 keep their values and get the default theme")
    let damaged = try JSONDecoder().decode(DisplayPreferences.self, from: Data(#"{"themeAccent":"nope","themeTint":900,"fontSize":16}"#.utf8))
    check(damaged.themeAccent == AppTheme().accent && damaged.themeTint == 16 && damaged.fontSize == 16, "a damaged theme value cannot reset other settings")
    let oldDefault = try JSONDecoder().decode(DisplayPreferences.self, from: Data(#"{"themeAccent":"5B57D9","themeAccent2":"12B5CB","themeTint":4,"themeRadius":8,"gradientOutlines":true,"fontSize":16}"#.utf8))
    check(oldDefault.theme == AppTheme() && !oldDefault.gradientOutlines && oldDefault.fontSize == 16, "existing default becomes solid without losing text size")
    let custom = try JSONDecoder().decode(DisplayPreferences.self, from: Data(#"{"themeAccent":"805342","themeAccent2":"12B5CB","themeTint":4,"gradientOutlines":true}"#.utf8))
    check(custom.themeAccent == "805342" && custom.gradientOutlines, "custom colors survive the change of default")
    let suite = "fe-theme-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    var chosen = DisplayPreferences()
    chosen.apply(AppTheme(accent: "047857", accent2: "84CC16", tint: 12, radius: 14, gradient: false))
    chosen.hiddenFilters = ["Apps"]
    chosen.persist(defaults)
    check(DisplayPreferences.load(defaults) == chosen, "theme and hidden quick filters survive a restart")
    defaults.removePersistentDomain(forName: suite)

    // ---------- readability and parity with Linux ----------
    let steps = ["00", "33", "66", "99", "CC", "FF"]
    var unreadable = 0
    for r in steps { for g in steps { for b in steps {
      for against in ["FFFFFF", "F1F5F9", "1C2736"] where AppTheme.contrast(AppTheme.readable(r + g + b, on: against), against) < 4.5 { unreadable += 1 }
    } } }
    check(unreadable == 0, "every picked color yields readable fills and text")
    let linux = try String(contentsOfFile: "linux-app/ui/theme.ts", encoding: .utf8)
    check(AppTheme.presets.allSatisfy { linux.contains("['\($0.name)', '#\($0.accent.lowercased())', '#\($0.accent2.lowercased())', \($0.gradient)]") }, "Mac and Linux ship the same presets")

    // ---------- rendering ----------
    let paths = ["/Demo/Documents/Finance/Invoice 2026-001.pdf", "/Demo/Documents/Finance/Invoice-2026-002.pdf", "/Demo/Documents/Archive/Invoice 2025-117.pdf"]
    func model(_ appearance: String, _ theme: AppTheme) async -> Model {
      let m = Model()
      m.autoUpdate = false
      m.display = DisplayPreferences()
      m.display.appearance = appearance
      m.display.apply(theme)
      m.display.habitRanking = false
      m.testRunTool = { _ in "[{\"name\":\"documents\",\"paths\":[\"/Demo/Documents\"],\"exists\":true,\"stale\":false}]" }
      m.ensureSearchService = { fatalError("Theme images must never start a service") }
      await m.loadIndexes()
      m.testSeed(paths: paths, query: "invoice", snapshot: "demo", selection: IndexSet(integer: 0), lead: 0, total: paths.count)
      return m
    }
    func preset(_ name: String) -> AppTheme {
      let p = AppTheme.presets.first { $0.name == name }!
      return AppTheme.earlier(p)
    }
    func main(_ m: Model, _ name: String) throws -> Pixels {
      try render(RootView().environmentObject(m), size: NSSize(width: 1040, height: 620), appearance: m.display.appearance, to: output.appendingPathComponent(name + ".png"))
    }

    var adjusted = DisplayPreferences()
    adjusted.themeRadius = 11
    check(adjusted.theme.presetName == "Custom", "adjusted corners clear the preset checkmark")
    adjusted.apply(preset("Aurora"))
    check(try JSONDecoder().decode(DisplayPreferences.self,from:JSONEncoder().encode(adjusted)) == adjusted, "explicit legacy preset survives relaunch")
    for finish in AppTheme.finishes {
      var prefs = DisplayPreferences()
      prefs.apply(finish.theme)
      check(try JSONDecoder().decode(DisplayPreferences.self,from:JSONEncoder().encode(prefs)) == prefs, "\(finish.name) persists")
      for palette in [SearchPalette.light, .dark].map({ $0.themed(finish.theme) }) {
        let marker = AppTheme.readable(finish.theme.accent,on:palette.panel)
        check(AppTheme.contrast(marker,palette.panel) >= 4.5 && AppTheme.contrast(palette.accent,"FFFFFF") >= 4.5, "\(finish.name) contrast")
      }
    }
    let sage = await model("light", AppTheme())
    sage.display.nameColumnWidth = 480
    let sample = paths + (1...18).map { "/Demo/Projects/Research/Notes-\($0).md" }
    sage.testSeed(paths:sample,query:"",snapshot:"demo",selection:IndexSet(integer:0),lead:0,total:sample.count)
    let light = try render(RootView().environmentObject(sage),size:NSSize(width:1440,height:620),appearance:"light",to:output.appendingPathComponent("mac-sage-light.png"))
    check(count(light, "5B57D9") == 0 && count(light, "12B5CB") == 0, "no legacy indigo or cyan in default search")
    sage.showDetail = true
    sage.display.showIcons = false
    sage.display.hiddenFilters = QuickFilterChip.all.map(\.label)
    check(!QuickFilterBar.isVisible(sage.display), "no empty toolbar when every quick filter is hidden")
    _ = try render(RootView().environmentObject(sage),size:NSSize(width:640,height:420),appearance:"light",to:output.appendingPathComponent("mac-compact.png"))
    _ = try main(await model("dark", AppTheme()), "mac-sage-dark")

    let aurora = try main(await model("light", preset("Aurora")), "mac-aurora-light")
    check(count(aurora, "5B57D9") > 800, "Aurora fills the selected row")
    check(count(aurora, "12B5CB", rows: 0..<0.12) > 20, "the search field has a gradient outline reaching the second color")
    let sunset = try main(await model("dark", preset("Sunset")), "mac-sunset-dark")
    check(count(sunset, "C2410C") > 800 && count(sunset, "5B57D9") == 0, "switching the preset recolors the window")
    let classic = try main(await model("light", preset("Classic")), "mac-classic-light")
    check(count(classic, "12B5CB", rows: 0..<0.12) == 0, "Classic draws no gradient")

    let detail = await model("light", preset("Aurora"))
    detail.showDetail = true
    let preview = try main(detail, "mac-preview-pane")
    // Column titles must end where the rows end, not run above the 280 pt preview pane.
    let header = headerBand(preview)
    check(ink(preview, x: 0.02..<0.33, y: header) > 20, "header titles found where expected")
    check(ink(preview, x: 0.75..<0.995, y: header) == 0, "no column title sits above the preview pane")

    let options = await model("light", AppTheme())
    _ = try render(SearchOptionsView().environmentObject(options), size: NSSize(width: 520, height: 440), appearance: "light", to: output.appendingPathComponent("mac-theme-editor.png"))
    print("theme: Mac checks passed, images in \(output.path)")
  }

  @MainActor static func render<V: View>(_ view: V, size: NSSize, appearance: String, to file: URL) throws -> Pixels {
    let host = NSHostingView(rootView: view)
    let frame = NSRect(origin: .zero, size: size)
    let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
    window.appearance = NSAppearance(named: appearance == "dark" ? .darkAqua : .aqua)
    host.frame = frame
    window.contentView = host
    host.layoutSubtreeIfNeeded()
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.35))
    host.layoutSubtreeIfNeeded()
    host.displayIfNeeded()
    precondition(!window.isVisible && !NSApp.isActive, "Do not take the user's focus")
    guard let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { fatalError("No native bitmap") }
    host.cacheDisplay(in: host.bounds, to: bitmap)
    guard let png = bitmap.representation(using: .png, properties: [:]), png.count > 4000 else { fatalError("Empty native rendering") }
    try png.write(to: file)
    return Pixels(bitmap)
  }

  private static func rgb(_ image: Pixels, _ x: Int, _ y: Int) -> [Double] {
    let i = (y * image.width + x) * 4
    return [Double(image.bytes[i]) / 255, Double(image.bytes[i + 1]) / 255, Double(image.bytes[i + 2]) / 255]
  }
  /// Sampled pixels close to `hex`; `rows` is a share of the image height from the top.
  private static func count(_ bitmap: Pixels, _ hex: String, rows: Range<Double> = 0..<1) -> Int {
    let value = UInt32(hex, radix: 16)!
    let want = [Double((value >> 16) & 255) / 255, Double((value >> 8) & 255) / 255, Double(value & 255) / 255]
    var found = 0
    for y in stride(from: Int(rows.lowerBound * Double(bitmap.height)), to: Int(rows.upperBound * Double(bitmap.height)), by: 1) {
      for x in stride(from: 0, to: bitmap.width, by: 1) where zip(rgb(bitmap, x, y), want).allSatisfy({ abs($0 - $1) < 0.09 }) { found += 1 }
    }
    return found
  }
  /// The column header sits directly above the first (selected, accent filled) row.
  private static func headerBand(_ bitmap: Pixels) -> Range<Int> {
    let x = Int(Double(bitmap.width) * 0.02), scale = bitmap.width / 1040
    for y in (90 * scale)..<(bitmap.height / 2) {
      let p = rgb(bitmap, x, y)
      if p[2] > 0.6 && p[0] < 0.55 && p[1] < 0.55 { return (y - 22 * scale)..<(y - 5 * scale) }
    }
    fatalError("Selected row not found")
  }
  /// Dark text pixels inside a region.
  private static func ink(_ bitmap: Pixels, x: Range<Double>, y: Range<Int>) -> Int {
    var found = 0
    for row in y {
      for column in Int(x.lowerBound * Double(bitmap.width))..<Int(x.upperBound * Double(bitmap.width)) where rgb(bitmap, column, row).reduce(0, +) < 1.2 { found += 1 }
    }
    return found
  }
}
