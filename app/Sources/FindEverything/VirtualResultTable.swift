import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// AppKit keeps per-row bookkeeping even when cell views are reused.
/// Bound that bookkeeping while retaining global result coordinates.
struct ResultRowWindow {
  static let capacity=10_000
  var offset=0
  var total=0
  var count:Int {min(Self.capacity,max(0,total-offset))}
  mutating func include(_ row:Int,total:Int) {
    self.total=max(0,total)
    offset=min(offset,max(0,self.total-Self.capacity))
    if row<offset || row>=offset+count {offset=max(0,min(row-Self.capacity/2,self.total-Self.capacity))}
  }
  func global(_ local:Int)->Int {offset+local}
  func local(_ global:Int)->Int {global-offset}
  func lastViewportStart(visible:Int)->Int {max(0,total-max(1,visible))}
  func viewportStart(fraction:Double,visible:Int)->Int {
    Int((min(1,max(0,fraction))*Double(lastViewportStart(visible:visible))).rounded())
  }
}

/// A separate native control represents the entire result set. The embedded
/// scroll view handles wheel and trackpad movement only within its row window.
private final class ResultScrollSurface:NSView {
  let scroll=NSScrollView(),bar=NSScroller()
  init() {
    super.init(frame:.zero)
    bar.scrollerStyle = .legacy
    bar.setAccessibilityLabel("Scroll all search results")
    for view in [scroll,bar] as [NSView] {view.translatesAutoresizingMaskIntoConstraints=false;addSubview(view)}
    NSLayoutConstraint.activate([
      scroll.leadingAnchor.constraint(equalTo:leadingAnchor),scroll.trailingAnchor.constraint(equalTo:bar.leadingAnchor),
      scroll.topAnchor.constraint(equalTo:topAnchor),scroll.bottomAnchor.constraint(equalTo:bottomAnchor),
      bar.trailingAnchor.constraint(equalTo:trailingAnchor),bar.topAnchor.constraint(equalTo:topAnchor),
      bar.bottomAnchor.constraint(equalTo:bottomAnchor),bar.widthAnchor.constraint(equalToConstant:VirtualResultTable.scrollerWidth)
    ])
  }
  required init?(coder:NSCoder) {fatalError("Programmatic view only")}
}

/// Read-only cells let the native table receive mouse selection and drag events.
private final class ResultHostingView:NSHostingView<AnyView> {
  override func hitTest(_ point:NSPoint) -> NSView? {nil}
}
private final class ResultTableView:NSTableView {
  var menuForRow:((Int)->NSMenu?)?
  var beginMouseSelection:((Int)->Bool)?
  var drillIntoFolder:((Int)->Bool)?
  var shiftSelectRow:((Int)->Bool)?
  var cmdToggleRow:((Int)->Bool)?
  /// Clicks on a block marker at the top of a row fold that block instead of selecting the row.
  var sectionClick:((Int,CGFloat)->Bool)?
  override func acceptsFirstMouse(for event:NSEvent?) -> Bool { true }
  override func mouseDown(with event:NSEvent) {
    if let window, window.isVisible {
      if !NSApp.isActive { NSApp.activate(ignoringOtherApps: true) }
      if !window.isKeyWindow { window.makeKeyAndOrderFront(nil) }
    }
    let point=convert(event.locationInWindow,from:nil)
    let row=row(at:point)
    if row>=0,sectionClick?(row,point.y-rect(ofRow:row).minY)==true {return}
    if row>=0,beginMouseSelection?(row)==false {return}
    let mods=event.modifierFlags.intersection([.command,.shift,.control,.option])
    if row>=0,event.clickCount==1,mods==[.option],drillIntoFolder?(row)==true {return}
    if row>=0,event.clickCount==1,mods==[.shift],shiftSelectRow?(row)==true {return}
    if row>=0,event.clickCount==1,mods==[.command],cmdToggleRow?(row)==true {return}
    super.mouseDown(with:event)
  }
  override func menu(for event:NSEvent) -> NSMenu? {
    let row=row(at:convert(event.locationInWindow,from:nil))
    guard row>=0 else {return nil}
    if !selectedRowIndexes.contains(row) {selectRowIndexes(IndexSet(integer:row),byExtendingSelection:false)}
    return menuForRow?(row)
  }
}

