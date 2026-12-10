import AppKit
import SwiftUI

// MARK: - Index-Backed Storage Analysis Models

struct IndexedFolderRow: Decodable, Identifiable {
  let path: String
  let name: String
  let isDir: Bool
  let bytes: Int64
  let files: Int
  let share: Double
  let staleBytes: Int64
  let newestMtimeMs: Double
  let category: String
  var id: String { path }
}

struct IndexedFileRow: Decodable, Identifiable {
  let path: String
  let name: String
  let parent: String
  let bytes: Int64
  let mtimeMs: Double
  let ext: String
  let category: String
  let ageDays: Int?
  var id: String { path }
}

struct CategoryBucket: Decodable, Identifiable {
  let id: String
  let label: String
  let bytes: Int64
  let files: Int
  let share: Double
  let searchQuery: String
}

struct ExtensionBucket: Decodable, Identifiable {
  let ext: String
  let bytes: Int64
  let files: Int
  let share: Double
  var id: String { ext }
}

struct BloatItem: Decodable, Identifiable {
  let id: String
  let title: String
  let path: String
  let kind: String
  let safety: String
  let bytes: Int64
  let files: Int
  let reason: String
  let cleanCommand: String?
  let trashable: Bool
}

struct DuplicateFileEntry: Decodable, Identifiable {
  let path: String
  let mtimeMs: Double
  let keepRecommended: Bool
  var id: String { path }
}

struct VerifiedDuplicateGroup: Decodable, Identifiable {
  let hash: String
  let sizeBytes: Int64
  let copies: Int
  let reclaimableBytes: Int64
  let name: String
  let ext: String
  let verification: String
  let files: [DuplicateFileEntry]
  var id: String { "\(hash)-\(sizeBytes)-\(name)" }
}

struct IndexedSpaceVolume: Decodable {
  let totalBytes: Int64
  let availableBytes: Int64
  let usedBytes: Int64
  let freeBytes: Int64
}

struct IndexedSpaceSummary: Decodable {
  let totalBytes: Int64
  let fileCount: Int
  let folderCount: Int
  let largestFileBytes: Int64
  let bloatBytes: Int64
  let staleBytes: Int64
  let duplicateWasteBytes: Int64
  let duplicateGroups: Int
}

struct IndexedSpaceReport: Decodable {
  let root: String
  let source: String
  let indexName: String
  let elapsedMs: Int
  let minFileBytes: Int64
  let staleDays: Int
  let pumAvailable: Bool
  let volume: IndexedSpaceVolume
  let summary: IndexedSpaceSummary
  let folders: [IndexedFolderRow]
  let largest: [IndexedFileRow]
  let categories: [CategoryBucket]
  let extensions: [ExtensionBucket]
  let stale: [IndexedFileRow]
  let bloat: [BloatItem]
  let duplicates: [VerifiedDuplicateGroup]
  let duplicatesTruncated: Bool
  let duplicatesReadBytes: Int64
}

// MARK: - ViewModel

@MainActor final class SpaceInspectorModel: ObservableObject {
  @Published private(set) var report: IndexedSpaceReport?
  @Published private(set) var running = false
  @Published private(set) var error: String?
  @Published var actionNotice: String?
  @Published var pumOutput: String?
  @Published var pumRunning = false

  private var process: Process?
  private var generation = 0

  func analyze(
    executable: String?,
    root: String,
    mode: String,
    minDupSize: String,
    staleDays: Int
  ) {
    guard let executable else {
      error = "Find Everything CLI is missing."
      return
    }
    let expanded = (root as NSString).expandingTildeInPath
    guard expanded.hasPrefix("/") else {
      error = "Choose an absolute folder path."
      return
    }
    stop()
    generation += 1
    let run = generation

    let child = Process()
    let out = Pipe()
    let err = Pipe()
    child.executableURL = URL(fileURLWithPath: executable)
    var args = ["space", "analyze", expanded, "--mode", mode, "--stale-days", String(staleDays), "--json"]
    if !minDupSize.trimmingCharacters(in: .whitespaces).isEmpty {
      args += ["--min-size", minDupSize.trimmingCharacters(in: .whitespaces)]
    }
    child.arguments = args
    child.standardInput = FileHandle.nullDevice
    child.standardOutput = out
    child.standardError = err

    do {
      try child.run()
    } catch {
      self.error = error.localizedDescription
      return
    }
    self.error = nil
    self.running = true
    self.process = child

    DispatchQueue.global(qos: .userInitiated).async {
      var data = Data()
      while true {
        let next = out.fileHandleForReading.availableData
        if next.isEmpty { break }
        if data.count + next.count > 24 * 1024 * 1024 {
          if child.isRunning { child.terminate() }
          break
        }
        data.append(next)
      }
      let diagnostics = err.fileHandleForReading.readDataToEndOfFile().prefix(1024)
      child.waitUntilExit()
      let payload = data
      let rc = child.terminationStatus
      let failure = String(decoding: diagnostics, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)

      Task { @MainActor in
        guard self.generation == run else { return }
        self.running = false
        self.process = nil
        guard rc == 0 else {
          self.error = failure.isEmpty ? "Storage analysis stopped (exit \(rc))." : failure
          return
        }
        do {
          self.report = try JSONDecoder().decode(IndexedSpaceReport.self, from: payload)
        } catch {
          self.error = "Unexpected storage report: \(error.localizedDescription)"
        }
      }
    }
  }

  func stop() {
    generation += 1
    if let task = process, task.isRunning { task.terminate() }
    process = nil
    running = false
  }

