import SwiftUI
import AppKit

struct ScopeInfo: Equatable {
  let name: String
  let paths: [String]
  let count: Int?
  let stale: Bool
  let exists: Bool

  var compactCount: String? {
    guard exists, let n = count, n > 0 else { return nil }
    if n >= 1_000_000 { return String(format: "%.1fM", Double(n) / 1_000_000.0) }
    if n >= 1_000 { return String(format: "%.1fk", Double(n) / 1_000.0) }
    return "\(n)"
  }

  var shortPath: String? {
    guard let first = paths.first, !first.isEmpty else { return nil }
    let home = NSHomeDirectory()
    let pretty = first == home ? "~" : first.replacingOccurrences(of: home + "/", with: "~/")
    if paths.count > 1 { return "\(pretty) +\(paths.count - 1)" }
    return pretty
  }
}

struct ScopePickerButton: View {
  @EnvironmentObject var m: Model
  @Environment(\.colorScheme) var scheme
  private var palette: SearchPalette { .forScheme(scheme) }

  private var scopeIcon: String {
    switch m.scope {
    case .all: "globe"
    case .home: "house"
    case .downloads: "arrow.down.circle"
    case .documents: "doc"
    case .applications: "app.badge"
    case _ where m.scope.rawValue == "everything": "square.stack.3d.up"
    default: "folder"
    }
  }

  var body: some View {
    Button { m.showScopePicker.toggle() } label: {
      HStack(spacing: 5) {
        Image(systemName: scopeIcon)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(palette.accentText)
        Text(m.scope.label)
          .font(.system(size: 12, weight: .medium))
          .lineLimit(1)
          .truncationMode(.tail)
        if let badge = m.scopeInfos[m.scope.rawValue]?.compactCount {
          Text(badge)
            .font(.system(size: 10, weight: .medium).monospacedDigit())
            .foregroundStyle(palette.muted)
        }
        Image(systemName: "chevron.up.chevron.down")
          .font(.system(size: 9, weight: .semibold))
          .foregroundStyle(palette.muted)
      }
      .padding(.horizontal, 9)
      .padding(.vertical, 5)
      .frame(maxWidth: 160, alignment: .leading).fixedSize(horizontal: true, vertical: false)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Search scope: \(m.scope.label)")
    .help("Switch, refresh, add, or remove search scopes · ⌘1–⌘5")
    .popover(isPresented: $m.showScopePicker, arrowEdge: .bottom) {
      ScopePickerPopover().environmentObject(m)
    }
  }
}

struct ScopePickerPopover: View {
  @EnvironmentObject var m: Model
  @Environment(\.colorScheme) var scheme
  @State private var confirmDelete: String? = nil
  @State private var hoveredScope: String? = nil
  private var palette: SearchPalette { .forScheme(scheme) }

  private var systemScopes: [FEScope] {
    var list: [FEScope] = [.all, .home, .downloads, .documents, .applications]
    if let combined = FEScope(rawValue: "everything"), m.savedScopes.contains(combined) {
      list.append(combined)
    }
    return list
  }

  private var folderScopes: [FEScope] {
    m.savedScopes.filter { $0.rawValue != "everything" }
  }

  private func iconFor(_ s: FEScope) -> String {
    switch s {
    case .all: "globe"
    case .home: "house"
    case .downloads: "arrow.down.circle"
    case .documents: "doc"
    case .applications: "app.badge"
    case _ where s.rawValue == "everything": "square.stack.3d.up"
    default: "folder.fill"
    }
  }

