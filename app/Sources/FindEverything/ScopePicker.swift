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

struct QuickFilterBar: View {
  @EnvironmentObject var m:Model
  static func isVisible(_ display:DisplayPreferences) -> Bool {display.showQuickFilters}
  var body:some View {
    // Words, selection changes and arriving pages do not change the filters.
    let filters=SearchQueryOptions.tokens(m.query).filter(SearchQueryOptions.isFilter).joined(separator:" ")
    FilterStrip(m:m,filters:filters,display:m.display,normalized:m.showingCurrentResults ? m.normalizedFilterTokens : "").equatable()
  }
}

private struct FilterStrip:View,Equatable {
  let m:Model
  let filters:String
  let display:DisplayPreferences
  let normalized:String
  nonisolated static func ==(lhs:Self,rhs:Self) -> Bool {
    lhs.m === rhs.m && lhs.filters==rhs.filters && lhs.display==rhs.display && lhs.normalized==rhs.normalized
  }
  @Environment(\.colorScheme) private var scheme
  @State private var editor:FilterAttribute?
  @State private var hovered:String?
  @State private var naming=false
  private var palette:SearchPalette {.forScheme(scheme)}
  private var tokens:[String] {FilterAttribute.savedTokens(in:filters)}
  private var presets:[QuickFilterChip] {
    QuickFilterChip.arranged(order:display.filterOrder,hidden:display.hiddenFilters,custom:display.customFilters).filter {chip in
      chip.id.hasPrefix("custom-") || SearchQueryOptions.value(chip.key,in:filters)?.lowercased() != chip.value.lowercased()
    }
  }

  var body:some View {
    VStack(alignment:.leading,spacing:4) {
      HStack(spacing:6) {
        addMenu
        // Lay out one row of controls and context menus, not three competing copies.
        let width=fullWidth
        GeometryReader {space in
          ScrollView(.horizontal,showsIndicators:true) {chips(short:space.size.width<width)}
        }.frame(height:27)
        if !tokens.isEmpty {
          Button {m.clearActiveFilters();m.focusSearch()} label:{Image(systemName:"xmark.circle").frame(width:20,height:24)}
            .buttonStyle(.plain).foregroundStyle(palette.muted).accessibilityLabel("Clear active filters").help("Clear active filters, keep search words")
        }
      }
      if !normalized.isEmpty {
        Text("Filters: "+normalized).font(.caption).foregroundStyle(palette.muted).textSelection(.enabled)
      }
    }.padding(.horizontal,14).padding(.vertical,5).background(palette.paper)
      .sheet(isPresented:$naming) {SaveCurrentFiltersForm {naming=false;m.focusSearch()}.environmentObject(m)}
  }

  private func choose(_ attr:FilterAttribute,_ value:String) {
    editor=nil;m.setQueryOption(attr.key,value);m.focusSearch()
  }
  private var addMenu:some View {
    Menu {
      Menu("Type") {ForEach(ResultColumn.type.presets,id:\.1) {preset in Button(preset.0){choose(.type,preset.1)}}}
      Menu("Size") {ForEach(ResultColumn.size.presets,id:\.1) {preset in Button(preset.0){choose(.size,preset.1)}};Divider();Button("Custom size…"){editor = .size}}
      Menu("Modified") {ForEach(ResultColumn.modified.presets,id:\.1) {preset in Button(preset.0){choose(.dm,preset.1)}};Divider();Button("Custom range…"){editor = .dm}}
      Menu("Created") {ForEach(FilterAttribute.dc.presets,id:\.1) {preset in Button(preset.0){choose(.dc,preset.1)}};Divider();Button("Custom range…"){editor = .dc}}
      ForEach([FilterAttribute.ext,.in,.startwith,.endwith,.name]) {attr in Button(attr.label+"…"){editor=attr}}
      Divider()
      ForEach([FilterAttribute.hidden,.empty,.dupe,.favorites]) {attr in Button(attr.label) {if let value=attr.flag {choose(attr,value)}}}
      Divider()
      Button("Save current filters as…") {editor=nil;naming=true}.disabled(tokens.isEmpty || tokens.joined(separator:" ").utf8.count>256 || m.display.customFilters.count>=CustomFilter.limit)
      if !m.display.hiddenFilters.isEmpty || !m.display.filterOrder.isEmpty {
        Button("Restore Default Filter Bar") {m.display.hiddenFilters=[];m.display.filterOrder=[]}
      }
    } label:{Label("Filter",systemImage:"plus").font(.system(size:11,weight:.semibold)).fixedSize()}
      .menuStyle(.borderlessButton).fixedSize().accessibilityLabel("Add filter").help("Add filter or save current filters")
      .popover(isPresented:Binding(get:{editor != nil},set:{if !$0 {editor=nil}}),arrowEdge:.bottom) {
        if let editor {filterEditor(editor).id(editor)}
      }
  }