  func moveToTrash(_ paths: [String], onComplete: @escaping (Int) -> Void) {
    let urls = paths.compactMap { p -> URL? in
      FileManager.default.fileExists(atPath: p) ? URL(fileURLWithPath: p) : nil
    }
    guard !urls.isEmpty else {
      actionNotice = "Nothing to move — file(s) already removed."
      onComplete(0)
      return
    }
    NSWorkspace.shared.recycle(urls) { [weak self] recycled, err in
      Task { @MainActor in
        if let err {
          self?.error = "Move to Trash failed: \(err.localizedDescription)"
          onComplete(0)
        } else {
          self?.actionNotice = "Moved \(recycled.count) item(s) to macOS Trash (reversible)."
          onComplete(recycled.count)
        }
      }
    }
  }

  func runSafeCleanCommand(_ command: String, onDone: @escaping () -> Void) {
    // Allowlist only verified safe cache-prune commands
    let allowed: Set<String> = [
      "brew cleanup --prune=all",
      "bun pm cache rm",
      "npm cache clean --force",
      "pnpm store prune",
      "uv cache clean",
      "pip cache purge",
    ]
    guard allowed.contains(command) else {
      error = "Blocked unrecognized cleanup command."
      return
    }
    running = true
    error = nil
    actionNotice = "Running: \(command)…"
    DispatchQueue.global(qos: .utility).async {
      let proc = Process()
      let out = Pipe()
      let err = Pipe()
      proc.executableURL = URL(fileURLWithPath: "/bin/zsh")
      proc.arguments = ["-lc", command]
      proc.standardInput = FileHandle.nullDevice
      proc.standardOutput = out
      proc.standardError = err
      var status: Int32 = -1
      var msg = ""
      do {
        try proc.run()
        let o = String(decoding: out.fileHandleForReading.readDataToEndOfFile().prefix(1024), as: UTF8.self)
        let e = String(decoding: err.fileHandleForReading.readDataToEndOfFile().prefix(1024), as: UTF8.self)
        proc.waitUntilExit()
        status = proc.terminationStatus
        msg = (o + "\n" + e).trimmingCharacters(in: .whitespacesAndNewlines)
      } catch {
        msg = error.localizedDescription
      }
      Task { @MainActor in
        self.running = false
        if status == 0 {
          self.actionNotice = "Done: \(command)"
          onDone()
        } else {
          self.error = msg.isEmpty ? "Command exited with \(status)." : msg
        }
      }
    }
  }

  func runPumStatus() {
    guard !pumRunning else { return }
    pumRunning = true
    pumOutput = nil
    DispatchQueue.global(qos: .utility).async {
      let proc = Process()
      let out = Pipe()
      let err = Pipe()
      proc.executableURL = URL(fileURLWithPath: "/bin/zsh")
      proc.arguments = ["-lc", "pum status 2>&1 | head -n 40"]
      proc.standardInput = FileHandle.nullDevice
      proc.standardOutput = out
      proc.standardError = err
      var text = ""
      do {
        try proc.run()
        let data = out.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
      } catch {
        text = "Could not run pum status: \(error.localizedDescription)"
      }
      Task { @MainActor in
        self.pumRunning = false
        self.pumOutput = text.isEmpty ? "pum returned no output." : text
      }
    }
  }
}

// MARK: - Pending Confirmation State

private enum PendingConfirm: Identifiable {
  case trashItem(title: String, paths: [String])
  case runCommand(title: String, command: String)

  var id: String {
    switch self {
    case .trashItem(let t, let p): return "trash-\(t)-\(p.count)"
    case .runCommand(let t, let c): return "cmd-\(t)-\(c)"
    }
  }
}

// MARK: - Main Storage Inspector View

struct SpaceInspector: View {
  let executable: String?
  var onOpenQuery: ((String) -> Void)? = nil

  @Environment(\.dismiss) private var dismiss
  @StateObject private var model = SpaceInspectorModel()
  @State private var root: String
  @State private var mode = "folders"
  @State private var folderView = "list"
  @State private var minDupSize = "100KiB"
  @State private var staleDays = 90
  @State private var expandedDup: String?
  @State private var showPumPopover = false
  @State private var pendingConfirm: PendingConfirm?
  @State private var folderFilter = ""
  @FocusState private var pathFocused: Bool

  init(executable: String?, initialRoot: String, onOpenQuery: ((String) -> Void)? = nil) {
    self.executable = executable
    self.onOpenQuery = onOpenQuery
    _root = State(initialValue: initialRoot)
  }

  private let modes: [(String, String, String)] = [
    ("folders", "Folders", "folder.fill"),
    ("bloat", "Cleanup", "sparkles"),
    ("duplicates", "Duplicates", "doc.on.doc.fill"),
    ("largest", "Largest", "arrow.up.right.circle.fill"),
    ("types", "Types", "chart.pie.fill"),
    ("stale", "Stale", "clock.arrow.circlepath"),
    ("volume", "Volume", "internaldrive.fill"),
  ]

  private let dupPresets = ["10KiB", "100KiB", "1MiB", "10MiB", "50MiB"]
  private let stalePresets = [30, 90, 180, 365]

  private func fmtBytes(_ size: Int64) -> String {
    ByteCountFormatter.string(fromByteCount: size, countStyle: .file)
  }

  private func fmtPercent(_ share: Double) -> String {
    let pct = share * 100
    if pct < 0.1 && pct > 0 { return "<0.1%" }
    return String(format: "%.1f%%", pct)
  }