struct VirtualResultTable: NSViewRepresentable {
  @EnvironmentObject var m: Model
  static var scrollerWidth: CGFloat { NSScroller.scrollerWidth(for:.regular,scrollerStyle:.legacy) }
  var narrow = false
  let row: (FEItem, Int) -> AnyView

  func makeCoordinator() -> Coordinator { Coordinator(self) }
  func makeNSView(context: Context) -> NSView {
    let surface=ResultScrollSurface(),scroll=surface.scroll
    let table = ResultTableView()
    table.addTableColumn(NSTableColumn(identifier: NSUserInterfaceItemIdentifier("result")))
    table.headerView = nil; table.intercellSpacing = .zero
    table.style = .plain
    table.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle
    table.selectionHighlightStyle = .none; table.focusRingType = .none
    table.allowsEmptySelection = false;table.allowsMultipleSelection=true
    table.setDraggingSourceOperationMask(.copy,forLocal:false)
    table.dataSource = context.coordinator; table.delegate = context.coordinator
    table.target=context.coordinator;table.doubleAction=#selector(Coordinator.openDoubleClicked(_:))
    table.menuForRow = {[weak coordinator=context.coordinator] row in coordinator?.menu(row:row)}
    table.sectionClick = {[weak coordinator=context.coordinator] row,offset in
      guard let coordinator else {return false}
      let markers=coordinator.parent.m.sectionMarkers(at:coordinator.window.global(row))
      let slot=Int(offset/ResultSectionMarker.height)
      guard slot>=0,slot<markers.count else {return false}
      if case .group(let id,_,_,_,_) = markers[slot] {coordinator.parent.m.toggleSection(id)}
      return true
    }
    table.beginMouseSelection = {[weak coordinator=context.coordinator] row in
      coordinator.map{$0.parent.m.beginMouseSelection($0.window.global(row))} ?? false
    }
    table.drillIntoFolder = {[weak coordinator=context.coordinator] row in
      guard let coordinator else {return false}
      let global=coordinator.window.global(row)
      guard coordinator.parent.m.canInteractWithResults,let item=coordinator.parent.m.cachedResult(at:global) else {return false}
      coordinator.parent.m.selectRows(IndexSet(integer:global),lead:global)
      coordinator.parent.m.searchInFolder(item.path)
      return true
    }
    table.shiftSelectRow = {[weak coordinator=context.coordinator, weak table] row in
      guard let coordinator, let table, coordinator.parent.m.canInteractWithResults else {return false}
      coordinator.parent.m.selectRange(to: coordinator.window.global(row))
      coordinator.syncSelectionImmediately(table)
      return true
    }
    table.cmdToggleRow = {[weak coordinator=context.coordinator, weak table] row in
      guard let coordinator, let table, coordinator.parent.m.canInteractWithResults else {return false}
      coordinator.parent.m.toggleSelection(at: coordinator.window.global(row))
      coordinator.syncSelectionImmediately(table)
      return true
    }
    table.setAccessibilityLabel("All search results")
    m.focusResultsField = { [weak table] in if let table {table.window?.makeFirstResponder(table)} }
    scroll.documentView = table;scroll.hasVerticalScroller=false
    scroll.hasHorizontalScroller=false
    scroll.contentView.postsBoundsChangedNotifications=true
    context.coordinator.observe(surface)
    return surface
  }
  func updateNSView(_ view:NSView,context:Context) {
    guard let surface=view as? ResultScrollSurface else {return}
    context.coordinator.parent=self
    context.coordinator.update(surface.scroll)
  }