  private var fullWidth:CGFloat {
    // Use the label font plus each button's icon, insets and gap. Scrolling still works
    // when even the compact labels cannot fit (e.g. multiple saved filters).
    let font=NSFont.systemFont(ofSize:11)
    func width(_ s:String)->CGFloat {ceil((s as NSString).size(withAttributes:[.font:font]).width)}
    let base=presets.reduce(CGFloat.zero){$0+width($1.label)+33}
    return FilterAttribute.editable.reduce(base) {sum,attr in
      guard let value=attr.value(in:filters) else {return sum}
      return sum+min(200,width(attr.title(for:value))+12)+32
    }
  }

  private func chips(short:Bool) -> some View {
    HStack(spacing:short ? 3 : 5) {
      // One child per ID: conditional ForEach content makes every layout expand all three variants.
      ForEach(FilterAttribute.editable.compactMap {attr in attr.value(in:filters).map{(attr,$0)}},id:\.0) {attr,value in
        activeChip(attr,value:value,short:short)
      }
      ForEach(presets) {chip in
        presetChip(chip,custom:display.customFilters.first{$0.chipID==chip.id},short:short)
      }
    }.padding(.vertical,1).fixedSize(horizontal:true,vertical:false)
  }

  private func activeChip(_ attr:FilterAttribute,value:String,short:Bool) -> some View {
    ActiveQueryFilterChip(m:m,attribute:attr,value:value,short:short,edit:{editor=attr},closeEditor:{editor=nil}).buttonStyle(.plain)
  }

  private func presetChip(_ chip:QuickFilterChip,custom:CustomFilter?,short:Bool) -> some View {
    QuickFilterControl(m:m,filters:filters,chip:chip,custom:custom,short:short,hovered:hovered==chip.id)
      .buttonStyle(.plain).onHover {hovered=$0 ? chip.id : hovered==chip.id ? nil : hovered}
      .contextMenu {
        Button("Move Left") {move(chip.id,by:-1)}
        Button("Move Right") {move(chip.id,by:1)}
        Button("Hide “\(chip.label)”") {m.display.hiddenFilters.append(custom == nil ? chip.label : chip.id)}
        if let custom {
          Button("Remove Saved Filter",role:.destructive) {
            m.display.customFilters.removeAll{$0.id==custom.id}
            m.display.hiddenFilters.removeAll{$0==chip.id};m.display.filterOrder.removeAll{$0==chip.id}
          }
        }
      }
  }
  private func move(_ id:String,by delta:Int) {
    m.display.filterOrder=QuickFilterChip.moving(id,by:delta,order:m.display.filterOrder,hidden:m.display.hiddenFilters,custom:m.display.customFilters)
  }
  private func filterEditor(_ attr:FilterAttribute) -> some View {
    VStack(alignment:.leading,spacing:8) {
      HStack {Text(attr.label).fontWeight(.semibold);Spacer();Button("Done") {editor=nil;m.focusSearch()}}
      if let column=attr.column {
        ColumnFilterRow(column:column,attribute:attr)
      } else if attr == .sort {
        ForEach(ResultColumn.allCases) {column in
          HStack {Text(column.title);ForEach(column.sorts,id:\.1) {preset in Button(preset.0){choose(.sort,preset.1)}}}
        }
      } else {
        Toggle(attr.label,isOn:Binding(get:{attr.value(in:m.query) != nil},set:{m.setQueryOption(attr.key,$0 ? attr.flag : nil)}))
      }
    }.padding(12).frame(width:455).foregroundStyle(palette.text).background(palette.surface)
  }
}