  private func run(targetRoot: String? = nil, targetMode: String? = nil) {
    let r = targetRoot ?? root
    let m = targetMode ?? mode
    if let targetRoot { root = targetRoot }
    if let targetMode { mode = targetMode }
    let apiMode = (m == "folders" || m == "volume" || m == "types") ? "overview" : m
    model.analyze(
      executable: executable,
      root: r,
      mode: apiMode,
      minDupSize: minDupSize,
      staleDays: staleDays
    )
  }

  private var breadcrumbs: [(label: String, path: String)] {
    let clean = (root as NSString).expandingTildeInPath
    if clean == "/" { return [("/", "/")] }
    let parts = clean.split(separator: "/").map(String.init)
    var out: [(String, String)] = [("/", "/")]
    var acc = ""
    for part in parts {
      acc += "/" + part
      out.append((part, acc))
    }
    return out
  }

  private var quickRoots: [(String, String)] {
    let home = NSHomeDirectory()
    var list: [(String, String)] = [("Home", home), ("Downloads", home + "/Downloads"), ("Documents", home + "/Documents")]
    if FileManager.default.fileExists(atPath: home + "/BASE") {
      list.append(("BASE", home + "/BASE"))
    }
    list.append(("Apps", "/Applications"))
    list.append(("All (/)", "/"))
    return list
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      headerBar
      pathAndQuickRootsBar
      if let report = model.report {
        kpiCards(report)
      }
      modePickerBar
      if let notice = model.actionNotice {
        HStack(spacing: 8) {
          Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
          Text(notice).font(.caption).lineLimit(2)
          Spacer()
          Button("Dismiss") { model.actionNotice = nil }.buttonStyle(.borderless).font(.caption)
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(Color.green.opacity(0.1), in: RoundedRectangle(cornerRadius: 7))
      }
      if let error = model.error {
        HStack(spacing: 8) {
          Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
          Text(error).foregroundStyle(.red).font(.caption).lineLimit(2)
          Spacer()
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(Color.red.opacity(0.09), in: RoundedRectangle(cornerRadius: 7))
      }

      Group {
        if model.running && model.report == nil {
          VStack(spacing: 10) {
            ProgressView().controlSize(.regular)
            Text("Analyzing indexed storage…").font(.headline)
            Text("Instant SQLite index aggregation · zero disk traversal").font(.caption).foregroundStyle(.secondary)
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let report = model.report {
          contentForMode(report)
        } else {
          VStack(spacing: 10) {
            Image(systemName: "internaldrive").font(.system(size: 32)).foregroundStyle(.secondary)
            Text("Ready to inspect disk usage").font(.headline)
            Button("Analyze Now") { run() }.buttonStyle(.borderedProminent)
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }

      footerBar
    }
    .padding(16)
    .frame(minWidth: 880, idealWidth: 980, minHeight: 580, idealHeight: 680)
    .onAppear {
      if model.report == nil && !model.running {
        run()
      }
    }
    .onDisappear { model.stop() }
    .alert(item: $pendingConfirm) { confirm in
      switch confirm {
      case .trashItem(let title, let paths):
        return Alert(
          title: Text("Move to Trash?"),
          message: Text("Move \(paths.count == 1 ? "\"\(title)\"" : "\(paths.count) items (\(title))") to macOS Trash? You can restore them anytime from Trash."),
          primaryButton: .destructive(Text("Move to Trash")) {
            model.moveToTrash(paths) { count in
              if count > 0 { run() }
            }
          },
          secondaryButton: .cancel()
        )
      case .runCommand(let title, let command):
        return Alert(
          title: Text("Clean \(title)?"),
          message: Text("This runs the official safe cache command:\n\n\(command)\n\nOnly cached/regenerable files are cleared."),
          primaryButton: .default(Text("Run Cleanup")) {
            model.runSafeCleanCommand(command) {
              run()
            }
          },
          secondaryButton: .cancel()
        )
      }
    }
  }

  // MARK: - Header & Navigation

  private var headerBar: some View {
    HStack(spacing: 10) {
      Label("Storage Inspector", systemImage: "internaldrive.fill")
        .font(.title2.weight(.semibold))
      if let report = model.report {
        Text("Index: \(report.indexName) · \(report.elapsedMs) ms")
          .font(.caption.weight(.medium))
          .padding(.horizontal, 8).padding(.vertical, 3)
          .background(Color.accentColor.opacity(0.14), in: Capsule())
          .foregroundStyle(Color.accentColor)
      }
      if model.running {
        ProgressView().controlSize(.small)
      }
      Spacer()
      if model.report?.pumAvailable == true {
        Button {
          showPumPopover.toggle()
          if showPumPopover && model.pumOutput == nil { model.runPumStatus() }
        } label: {
          Label("PUM Health", systemImage: "shippingbox")
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .popover(isPresented: $showPumPopover, arrowEdge: .bottom) {
          VStack(alignment: .leading, spacing: 8) {
            HStack {
              Label("PUM Package Health (Read-Only)", systemImage: "shippingbox.fill").font(.headline)
              Spacer()
              Button("Refresh") { model.runPumStatus() }.controlSize(.small)
            }
            if model.pumRunning {
              ProgressView("Checking installed toolchains…").controlSize(.small)
            } else if let out = model.pumOutput {
              ScrollView {
                Text(out).font(.system(size: 11, design: .monospaced)).textSelection(.enabled)
                  .frame(maxWidth: .infinity, alignment: .leading)
              }.frame(width: 480, height: 220)
            }
          }.padding(12)
        }
      }
      Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
    }
  }

  private var pathAndQuickRootsBar: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        TextField("Folder path", text: $root)
          .textFieldStyle(.roundedBorder)
          .focused($pathFocused)
          .onSubmit { if !model.running { run() } }
          .accessibilityLabel("Folder path")
        Button("Choose…") {
          let panel = NSOpenPanel()
          panel.canChooseDirectories = true
          panel.canChooseFiles = false
          if panel.runModal() == .OK, let url = panel.url {
            run(targetRoot: url.path)
          }
        }
        if model.running {
          Button("Stop", action: model.stop)
        } else {
          Button("Analyze") { run() }.keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent)
        }
      }

      HStack(spacing: 6) {
        // Breadcrumb drill-up bar
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 2) {
            ForEach(Array(breadcrumbs.enumerated()), id: \.offset) { idx, crumb in
              if idx > 0 {
                Image(systemName: "chevron.right").font(.system(size: 9)).foregroundStyle(.tertiary)
              }
              Button(crumb.label) {
                run(targetRoot: crumb.path)
              }
              .buttonStyle(.borderless)
              .font(.system(size: 11, weight: idx == breadcrumbs.count - 1 ? .semibold : .regular))
              .foregroundStyle(idx == breadcrumbs.count - 1 ? .primary : .secondary)
            }
          }
        }
        Spacer(minLength: 8)
        HStack(spacing: 4) {
          ForEach(quickRoots, id: \.0) { item in
            let active = (root as NSString).expandingTildeInPath == item.1
            Button(item.0) { run(targetRoot: item.1) }
              .buttonStyle(.plain)
              .font(.system(size: 10.5, weight: active ? .semibold : .medium))
              .padding(.horizontal, 7).padding(.vertical, 3)
              .background(active ? Color.accentColor.opacity(0.18) : Color.secondary.opacity(0.1), in: Capsule())
              .foregroundStyle(active ? Color.accentColor : .primary)
          }
        }
      }
    }
  }