  private func shortcutHint(_ s: FEScope) -> String? {
    switch s {
    case .home: "⌘1"
    case .downloads: "⌘2"
    case .documents: "⌘3"
    case .applications: "⌘4"
    case .all: "⌘5"
    default: nil
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Text("Search Scopes")
          .font(.system(size: 12, weight: .semibold))
        Spacer()
        if m.indexing {
          ProgressView().controlSize(.mini)
        } else {
          Text("\(m.indexedScopes?.count ?? 0) indexed")
            .font(.system(size: 10))
            .foregroundStyle(palette.muted)
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 9)
      Divider()
      ScrollView {
        VStack(alignment: .leading, spacing: 2) {
          sectionHeader("SYSTEM")
          ForEach(systemScopes) { s in
            scopeRow(s, removable: s.rawValue == "everything")
          }
          Divider().padding(.vertical, 6).padding(.horizontal, 8)
          HStack {
            sectionHeader("FOLDERS & PROJECTS")
            Spacer()
            if !folderScopes.isEmpty {
              Text("× removes index only")
                .font(.system(size: 9))
                .foregroundStyle(palette.muted)
                .padding(.trailing, 10)
            }
          }
          if folderScopes.isEmpty {
            Text("No custom folders yet. Click below to add any folder or project.")
              .font(.system(size: 11))
              .foregroundStyle(palette.muted)
              .padding(.horizontal, 12)
              .padding(.vertical, 6)
          } else {
            ForEach(folderScopes) { s in
              scopeRow(s, removable: true)
            }
          }
        }
        .padding(.vertical, 6)
      }
      .frame(maxHeight: 320)
      Divider()
      VStack(spacing: 6) {
        Button {
          m.showScopePicker = false
          m.indexFolder()
        } label: {
          HStack(spacing: 6) {
            Image(systemName: "plus.circle.fill")
              .font(.system(size: 13))
            Text("Add Folder or Project…")
              .font(.system(size: 12, weight: .semibold))
            Spacer()
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .frame(maxWidth: .infinity)
          .background(palette.selection.opacity(0.14))
          .foregroundStyle(palette.selection)
          .cornerRadius(6)
        }
        .buttonStyle(.plain)
        .disabled(m.indexing)

        HStack(spacing: 6) {
          Button {
            m.showScopePicker = false
            m.extendWithFolder()
          } label: {
            Label("Extend current…", systemImage: "folder.badge.plus")
              .font(.system(size: 11))
              .frame(maxWidth: .infinity)
              .padding(.vertical, 4)
              .background(palette.surface)
              .cornerRadius(5)
              .overlay(RoundedRectangle(cornerRadius: 5).stroke(palette.border, lineWidth: 1))
          }
          .buttonStyle(.plain)
          .disabled(m.indexing)
          .help("Add or refresh a subfolder inside \(m.scope.label) without a full rebuild")

          Button {
            m.showScopePicker = false
            m.showOptions = true
          } label: {
            Label("Manage…", systemImage: "slider.horizontal.3")
              .font(.system(size: 11))
              .padding(.horizontal, 10)
              .padding(.vertical, 4)
              .background(palette.surface)
              .cornerRadius(5)
              .overlay(RoundedRectangle(cornerRadius: 5).stroke(palette.border, lineWidth: 1))
          }
          .buttonStyle(.plain)
          .help("Open Settings → Indexes & De-index exclusions")
        }
      }
      .padding(10)
      .background(palette.surface.opacity(0.6))
    }
    .frame(width: 310)
    .background(palette.paper)
    .foregroundStyle(palette.text)
  }

  private func sectionHeader(_ title: String) -> some View {
    Text(title)
      .font(.system(size: 9.5, weight: .semibold))
      .foregroundStyle(palette.muted)
      .padding(.horizontal, 12)
      .padding(.top, 4)
      .padding(.bottom, 2)
  }

  @ViewBuilder
  private func scopeRow(_ s: FEScope, removable: Bool) -> some View {
    let selected = m.scope == s
    let info = m.scopeInfos[s.rawValue]
    let isIndexed = info?.exists ?? (m.indexedScopes?.contains(s) ?? false)
    let confirming = confirmDelete == s.rawValue
    let hovered = hoveredScope == s.rawValue

    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 8) {
        Button {
          confirmDelete = nil
          m.showScopePicker = false
          m.selectScope(s)
        } label: {
          HStack(spacing: 8) {
            ZStack(alignment: .bottomTrailing) {
              Image(systemName: iconFor(s))
                .font(.system(size: 12))
                .foregroundStyle(selected ? palette.accentText : (isIndexed ? palette.text : palette.muted))
                .frame(width: 16)
              Circle()
                .fill(isIndexed ? Color.green : palette.border)
                .frame(width: 5, height: 5)
                .offset(x: 2, y: 1)
            }
            VStack(alignment: .leading, spacing: 1) {
              HStack(spacing: 4) {
                Text(s.label)
                  .font(.system(size: 12, weight: selected ? .semibold : .regular))
                  .lineLimit(1)
                if selected {
                  Image(systemName: "checkmark")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(palette.selection)
                }
              }
              if removable, let sub = info?.shortPath {
                Text(sub)
                  .font(.system(size: 10))
                  .foregroundStyle(palette.muted)
                  .lineLimit(1)
                  .truncationMode(.middle)
              }
            }
            Spacer(minLength: 4)
            if let badge = info?.compactCount {
              Text(badge)
                .font(.system(size: 10).monospacedDigit())
                .foregroundStyle(palette.muted)
            } else if !isIndexed {
              Text("empty")
                .font(.system(size: 9.5))
                .foregroundStyle(palette.muted.opacity(0.75))
            }
            if let hint = shortcutHint(s) {
              Text(hint)
                .font(.system(size: 9.5, design: .monospaced))
                .foregroundStyle(palette.muted.opacity(0.8))
            }
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        if isIndexed && !confirming {
          Button {
            m.showScopePicker = false
            m.refreshScope(s)
          } label: {
            Image(systemName: "arrow.triangle.2.circlepath")
              .font(.system(size: 10.5))
              .foregroundStyle(hovered ? palette.text : palette.muted)
              .frame(width: 20, height: 20)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(m.indexing)
          .help("Smart refresh \(s.label) without full rebuild")
          .accessibilityLabel("Refresh \(s.label)")
        }

        if removable && !confirming {
          Button {
            confirmDelete = s.rawValue
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 10, weight: .semibold))
              .foregroundStyle(hovered ? Color.red : palette.muted)
              .frame(width: 20, height: 20)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(m.indexing)
          .help("Remove \(s.label) from Find Everything (files on disk stay untouched)")
          .accessibilityLabel("Remove \(s.label)")
        }
      }

      if confirming {
        HStack(spacing: 6) {
          Text("De-index? Original files stay safe.")
            .font(.system(size: 10))
            .foregroundStyle(palette.muted)
          Spacer()
          Button("Cancel") { confirmDelete = nil }
            .buttonStyle(.plain)
            .font(.system(size: 10.5))
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(palette.surface).cornerRadius(4)
          Button("Remove") {
            confirmDelete = nil
            m.showScopePicker = false
            m.deindexScope(s, confirm: false)
          }
          .buttonStyle(.plain)
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(.white)
          .padding(.horizontal, 7).padding(.vertical, 2)
          .background(Color.red).cornerRadius(4)
        }
        .padding(.top, 2)
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 5)
    .background(
      RoundedRectangle(cornerRadius: 6)
        .fill(selected ? palette.selection.opacity(0.11) : (hovered ? palette.surface : Color.clear))
    )
    .padding(.horizontal, 6)
    .onHover { isOver in hoveredScope = isOver ? s.rawValue : (hoveredScope == s.rawValue ? nil : hoveredScope) }
  }
}

struct QuickFilterChip: Identifiable {
  let id: String
  let label: String
  let icon: String
  let key: String
  let value: String
  static let all: [QuickFilterChip] = [
    QuickFilterChip(id: "recent", label: "Newest", icon: "clock", key: "sort", value: "new"),
    QuickFilterChip(id: "today", label: "Today", icon: "sun.max", key: "dm", value: "today"),
    QuickFilterChip(id: "week", label: "7 Days", icon: "calendar", key: "dm", value: "7d"),
    QuickFilterChip(id: "app", label: "Apps", icon: "square.grid.2x2", key: "type", value: "app"),
    QuickFilterChip(id: "doc", label: "Docs", icon: "doc.text", key: "type", value: "doc"),
    QuickFilterChip(id: "image", label: "Images", icon: "photo", key: "type", value: "image"),
    QuickFilterChip(id: "audio", label: "Audio", icon: "waveform", key: "type", value: "audio"),
    QuickFilterChip(id: "video", label: "Video", icon: "film", key: "type", value: "video"),
    QuickFilterChip(id: "code", label: "Code", icon: "chevron.left.forwardslash.chevron.right", key: "type", value: "code"),
    QuickFilterChip(id: "zip", label: "Archives", icon: "archivebox", key: "type", value: "zip"),
    QuickFilterChip(id: "model", label: "Models", icon: "cpu", key: "type", value: "model"),
    QuickFilterChip(id: "large", label: ">100 MB", icon: "externaldrive", key: "size", value: ">100m"),
    QuickFilterChip(id: "biggest", label: "Largest", icon: "arrow.up.circle", key: "sort", value: "big"),
    QuickFilterChip(id: "stale", label: "Stale >90d", icon: "clock.arrow.circlepath", key: "dm", value: ">90d"),
  ]
}

struct QuickFilterBar: View {
  @EnvironmentObject var m: Model
  @Environment(\.colorScheme) var scheme
  private var palette: SearchPalette { .forScheme(scheme) }

  @State private var hovered: String?
  static func isVisible(_ display: DisplayPreferences) -> Bool {
    display.showQuickFilters && QuickFilterChip.all.contains { !display.hiddenFilters.contains($0.label) }
  }

  private func isActive(_ chip: QuickFilterChip) -> Bool {
    guard let current = SearchQueryOptions.value(chip.key, in: m.query)?.lowercased() else { return false }
    return current == chip.value.lowercased()
  }

  private var hasAnyFilter: Bool {
    QuickFilterChip.all.contains(where: isActive)
      || SearchQueryOptions.value("in", in: m.query) != nil
      || SearchQueryOptions.value("favorites", in: m.query) == "true"
  }

  var body: some View {
    HStack(spacing: 6) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 5) {
          let visible = QuickFilterChip.all.filter { !m.display.hiddenFilters.contains($0.label) }
          ForEach(visible) { chip in
            if chip.id != visible.first?.id && ["app", "large"].contains(chip.id) { Divider().frame(height:14) }
            let active = isActive(chip)
            Button {
              m.toggleQuickFilter(key: chip.key, value: chip.value)
            } label: {
              HStack(spacing: 4) {
                Image(systemName: chip.icon)
                  .font(.system(size: 9.5, weight: .medium))
                Text(chip.label)
                  .font(.system(size: 11, weight: active ? .semibold : .regular))
              }
              .padding(.horizontal, 6).frame(height: 25)
              .background(active ? palette.selection : (hovered == chip.id ? palette.surface : .clear), in:RoundedRectangle(cornerRadius:6))
              .foregroundStyle(active ? Color.white : palette.muted)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { over in hovered = over ? chip.id : (hovered == chip.id ? nil : hovered) }
            .accessibilityAddTraits(active ? .isSelected : [])
            .accessibilityLabel("Filter: \(chip.label)")
          }
        }
        .padding(.vertical, 1)
      }

      if hasAnyFilter {
        Button {
          m.clearActiveFilters()
        } label: {
          HStack(spacing: 3) {
            Image(systemName: "xmark.circle.fill")
              .font(.system(size: 10))
            Text("Reset")
              .font(.system(size: 10.5, weight: .medium))
          }
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(palette.surface)
          .foregroundStyle(palette.muted)
          .cornerRadius(10)
          .overlay(RoundedRectangle(cornerRadius: 10).stroke(palette.border, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .help("Clear active quick filters and keep your search words")
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 5)
    .background(palette.paper)
  }
}