  @MainActor final class Coordinator: NSObject, NSTableViewDataSource, NSTableViewDelegate {
    var parent: VirtualResultTable
    private var observation:NSObjectProtocol?
    private weak var surface:ResultScrollSurface?
    private var identity = -1, revision = -1, keyboard = -1, sections = -1
    private var markerCounts:[Int:Int]=[:]
    private var narrow = false
    private var selected = -1, display: DisplayPreferences?, pins: [String] = []
    private var selection=IndexSet()
    private var updating = false
    private(set) var window=ResultRowWindow()
    private var menuActions:[String:()->Void]=[:]
    init(_ parent: VirtualResultTable) { self.parent = parent }
    deinit { if let observation { NotificationCenter.default.removeObserver(observation) } }
    fileprivate func observe(_ surface:ResultScrollSurface) {
      self.surface=surface
      surface.bar.target=self;surface.bar.action=#selector(moveGlobalScroller(_:))
      let scroll=surface.scroll
      observation = NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification, object: scroll.contentView, queue: .main) { [weak self, weak scroll] _ in
        MainActor.assumeIsolated { if let scroll { self?.requestViewport(scroll) } }
      }
    }
    func numberOfRows(in tableView: NSTableView) -> Int { window.count }
    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
      tableView.rowHeight + CGFloat(markerCounts[window.global(row)] ?? 0) * ResultSectionMarker.height
    }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
      let row=window.global(row)
      let id = NSUserInterfaceItemIdentifier("result-row")
      let view = tableView.makeView(withIdentifier: id, owner: self) as? ResultHostingView ?? ResultHostingView(rootView: AnyView(EmptyView()))
      view.identifier = id
      if let item = parent.m.cachedResult(at: row) { view.rootView = parent.row(item, row) }
      else { view.rootView = AnyView(Text("…").font(.system(size: parent.m.display.fontSize)).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 14).accessibilityLabel("Result \(row + 1) loading")) }
      return view
    }
    func tableViewSelectionDidChange(_ notification: Notification) {
      guard !updating,let table=notification.object as? NSTableView,!table.selectedRowIndexes.isEmpty else {return}
      let lead=table.clickedRow>=0 && table.selectedRowIndexes.contains(table.clickedRow) ? table.clickedRow : table.selectedRow
      parent.m.selectRows(IndexSet(table.selectedRowIndexes.map{window.global($0)}),lead:window.global(lead))
    }
    func tableView(_ tableView:NSTableView,pasteboardWriterForRow row:Int) -> NSPasteboardWriting? {
      guard parent.m.canInteractWithResults,tableView.selectedRowIndexes.count<=1000,
        tableView.selectedRowIndexes.allSatisfy({parent.m.cachedResult(at:window.global($0)) != nil}) else {return nil}
      return parent.m.cachedResult(at:window.global(row)).map{NSURL(fileURLWithPath:$0.path)}
    }
    @objc func openDoubleClicked(_ sender:Any?) {if parent.m.canInteractWithResults {parent.m.openSelection()}}
    @objc private func invokeMenu(_ sender:NSMenuItem) {
      guard let key=sender.representedObject as? String else {return}
      menuActions[key]?()
    }
    private func menuItem(_ title:String,_ action:@escaping ()->Void) -> NSMenuItem {
      let key=UUID().uuidString;menuActions[key]=action
      let item=NSMenuItem(title:title,action:#selector(invokeMenu(_:)),keyEquivalent:"")
      item.target=self;item.representedObject=key;return item
    }
    func menu(row:Int) -> NSMenu? {
      let row=window.global(row)
      let m=parent.m
      guard m.canInteractWithResults else {return nil}
      guard let result=m.cachedResult(at:row) else {m.requestResults(row..<(row+1));return nil}
      menuActions.removeAll()
      let menu=NSMenu(),count=m.selectedRows.count
      menu.addItem(menuItem(count>1 ? "Open \(count) Selected Files" : "Open") {m.openSelection()})
      let with=NSMenuItem(title:"Open With",action:nil,keyEquivalent:""),apps=NSMenu(title:"Open With")
      for app in NSWorkspace.shared.urlsForApplications(toOpen:result.url).prefix(12) {
        apps.addItem(menuItem(app.deletingPathExtension().lastPathComponent) {m.openSelection(with:app)})
      }
      if apps.numberOfItems>0 {apps.addItem(.separator())}
      apps.addItem(menuItem("Other…") {m.chooseApplicationForSelection()})
      with.submenu=apps;menu.addItem(with)
      menu.addItem(menuItem("Quick Look") {m.performSelected(.preview)})
      menu.addItem(menuItem("Open Containing Folder") {m.openSelectionFolder()})
      menu.addItem(menuItem("Show in Finder") {m.revealSelection()})
      menu.addItem(menuItem("Copy Path\(count>1 ? "s" : "")") {m.copySelectionPaths()})
      menu.addItem(menuItem("Copy Name\(count>1 ? "s" : "")") {m.copySelectionNames()})
      menu.addItem(menuItem("Copy Details (Name · Size · Date · Path)") {m.copySelectionDetails()})
      menu.addItem(menuItem("Copy Shell Path\(count>1 ? "s" : "")") {m.copySelectionShellPaths()})
      menu.addItem(menuItem("Copy Markdown Link\(count>1 ? "s" : "")") {m.copySelectionMarkdownLinks()})
      menu.addItem(menuItem(count>1 ? "Copy \(count) Files (for Finder)" : "Copy File") {m.copySelectionFiles()})
      menu.addItem(menuItem("Filter by Selected File Types") {m.filterSelectionTypes()})
      if count>1 {
        menu.addItem(.separator())
        menu.addItem(menuItem("Move \(count) Items to Trash") {m.trashSelection()})
      }
      if count==1 {
        menu.addItem(.separator())
        menu.addItem(menuItem("Search in This Folder") {m.searchInFolder(result.path)})
        menu.addItem(menuItem("De-index This Folder") {m.deindexFolder(result.path)})
        menu.addItem(menuItem("Open in Terminal") {m.openTerminal(result.path)})
        menu.addItem(menuItem("Copy Contents") {m.copyContents(result.path)})
        menu.addItem(menuItem(m.pinnedSet.contains(result.path) ? "Remove from Favorites" : "Add to Favorites") {m.togglePin(result.path)})
        menu.addItem(.separator())
        menu.addItem(menuItem("Duplicate") {m.duplicate(result.path)})
        menu.addItem(menuItem("Compress") {m.compress(result.path)})
        menu.addItem(menuItem("Get Info") {m.getInfo(result.path)})
        menu.addItem(menuItem("Move to Trash") {m.trash(result.path)})
        if m.canUninstallApplication(result.path) {menu.addItem(menuItem("Uninstall…") {m.reviewUninstall(result.path)})}
      }
      return menu
    }
    private func visibleRows(_ scroll:NSScrollView,_ table:NSTableView)->Int {
      max(1,Int(scroll.contentView.bounds.height/max(1,table.rowHeight+table.intercellSpacing.height)))
    }
    private func visibleSelection()->IndexSet {
      IndexSet(parent.m.selectedRows.intersection(IndexSet(integersIn:window.offset..<(window.offset+window.count))).map{window.local($0)})
    }
    func syncSelectionImmediately(_ table:NSTableView) {
      let wasUpdating = updating
      updating = true; defer { updating = wasUpdating }
      let oldSelection = selection
      selection = parent.m.selectedRows
      selected = parent.m.selected
      let valid = visibleSelection()
      if table.selectedRowIndexes != valid { table.selectRowIndexes(valid, byExtendingSelection: false) }
      if let scroll = surface?.scroll {
        let visible = table.rows(in: scroll.contentView.bounds)
        if visible.location != NSNotFound, visible.length > 0 {
          let visibleLocal = IndexSet(integersIn: visible.location..<min(window.count, NSMaxRange(visible)))
          let changedGlobal = oldSelection.symmetricDifference(selection)
          var changedLocal = IndexSet()
          for g in changedGlobal {
            let l = window.local(g)
            if visibleLocal.contains(l) { changedLocal.insert(l) }
          }
          if !changedLocal.isEmpty {
            table.reloadData(forRowIndexes: changedLocal, columnIndexes: IndexSet(integer: 0))
          }
        }
      }
    }
    @objc private func moveGlobalScroller(_ sender:NSScroller) {
      guard let scroll=surface?.scroll,let table=scroll.documentView as? NSTableView,window.total>0,!updating else {return}
      let visible=visibleRows(scroll,table)
      let first=window.offset+max(0,table.rows(in:scroll.contentView.bounds).location == NSNotFound
        ? 0 : table.rows(in:scroll.contentView.bounds).location)
      let requested:Int
      switch sender.hitPart {
      case .decrementLine: requested=first-1
      case .incrementLine: requested=first+1
      case .decrementPage: requested=first-max(1,visible-1)
      case .incrementPage: requested=first+max(1,visible-1)
      default: requested=window.viewportStart(fraction:sender.doubleValue,visible:visible)
      }
      let target=max(0,min(requested,window.lastViewportStart(visible:visible)))
      updating=true
      let start=window.offset
      window.include(target+visible-1,total:window.total)
      if window.local(target)<0 {window.include(target,total:window.total)}
      if window.offset != start {table.reloadData();table.selectRowIndexes(visibleSelection(),byExtendingSelection:false)}
      let local=window.local(target)
      scroll.contentView.scroll(to:NSPoint(x:0,y:table.rect(ofRow:local).minY))
      scroll.reflectScrolledClipView(scroll.contentView)
      updating=false
      requestViewport(scroll,slide:false)
    }
    func update(_ scroll: NSScrollView) {
      guard let table = scroll.documentView as? NSTableView else { return }
      updating = true; defer { updating = false }
      let model = parent.m
      let oldOffset=window.offset
      let sectionsChanged=sections != model.sectionRevision
      if sectionsChanged {sections=model.sectionRevision;markerCounts=model.sectionLayout.mapValues(\.count)}
      if identity != model.resultIdentity {window.offset=0}
      window.include(keyboard != model.keyboardSelection ? model.selected : window.offset,total:model.resultCount)
      let shifted=oldOffset != window.offset
      table.setAccessibilityHelp("Scroll the full list of \(model.resultCount) results. Home and End jump to the first and last result.")
      let height = (model.display.compact ? max(28, model.display.fontSize + 15) : max(44, model.display.fontSize * 2 + 22)) + (model.hasResultGroups ? 20 : 0)
      if table.rowHeight != height { table.rowHeight = height }
      if identity != model.resultIdentity || shifted {
        identity = model.resultIdentity; table.reloadData(); scroll.contentView.scroll(to: .zero)
      } else if table.numberOfRows != window.count { table.noteNumberOfRowsChanged() }
      // Block markers sit within the first rows; only those heights can change when a block folds.
      if sectionsChanged,window.offset<128 {table.noteHeightOfRows(withIndexesChanged:IndexSet(integersIn:0..<min(window.count,128-window.offset)))}
      let contentChanged = narrow != parent.narrow || revision != model.virtualRevision || display != model.display || pins != model.pinnedPaths
      let selectionChanged = selected != model.selected || selection != model.selectedRows
      if contentChanged || selectionChanged {
        let oldSelection = selection
        narrow = parent.narrow
        revision = model.virtualRevision
        selected=model.selected;selection=model.selectedRows;display=model.display;pins=model.pinnedPaths
        let visible = table.rows(in: scroll.contentView.bounds)
        if visible.location != NSNotFound, visible.length > 0 {
          let visibleLocal = IndexSet(integersIn: visible.location..<min(window.count, NSMaxRange(visible)))
          if contentChanged {
            table.reloadData(forRowIndexes: visibleLocal, columnIndexes: IndexSet(integer: 0))
          } else {
            let changedGlobal = oldSelection.symmetricDifference(selection)
            var changedLocal = IndexSet()
            for g in changedGlobal {
              let l = window.local(g)
              if visibleLocal.contains(l) { changedLocal.insert(l) }
            }
            if !changedLocal.isEmpty {
              table.reloadData(forRowIndexes: changedLocal, columnIndexes: IndexSet(integer: 0))
            }
          }
        }
      }
      let valid=visibleSelection()
      if table.selectedRowIndexes != valid {table.selectRowIndexes(valid,byExtendingSelection:false)}
      if keyboard != model.keyboardSelection {
        keyboard = model.keyboardSelection
        if model.resultCount > 0 { table.scrollRowToVisible(window.local(model.selected)) }
      }
      if model.resultFocused,!model.showOptions,!model.editingColumnFilter,!model.showActions,!model.showHelp,
        let window=table.window,window.firstResponder !== table,!(window.firstResponder is NSText),
        (window.firstResponder == nil || window.firstResponder === window) {window.makeFirstResponder(table)}
      requestViewport(scroll,slide:false)
    }
    private func requestViewport(_ scroll:NSScrollView,slide:Bool=true) {
      guard let table=scroll.documentView as? NSTableView,window.count>0 else {surface?.bar.isEnabled=false;return}
      let range = table.rows(in: scroll.contentView.bounds)
      guard range.location != NSNotFound, range.length > 0 else { return }
      let first=window.global(range.location),last=min(parent.m.resultCount,window.global(NSMaxRange(range)))
      if !updating,slide,window.total>ResultRowWindow.capacity {
        let direction = range.location<40 && window.offset>0 ? -1 : NSMaxRange(range)>window.count-40 && window.offset+window.count<window.total ? 1 : 0
        if direction != 0 {
          updating=true
          let inset=scroll.contentView.bounds.minY-table.rect(ofRow:range.location).minY
          window.offset=max(0,min(window.offset+direction*ResultRowWindow.capacity/2,window.total-ResultRowWindow.capacity))
          table.reloadData()
          table.selectRowIndexes(visibleSelection(),byExtendingSelection:false)
          scroll.contentView.scroll(to:NSPoint(x:0,y:table.rect(ofRow:window.local(first)).minY+inset))
          scroll.reflectScrolledClipView(scroll.contentView)
          updating=false
        }
      }
      if let bar=surface?.bar {
        let visible=visibleRows(scroll,table),end=window.lastViewportStart(visible:visible)
        bar.isEnabled=end>0
        bar.knobProportion=min(1,Double(visible)/Double(window.total))
        bar.doubleValue=end>0 ? min(1,Double(first)/Double(end)) : 0
      }
      // Reloads, selection synchronization and clip-view moves may notify
      // reentrantly. Only the final viewport should enqueue page work.
      if !updating || !slide {parent.m.requestResults(first..<last)}
    }
  }
}