  // MARK: - KPI Dashboard Cards

  private func kpiCards(_ report: IndexedSpaceReport) -> some View {
    HStack(spacing: 10) {
      kpiCard(
        title: "Analyzed Size",
        value: fmtBytes(report.summary.totalBytes),
        subtitle: "\(report.summary.fileCount.formatted()) files · \(report.summary.folderCount) items",
        icon: "chart.bar.fill",
        tint: .blue,
        active: mode == "folders"
      ) { mode = "folders" }

      kpiCard(
        title: "Reclaimable Bloat",
        value: fmtBytes(report.summary.bloatBytes),
        subtitle: "\(report.bloat.count) caches, builds & installers",
        icon: "sparkles",
        tint: .orange,
        active: mode == "bloat"
      ) { mode = "bloat" }

      kpiCard(
        title: "Verified Duplicates",
        value: fmtBytes(report.summary.duplicateWasteBytes),
        subtitle: "\(report.summary.duplicateGroups) groups · safe keep-1",
        icon: "doc.on.doc.fill",
        tint: .purple,
        active: mode == "duplicates"
      ) {
        mode = "duplicates"
        if report.duplicates.isEmpty { run(targetMode: "duplicates") }
      }

      let freeRatio = report.volume.totalBytes > 0 ? Double(report.volume.usedBytes) / Double(report.volume.totalBytes) : 0
      kpiCard(
        title: "Disk Available",
        value: fmtBytes(report.volume.availableBytes),
        subtitle: "\(Int(freeRatio * 100))% of \(fmtBytes(report.volume.totalBytes)) used",
        icon: "internaldrive.fill",
        tint: freeRatio > 0.88 ? .red : .teal,
        active: mode == "volume"
      ) { mode = "volume" }
    }
  }