struct ActiveQueryFilterChip:View {
  let m:Model
  @Environment(\.colorScheme) private var scheme
  let attribute:FilterAttribute
  let value:String
  let short:Bool
  let edit:()->Void
  let closeEditor:()->Void
  var body:some View {
    let title=attribute.title(for:value),palette=SearchPalette.forScheme(scheme)
    HStack(spacing:3) {
      Button(action:edit) {
        HStack(spacing:3){Text(title).lineLimit(1).truncationMode(.middle);Image(systemName:"chevron.down").font(.system(size:7,weight:.bold))}
          .frame(maxWidth:short ? 135 : 200)
      }.help(title).accessibilityLabel("Edit \(title)")
      Button {closeEditor();m.setQueryOption(attribute.key,nil);m.focusSearch()} label:{Image(systemName:"xmark").font(.system(size:8,weight:.semibold)).frame(width:12,height:20)}
        .accessibilityLabel("Remove \(attribute.label) filter")
    }.font(.system(size:11,weight:.medium)).padding(.horizontal,6).frame(height:25)
      .foregroundStyle(.white).background(palette.selection,in:RoundedRectangle(cornerRadius:6))
  }
}

struct QuickFilterControl:View {
  let m:Model
  let filters:String
  @Environment(\.colorScheme) private var scheme
  let chip:QuickFilterChip
  let custom:CustomFilter?
  let short:Bool
  let hovered:Bool
  var body:some View {
    let active=custom?.isActive(in:filters) == true,palette=SearchPalette.forScheme(scheme)
    Button {
      if let custom {m.query=custom.applying(to:m.query);m.onQueryChange(m.query,force:true);m.focusSearch()}
      else {m.toggleQuickFilter(key:chip.key,value:chip.value)}
    } label:{
      HStack(spacing:4) {
        Image(systemName:chip.icon).font(.system(size:9.5,weight:.medium))
        Text(short ? chip.short : chip.label).font(.system(size:11)).lineLimit(1).fixedSize()
      }.padding(.horizontal,short ? 4 : 6).frame(height:25)
        .foregroundStyle(active ? Color.white : palette.muted)
        .background(active ? palette.selection : hovered ? palette.surface : .clear,in:RoundedRectangle(cornerRadius:6))
    }.accessibilityLabel("Filter: \(chip.label)").accessibilityAddTraits(active ? .isSelected : [])
  }
}

struct SaveCurrentFiltersForm:View {
  @EnvironmentObject var m:Model
  @Environment(\.colorScheme) private var scheme
  @State private var label=""
  let close:()->Void
  private var custom:CustomFilter? {CustomFilter(label:label,tokens:FilterAttribute.savedTokens(in:m.query))}
  var body:some View {
    let palette=SearchPalette.forScheme(scheme)
    VStack(alignment:.leading,spacing:12) {
      Text("Save current filters").font(.headline)
      TextField("Filter name",text:$label).accessibilityLabel("Filter name")
      Text("Search words are not saved. Use a name up to 64 bytes; filter tokens are limited to 256 bytes.")
        .font(.caption).foregroundStyle(palette.muted)
      HStack {
        Spacer()
        Button("Cancel",role:.cancel,action:close).keyboardShortcut(.cancelAction)
        Button("Save") {
          guard let custom,m.display.customFilters.count<CustomFilter.limit else {return}
          var display=m.display
          display.customFilters.append(custom);display.filterOrder.insert(custom.chipID,at:0)
          m.display=display;close()
        }.keyboardShortcut(.defaultAction).disabled(custom == nil || m.display.customFilters.count>=CustomFilter.limit)
      }
    }.padding(18).frame(width:370).foregroundStyle(palette.text).background(palette.surface)
  }
}