@MainActor enum ResultIcons {
  private static let cache: NSCache<NSString, NSImage> = {
    let cache = NSCache<NSString, NSImage>(); cache.countLimit = 1024; cache.totalCostLimit = 4 * 1024 * 1024; return cache
  }()
  private static let folderIcon: NSImage = {
    let img = NSWorkspace.shared.icon(for: .folder)
    img.size = NSSize(width: 32, height: 32)
    return img
  }()
  private static let genericFileIcon: NSImage = {
    let img = NSWorkspace.shared.icon(for: .data)
    img.size = NSSize(width: 32, height: 32)
    return img
  }()
  private static let bundleExtensions: Set<String> = ["app", "prefpane", "qlgenerator", "appex", "bundle", "framework"]
  static func icon(for path: String, directory: Bool? = nil) -> NSImage {
    let ext = (path as NSString).pathExtension.lowercased()
    if directory == true && !bundleExtensions.contains(ext) { return folderIcon }
    if !ext.isEmpty && !bundleExtensions.contains(ext) {
      let typeKey = ("ext:" + ext) as NSString
      if let cached = cache.object(forKey: typeKey) { return cached }
      let img = NSWorkspace.shared.icon(for: UTType(filenameExtension: ext) ?? .data)
      img.size = NSSize(width: 32, height: 32)
      cache.setObject(img, forKey: typeKey, cost: 4096)
      return img
    }
    if path.hasPrefix("/Volumes/") || path.hasPrefix("/net/") || path.contains("/Library/CloudStorage/") {
      return bundleExtensions.contains(ext) ? NSWorkspace.shared.icon(for: .applicationBundle) : (directory == true ? folderIcon : genericFileIcon)
    }
    if let value = cache.object(forKey: path as NSString) { return value }
    let img = NSWorkspace.shared.icon(forFile: path)
    img.size = NSSize(width: 32, height: 32)
    cache.setObject(img, forKey: path as NSString, cost: 4096)
    return img
  }
}