  private func kpiCard(
    title: String,
    value: String,
    subtitle: String,
    icon: String,
    tint: Color,
    active: Bool,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 5) {
          Image(systemName: icon).font(.system(size: 11)).foregroundStyle(tint)
          Text(title).font(.system(size: 10.5, weight: .medium)).foregroundStyle(.secondary)
          Spacer()
        }
        Text(value).font(.system(size: 17, weight: .bold)).monospacedDigit().foregroundStyle(.primary)
        Text(subtitle).font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1)
      }
      .padding(.horizontal, 10).padding(.vertical, 8)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        RoundedRectangle(cornerRadius: 9)
          .fill(active ? tint.opacity(0.12) : Color(nsColor: .controlBackgroundColor))
      )
      .overlay(
        RoundedRectangle(cornerRadius: 9)
          .strokeBorder(active ? tint.opacity(0.55) : Color.secondary.opacity(0.18), lineWidth: 1)
      )
    }
    .buttonStyle(.plain)
  }

  // MARK: - Mode Picker

  private var modePickerBar: some View {
    HStack(spacing: 8) {
      Picker("Mode", selection: $mode) {
        ForEach(modes, id: \.0) { m in
          Label(m.1, systemImage: m.2).tag(m.0)
        }
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      .onChange(of: mode) { newMode in
        if newMode == "duplicates" {
          run(targetMode: "duplicates")
        }
      }

      if mode == "folders" {
        Picker("View", selection: $folderView) {
          Image(systemName: "list.bullet").tag("list")
          Image(systemName: "square.grid.2x2").tag("map")
        }
        .pickerStyle(.segmented)
        .frame(width: 72)
      }
    }
  }

  // MARK: - Mode Views

  @ViewBuilder private func contentForMode(_ report: IndexedSpaceReport) -> some View {
    switch mode {
    case "folders":
      foldersView(report)
    case "bloat":
      bloatView(report)
    case "duplicates":
      duplicatesView(report)
    case "largest":
      largestView(report)
    case "types":
      typesView(report)
    case "stale":
      staleView(report)
    case "volume":
      volumeView(report)
    default:
      foldersView(report)
    }
  }

  // 1. Folders (TreeSize Pro Style + Interactive Treemap)
  private func foldersView(_ report: IndexedSpaceReport) -> some View {
    let filtered = folderFilter.isEmpty
      ? report.folders
      : report.folders.filter { $0.name.localizedCaseInsensitiveContains(folderFilter) }
    return VStack(alignment: .leading, spacing: 6) {
      HStack {
        TextField("Filter visible folders…", text: $folderFilter)
          .textFieldStyle(.roundedBorder)
          .frame(maxWidth: 240)
        Spacer()
        Text("Click any folder to drill down instantly").font(.caption).foregroundStyle(.secondary)
      }
      if folderView == "map" {
        treemapView(filtered, totalBytes: max(1, report.summary.totalBytes))
      } else {
        List(filtered) { row in
          HStack(spacing: 10) {
            Image(systemName: row.isDir ? "folder.fill" : "doc.fill")
              .foregroundStyle(row.isDir ? Color.accentColor : .secondary)
              .frame(width: 16)
            VStack(alignment: .leading, spacing: 2) {
              HStack(spacing: 6) {
                Text(row.name).font(.system(size: 12.5, weight: row.isDir ? .medium : .regular)).lineLimit(1)
                if row.staleBytes > row.bytes / 2 && row.bytes >= 50 * 1024 * 1024 {
                  Text("Mostly stale")
                    .font(.system(size: 9.5, weight: .medium))
                    .padding(.horizontal, 5).padding(.vertical, 1)
                    .background(Color.orange.opacity(0.15), in: Capsule())
                    .foregroundStyle(.orange)
                }
              }
              Text("\(row.files.formatted()) files\(row.isDir ? "" : " · \(row.category)")")
                .font(.system(size: 10)).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            proportionBar(share: row.share, tint: row.share > 0.35 ? .orange : (row.isDir ? .blue : .teal))
              .frame(width: 150, height: 8)
            Text(fmtPercent(row.share))
              .font(.system(size: 11)).monospacedDigit().foregroundStyle(.secondary)
              .frame(width: 44, alignment: .trailing)
            Text(fmtBytes(row.bytes))
              .font(.system(size: 12, weight: .semibold)).monospacedDigit()
              .frame(width: 78, alignment: .trailing)
            HStack(spacing: 4) {
              if row.isDir {
                Button { run(targetRoot: row.path) } label: { Image(systemName: "chevron.right.circle") }
                  .buttonStyle(.borderless).help("Drill into \(row.name)")
              }
              Button { reveal(row.path) } label: { Image(systemName: "folder") }
                .buttonStyle(.borderless).help("Reveal in Finder")
              Button {
                pendingConfirm = .trashItem(title: row.name, paths: [row.path])
              } label: { Image(systemName: "trash").foregroundStyle(.red.opacity(0.8)) }
                .buttonStyle(.borderless).help("Move to Trash")
            }
          }
          .padding(.vertical, 2)
          .contentShape(Rectangle())
          .onTapGesture(count: 2) {
            if row.isDir { run(targetRoot: row.path) } else { reveal(row.path) }
          }
        }
        .listStyle(.inset(alternatesRowBackgrounds: true))
      }
    }
  }

  private func treemapView(_ rows: [IndexedFolderRow], totalBytes: Int64) -> some View {
    let palette: [Color] = [.blue, .indigo, .teal, .purple, .orange, .cyan, .mint, .pink]
    let top = Array(rows.prefix(18))
    return GeometryReader { geo in
      if top.isEmpty {
        Text("No folder data to visualize.").foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        let splitIdx = max(1, top.count / 2)
        let rowA = Array(top.prefix(splitIdx))
        let rowB = Array(top.dropFirst(splitIdx))
        let sumA = Double(max(1, rowA.reduce(0) { $0 + $1.bytes }))
        let sumB = Double(max(1, rowB.reduce(0) { $0 + $1.bytes }))
        let ratioA = CGFloat(sumA / max(1, sumA + sumB))
        VStack(spacing: 3) {
          treemapStrip(rowA, sum: sumA, width: geo.size.width, height: max(80, geo.size.height * ratioA - 2), palette: palette, offset: 0)
          if !rowB.isEmpty {
            treemapStrip(rowB, sum: sumB, width: geo.size.width, height: max(60, geo.size.height * (1 - ratioA) - 2), palette: palette, offset: splitIdx)
          }
        }
      }
    }
  }

  private func treemapStrip(_ items: [IndexedFolderRow], sum: Double, width: CGFloat, height: CGFloat, palette: [Color], offset: Int) -> some View {
    HStack(spacing: 3) {
      ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
        let w = max(28, width * CGFloat(Double(item.bytes) / sum) - 3)
        let color = palette[(idx + offset) % palette.count]
        Button {
          if item.isDir { run(targetRoot: item.path) } else { reveal(item.path) }
        } label: {
          VStack(alignment: .leading, spacing: 4) {
            if w > 54 {
              Text(item.name).font(.system(size: 12, weight: .semibold)).lineLimit(2).foregroundStyle(.white)
              Text(fmtBytes(item.bytes)).font(.system(size: 11, weight: .medium)).monospacedDigit().foregroundStyle(.white.opacity(0.9))
              Text(fmtPercent(item.share)).font(.system(size: 10)).foregroundStyle(.white.opacity(0.75))
            }
            Spacer(minLength: 0)
          }
          .padding(8)
          .frame(width: w, height: height, alignment: .topLeading)
          .background(color.gradient, in: RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .help("\(item.path) · \(fmtBytes(item.bytes)) (\(fmtPercent(item.share)))")
      }
    }
  }

  // 2. Smart Cleanup & Bloat
  private func bloatView(_ report: IndexedSpaceReport) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        Label("Safe-first cleanup: nothing is deleted automatically. All actions require confirmation.", systemImage: "shield.checkered")
          .font(.caption).foregroundStyle(.secondary)
        Spacer()
        Text("Total detected: \(fmtBytes(report.summary.bloatBytes))")
          .font(.caption.weight(.semibold)).foregroundStyle(.orange)
      }
      if report.bloat.isEmpty {
        VStack(spacing: 8) {
          Image(systemName: "checkmark.seal.fill").font(.system(size: 28)).foregroundStyle(.green)
          Text("No major caches, build artifacts, or installers detected in this scope.").font(.headline)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        List(report.bloat) { item in
          HStack(spacing: 10) {
            safetyBadge(item.safety)
            VStack(alignment: .leading, spacing: 2) {
              Text(item.title).font(.system(size: 12.5, weight: .semibold)).lineLimit(1)
              Text(item.reason).font(.system(size: 10.5)).foregroundStyle(.secondary).lineLimit(1)
              Text(item.path).font(.system(size: 10, design: .monospaced)).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 8)
            Text(fmtBytes(item.bytes)).font(.system(size: 12.5, weight: .bold)).monospacedDigit().frame(width: 78, alignment: .trailing)
            HStack(spacing: 6) {
              if let cmd = item.cleanCommand {
                Button("Safe Clean") {
                  pendingConfirm = .runCommand(title: item.title, command: cmd)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .help("Runs: \(cmd)")
              } else if item.trashable {
                Button("Trash") {
                  pendingConfirm = .trashItem(title: item.title, paths: [item.path])
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
              }
              Button { reveal(item.path) } label: { Image(systemName: "folder") }
                .buttonStyle(.borderless).help("Reveal in Finder")
            }
          }
          .padding(.vertical, 3)
        }
        .listStyle(.inset(alternatesRowBackgrounds: true))
      }
    }
  }

  private func safetyBadge(_ safety: String) -> some View {
    let (label, color): (String, Color) = switch safety {
    case "safe_cache": ("Safe Cache", .green)
    case "safe_rebuild": ("Rebuildable", .teal)
    default: ("Review", .orange)
    }
    return Text(label)
      .font(.system(size: 10, weight: .semibold))
      .padding(.horizontal, 7).padding(.vertical, 3)
      .background(color.opacity(0.15), in: Capsule())
      .foregroundStyle(color)
      .frame(width: 82)
  }

  // 3. Verified Duplicates (Large + Small!)
  private func duplicatesView(_ report: IndexedSpaceReport) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Text("Min. file size:").font(.caption).foregroundStyle(.secondary)
        ForEach(dupPresets, id: \.self) { preset in
          Button(preset) {
            minDupSize = preset
            run(targetMode: "duplicates")
          }
          .buttonStyle(.plain)
          .font(.system(size: 11, weight: minDupSize == preset ? .semibold : .regular))
          .padding(.horizontal, 7).padding(.vertical, 3)
          .background(minDupSize == preset ? Color.purple.opacity(0.18) : Color.secondary.opacity(0.1), in: Capsule())
          .foregroundStyle(minDupSize == preset ? .purple : .primary)
        }
        TextField("Custom", text: $minDupSize)
          .textFieldStyle(.roundedBorder)
          .frame(width: 78)
          .onSubmit { run(targetMode: "duplicates") }
        Spacer()
        Text("Read: \(fmtBytes(report.duplicatesReadBytes)) · \(report.duplicates.count) verified groups")
          .font(.caption).foregroundStyle(.secondary)
      }
      if report.duplicates.isEmpty {
        VStack(spacing: 8) {
          Image(systemName: "checkmark.circle").font(.system(size: 28)).foregroundStyle(.green)
          Text("No verified duplicates found above \(minDupSize).").font(.headline)
          Text("Try lowering Min. file size (e.g. 10KiB) to catch smaller duplicate files.").font(.caption).foregroundStyle(.secondary)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        List(report.duplicates) { group in
          VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
              Image(systemName: "doc.on.doc.fill").foregroundStyle(.purple)
              VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                  Text(group.name).font(.system(size: 12.5, weight: .semibold)).lineLimit(1)
                  Text("\(group.copies)× \(fmtBytes(group.sizeBytes))")
                    .font(.system(size: 10.5)).foregroundStyle(.secondary)
                  Text(group.verification == "sha256" ? "SHA-256" : "3-Point Sample")
                    .font(.system(size: 9.5, weight: .medium))
                    .padding(.horizontal, 5).padding(.vertical, 1)
                    .background(Color.secondary.opacity(0.14), in: Capsule())
                }
                Text("Reclaimable: \(fmtBytes(group.reclaimableBytes)) (keeping 1 copy)")
                  .font(.system(size: 11, weight: .medium)).foregroundStyle(.purple)
              }
              Spacer()
              Button("Trash \(group.copies - 1) Extra") {
                let extras = group.files.filter { !$0.keepRecommended }.map(\.path)
                pendingConfirm = .trashItem(title: "\(group.copies - 1) duplicate copies of \(group.name)", paths: extras)
              }
              .buttonStyle(.bordered)
              .controlSize(.small)
              Button {
                expandedDup = expandedDup == group.id ? nil : group.id
              } label: {
                Image(systemName: expandedDup == group.id ? "chevron.up" : "chevron.down")
              }
              .buttonStyle(.borderless)
            }
            if expandedDup == group.id || group.files.count <= 3 {
              VStack(alignment: .leading, spacing: 3) {
                ForEach(group.files) { f in
                  HStack(spacing: 6) {
                    if f.keepRecommended {
                      Text("KEEP")
                        .font(.system(size: 9, weight: .bold))
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(Color.green.opacity(0.18), in: Capsule())
                        .foregroundStyle(.green)
                    } else {
                      Text("EXTRA")
                        .font(.system(size: 9, weight: .medium))
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(Color.secondary.opacity(0.14), in: Capsule())
                        .foregroundStyle(.secondary)
                    }
                    Text(f.path).font(.system(size: 10.5, design: .monospaced)).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                    Spacer()
                    Button { reveal(f.path) } label: { Image(systemName: "folder") }
                      .buttonStyle(.borderless).controlSize(.small).help("Reveal in Finder")
                    if !f.keepRecommended {
                      Button {
                        pendingConfirm = .trashItem(title: URL(fileURLWithPath: f.path).lastPathComponent, paths: [f.path])
                      } label: { Image(systemName: "trash").foregroundStyle(.red.opacity(0.8)) }
                        .buttonStyle(.borderless).controlSize(.small).help("Move this copy to Trash")
                    }
                  }
                }
              }
              .padding(.leading, 22)
            }
          }
          .padding(.vertical, 4)
        }
        .listStyle(.inset(alternatesRowBackgrounds: true))
      }
    }
  }

  // 4. Largest Files
  private func largestView(_ report: IndexedSpaceReport) -> some View {
    let maxBytes = max(1, report.largest.first?.bytes ?? 1)
    return List(report.largest) { file in
      HStack(spacing: 10) {
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text(file.name).font(.system(size: 12.5, weight: .medium)).lineLimit(1)
            Text(file.category)
              .font(.system(size: 9.5, weight: .medium))
              .padding(.horizontal, 5).padding(.vertical, 1)
              .background(Color.secondary.opacity(0.12), in: Capsule())
          }
          Text(file.parent).font(.system(size: 10, design: .monospaced)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
        }
        Spacer(minLength: 8)
        proportionBar(share: Double(file.bytes) / Double(maxBytes), tint: .indigo)
          .frame(width: 110, height: 7)
        Text(fmtBytes(file.bytes)).font(.system(size: 12, weight: .semibold)).monospacedDigit().frame(width: 78, alignment: .trailing)
        Button { reveal(file.path) } label: { Image(systemName: "folder") }.buttonStyle(.borderless).help("Reveal in Finder")
        Button {
          pendingConfirm = .trashItem(title: file.name, paths: [file.path])
        } label: { Image(systemName: "trash").foregroundStyle(.red.opacity(0.8)) }.buttonStyle(.borderless).help("Move to Trash")
      }
      .padding(.vertical, 2)
    }
    .listStyle(.inset(alternatesRowBackgrounds: true))
  }

  // 5. Categories & File Types
  private func typesView(_ report: IndexedSpaceReport) -> some View {
    HStack(spacing: 12) {
      VStack(alignment: .leading, spacing: 6) {
        Text("By Category").font(.headline)
        List(report.categories) { cat in
          HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
              Text(cat.label).font(.system(size: 12.5, weight: .medium))
              Text("\(cat.files.formatted()) files").font(.system(size: 10)).foregroundStyle(.secondary)
            }
            Spacer()
            proportionBar(share: cat.share, tint: .teal).frame(width: 110, height: 8)
            Text(fmtPercent(cat.share)).font(.system(size: 11)).monospacedDigit().foregroundStyle(.secondary).frame(width: 44, alignment: .trailing)
            Text(fmtBytes(cat.bytes)).font(.system(size: 12, weight: .semibold)).monospacedDigit().frame(width: 74, alignment: .trailing)
            if !cat.searchQuery.isEmpty, let onOpenQuery {
              Button {
                onOpenQuery(cat.searchQuery)
                dismiss()
              } label: { Image(systemName: "magnifyingglass") }
                .buttonStyle(.borderless).help("Open in Find Everything search")
            }
          }
          .padding(.vertical, 2)
        }
        .listStyle(.inset(alternatesRowBackgrounds: true))
      }

      VStack(alignment: .leading, spacing: 6) {
        Text("Top Extensions").font(.headline)
        List(report.extensions) { ext in
          HStack(spacing: 8) {
            Text(ext.ext == "(no ext)" ? ext.ext : ".\(ext.ext)")
              .font(.system(size: 12, weight: .medium, design: .monospaced))
            Spacer()
            Text("\(ext.files.formatted())").font(.system(size: 11)).monospacedDigit().foregroundStyle(.secondary)
            Text(fmtBytes(ext.bytes)).font(.system(size: 12, weight: .semibold)).monospacedDigit().frame(width: 74, alignment: .trailing)
            if ext.ext != "(no ext)", let onOpenQuery {
              Button {
                onOpenQuery("ext:\(ext.ext) sort:big")
                dismiss()
              } label: { Image(systemName: "magnifyingglass") }
                .buttonStyle(.borderless).help("Search ext:\(ext.ext) in main window")
            }
          }
        }
        .listStyle(.inset(alternatesRowBackgrounds: true))
      }
      .frame(width: 310)
    }
  }

  // 6. Stale Files (Forgotten Gigabytes)
  private func staleView(_ report: IndexedSpaceReport) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Text("Untouched for at least:").font(.caption).foregroundStyle(.secondary)
        ForEach(stalePresets, id: \.self) { days in
          Button("\(days) days") {
            staleDays = days
            run(targetMode: "stale")
          }
          .buttonStyle(.plain)
          .font(.system(size: 11, weight: staleDays == days ? .semibold : .regular))
          .padding(.horizontal, 7).padding(.vertical, 3)
          .background(staleDays == days ? Color.orange.opacity(0.18) : Color.secondary.opacity(0.1), in: Capsule())
          .foregroundStyle(staleDays == days ? .orange : .primary)
        }
        Spacer()
        Text("Total stale: \(fmtBytes(report.summary.staleBytes))").font(.caption.weight(.semibold)).foregroundStyle(.orange)
      }
      if report.stale.isEmpty {
        VStack(spacing: 8) {
          Image(systemName: "clock.badge.checkmark").font(.system(size: 28)).foregroundStyle(.green)
          Text("No large stale files (>= 5 MB) older than \(staleDays) days.").font(.headline)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        List(report.stale) { file in
          HStack(spacing: 10) {
            Text("\(file.ageDays ?? staleDays)d")
              .font(.system(size: 10.5, weight: .semibold)).monospacedDigit()
              .padding(.horizontal, 6).padding(.vertical, 2)
              .background(Color.orange.opacity(0.15), in: Capsule())
              .foregroundStyle(.orange)
              .frame(width: 54)
            VStack(alignment: .leading, spacing: 2) {
              Text(file.name).font(.system(size: 12.5, weight: .medium)).lineLimit(1)
              Text(file.parent).font(.system(size: 10, design: .monospaced)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            }
            Spacer()
            Text(fmtBytes(file.bytes)).font(.system(size: 12, weight: .semibold)).monospacedDigit().frame(width: 78, alignment: .trailing)
            Button { reveal(file.path) } label: { Image(systemName: "folder") }.buttonStyle(.borderless)
            Button {
              pendingConfirm = .trashItem(title: file.name, paths: [file.path])
            } label: { Image(systemName: "trash").foregroundStyle(.red.opacity(0.8)) }.buttonStyle(.borderless)
          }
          .padding(.vertical, 2)
        }
        .listStyle(.inset(alternatesRowBackgrounds: true))
      }
    }
  }

  // 7. Volume Health
  private func volumeView(_ report: IndexedSpaceReport) -> some View {
    let vol = report.volume
    let total = Double(max(1, vol.totalBytes))
    let usedPct = Double(vol.usedBytes) / total
    return VStack(alignment: .leading, spacing: 14) {
      GroupBox {
        VStack(alignment: .leading, spacing: 10) {
          HStack {
            Label("APFS Volume Capacity", systemImage: "internaldrive.fill").font(.headline)
            Spacer()
            Text("\(Int(usedPct * 100))% used").font(.headline).monospacedDigit()
              .foregroundStyle(usedPct > 0.88 ? .red : .primary)
          }
          proportionBar(share: usedPct, tint: usedPct > 0.88 ? .red : (usedPct > 0.75 ? .orange : .blue))
            .frame(height: 14)
          HStack(spacing: 24) {
            VStack(alignment: .leading) {
              Text("Total").font(.caption).foregroundStyle(.secondary)
              Text(fmtBytes(vol.totalBytes)).font(.title3.weight(.semibold)).monospacedDigit()
            }
            VStack(alignment: .leading) {
              Text("Used").font(.caption).foregroundStyle(.secondary)
              Text(fmtBytes(vol.usedBytes)).font(.title3.weight(.semibold)).monospacedDigit()
            }
            VStack(alignment: .leading) {
              Text("Available").font(.caption).foregroundStyle(.secondary)
              Text(fmtBytes(vol.availableBytes)).font(.title3.weight(.semibold)).monospacedDigit().foregroundStyle(.green)
            }
            VStack(alignment: .leading) {
              Text("Free (incl. purgeable)").font(.caption).foregroundStyle(.secondary)
              Text(fmtBytes(vol.freeBytes)).font(.title3.weight(.semibold)).monospacedDigit()
            }
          }
        }.padding(10)
      }
      Text("APFS shares blocks across snapshots and clones, so deleting a file frees space once snapshots expire. All Trash actions in Find Everything are reversible via macOS Trash.")
        .font(.caption).foregroundStyle(.secondary)
      Spacer()
    }
  }

  // MARK: - Helpers

  private func proportionBar(share: Double, tint: Color) -> some View {
    GeometryReader { geo in
      ZStack(alignment: .leading) {
        Capsule().fill(Color.secondary.opacity(0.14))
        Capsule().fill(tint.gradient)
          .frame(width: max(3, geo.size.width * CGFloat(min(1, max(0, share)))))
      }
    }
  }

  private var footerBar: some View {
    HStack {
      Text("Zero-wear index-backed analysis · Move to Trash is always reversible")
        .font(.caption2).foregroundStyle(.secondary)
      Spacer()
      if let onOpenQuery {
        Button("Search This Folder in Main Window") {
          onOpenQuery("in:\"\((root as NSString).expandingTildeInPath)\" sort:big")
          dismiss()
        }
        .buttonStyle(.borderless)
        .font(.caption)
      }
    }
  }

  private func reveal(_ path: String) {
    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
  }
}
