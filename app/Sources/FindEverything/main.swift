import SwiftUI
import AppKit
import Carbon
import Foundation
import Darwin
import UniformTypeIdentifiers

// MARK: - Paths & tool discovery

enum FEDirs {
  static let support = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/FindEverything")
  static let binDir = support.appendingPathComponent("bin")
}

func toolPath(_ name: String) -> String? {
  let candidates = (name == "fe" ? [Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/fe").path, NSHomeDirectory() + "/.local/bin/fe"] : []) + [
    FEDirs.binDir.appendingPathComponent(name).path,
    "/opt/homebrew/bin/\(name)",
    "/usr/local/bin/\(name)",
    "/usr/bin/\(name)",
    NSHomeDirectory() + "/.local/bin/\(name)",
    NSHomeDirectory() + "/bin/\(name)",
  ]
  return candidates.first { FileManager.default.isExecutableFile(atPath: $0) }
}

// MARK: - Search model

struct FEScope: RawRepresentable, Hashable, Identifiable {
  let rawValue: String
  init?(rawValue: String) {
    guard rawValue.range(of: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$", options: .regularExpression) != nil else { return nil }
    self.rawValue = rawValue
  }
  static let home = FEScope(rawValue: "home")!
  static let downloads = FEScope(rawValue: "downloads")!
  static let documents = FEScope(rawValue: "documents")!
  static let applications = FEScope(rawValue: "applications")!
  static let all = FEScope(rawValue: "all")!
  static let custom = FEScope(rawValue: "custom")!
  static let allCases: [FEScope] = [.home, .downloads, .documents, .applications, .all, .custom]
  var id: String { rawValue }
  var label: String {
    switch self {
    case .home: "Home"
    case .downloads: "Downloads"
    case .documents: "Documents"
    case .applications: "Applications"
    case .all: "All (/)"
    case .custom: "Custom"
    case _ where rawValue == "everything": "All indexed files"
    default: rawValue
    }
  }
}

struct FEItem: Identifiable, Hashable {
  let path: String
  var indexedSize: Double? = nil
  var indexedMtime: Double? = nil
  var indexedDirectory: Bool? = nil
  var id: String { path }
  var url:URL {URL(fileURLWithPath:path)}
  var name: String { (path as NSString).lastPathComponent }
  var dir: String {
    let d = (path as NSString).deletingLastPathComponent
      .replacingOccurrences(of: NSHomeDirectory(), with: "~")
    if d.count <= 64 { return d }
    let parts = d.split(separator: "/").map(String.init)
    guard parts.count > 3 else { return d }
    return parts.prefix(2).joined(separator: "/") + "/…/"
      + parts.suffix(2).joined(separator: "/")
  }
}

@MainActor
final class Model: ObservableObject {
  private let displayDefaults:UserDefaults
  init(displayDefaults:UserDefaults = .standard) {
    self.displayDefaults=displayDefaults
    display=DisplayPreferences.load(displayDefaults)
    tabs=[SearchTab(id:activeTab,query:"",scope:scope.rawValue,contents:viewOptions.includeFileContents)]
  }
  @Published var display:DisplayPreferences { didSet { AppTheme.current = display.theme; if display != oldValue { if !display.rememberHistory {discardTabHistory()}; display.persist(displayDefaults); if display.autoCatchUpMinutes != oldValue.autoCatchUpMinutes { schedulePeriodicCatchUp() } } } }
  @Published var viewOptions=SearchViewOptions.load() {didSet {
    guard !switchingTab,viewOptions != oldValue else {return};viewOptions.persist()
    resultCache.budget=resultBudget
    if viewOptions.needsSearchRefresh(comparedTo:oldValue) {onQueryChange(query)}
  }}
  @Published var openingPreferences=OpeningPreferences.load() {didSet {if openingPreferences != oldValue {openingPreferences.persist()}}}
  @Published var savedSearches = SavedSearch.load()
  @Published var query = ""
  @Published private(set) var tabs:[SearchTab]=[]
  @Published private(set) var activeTab=UUID()
  private var switchingTab=false
  private var closedTabs:[SearchTab]=[]
  private func storeCurrentTab() {
    guard let i=tabs.firstIndex(where:{$0.id==activeTab}) else {return}
    tabs[i]=SearchTab(id:activeTab,query:query,scope:scope.rawValue,contents:viewOptions.includeFileContents,
                      selection:selectionWasExplicit ? currentItem?.path : nil,undo:lastClearedQuery)
  }
  private func applyTab(_ tab:SearchTab) {
    switchingTab=true
    activeTab=tab.id
    columnFilter=nil;showActions=false;showHelp=false;showOptions=false;showSortBar=false
    histPos = -1;histDraft="";lastClearedQuery=tab.undo
    scope=FEScope(rawValue:tab.scope) ?? .home
    query=tab.query
    if viewOptions.includeFileContents != tab.contents {viewOptions.includeFileContents=tab.contents}
    switchingTab=false
  }
  private func activateTab(_ tab:SearchTab) {
    applyTab(tab)
    onQueryChange(query,restorePath:tab.selection)
    focusSearch()
  }
  func switchTab(_ id:UUID) {
    guard id != activeTab,let tab=tabs.first(where:{$0.id==id}) else {focusSearch();return}
    storeCurrentTab()
    activateTab(tab)
  }
  func cycleTab(_ delta:Int) {
    guard let i=tabs.firstIndex(where:{$0.id==activeTab}) else {return}
    switchTab(tabs[(i+tabs.count+delta)%tabs.count].id)
  }
  func newTab(reopen:Bool=false) {
    guard tabs.count<SearchSession.limit else {showToast("Up to \(SearchSession.limit) search tabs");return}
    let tab:SearchTab
    if reopen {
      guard let last=closedTabs.popLast() else {return}
      tab=last
    } else {
      tab=SearchTab(id:UUID(),query:"",scope:scope.rawValue,contents:viewOptions.includeFileContents)
    }
    storeCurrentTab()
    tabs.append(tab)
    activateTab(tab)
  }
  func closeTab(_ id:UUID) {
    guard tabs.count>1,let i=tabs.firstIndex(where:{$0.id==id}) else {return}
    storeCurrentTab()
    let tab=tabs.remove(at:i)
    if display.rememberHistory {
      closedTabs.append(tab)
      if closedTabs.count>SearchSession.limit {closedTabs.removeFirst()}
    }
    if id==activeTab {activateTab(tabs[min(i,tabs.count-1)])}
  }
  private func discardTabHistory() {
    closedTabs.removeAll()
    if displayDefaults.data(forKey:SearchSession.key) != nil {displayDefaults.removeObject(forKey:SearchSession.key)}
  }
  func saveTabs() {
    // One write on regular quit, never on a keystroke. A single tab retains
    // the existing empty-launch behavior rather than saving a search draft.
    guard display.rememberHistory,tabs.count>1 else {discardTabHistory();return}
    storeCurrentTab()
    let session=SearchSession(tabs:tabs,active:activeTab)
    let encoder=JSONEncoder();encoder.outputFormatting = .sortedKeys
    guard session.valid,let data=try? encoder.encode(session) else {discardTabHistory();return}
    if displayDefaults.data(forKey:SearchSession.key) != data {displayDefaults.set(data,forKey:SearchSession.key)}
  }
  func restoreTabs() {
    guard display.rememberHistory,let data=displayDefaults.data(forKey:SearchSession.key),data.count<=512*1024,
          let saved=try? JSONDecoder().decode(SearchSession.self,from:data),saved.valid,
          let tab=saved.tabs.first(where:{$0.id==saved.active}) else {return}
    tabs=saved.tabs
    applyTab(tab)
  }
  @Published var items: [FEItem] = []
  @Published private(set) var virtualRevision = 0
  @Published private(set) var resultIdentity = 0
  private var resultCache = VirtualResults<FEItem>()
  private var wantedResults = 0..<0
  private var resultTask: Task<Void, Never>?
  private struct QueryView {let items:[FEItem];let total:Int?;let snapshot:String?;let ms:Int;let bytes:Int}
  private var queryViews:[String:QueryView]=[:]
  private var queryOrder:[String]=[]
  private var displayedQuery=""
  var showingCurrentResults:Bool {displayedQuery==viewKey}
  private var startupView:WarmResults?
  @Published private(set) var showingStartupCache=false
  private func viewKey(for text:String) -> String {
    scope.rawValue+"\n"+SearchQueryOptions.tokens(viewOptions.effectiveQuery(text,learning:display.habitRanking)).joined(separator:" ")
  }
  private var viewKey:String {viewKey(for:query)}
  private static let firstScreen=48
  private var firstScreens:[(key:String,text:String,rows:[FEItem],time:TimeInterval)]=[]
  private var lastInput:String?

  // Narrow existing hits only for literal filename edits with unchanged constraints.
  private static func plainName(_ text:String) -> Bool {
    !text.isEmpty && text.utf8.count<=128 && text.unicodeScalars.allSatisfy {
      CharacterSet.alphanumerics.contains($0) || $0=="-" || $0=="_" || $0=="."
    } && !text.hasPrefix("-") && !text.hasPrefix(".")
  }
  private static func nameEdit(_ text:String) -> (filters:[String],word:String)? {
    var filters:[String]=[],word=""
    for token in SearchQueryOptions.tokens(text) {
      if token.hasPrefix("sort:") {continue}
      if plainName(token),word.isEmpty {word=token;continue}
      guard let colon=token.firstIndex(of:":"),token.index(after:colon)<token.endIndex,
            ["in","type","ext","size","dm","dc"].contains(String(token[..<colon])) else {return nil}
      filters.append(token)
    }
    return (filters,word)
  }
  private func firstMatches(_ text:String,key:String) -> [FEItem] {
    if let screen=firstScreens.last(where:{$0.key==key}),
       ProcessInfo.processInfo.systemUptime-screen.time<30 {return screen.rows}
    guard !includesFileContents,let edit=Self.nameEdit(text),!edit.word.isEmpty else {return []}
    let candidates:[FEItem]
    if !items.isEmpty,!usingPartialLookup,!usingEarlierLookup,lookupUnavailable==nil,
       let lastInput,displayedQuery==viewKey(for:lastInput),
       let old=Self.nameEdit(lastInput),old.filters==edit.filters {
      candidates=items
    } else {
      // A quick switch can cancel a narrowed search before its first reply.
      // Re-filter the original screen without extending its expiry or ever
      // borrowing another scope, mode, or exclusion set.
      let now=ProcessInfo.processInfo.systemUptime
      guard let previous=firstScreens.last(where:{screen in
        guard now-screen.time<30,let old=Self.nameEdit(screen.text),old.word.isEmpty,
              old.filters==edit.filters else {return false}
        return screen.key==viewKey(for:screen.text)
      }) else {return []}
      candidates=previous.rows
    }
    let exact=edit.word.rangeOfCharacter(from:.uppercaseLetters) != nil
    let needle=exact ? edit.word : edit.word.lowercased()
    return Array(candidates.prefix(VirtualResults<FEItem>.pageSize).lazy.filter {
      let name=$0.name
      return (exact ? name : name.lowercased()).contains(needle)
    }.prefix(Self.firstScreen))
  }
  private var requestGate=SearchRequestGate()
  private var resultBudget:Int {viewOptions.cacheMiB*1024*1024-queryViews.values.reduce(0){$0+$1.bytes}}
  private var startupFile:URL {FEDirs.support.appendingPathComponent("startup-view.json")}
  /// Rows 0..<resultPrefix.count are local (recently used files above an empty search); search rows follow.
  @Published private(set) var resultPrefix:[FEItem]=[]
  private var serverCount:Int {totalMatches ?? items.count}
  var resultCount: Int { resultPrefix.count + serverCount }
  var canInteractWithResults:Bool {displayedQuery==viewKey && (!searching || showingStartupCache || resultIsProvisional) && !(indexing && items.isEmpty) && resultCount>0}
  func cachedResult(at row: Int) -> FEItem? {
    guard row >= 0 else {return nil}
    return row < resultPrefix.count ? resultPrefix[row] : resultCache.value(at: row - resultPrefix.count)
  }
  /// An empty search shows foldable blocks (recent files, most used apps) above the full list.
  private(set) var sectionLayout:[Int:[ResultSection]]=[:]
  @Published private(set) var sectionRevision=0
  private var showingSections=false
  private var collapsedSections=Set(UserDefaults.standard.stringArray(forKey:"collapsedSections") ?? [])
  @Published private(set) var topApps:[FEItem]=[]
  func sectionMarkers(at row:Int) -> [ResultSection] {sectionLayout[row] ?? []}
  /// Rebuilds the local blocks for a search; returns whether the rows changed.
  @discardableResult private func applySections(for search:String) -> Bool {
    let text=search.trimmingCharacters(in:.whitespaces)
    let recentPaths=Set(recents.map(\.path))
    var blocks:[(id:String,title:String,icon:String,items:[FEItem])]=[]
    if text.isEmpty {
      blocks=[("recent","Recently used","clock.arrow.circlepath",recents),
        ("apps","Apps","square.grid.2x2",Array(topApps.filter{!recentPaths.contains($0.path)}.prefix(20)))]
    } else if let filter=BrowseFilter(text) {
      // Filters without words (Docs, Today, …) start with the matching files you used last.
      let now=Date().timeIntervalSince1970,fm=FileManager.default
      let used=opens.filter{filter.matches(path:$0.key,usedAt:$0.value,now:now)}.sorted{$0.value>$1.value}
        .lazy.map(\.key).filter{fm.fileExists(atPath:$0)}.prefix(20).map{FEItem(path:$0)}
      blocks=[("recent","Recently used","clock.arrow.circlepath",Array(used))]
    }
    blocks=blocks.filter{!$0.items.isEmpty}
    var prefix:[FEItem]=[],layout:[Int:[ResultSection]]=[:]
    for block in blocks {
      let collapsed=collapsedSections.contains(block.id)
      layout[prefix.count,default:[]].append(.group(id:block.id,title:block.title,icon:block.icon,count:block.items.count,collapsed:collapsed))
      if !collapsed {prefix+=block.items}
    }
    if !blocks.isEmpty {layout[prefix.count,default:[]].append(.all)}
    showingSections = !blocks.isEmpty
    let changed=prefix != resultPrefix
    if changed {resultPrefix=prefix;virtualRevision += 1}
    if layout != sectionLayout || changed {sectionLayout=layout;sectionRevision += 1}
    return changed
  }
  /// Folding only changes rows above the full list; no search and no full table reload.
  func toggleSection(_ id:String) {
    if collapsedSections.remove(id) == nil {collapsedSections.insert(id)}
    UserDefaults.standard.set(collapsedSections.sorted(),forKey:"collapsedSections")
    guard showingSections else {return}
    let marker=sectionLayout.first{$0.value.contains{if case .group(let other,_,_,_,_) = $0 {return other==id};return false}}?.key ?? 0
    applySections(for:query)
    let row=min(marker,max(0,resultCount-1))
    selectedRows=resultCount>0 ? IndexSet(integer:row) : IndexSet();selected=row;selectionAnchor=row
  }
  func loadTopApps() {
    Task {
      let own=Bundle.main.bundleURL.resolvingSymlinksInPath().path
      let paths=await Task.detached(priority:.utility) {Array(InstalledApps.matching([]).filter{URL(fileURLWithPath:$0).resolvingSymlinksInPath().path != own}.prefix(40))}.value
      let apps=paths.map{FEItem(path:$0)}
      guard apps != topApps else {return}
      let first=topApps.isEmpty
      topApps=apps
      // Fill the block once when it arrives; later refreshes wait for the next empty search.
      if first,query.trimmingCharacters(in:.whitespaces).isEmpty,selectedRows.count<=1,selected==0,applySections(for:query) {resultIdentity += 1}
    }
  }
  @Published var recents: [FEItem] = []
  @Published var selected = 0 {didSet {if selectedRows.count<=1 {selectionDidChange?()}}}
  @Published private(set) var selectedRows = IndexSet(integer:0)
  @Published private(set) var selectionNeedsConfirmation=false
  private var selectionAnchor = 0
  private var selectionWasExplicit=false
  private var deferredSelectionRefresh=false
  private static let selectionRefreshMessage="Results changed; updates are paused while multiple files are selected."
  @Published var inputFocus:ResultInputFocus = .search
  var resultFocused:Bool {inputFocus == .results}
  var focusSearchField:((Bool)->Void)?
  var focusResultsField:(()->Void)?
  private var pendingQuickAction:(row:Int,generation:Int,action:SelectedQuickAction)?
  private var pendingEnd=false
  private var pendingEndAction:SelectedQuickAction?
  func focusSearch(selectAll:Bool=false) {inputFocus = .search;focusSearchField?(selectAll)}
  var includesFileContents:Bool {
    if let mode=SearchQueryOptions.value("match",in:query)?.lowercased(),["names","paths","contents"].contains(mode) {return mode=="contents"}
    return viewOptions.includeFileContents
  }
  func setIncludeFileContents(_ enabled:Bool) {
    columnFilter=nil
    if SearchQueryOptions.value("match",in:query) != nil {query=SearchQueryOptions.setting("match",nil,in:query)}
    if viewOptions.includeFileContents != enabled {viewOptions.includeFileContents=enabled}
    else {onQueryChange(query)}
    focusSearch()
  }
  func focusResults() {inputFocus = .results;focusResultsField?()}
  @Published var keyboardSelection = 0
  @Published var windowMode = UserDefaults.standard.bool(forKey: "windowMode")
  @Published var showDockIcon = UserDefaults.standard.object(forKey:"showDockIcon") as? Bool ?? true
  @Published var showOptions = false
  @Published var showStorageInspector=false
  var storageRoot:String {
    guard let item=currentItem else {return NSHomeDirectory()}
    let path=item.path
    return item.indexedDirectory==true || path.hasSuffix("/") ? path : (path as NSString).deletingLastPathComponent
  }
  @Published var columnFilter:ResultColumn?
  @Published var showSortBar=false
  @Published var editingColumnFilter=false
  @Published var autoUpdate = UserDefaults.standard.object(forKey: "autoUpdate") as? Bool ?? false
  @Published var liveNote = "Checking automatic updates…"
  @Published var liveProblem: String?
  private var liveRevision: String?
  private var checkingLive = false
  private var refreshing=false
  private var lastRecentReopen=Date.distantPast
  var dateCoverageWarning:Bool {
    guard ["new","old"].contains(SearchQueryOptions.value("sort",in:query) ?? "") else {return false}
    let note=searchNote.lowercased()
    return note.contains("explicit reconciliation required") || note.contains("live changes are pending") ||
      note.contains("path snapshot is old") || note.contains("reconcile explicitly") || note.contains("bounded recent metadata checks")
  }
  func refreshResults() {
    guard !indexing else {return}
    queryViews.removeValue(forKey:viewKey);queryOrder.removeAll{$0==viewKey}
    lastRecentReopen=Date()
    onQueryChange(query,force:true)
  }
  func refreshNewestOnReopen() {
    guard SearchQueryOptions.value("sort",in:query)=="new",windowStart==0,selectedRows.count<=1,
      wantedResults.lowerBound<VirtualResults<FEItem>.pageSize,!searching,!refreshing,!resultIsProvisional,
      displayedQuery==viewKey,Date().timeIntervalSince(lastRecentReopen)>=30 else {return}
    refreshResults()
  }
  private var lastLivePoll=Date.distantPast
  var updateLiveService: (() -> Void)?
  @Published var searchNote = ""
  @Published private(set) var normalizedFilterTokens=""
  @Published var excludedFolders: [String] = [] {
    didSet {if excludedFolders != oldValue {queryViews.removeAll();queryOrder.removeAll();firstScreens.removeAll();lastInput=nil}}
  }
  @Published private(set) var inputHint:String?
  @Published private(set) var unknownProperties=0
  @Published var totalMatches: Int?
  @Published private(set) var resultIsProvisional=false
  @Published private(set) var lookupUnavailable:String?
  @Published private(set) var resultCountIsExact=false
  var emptySearchMessage:String {
    if indexing {return "Your files will appear when the index is ready"}
    if searching || !showingCurrentResults {return ""}
    if needsIndex {return "No saved index for this scope"}
    if lookupUnavailable == "prepare" {return "Fast lookup needs preparation"}
    if lookupUnavailable == "catch-up" {return refreshing ? "Checking recent changes…" : "Recent changes are pending"}
    if lookupUnavailable != nil {return "Fast lookup is temporarily unavailable"}
    if resultIsProvisional && refreshing {return ""}
    if resultIsProvisional {return "No matches in this preview yet"}
    if errorMessage != nil {return "Search could not finish"}
    if usingPartialLookup || usingEarlierLookup {return "No matches in this lookup yet"}
    if unknownProperties>0 {return "No matches with known file properties"}
    return resultCountIsExact ? "No matches" : "No results in the available data"
  }
  @Published var windowStart = 0
  private var resultSnapshot: String?
  private var resultIsSemantic = false
  private var resultHasExplicitSort = false
  private(set) var interactionEvents: [[String: Any]] = []
  var toggleWindowMode: (() -> Void)?
  var updateDockVisibility: (() -> Void)?
  var showQuickPreview:((String)->Void)?
  var showQuickPreviews:(([String])->Void)?
  var selectionDidChange:(()->Void)?
  #if FE_NATIVE_TESTS
  var testWebAction:((String)->Void)?
  var testTrashAction:((String)->Void)?
  var testFetchSearch:(() throws -> SearchReply)?
  var testFetchPhase:((String,Bool) async throws -> SearchReply)?
  private(set) var testLastLimit=0
  var testRunTool:(([String]) async throws -> String)?
  var testExecutable:String?
  var testProcessEnvironment:[String:String]?
  #endif
  var ensureSearchService: (() -> Void)?

  func select(_ index: Int, trigger: SelectionTrigger) {
    guard ResultNavigation.canEnterResults(count:resultCount,queryPending:searching) else {return}
    focusResults();selectionNeedsConfirmation=false;selectionWasExplicit=true
    pendingEnd=false;pendingEndAction=nil
    let result = ResultNavigation.select(index, count: resultCount, trigger: trigger)
    if selected != result.index {pendingQuickAction=nil}
    selectionAnchor=result.index
    selectedRows=resultCount>0 ? IndexSet(integer:result.index) : IndexSet()
    selected = result.index
    if result.scroll { keyboardSelection += 1 }
    if resultCount > 0 { requestResults(selected..<(selected+1)) }
    recordInteraction("nav", trigger: trigger == .keyboard ? "keyboard" : "click")
    resumeDeferredSelectionRefresh()
  }
  func beginMouseSelection(_ row:Int) -> Bool {
    guard canInteractWithResults else {return false}
    selectionWasExplicit=true
    if actionError != nil {actionError=nil}
    if selectionNeedsConfirmation {selectRows(IndexSet(integer:row),lead:row)} else {focusResults()}
    return true
  }
  func selectRange(to row:Int) {
    guard canInteractWithResults, resultCount > 0 else {return}
    let target = max(0, min(row, resultCount - 1))
    let anchor = max(0, min(selectionAnchor, resultCount - 1))
    focusResults(); selectionNeedsConfirmation = false; selectionWasExplicit = true; actionError = nil
    pendingEnd = false; pendingEndAction = nil; pendingQuickAction = nil
    selectedRows = ResultSelection.range(anchor: anchor, through: target, count: resultCount)
    selected = target
    requestResults(target..<(target + 1))
    recordInteraction("nav", trigger: "click")
    resumeDeferredSelectionRefresh()
  }
  func toggleSelection(at row:Int) {
    guard canInteractWithResults, resultCount > 0 else {return}
    let target = max(0, min(row, resultCount - 1))
    focusResults(); selectionNeedsConfirmation = false; selectionWasExplicit = true; actionError = nil
    pendingEnd = false; pendingEndAction = nil; pendingQuickAction = nil
    var next = selectedRows
    if next.contains(target) {
      if next.count > 1 { next.remove(target) }
    } else {
      next.insert(target)
    }
    selectedRows = ResultSelection.bounded(next, count: resultCount)
    selected = selectedRows.contains(target) ? target : (selectedRows.last ?? 0)
    selectionAnchor = selected
    requestResults(selected..<(selected + 1))
    recordInteraction("nav", trigger: "click")
    resumeDeferredSelectionRefresh()
  }
  func selectRows(_ rows:IndexSet,lead:Int) {
    guard canInteractWithResults else {return}
    let valid=ResultSelection.bounded(rows,count:resultCount)
    guard !valid.isEmpty else {return}
    focusResults();selectionNeedsConfirmation=false;selectionWasExplicit=true;actionError=nil;pendingEnd=false;pendingEndAction=nil;pendingQuickAction=nil
    selectedRows=valid
    selected=valid.contains(lead) ? lead : (valid.last ?? 0)
    if valid.count <= 1 || !valid.contains(selectionAnchor) { selectionAnchor = selected }
    requestResults(selected..<(selected+1))
    recordInteraction("nav",trigger:"click")
    resumeDeferredSelectionRefresh()
  }
  func extendSelection(_ direction:Int) {
    guard resultCount>0 else {return}
    selectionNeedsConfirmation=false;selectionWasExplicit=true
    let next=max(0,min(selected+direction,resultCount-1))
    selectedRows=ResultSelection.range(anchor:selectionAnchor,through:next,count:resultCount)
    selected=next;keyboardSelection += 1
    requestResults(next..<(next+1))
    resumeDeferredSelectionRefresh()
  }
  func performSelected(_ action:SelectedQuickAction) {
    guard !selectionNeedsConfirmation else {actionFailure("Results changed; select a file again");return}
    selectionWasExplicit=true
    if selectedRows.count>1 && (action == .open || action == .preview) {
      withSelectedItems {items in
        if action == .open {self.openItems(items)}
        else {self.showQuickPreviews?(items.map(\.path))}
      }
      return
    }
    if pendingEnd {pendingEndAction = pendingEndAction == action && action == .preview ? nil : action;return}
    if resultCount==0,!searching,displayedQuery==viewKey {return}
    if let item=currentItem {pendingQuickAction=nil;runSelected(action,item);return}
    let row=displayedQuery==viewKey ? selected : 0
    if action == .preview,pendingQuickAction?.row==row,pendingQuickAction?.action == .preview {pendingQuickAction=nil;return}
    pendingQuickAction=(row,searchGeneration,action)
    if resultCount>0 {requestResults(row..<(row+1))}
  }
  private func runSelected(_ action:SelectedQuickAction,_ item:FEItem) {
    switch action {case .preview:quickLook(item.path);case .open:open(item.path);case .folder:searchInFolder(item.path)}
  }
  private func flushQuickAction() {
    guard let pending=pendingQuickAction,pending.generation==searchGeneration,pending.row==selected,let item=currentItem else {return}
    pendingQuickAction=nil;runSelected(pending.action,item)
  }

  func recordInteraction(_ event: String, trigger: String) {
    interactionEvents.append(["event": event, "trigger": trigger, "ts": Date().timeIntervalSince1970])
    if interactionEvents.count > 128 { interactionEvents.removeFirst(interactionEvents.count - 128) }
  }
  @Published var showActions = false
  @Published var uninstallPlan:UninstallStore.Plan?
  @Published var uninstalled:[UninstallStore.Manifest]=[]
  @Published var uninstallBusy=false
  @Published var uninstallNotice:String?
  @Published var restoreFromToast:UninstallStore.Manifest?
  @Published var scope: FEScope = FEScope(
    rawValue: UserDefaults.standard.string(forKey: "scope") ?? "home"
  ) ?? .home {didSet {if oldValue != scope {showLookupProgress(nil);lastLookupPoll = .distantPast;usingPartialLookup=false;usingEarlierLookup=false}}}
  @Published var searching = false
  @Published var indexing = false
  @Published var indexingStatus = "Building index…"
  /// Scopes whose fast lookup was finished automatically after a failed search; cleared when a search there succeeds.
  private var preparedAutomatically=Set<String>()
  @Published var indexProgress: IndexingProgress?
  @Published private(set) var lookupProgress:LookupProgress?
  @Published private(set) var lookupETA:String?
  @Published private(set) var usingEarlierLookup=false
  @Published private(set) var usingPartialLookup=false
  private var preparingScopes:Set<String>=[]
  private var lastLookupPoll=Date.distantPast
  private var lastLookupSample:(LookupProgress,Date)?
  private var checkingLookup=false
  private var idleLookupPollScope:String?
  private var canSearchDuringIndexing:Bool {!indexing || indexProgress != nil}
  var lookupFooter:String? {
    guard usingPartialLookup || usingEarlierLookup else {return nil}
    return (usingEarlierLookup ? "Earlier lookup" : "Partial") + (lookupProgress.map{" · " + $0.label} ?? "")
  }
  private func showLookupProgress(_ progress:LookupProgress?) {
    guard lookupProgress != progress else {return}
    if let progress,let (old,date)=lastLookupSample {lookupETA=progress.eta(after:old,seconds:-date.timeIntervalSinceNow)}
    else {lookupETA=nil}
    lookupProgress=progress
    lastLookupSample=progress.map{($0,Date())}
  }
  func pollLookupProgress() async {
    let index=scope.rawValue
    guard !checkingLookup,!indexing,(preparingScopes.contains(index) || idleLookupPollScope != index && (usingPartialLookup || usingEarlierLookup)),Date().timeIntervalSince(lastLookupPoll)>=5 else {return}
    checkingLookup=true;lastLookupPoll=Date();defer {checkingLookup=false}
    struct Status:Decodable {let ready:Bool;let preparing:LookupProgress?}
    guard let text=try? await runTool(["prepare","--status","--index",index,"--json"]),
      let status=try? JSONDecoder().decode(Status.self,from:Data(text.utf8)),index==scope.rawValue else {return}
    let progress=status.preparing.flatMap{$0.current == true ? $0 : nil}
    let advanced=(progress?.rows ?? 0) > (lookupProgress?.rows ?? 0)
    showLookupProgress(progress)
    idleLookupPollScope=progress?.active == true ? nil : index
    if status.ready {preparingScopes.remove(index)}
    if !searching,!refreshing,displayedQuery==viewKey,(status.ready && (usingPartialLookup || usingEarlierLookup) || advanced && usingPartialLookup) {
      onQueryChange(query,preserveSelection:true,force:true)
    }
  }
  @Published var indexingTarget = ""
  @Published private var requestedIndexPause: Bool?
  @Published private var indexControlReady=false
  var indexPausePending: Bool {requestedIndexPause != nil}
  var canPauseIndexing: Bool {indexControlReady && indexProgress?.phase != .complete && indexProgress != nil && indexProc?.isRunning == true}

  func toggleIndexingPause() {
    guard canPauseIndexing,!indexPausePending,let progress=indexProgress,let running=indexProc else {return}
    if kill(running.processIdentifier,SIGUSR2)==0 {requestedIndexPause = !progress.paused}
    else {errorMessage="Could not change indexing state. Retry or cancel this run."}
  }
  private func acceptIndexProgress(_ progress: IndexingProgress,from running: Process) {
    guard indexProc === running else {return}
    indexProgress=progress;indexControlReady=true
    if let rows=progress.searchable, let bytes=progress.bytesRead,let total=progress.totalBytes {
      showLookupProgress(LookupProgress(rows:rows,bytesRead:bytes,totalBytes:total,active:!progress.paused))
    }
    if requestedIndexPause == progress.paused {requestedIndexPause=nil}
  }
  private func finishIndexing() {
    indexing=false;indexProgress=nil;showLookupProgress(nil);requestedIndexPause=nil;indexControlReady=false;indexingTarget="";indexingStatus="Building index…"
  }
  private var enrichmentTask: Task<Void, Never>?
  private var backgroundSyncTask: Task<Void, Never>?
  private var periodicCatchUpTimer: Timer?
  @Published var backgroundSyncing = false
  @Published var backgroundSyncNote = ""
  private var indexProc: Process?
  @Published var showDetail = UserDefaults.standard.bool(forKey:"showDetail") { didSet { UserDefaults.standard.set(showDetail,forKey:"showDetail") } }
  @Published var setupNeeded = false
  @Published var setupLog = "Checking tools…"
  @Published var setupRunning = false
  @Published var savedScopes: [FEScope] = []
  @Published var indexSummaries: [String: String] = [:]
  @Published var scopeInfos: [String: ScopeInfo] = [:]
  @Published var showScopePicker = false
  private(set) var indexedScopes: Set<FEScope>?
  var needsIndex: Bool { indexedScopes.map { !$0.contains(scope) } ?? false }
  @Published var errorMessage: String?
  @Published var actionError: String?
  @Published var shortcutWarning: String?
  var availableScopes: [FEScope] { FEScope.allCases + savedScopes }
  @Published var actSel = 0
  @Published var actMenu: ActMenu = .root
  @Published var actFilter = ""
  @Published var toast = ""
  var openWithApps: [URL] = []
  private var toastTask: Task<Void, Never>?

  /// Brief footer confirmation — the little "copied" nod launchers give.
  func showToast(_ s: String) {
    toast = s
    toastTask?.cancel()
    toastTask = Task { @MainActor in
      try? await Task.sleep(nanoseconds: 1_400_000_000)
      if !Task.isCancelled { toast = "" }
    }
  }
  /// Set by the delegate; actions that hand over to another app close the panel.
  var hidePanel: (() -> Void)?

  var fePath: String? {
    #if FE_NATIVE_TESTS
    if let testExecutable {return testExecutable}
    #endif
    return toolPath("fe")
  }
  private var searchTask: Task<Void, Never>?
  private var foregroundFetch:Task<SearchReply,Error>?
  private var searchGeneration = 0
  static let homeDirectory = NSHomeDirectory()
  private var metaCache: [String: (at: Date, attrs: [FileAttributeKey: Any]?)] = [:]
  private var metaPending = Set<String>()
  private var metaFlushScheduled = false
  private static let metaQueue = DispatchQueue(label: "com.supersynergy.findeverything.meta", qos: .utility)

  // User habits live in a JSON file under Application Support — app data,
  // not a preference. Works regardless of how the binary was launched and
  // stays inspectable/shareable with the fe CLI.
  static var opensFile: URL {
    FEDirs.support.appendingPathComponent("opens.json")
  }
  static var pinsFile: URL {
    if let file=ProcessInfo.processInfo.environment["FE_FAVORITES_FILE"] {return URL(fileURLWithPath:file)}
    return FEDirs.support.appendingPathComponent("pins.json")
  }
  static var historyFile: URL {
    FEDirs.support.appendingPathComponent("history.json")
  }
  /// Last queries (newest first) — ↑ at the top row cycles through them.
  @Published var history: [String] = []
  var histPos = -1
  private var histDraft = ""

  func loadHistory() {
    history = (try? JSONDecoder().decode(
      [String].self, from: Data(contentsOf: Model.historyFile))) ?? []
  }
  func recordQuery(_ q: String) {
    let t = q.trimmingCharacters(in: .whitespaces)
    guard display.rememberHistory, t.count >= 2 else { return }
    history.removeAll { $0 == t }
    history.insert(t, at: 0)
    if history.count > 30 { history = Array(history.prefix(30)) }
    if let d = try? JSONEncoder().encode(history) {
      try? FileManager.default.createDirectory(
        at: FEDirs.support, withIntermediateDirectories: true)
      try? d.write(to: Model.historyFile, options: .atomic)
    }
  }
  func historyUp() -> Bool {
    if histPos == -1 {
      guard !history.isEmpty else { return false }
      histDraft = query
      histPos = 0
    } else if histPos < history.count - 1 {
      histPos += 1
    } else { return true }
    query = history[histPos]
    onQueryChange(query)
    return true
  }
  func historyDown() -> Bool {
    guard histPos >= 0 else { return false }
    histPos -= 1
    query = histPos == -1 ? histDraft : history[histPos]
    onQueryChange(query)
    return true
  }
  /// Last query removed by Esc / ⌘⌫ / the cancel button — ⌘Z puts it back.
  private(set) var lastClearedQuery = ""
  /// Clears the line, keeps the caret in the field and remembers the text
  /// so an accidental clear is one ⌘Z away from coming back.
  func clearQuery() {
    guard !query.isEmpty else { focusSearch(); return }
    lastClearedQuery = query
    query = ""
    histPos = -1
    onQueryChange("")
    focusSearch()
  }
  @discardableResult func restoreClearedQuery() -> Bool {
    guard query.isEmpty, !lastClearedQuery.isEmpty else { return false }
    query = lastClearedQuery
    lastClearedQuery = ""
    onQueryChange(query)
    focusSearch()
    return true
  }
  /// Pinned items float above recents and are boosted over other results.
  @Published private(set) var pinnedPaths: [String] = [] { didSet { pinnedSet = Set(pinnedPaths) } }
  private var pinsStamp:String?
  private(set) var pinnedSet: Set<String> = []
  @Published var lastMs = 0
  @Published var showHelp = false

  @discardableResult func loadPins() -> Bool {
    let attrs=try? FileManager.default.attributesOfItem(atPath:Model.pinsFile.path)
    let modified=(attrs?[.modificationDate] as? Date)?.timeIntervalSinceReferenceDate ?? 0
    let stamp="\(modified):\(attrs?[.size] ?? 0):\(attrs?[.systemFileNumber] ?? 0)"
    guard stamp != pinsStamp else {return false};pinsStamp=stamp
    let values:[String]
    if attrs == nil {values=[]}
    else {
      guard let size=attrs?[.size] as? NSNumber,size.intValue<=2*1024*1024,
        let data=try? Data(contentsOf:Model.pinsFile),let decoded=try? JSONDecoder().decode([String].self,from:data),decoded.count<=10000 else {return false}
      values=decoded
    }
    guard pinnedPaths != values else {return false};pinnedPaths=values;return true
  }

  func togglePin(_ p: String) {
    let remove=pinnedSet.contains(p)
    Task {
      do {
        let output=try await runTool(["favorites",remove ? "remove" : "add","--json","--",p])
        struct Reply:Decodable {let paths:[String]}
        pinnedPaths=try JSONDecoder().decode(Reply.self,from:Data(output.utf8)).paths
        showToast(remove ? "Removed from favorites" : "Added to favorites")
        loadRecents()
        onQueryChange(query,preserveSelection:true)
      }catch {showToast("Favorite could not be saved: \(error.localizedDescription)")}
    }
  }
  private var opens: [String: Double] {
    guard let data = try? Data(contentsOf: Model.opensFile),
          let d = try? JSONSerialization.jsonObject(with: data)
              as? [String: Double]
    else { return [:] }
    return d
  }

  func recordOpen(_ p: String) {recordOpened([p])}
  private func recordOpened(_ paths:[String]) {
    saveOpens(OpenRecents.updating(opens,adding:paths,at:Date().timeIntervalSince1970))
  }

  private func saveOpens(_ d: [String: Double]) {
    try? FileManager.default.createDirectory(
      at: FEDirs.support, withIntermediateDirectories: true)
    if let data = try? JSONSerialization.data(
      withJSONObject: d, options: [.sortedKeys]) {
      try? data.write(to: Model.opensFile, options: .atomic)
    }
    loadRecents()
  }

  func loadRecents() {
    let fm = FileManager.default
    let pins = pinnedPaths.filter { fm.fileExists(atPath: $0) }
    let rest = opens.sorted { $0.value > $1.value }
      .map(\.key)
      .filter { fm.fileExists(atPath: $0) && !pinnedSet.contains($0) }
      .prefix(20)
    recents = Array((pins + rest).prefix(20)).map { FEItem(path: $0) }
    // Recents load after the first empty search; fill the list once, never reorder it under the user.
    if !showingSections, query.trimmingCharacters(in: .whitespaces).isEmpty, applySections(for: query) {
      resultIdentity += 1; selectedRows = IndexSet(integer: 0); selected = 0; selectionAnchor = 0
    }
  }

  // Raycast-style tiers: Pinned → Recently Used → Applications → Files.
  // Order within a tier keeps the engine's fuzzy ranking (stable bucket
  // sort — Array.sorted is not guaranteed stable).
  static let tierTitles = [
    "Pinned", "Recently Used", "Applications", "Files & Folders",
  ]
  func tier(_ it: FEItem) -> Int {
    if pinnedSet.contains(it.path) { return 0 }
    if opens[it.path] != nil { return 1 }
    if it.path.hasSuffix(".app") { return 2 }
    return 3
  }
  /// Section header to render above row i (nil = none).
  func headerBefore(_ i: Int) -> String? {
    guard hasResultGroups else { return nil }
    let l = visibleItems
    guard i < l.count else { return nil }
    let t = tier(l[i])
    if i == 0 || tier(l[i - 1]) != t { return Model.tierTitles[t] }
    return nil
  }
  var hasResultGroups:Bool {display.groupResults && display.habitRanking && !resultIsSemantic && !resultHasExplicitSort && !query.trimmingCharacters(in:.whitespaces).isEmpty}
  func habitBoost(_ list: [FEItem]) -> [FEItem] {
    guard display.habitRanking else { return list }
    let d = opens
    var tiers: [[FEItem]] = [[], [], [], []]
    for it in list { tiers[tier(it)].append(it) }
    tiers[0].sort {
      (pinnedPaths.firstIndex(of: $0.path) ?? 0)
        < (pinnedPaths.firstIndex(of: $1.path) ?? 0)
    }
    tiers[1].sort { (d[$0.path] ?? 0) > (d[$1.path] ?? 0) }
    return tiers.flatMap { $0 }
  }

  func meta(for p: String) -> [FileAttributeKey: Any]? {
    if let m = metaCache[p], -m.at.timeIntervalSinceNow < 300 { return m.attrs }
    guard !p.hasPrefix("/Volumes/"), !p.hasPrefix("/net/"), !p.contains("/Library/CloudStorage/"),
          metaPending.count < 256, metaPending.insert(p).inserted else { return nil }
    Self.metaQueue.async { [weak self] in
      let attrs = try? FileManager.default.attributesOfItem(atPath: p)
      Task { @MainActor [weak self] in
        guard let self else { return }
        self.metaPending.remove(p)
        if self.metaCache.count >= 2048 { self.metaCache.removeAll(keepingCapacity: true) }
        self.metaCache[p] = (Date(), attrs)
        if !self.metaFlushScheduled {
          self.metaFlushScheduled = true
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) { [weak self] in
            guard let self else { return }
            self.metaFlushScheduled = false
            self.virtualRevision += 1
          }
        }
      }
    }
    return nil
  }

  func bootstrap() {
    // DisplayPreferences already defaults new installs to instant search; keep saved choices.
    if !UserDefaults.standard.bool(forKey:"instantSearch.v1") {UserDefaults.standard.set(true,forKey:"instantSearch.v1")}
    if tabs.count==1 && query.isEmpty {restoreTabs()}
    if query.isEmpty,let saved=WarmResults.load(startupFile,scope:scope.rawValue,query:viewOptions.effectiveQuery("",learning:display.habitRanking)) {
      startupView=saved;showingStartupCache=true
      items=saved.entries.map{FEItem(path:$0.path,indexedSize:$0.size,indexedMtime:$0.mtime,indexedDirectory:$0.directory)}
      totalMatches=saved.total;displayedQuery=viewKey
      resultCache.insert(items,at:0,cost:items.reduce(0){$0+$1.path.utf8.count*2+256})
      virtualRevision += 1
    }
    loadPins()
    loadHistory()
    loadRecents()
    loadTopApps()
    let missing = ["fe"].filter { toolPath($0) == nil }
    if missing.isEmpty {
      setupNeeded = false
      ensureSearchService?()
      ensureIndexIfNeeded()
      schedulePeriodicCatchUp()
    } else {
      setupNeeded = true
      setupLog = "Missing: \(missing.joined(separator: ", "))"
    }
  }

  func ensureIndexIfNeeded() {
    Task {
      await loadIndexes()
      if errorMessage == nil,let indexedScopes,!UserDefaults.standard.bool(forKey:"initialAllIndex.v1") {
        UserDefaults.standard.set(true,forKey:"initialAllIndex.v1")
        if !indexedScopes.contains(FEScope(rawValue:"all")!) {
          scope=FEScope(rawValue:"all")!;items=[];rebuild();return
        }
      }
      if errorMessage == nil {
        onQueryChange(query, preserveSelection: showingStartupCache && displayedQuery == viewKey)
      }
    }
  }

  func loadIndexes() async {
    do {
      let out = try await runTool(["indexes", "--json"])
      struct SavedIndex: Decodable { let name: String; let paths: [String]; let count: Int?; let stale: Bool; let exists: Bool; let preparing:LookupProgress? }
      let indexes = try JSONDecoder().decode([SavedIndex].self, from: Data(out.utf8))
      savedScopes = indexes.compactMap { FEScope(rawValue: $0.name) }
        .filter { !FEScope.allCases.contains($0) }
      scopeInfos = Dictionary(uniqueKeysWithValues: indexes.map { item in
        (item.name, ScopeInfo(name: item.name, paths: item.paths, count: item.count, stale: item.stale, exists: item.exists))
      })
      indexSummaries = Dictionary(uniqueKeysWithValues: indexes.map { item in
        (item.name, "\(item.count.map { String($0) } ?? "0") base paths · \(item.exists ? (item.stale ? "older snapshot" : "snapshot") : "not indexed") · \(item.paths.joined(separator: ", ")) · exclusions / permissions apply")
      })
      let existing = indexes.filter(\.exists).compactMap { FEScope(rawValue: $0.name) }
      indexedScopes = Set(existing)
      preparingScopes=Set(indexes.filter{$0.preparing?.active == true && $0.preparing?.current == true}.map(\.name))
      if !existing.contains(scope), let fallback = existing.first(where: { $0.rawValue == "everything" }) ?? existing.first {
        scope = fallback
        UserDefaults.standard.set(fallback.rawValue, forKey: "scope")
      } else if !availableScopes.contains(scope) { scope = .home }
      errorMessage = nil
    } catch { errorMessage = error.localizedDescription }
  }

  func indexFolder() {
    guard !indexing else {return}
    let picker = NSOpenPanel()
    picker.title = "Index a folder or project"
    picker.message = "Include hidden, ignored and generated files, or select project source only. Explicit exclusions and permissions still apply."
    picker.prompt = "Index Folder"
    picker.canChooseFiles = false; picker.canChooseDirectories = true
    picker.allowsMultipleSelection = true
    let respectIgnore = NSButton(checkboxWithTitle: "Respect .gitignore and .ignore (project source only)", target: nil, action: nil)
    respectIgnore.sizeToFit()
    picker.accessoryView = respectIgnore
    picker.isAccessoryViewDisclosed = true
    guard picker.runModal() == .OK, let first = picker.urls.first else {
      if scope == .custom { scope = .home }
      return
    }
    let base = String(first.lastPathComponent.lowercased()
      .replacingOccurrences(of: "[^a-z0-9_-]", with: "-", options: .regularExpression)
      .trimmingCharacters(in: CharacterSet(charactersIn: "-_"))
      .prefix(40))
    let stem = base.isEmpty ? "folder" : base
    var name = stem, suffix = 2
    while availableScopes.contains(where: { $0.rawValue == name }) {
      name = "\(stem)-\(suffix)"; suffix += 1
    }
    let args = ["index", "--name", name, "--preset", respectIgnore.state == .on ? "project" : "folder", "--json", "--progress-json"]
      + (respectIgnore.state == .on ? [] : ["--exhaustive"])
      + picker.urls.flatMap { ["--path", $0.path] }
    indexing=true;errorMessage=nil;indexingTarget=name;indexProgress=IndexingProgress()
    enrichmentTask=Task {
      do {
        _ = try await runTool(args)
        await loadIndexes()
        if let selected = FEScope(rawValue: name) { scope = selected }
        showToast("Indexed \(name)")
      } catch {if !Task.isCancelled {errorMessage=error.localizedDescription}}
      finishIndexing()
      if errorMessage == nil && !Task.isCancelled {onQueryChange(query,force:true)}
    }
  }

  var selectionRefreshPaused:Bool {deferredSelectionRefresh}
  private func deferSelectionRefresh() {
    if !deferredSelectionRefresh {actionError=Self.selectionRefreshMessage}
    deferredSelectionRefresh=true;liveNote=Self.selectionRefreshMessage
  }
  func refreshDeferredResults() {
    guard deferredSelectionRefresh else {return}
    deferredSelectionRefresh=false;actionError=nil
    selectedRows=IndexSet();selectionNeedsConfirmation=true
    onQueryChange(query,preserveSelection:true,force:true)
  }
  private func resumeDeferredSelectionRefresh() {
    guard deferredSelectionRefresh,selectedRows.count<=1 else {return}
    deferredSelectionRefresh=false
    if actionError==Self.selectionRefreshMessage {actionError=nil}
    let generation=searchGeneration,key=viewKey
    DispatchQueue.main.async { [weak self] in
      guard let self,self.searchGeneration==generation,self.viewKey==key else {return}
      guard self.selectedRows.count<=1 else {self.deferredSelectionRefresh=true;return}
      self.onQueryChange(self.query,preserveSelection:true,force:true)
    }
  }
  func onQueryChange(_ q: String, preserveSelection: Bool = false,force:Bool=false,restorePath:String?=nil) {
    if preserveSelection,displayedQuery==viewKey,selectedRows.count>1 {deferSelectionRefresh();return}
    guard requestGate.begin(viewKey,force:force || preserveSelection || errorMessage != nil) else {recordInteraction("query_reused",trigger:"duplicate");return}
    if !preserveSelection || displayedQuery != viewKey {
      deferredSelectionRefresh=false;selectionNeedsConfirmation=false;selectionWasExplicit=false
      if actionError==Self.selectionRefreshMessage {actionError=nil}
    }
    unknownProperties=0
    pendingQuickAction=nil;pendingEnd=false;pendingEndAction=nil
    let key=viewKey,index=scope.rawValue,previousWasProvisional=resultIsProvisional
    let t=q.trimmingCharacters(in:.whitespaces)
    let usePreview = !preserveSelection && queryViews[key] == nil
    let immediate = usePreview && !force ? firstMatches(t,key:key) : []
    lastInput=t
    // A user only sees one screen. Full pages, counts and pagination still come from the final request.
    let smallPreview=usePreview && (t=="sort:new" || (!t.isEmpty && !includesFileContents && Self.nameEdit(t) != nil))
    let keepSelection=preserveSelection && showingCurrentResults
    let hadSelection=keepSelection && selectionWasExplicit && !selectedRows.isEmpty && resultCount>0
    let wasSelectionBlocked=selectionNeedsConfirmation
    let selectedPath=keepSelection ? currentItem?.path : restorePath
    let requestedOffset=keepSelection ? VirtualResults<FEItem>.offset(for:hadSelection ? max(0,selected-resultPrefix.count) : wantedResults.lowerBound) : 0
    if !showingCurrentResults || (previousWasProvisional && !keepSelection) {clearFailedResults(nil)}
    resultIsProvisional=keepSelection && previousWasProvisional
    selectedRows=selectionNeedsConfirmation ? IndexSet() : (resultCount>0 ? IndexSet(integer:selected) : IndexSet())
    selectionAnchor=selected
    let initialSelection=selectedRows,initialLead=selected
    let requestedLimit = VirtualResults<FEItem>.pageSize
    searchGeneration += 1
    let generation = searchGeneration
    resultTask?.cancel();resultTask=nil
    if !preserveSelection {
      usingPartialLookup=false;usingEarlierLookup=false;idleLookupPollScope=nil
      lookupUnavailable=nil
      wantedResults=0..<0
      if applySections(for:q) {resultIdentity += 1}
      if let cached=queryViews[viewKey] {
        resultCache.removeAll();resultCache.insert(cached.items,at:0,cost:cached.bytes)
        items=cached.items;totalMatches=cached.total;resultSnapshot=cached.snapshot;lastMs=cached.ms;resultCountIsExact=true
        displayedQuery=viewKey;showingStartupCache=false;selected=0;selectedRows=resultCount>0 ? IndexSet(integer:0) : IndexSet();selectionAnchor=0;resultIdentity += 1;virtualRevision += 1
      }
    }
    // Query edits leave history mode — unless the edit IS the history
    // entry we just navigated to (text match beats a flag: onQueryChange
    // can fire twice — binding onChange plus an explicit call).
    if !(histPos >= 0 && histPos < history.count
         && history[histPos] == t) {
      histPos = -1
    }
    searchTask?.cancel()
    foregroundFetch?.cancel();foregroundFetch=nil
    if searching {searching=false};refreshing=false
    if !preserveSelection {errorMessage=nil;searchNote=""}
    if !preserveSelection {windowStart = requestedOffset}
    inputHint=nil
    guard canSearchDuringIndexing else {items=[];totalMatches=0;selected=0;return}
    // Path passthrough: a pasted or typed absolute/~/ path that exists
    // resolves directly — Enter opens it, no index needed.
    let expanded = (t as NSString).expandingTildeInPath
    if (t.hasPrefix("/") || t.hasPrefix("~")),
       FileManager.default.fileExists(atPath: expanded) {
      items = [FEItem(path: expanded)]
      resultCache.removeAll();displayedQuery=viewKey;resultIdentity += 1;showingStartupCache=false
      resultCache.insert(items,at:0,cost:expanded.utf8.count*2+256)
      totalMatches=1;resultCountIsExact=true;virtualRevision += 1
      selectedRows=IndexSet(integer:0);selectionAnchor=0;selected = 0; keyboardSelection += 1
      if searching {searching=false}
      return
    }
    if let words=InstalledApps.searchWords(t) {
      searching=true
      let key=viewKey
      searchTask=Task {
        let paths=await Task.detached(priority:.userInitiated) {InstalledApps.matching(words)}.value
        guard !Task.isCancelled,generation==searchGeneration,key==viewKey else {return}
        showLocalItems(paths.map{FEItem(path:$0)},note:"Installed apps · recently used first")
      }
      return
    }
    guard !needsIndex else {
      items=[];resultCache.removeAll();totalMatches=0;selectedRows=IndexSet();selected=0
      displayedQuery=viewKey;showingStartupCache=false;virtualRevision += 1
      errorMessage="\(scope.label) has no saved index. Choose an indexed scope or create this index explicitly."
      return
    }
    ensureSearchService?()
    inputHint=SearchQueryOptions.incompleteHint(q)
    if inputHint != nil {searching=true;return}
    if !immediate.isEmpty {
      resultIsSemantic=false;resultHasExplicitSort=SearchQueryOptions.value("sort",in:t) != nil
      showLocalItems(immediate,note:"")
      resultCountIsExact=false;totalMatches=nil;lastMs=0
    }
    let hasScreen = !immediate.isEmpty || (!preserveSelection && queryViews[key] != nil && !items.isEmpty)
    if hasScreen {
      resultIsProvisional=true;refreshing=true
      if let path=restorePath,let row=items.firstIndex(where:{$0.path==path}) {
        selected=row+resultPrefix.count;selectedRows=IndexSet(integer:selected)
        selectionAnchor=selected;selectionWasExplicit=true;keyboardSelection += 1
      }
    } else if !preserveSelection {searching=true}
    // Start the socket read before SwiftUI lays out the new query, not two main-loop turns later.
    let firstLimit=smallPreview ? Self.firstScreen : requestedLimit
    let began=Date()
    let early=smallPreview && display.debounceMs==0 ? startPreview(t,index:index,limit:firstLimit,generation:generation) : nil
    foregroundFetch=early
    if preserveSelection {refreshing=true}
    searchTask = Task {
      defer {if generation==searchGeneration {foregroundFetch=nil;if searching {searching=false};refreshing=false}}
      if early==nil,display.debounceMs>0 {try? await Task.sleep(nanoseconds: UInt64(display.debounceMs) * 1_000_000)}
      guard !Task.isCancelled else {return}
      let t0 = early==nil ? Date() : began
      var publishedPreview=hasScreen || (keepSelection && previousWasProvisional),preservedPreviewSelection=false
      do {
        recordInteraction("task_start", trigger: "query")
        var start = requestedOffset
        var reply:SearchReply
        if let early {reply=try await early.value}
        else {reply=try await fetchForQuery(t,index:index,offset:start,limit:firstLimit,generation:generation,preview:usePreview)}
        guard !Task.isCancelled, generation == searchGeneration, key == viewKey else { return }
        // A preview uses a short SQLite busy timeout. Retry once on the final
        // lane instead of leaving a cold lookup empty until the next live poll.
        let retryBusy=usePreview && reply.lookupUnavailable=="busy"
        if retryBusy {
          reply=try await fetchForQuery(t,index:index,offset:start,limit:requestedLimit,generation:generation)
          guard !Task.isCancelled,generation==searchGeneration,key==viewKey else {return}
        }
        // Older services may already know a count. A short page must never fill a 1000-row cache slot.
        let shortPage=smallPreview && !retryBusy && reply.partial==nil && reply.previous==nil && reply.lookupUnavailable==nil &&
          (reply.nextOffset != nil || (reply.coverage?.matched ?? 0)>reply.paths.count || (reply.paths.count==firstLimit && !reply.exactCount))
        if !retryBusy && (reply.needsExactFollowUp || shortPage) {
          // A selection made on the local screen is reconciled by path against the final page.
          if !hasScreen || (!selectionWasExplicit && !reply.paths.isEmpty) {
            publishReply(reply,query:t,start:start,reset:true)
            if shortPage {totalMatches=nil;resultCountIsExact=false}
            publishedPreview=true;resultIsProvisional=true
            selectedRows=resultCount>0 ? IndexSet(integer:0) : IndexSet();selectionAnchor=0;selected=0;keyboardSelection += 1
            lastMs=Int(-t0.timeIntervalSinceNow*1000);searching=false;refreshing=true
            flushQuickAction()
          }
          guard generation==searchGeneration,key==viewKey else {return}
          let settleNs:UInt64=(1...2).contains(t.count) && !t.contains(":") ? 220_000_000 : 20_000_000
          try await Task.sleep(nanoseconds:settleNs)
          try Task.checkCancellation()
          guard key==viewKey else {return}
          reply = try await fetchForQuery(t,index:index,offset:start,limit:requestedLimit,generation:generation)
          guard !Task.isCancelled, generation == searchGeneration, key == viewKey else { return }
        }
        if reply.paths.isEmpty, requestedOffset > 0, let count=reply.coverage?.matched, reply.partial == nil, reply.previous == nil {
          let last=VirtualResults<FEItem>.offset(for:max(0,count-1))
          if last != start {
            start=last
            reply=try await fetchForQuery(t,index:index,offset:start,limit:requestedLimit,generation:generation)
          }
        }
        guard !Task.isCancelled, generation == searchGeneration, key == viewKey else { return }
        let outcome=publishFinalReply(reply,query:t,start:start,publishedPreview:publishedPreview,preserveSelection:preserveSelection,initialSelection:initialSelection,initialLead:initialLead)
        guard outcome.published else {return}
        preservedPreviewSelection=outcome.retainedSelection
        if publishedPreview && reply.exactCount {searchNote += " Exact count ready after \(Int(-t0.timeIntervalSinceNow*1000))ms."}
        recordInteraction("task_success", trigger: "query")
        if reply.exactCount {preparedAutomatically.remove(index)}
      } catch {
        guard !Task.isCancelled, generation == searchGeneration, key == viewKey else { return }
        pendingEnd=false;pendingEndAction=nil
        if publishedPreview && displayedQuery==key && resultIsProvisional {
          errorMessage="Could not finish the search: \(error.localizedDescription). Showing the current preview."
          return
        }
        if preserveSelection && !previousWasProvisional && displayedQuery==key {liveNote="Background refresh failed: \(error.localizedDescription)";return}
        clearFailedResults(error.localizedDescription)
        if !indexing, SearchRecovery.shouldPrepare(error.localizedDescription,scope:scope.rawValue,preparedAutomatically:preparedAutomatically) {
          // Finish the interrupted preparation instead of telling the user to run a command; it resumes where it
          // stopped, shows its progress, and searches again when done.
          prepareLookup(automatic:true)
        }
        if resultFocused {focusSearch()}
        return
      }
      if publishedPreview,resultIsProvisional,selectedRows.count>1 {deferSelectionRefresh();return}
      if !preserveSelection && (!publishedPreview || lastMs==0) {lastMs=Int(-t0.timeIntervalSinceNow*1000)}
      if !preserveSelection,resultCountIsExact,windowStart==0,displayedQuery==key,!items.isEmpty,resultSnapshot?.contains(":local:") != true {rememberView()}
      let matched=selectedPath.flatMap {path in resultPrefix.firstIndex(where:{$0.path==path}) ?? items.firstIndex(where:{$0.path==path}).map{$0+windowStart+resultPrefix.count}}
      if preservedPreviewSelection {
        // The exact reply already reconciled the user's selected paths.
      } else if preserveSelection && (wasSelectionBlocked || (hadSelection && matched == nil)) {
        selectedRows=IndexSet();selectionNeedsConfirmation=true
        actionFailure("Results changed; select a file again")
      } else {
        let restored=matched ?? (preserveSelection || publishedPreview ? min(selected,max(0,resultCount-1)) : 0)
        selectedRows=resultCount>0 ? IndexSet(integer:restored) : IndexSet()
        if selected != restored {selected=restored}
        selectionAnchor=restored
        if restorePath != nil,matched != nil {selectionWasExplicit=true;keyboardSelection += 1}
      }
      if resultCount==0,resultFocused {focusSearch()}
      flushQuickAction()
      guard generation==searchGeneration else {return}
      if !preserveSelection && !publishedPreview { keyboardSelection += 1 }
      if searching {searching=false}
      if pendingEnd && !resultIsProvisional {
        let action=pendingEndAction
        jumpBoundary(last:true)
        if let action {performSelected(action)}
      }
      refreshing=false
      requestResults(wantedResults.isEmpty ? startRange() : (wantedResults.lowerBound+resultPrefix.count)..<(wantedResults.upperBound+resultPrefix.count))
    }
  }

  private func clearFailedResults(_ message:String?) {
    items=[];totalMatches=0;resultPrefix=[];resultCache.removeAll();resultSnapshot=nil
    selectedRows=IndexSet();selected=0;selectionAnchor=0;selectionNeedsConfirmation=false
    showingStartupCache=false;resultIsProvisional=false;pendingQuickAction=nil;usingPartialLookup=false;usingEarlierLookup=false
    displayedQuery=viewKey;resultIdentity += 1;virtualRevision += 1
    searchNote="";normalizedFilterTokens="";errorMessage=message;lookupUnavailable=nil;resultCountIsExact=false
  }

  /// Shows a short list that needs no index (recent files, installed apps) through the normal result table.
  private func showLocalItems(_ list:[FEItem],note:String) {
    items=list;resultCache.removeAll();resultSnapshot=nil
    displayedQuery=viewKey;resultIdentity += 1;showingStartupCache=false
    resultCache.insert(list,at:0,cost:list.reduce(256){$0+$1.path.utf8.count*2+256})
    totalMatches=list.count;resultCountIsExact=true;lookupUnavailable=nil;virtualRevision += 1;searchNote=note
    selectedRows=list.isEmpty ? IndexSet() : IndexSet(integer:0);selectionAnchor=0;selected=0;keyboardSelection += 1
    if searching {searching=false}
  }

  private func publishFinalReply(_ reply:SearchReply,query:String,start:Int,publishedPreview:Bool,preserveSelection:Bool,initialSelection:IndexSet,initialLead:Int) -> (published:Bool,retainedSelection:Bool) {
    let changedWhileRefreshing=preserveSelection && (selectedRows.count>1 || selectedRows != initialSelection || selected != initialLead)
    if !pendingEnd,!selectedRows.isEmpty,((publishedPreview && selectionWasExplicit) || changedWhileRefreshing) {
      let published=publishExactPreservingSelection(reply,query:query,start:start)
      return (published,published)
    }
    publishReply(reply,query:query,start:start,reset:!preserveSelection && !publishedPreview)
    resultIsProvisional=false
    return (true,false)
  }
  /// Reconcile by path before replacing a snapshot, never by old row index.
  private func publishExactPreservingSelection(_ reply:SearchReply,query:String,start:Int) -> Bool {
    let next=replyItems(reply,query:query,start:start)
    guard let mapping=ResultSelection.remap(selectedRows,lead:selected,cached:{self.cachedResult(at:$0)?.path},newPaths:next.map(\.path),offset:start+resultPrefix.count) else {
      if selectedRows.count>1 {deferSelectionRefresh();return false}
      publishReply(reply,query:query,start:start,reset:false,prepared:next)
      resultIsProvisional=false;selectedRows=IndexSet();selectionNeedsConfirmation=true
      actionFailure("Results changed; select a file again")
      return true
    }
    publishReply(reply,query:query,start:start,reset:false,prepared:next)
    resultIsProvisional=false;selectedRows=mapping.rows
    if selected != mapping.lead {selected=mapping.lead}
    selectionAnchor=mapping.lead
    return true
  }
  private func replyItems(_ reply:SearchReply,query:String,start:Int) -> [FEItem] {
    let found=indexedItems(reply)
    let ordered=reply.snapshotId != nil || SearchQueryOptions.value("sort",in:query) != nil || start>0
    return reply.semantic == true || query.isEmpty || ordered ? found : habitBoost(found)
  }
  private func publishReply(_ reply:SearchReply,query:String,start:Int,reset:Bool,prepared:[FEItem]?=nil) {
    errorMessage=nil
    if reset {resultCache.removeAll();resultIdentity += 1}
    displayedQuery=viewKey;showingStartupCache=false;windowStart=start
    cacheSearchProperties(reply.properties ?? [])
    resultIsSemantic=reply.semantic == true
    resultHasExplicitSort=reply.snapshotId != nil || SearchQueryOptions.value("sort",in:query) != nil || start>0
    let updated=prepared ?? replyItems(reply,query:query,start:start)
    if start==0 {
      // A screen is a provisional preview only, not a count or a pageable
      // snapshot. Key by the entire effective query, including scope and mode.
      let key=viewKey
      firstScreens.removeAll{$0.key==key}
      if !updated.isEmpty,reply.partial==nil,reply.previous==nil,reply.lookupUnavailable==nil,
         !resultIsSemantic,!includesFileContents {
        let rows=Array(updated.prefix(Self.firstScreen))
        if rows.reduce(0,{$0+$1.path.utf8.count})<=65536 {
          if firstScreens.count>=SearchSession.limit {firstScreens.removeFirst()}
          firstScreens.append((key,query,rows,ProcessInfo.processInfo.systemUptime))
        }
      }
    }
    if items != updated {items=updated}
    if resultSnapshot != reply.snapshotId {resultCache.removeAll()}
    resultCache.budget=resultBudget
    if resultCache.insert(updated,at:start,cost:updated.reduce(0){$0+$1.path.utf8.count*2+256}) {virtualRevision += 1}
    let bounded=reply.provisional == true || reply.partial != nil || reply.previous != nil || reply.lookupUnavailable != nil
    totalMatches=bounded ? nil : reply.coverage?.matched
    resultCountIsExact=reply.exactCount;lookupUnavailable=reply.lookupUnavailable
    unknownProperties=reply.coverage?.metadataUnknown ?? 0
    resultSnapshot=reply.snapshotId
    usingPartialLookup=reply.partial != nil;usingEarlierLookup=reply.previous != nil
    if let progress=reply.partial,lookupProgress == nil {showLookupProgress(progress)}
    normalizedFilterTokens=SearchQueryOptions.tokens(query).contains{$0.hasPrefix("(")}
      ? FilterAttribute.savedTokens(in:reply.normalizedQuery ?? "").joined(separator:" ") : ""
    var note=(reply.warnings ?? []).joined(separator:" ")
    if let normalized=reply.normalizedQuery,normalized != query {note="\(normalized)  \(note)"}
    if searchNote != note {searchNote=note}
  }

  private func rememberView() {
    guard !usingPartialLookup,!usingEarlierLookup,query.trimmingCharacters(in:.whitespaces) != "sort:new" else {return}
    let cost=items.reduce(0){$0+$1.path.utf8.count*2+256}
    guard cost<=1024*1024 else {return}
    let key=viewKey;queryOrder.removeAll{$0==key};queryViews.removeValue(forKey:key)
    while queryViews.count>=4 || queryViews.values.reduce(0,{$0+$1.bytes})+cost>4*1024*1024 {
      guard !queryOrder.isEmpty else {break};queryViews.removeValue(forKey:queryOrder.removeFirst())
    }
    queryViews[key]=QueryView(items:items,total:totalMatches,snapshot:resultSnapshot,ms:lastMs,bytes:cost);queryOrder.append(key)
    resultCache.budget=resultBudget
    if query.trimmingCharacters(in:.whitespaces).isEmpty,windowStart==0 {
      // Save on every settled empty-query view, not only the first one: a cache
      // loaded for another scope otherwise stays foreign for the whole run and
      // every launch has to search from scratch. save() skips identical bytes.
      startupView=WarmResults(scope:scope.rawValue,query:viewOptions.effectiveQuery("",learning:display.habitRanking),total:resultCount,entries:items.map{WarmResults.Entry(path:$0.path,size:$0.indexedSize,mtime:$0.indexedMtime,directory:$0.indexedDirectory)})
      saveStartupView()
    }
  }
  func saveStartupView() {
    do {try startupView?.save(startupFile)}catch {liveNote="Startup cache unavailable: \(error.localizedDescription)"}
  }

  func pollUpdates() async {
    let tokens=SearchQueryOptions.tokens(query)
    let minInterval=tokens==["sort:new"] ? max(Double(viewOptions.refreshSeconds),30) : Double(viewOptions.refreshSeconds)
    guard autoUpdate,!checkingLive,!searching,!refreshing,!indexing,Date().timeIntervalSince(lastLivePoll)>=minInterval else {return}
    lastLivePoll=Date()
    let favoritesChanged=loadPins()
    checkingLive = true; defer { checkingLive = false }
    let index = scope.rawValue, generation = searchGeneration
    do {
      let update = try await SearchSocket.updates(index: index)
      guard index == scope.rawValue, generation == searchGeneration, !searching, !refreshing, !indexing else { return }
      if liveProblem != update.problem {liveProblem=update.problem}
      let note=update.watching ? (update.pending ?? 0 > 0 ? "Updating changed file properties…" : "Automatic updates active") : "Automatic updates unavailable; reopen the app to retry"
      if liveNote != note {liveNote=note}
      let revision = index + update.revision
      if liveRevision != revision || favoritesChanged {queryViews.removeAll();queryOrder.removeAll();firstScreens.removeAll()}
      if liveRevision != revision || (favoritesChanged && SearchQueryOptions.value("favorites",in:query)=="true") {onQueryChange(query,preserveSelection:true)}
      liveRevision = revision
    } catch {
      liveNote = "Automatic updates unavailable: \(error.localizedDescription)"
      liveRevision = nil
      ensureSearchService?()
    }
  }

  func setAutoUpdate(_ enabled: Bool) {
    autoUpdate = enabled; UserDefaults.standard.set(enabled, forKey:"autoUpdate")
    liveRevision = nil; liveNote = enabled ? "Starting automatic updates…" : "Automatic updates paused"
    updateLiveService?()
  }

  func saveSearch() {
    guard query.count <= 4096 else { return }
    guard !savedSearches.contains(where: { $0.query == query && $0.index == scope.rawValue }) else { showToast("Search already saved"); return }
    guard savedSearches.count < 32 else { showToast("32 saved searches; remove one in settings"); return }
    savedSearches.append(SavedSearch(id:UUID(),query:query,index:scope.rawValue))
    SavedSearch.persist(savedSearches); showToast("Search saved")
  }
  func openSearch(_ saved: SavedSearch) {
    guard let index = FEScope(rawValue:saved.index), availableScopes.contains(index) else { errorMessage = "Saved index is unavailable: \(saved.index)"; return }
    showOptions = false; scope = index; query = saved.query; onQueryChange(query)
  }
  func removeSearch(_ saved: SavedSearch) { savedSearches.removeAll { $0.id == saved.id }; SavedSearch.persist(savedSearches) }

  private func cacheSearchProperties(_ values:[SearchReply.FileProperty]) {
    for value in values {
      guard let size=value.size,let modified=value.mtime,let directory=value.dir,directory>=0 else {continue}
      if metaCache[value.path] == nil, metaCache.count>=1024, let oldest=metaCache.keys.first {metaCache.removeValue(forKey:oldest)}
      metaCache[value.path]=(Date(),[.size:NSNumber(value:size),.modificationDate:Date(timeIntervalSince1970:modified/1000),.type:directory==1 ? FileAttributeType.typeDirectory : FileAttributeType.typeRegular])
    }
  }

  private func indexedItems(_ reply: SearchReply) -> [FEItem] {
    let properties = Dictionary((reply.properties ?? []).map { ($0.path, $0) }, uniquingKeysWith: { _, latest in latest })
    return reply.paths.map { FEItem(path: $0, indexedSize: properties[$0]?.size, indexedMtime: properties[$0]?.mtime,indexedDirectory:properties[$0]?.dir.map{$0==1}) }
  }

  func setQueryOption(_ key:String,_ value:String?) {
    query=SearchQueryOptions.setting(key,value,in:query);onQueryChange(query)
  }

  func prepareLookup(properties:Bool = false,automatic:Bool = false) {
    guard !indexing else {return}
    indexing=true;errorMessage=nil
    let index=scope.rawValue
    if !properties {indexingTarget=scope.label;indexProgress=IndexingProgress(phase:.prepare)}
    enrichmentTask=Task {
      let deadline=Date().addingTimeInterval(300)
      var inspected=0,finished=false
      do {
        for _ in 0..<100 {
          let remaining=Int(deadline.timeIntervalSinceNow)
          if Task.isCancelled || remaining<1 {break}
          indexingStatus=properties ? "Caching file size and date · \(inspected) checked…" : "Preparing fast lookup from saved paths…"
          let out=try await runTool([properties ? "properties" : "prepare","--index",index,"--seconds",String(min(20,remaining)),"--max-files","10000","--json"])
          guard !Task.isCancelled else {break}
          let reply=try JSONSerialization.jsonObject(with:Data(out.utf8)) as? [String:Any]
          if properties {inspected += reply?["inspected"] as? Int ?? 0;finished = reply?["pending"] as? Int == 0}
          else {
            finished = reply?["ready"] as? Bool == true
            if !finished,let rows=reply?["rows"] as? Int,let bytes=reply?["bytesRead"] as? Int,let total=reply?["totalBytes"] as? Int,index==scope.rawValue {
              let progress=LookupProgress(rows:rows,bytesRead:bytes,totalBytes:total,active:true)
              indexProgress=progress.progress;showLookupProgress(progress)
            }
          }
          if finished {break}
        }
        if automatic && finished && !properties {preparedAutomatically.insert(index)}
        if !Task.isCancelled {showToast(finished ? "Search index ready" : "Progress saved; continue in settings")}
      } catch {
        // Another job is already preparing this index: not an error, and no retry on every keystroke.
        if error.localizedDescription.contains("another process holds") {
          preparedAutomatically.insert(index)
          liveNote="\(scope.label) is being prepared in the background; other scopes stay searchable"
          showToast("Search index is being prepared in the background")
        } else if !Task.isCancelled {errorMessage=error.localizedDescription}
      }
      finishIndexing()
      if errorMessage == nil {onQueryChange(query,force:true)}
    }
  }

  func combineLookups() {
    guard !indexing else {return}
    indexing=true;errorMessage=nil;indexingStatus="Combining saved indexes · no folder scan…"
    enrichmentTask=Task {
      do {
        _ = try await runTool(["combine","--name","everything","--replace","--seconds","300","--json"])
        guard !Task.isCancelled else {indexing=false;return}
        await loadIndexes();scope=FEScope(rawValue:"everything")!
        showToast("Combined search ready")
      }catch{if !Task.isCancelled {errorMessage=error.localizedDescription}}
      indexing=false;indexingStatus="Building index…";if errorMessage == nil {onQueryChange(query,force:true)}
    }
  }

  private func fetchSearch(_ query: String, index: String, offset: Int = 0, limit: Int = 1000, generation: Int? = nil,interactive:Bool=false,preview:Bool=false) async throws -> SearchReply {
    #if FE_NATIVE_TESTS
    testLastLimit=limit
    if let testFetchPhase {return try await testFetchPhase(query,preview)}
    if let testFetchSearch {return try testFetchSearch()}
    #endif
    loadPins()
    let effectiveQuery=viewOptions.effectiveQuery(query,learning:display.habitRanking)
    ensureSearchService?()
    return try await Self.serviceReply(effectiveQuery,index:index,offset:offset,limit:limit,generation:generation,interactive:interactive,preview:preview)
  }

  private func startPreview(_ query:String,index:String,limit:Int,generation:Int) -> Task<SearchReply,Error>? {
    #if FE_NATIVE_TESTS
    guard testFetchPhase==nil,testFetchSearch==nil else {return nil}
    testLastLimit=limit
    #endif
    loadPins()
    let effective=viewOptions.effectiveQuery(query,learning:display.habitRanking)
    return Task.detached(priority:.userInitiated) {
      try await Self.serviceReply(effective,index:index,offset:0,limit:limit,generation:generation,interactive:true,preview:true)
    }
  }

  nonisolated private static func serviceReply(_ effectiveQuery:String,index:String,offset:Int,limit:Int,generation:Int?,interactive:Bool,preview:Bool) async throws -> SearchReply {
    let retryDeadline=Date().addingTimeInterval(10)
    var failure: Error = Self.serviceStarting
    for _ in 1...40 {
      try Task.checkCancellation()
      let started=Date()
      do {
        for _ in 0..<40 {
          if FileManager.default.fileExists(atPath: SearchSocket.path + ".json") {break}
          try Task.checkCancellation()
          try await Task.sleep(nanoseconds:10_000_000)
        }
        guard FileManager.default.fileExists(atPath: SearchSocket.path + ".json") else {throw Self.serviceStarting}
        return try await SearchSocket.search(effectiveQuery,index:index,offset:offset,limit:limit,generation:generation,interactive:interactive,preview:preview)
      } catch {
        // A restarted service refuses or drops its first connections while it boots;
        // only fast failures wait for it, a real slow answer is reported as it is.
        guard Date()<retryDeadline,!Task.isCancelled,Date().timeIntervalSince(started)<3,
              Self.transientFailure(error) else {throw error}
        failure=error
      }
      try await Task.sleep(nanoseconds:25_000_000)
    }
    throw failure
  }
  nonisolated static let serviceStarting=NSError(domain:"FindEverythingSocket",code:1,userInfo:[NSLocalizedDescriptionKey:"Search service is starting. Retry in a moment."])
  nonisolated private static let transientFailures=["Search service is starting. Retry in a moment.","Search service is unavailable","Search service timed out","Search service read failed"]
  nonisolated private static func transientFailure(_ error: Error) -> Bool {
    let ns=error as NSError
    return ns.domain=="FindEverythingSocket" && transientFailures.contains(ns.localizedDescription)
  }
  private func fetchForQuery(_ query:String,index:String,offset:Int,limit:Int,generation:Int,preview:Bool=false) async throws -> SearchReply {
    guard !Task.isCancelled,generation==searchGeneration else {throw CancellationError()}
    return try await fetchSearch(query,index:index,offset:offset,limit:limit,generation:generation,interactive:true,preview:preview)
  }

  private func startRange() -> Range<Int> {0..<min(resultCount,40)}
  private func pendingPages() -> [Int] {
    // Don't occupy the reader with five more pages while the user is still on row one.
    // Only approach the next boundary when it is within one screen of the viewport.
    guard !wantedResults.isEmpty,wantedResults.lowerBound<serverCount else {return []}
    let near=max(0,wantedResults.lowerBound-Self.firstScreen)..<min(serverCount,wantedResults.upperBound+Self.firstScreen)
    return VirtualResults<FEItem>.requests(visible:wantedResults,total:serverCount).filter {offset in
      !resultCache.contains(offset) && near.overlaps(offset..<(offset+VirtualResults<FEItem>.pageSize))
    }
  }

  func requestResults(_ visible: Range<Int>) {
    let range=max(0,visible.lowerBound-resultPrefix.count)..<max(0,visible.upperBound-resultPrefix.count)
    guard !range.isEmpty, serverCount > 0, displayedQuery==viewKey,!searching,!indexing,!resultIsProvisional,!usingPartialLookup,!usingEarlierLookup,lookupUnavailable==nil,!deferredSelectionRefresh else {return}
    wantedResults=range
    guard resultTask==nil,!refreshing,resultSnapshot != nil,!pendingPages().isEmpty else {return}
    let generation=searchGeneration,q=query,index=scope.rawValue,key=viewKey
    resultTask=Task {
      defer {if generation==searchGeneration {resultTask=nil}}
      do {
        try await Task.sleep(nanoseconds:60_000_000)
        var attempted=Set<Int>()
        while !Task.isCancelled,generation==searchGeneration,key==viewKey {
          guard !refreshing,let offset=pendingPages().first(where:{!attempted.contains($0)}) else {break}
          attempted.insert(offset)
          let reply=try await fetchSearch(q,index:index,offset:offset,limit:VirtualResults<FEItem>.pageSize,generation:generation)
          guard !Task.isCancelled,generation==searchGeneration,key==viewKey else {return}
          if !acceptResultPage(reply,offset:offset) {break}
        }
      }catch {
        if !Task.isCancelled,generation==searchGeneration {liveNote="Results unavailable: \(error.localizedDescription)"}
      }
    }
  }

  func cancelBackgroundPaging() {
    resultTask?.cancel()
    resultTask = nil
  }
  private func acceptResultPage(_ reply:SearchReply,offset:Int) -> Bool {
    guard let snapshot=resultSnapshot,let incoming=reply.snapshotId else {
      liveNote="Results cannot be paged until a stable snapshot is available";return false
    }
    let visible=Set([VirtualResults<FEItem>.offset(for:wantedResults.lowerBound),VirtualResults<FEItem>.offset(for:max(0,wantedResults.upperBound-1))])
    guard snapshot==incoming else {
      if selectedRows.count>1 {deferSelectionRefresh()}
      else if !wantedResults.isEmpty && visible.contains(offset) {onQueryChange(query,preserveSelection:true,force:true)}
      return false
    }
    let found=indexedItems(reply)
    resultCache.budget=resultBudget
    resultCache.insert(found,at:offset,cost:found.reduce(0){$0+$1.path.utf8.count*2+256},protecting:visible)
    guard resultCache.contains(offset) else {
      if visible.contains(offset) {liveNote="Visible result range exceeds RAM cache budget"}
      return false
    }
    if totalMatches != reply.coverage?.matched {totalMatches=reply.coverage?.matched}
    if offset < wantedResults.upperBound && offset+found.count > wantedResults.lowerBound {virtualRevision += 1}
    if selectedRows.count<=1,currentItem != nil {selectionDidChange?()}
    flushQuickAction()
    return !found.isEmpty
  }

  func jumpBoundary(last: Bool) {
    if last && resultIsProvisional {pendingEnd=true;focusResults();return}
    select(last ? resultCount-1 : 0,trigger:.keyboard)
  }

  func prepareContents(clear: Bool = false, ocr: Bool = false) {
    guard !indexing else { return }
    indexing = true; errorMessage = nil; indexProgress = nil
    indexingTarget = scope.label
    indexingStatus = clear ? "Clearing cached document text…" : "Indexing document contents · Stop keeps saved progress"
    let index = scope.rawValue
    enrichmentTask = Task {
      defer { finishIndexing() }
      do {
        var pending = 0
        for _ in 0..<(clear ? 1 : 10) {
          guard !Task.isCancelled else { return }
          let args = clear ? ["content", "clear", "--index", index, "--json"] : ContentPreparation.arguments(index: index, ocr: ocr)
          let out = try await runTool(args)
          guard !Task.isCancelled else { return }
          guard let reply = try JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any] else {
            throw NSError(domain: "fe", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid document-index response. Saved progress is preserved."])
          }
          pending = reply["pending"] as? Int ?? 0
          let indexed = reply["indexed"] as? Int ?? 0, skipped = reply["skipped"] as? Int ?? 0
          indexingStatus = "\(indexed) documents indexed · \(skipped) skipped · Stop keeps saved progress"
          if pending == 0 { break }
        }
        showToast(clear ? "Cached document text cleared; original files unchanged" : pending == 0 ? "Document index saved; check search coverage" : "Partial document index saved. Run again to continue.")
        onQueryChange(query, force: true)
      } catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
    }
  }

  func compactSavedIndex() {
    guard !indexing else { return }
    indexing = true; errorMessage = nil; indexProgress = nil
    let index = scope.rawValue; indexingTarget = scope.label
    indexingStatus = "Combining saved changes · Stop keeps progress"
    enrichmentTask = Task {
      defer { finishIndexing() }
      do {
        var pending = true
        for _ in 0..<10 {
          guard !Task.isCancelled else { return }
          let out = try await runTool(["compact", "--index", index, "--rows", "1000000", "--seconds", "30", "--json"])
          guard let reply = try JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String:Any] else {
            throw NSError(domain:"fe",code:1,userInfo:[NSLocalizedDescriptionKey:"Invalid compaction response; saved progress is preserved"])
          }
          pending = reply["resumable"] as? Bool ?? false
          indexingStatus = "\(reply["rows"] as? Int ?? 0) saved paths combined · journal gaps remain visible"
          if !pending { break }
        }
        showToast(pending ? "Saved progress retained; run again to continue" : "Saved changes combined; review remaining coverage warnings")
        onQueryChange(query, force: true)
      } catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
    }
  }

  func loadExclusions() {
    let index = scope.rawValue
    Task {
      guard let out = try? await runTool(["deindex", "list", "--index", index, "--json"]),
            let reply = try? JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any],
            let list = reply["exclusions"] as? [String] else { return }
      if scope.rawValue == index { excludedFolders = list }
    }
  }

  func selectScope(_ target: FEScope) {
    if target == .custom { indexFolder(); return }
    scope = target
    UserDefaults.standard.set(target.rawValue, forKey: "scope")
    onQueryChange(query, force: true)
  }

  func toggleQuickFilter(key: String, value: String) {
    let current = SearchQueryOptions.value(key, in: query)?.lowercased()
    let nextValue: String? = (current == value.lowercased()) ? nil : value
    query = SearchQueryOptions.setting(key, nextValue, in: query)
    onQueryChange(query, force: true);focusSearch()
  }

  func clearActiveFilters() {
    var updated = query
    for key in FilterAttribute.editable.map(\.key) {
      updated = SearchQueryOptions.setting(key, nil, in: updated)
    }
    query = updated
    onQueryChange(query, force: true)
  }

  func schedulePeriodicCatchUp() {
    periodicCatchUpTimer?.invalidate()
    periodicCatchUpTimer = nil
    let mins = display.autoCatchUpMinutes
    guard mins > 0 else { return }
    let interval = TimeInterval(mins * 60)
    periodicCatchUpTimer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
      Task { @MainActor [weak self] in
        guard let self, !self.indexing, !self.backgroundSyncing, !self.searching, !self.needsIndex else { return }
        self.smartCatchUp(for: self.scope, silent: true)
      }
    }
  }

  func smartCatchUp(for targetScope: FEScope? = nil, silent: Bool = false) {
    guard !indexing, !backgroundSyncing else { return }
    let target = targetScope ?? scope
    backgroundSyncing = true
    backgroundSyncNote = "Updating \(target.label)…"
    let index = target.rawValue
    let budgetSeconds = silent ? "25" : "45"
    let started = Date()
    backgroundSyncTask = Task {
      defer { backgroundSyncing = false; backgroundSyncNote = "" }
      do {
        let out = try await runTool(["catch-up", "auto", "--index", index, "--seconds", budgetSeconds, "--json"])
        guard let reply = try JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any] else {
          if !silent { errorMessage = "Invalid catch-up response" }
          return
        }
        let recorded = reply["recorded"] as? Int ?? 0
        let synced = reply["synced"] as? Bool ?? false
        let remaining = reply["remainingBehind"] as? Int ?? 0
        let unfinishedFolders = (reply["remainingRoots"] as? [String])?.count ?? 0
        let text = reply["contents"] as? [String: Any]
        let processed = text?["processed"] as? Int ?? 0
        let elapsedMs = (reply["elapsedMs"] as? Int).map { Double($0) / 1000.0 } ?? max(0.1, Date().timeIntervalSince(started))
        let secs = String(format: "%.1fs", elapsedMs)
        if recorded > 0 { await loadIndexes() }
        if target == scope && !indexing {
          if recorded > 0 || processed > 0 {
            onQueryChange(query, preserveSelection: true, force: true)
          } else if !silent && selectedRows.count <= 1 && SearchQueryOptions.value("sort", in: query) == "new" {
            onQueryChange(query, preserveSelection: true, force: true)
          }
        }
        if let failure = text?["error"] as? String {
          if !silent { errorMessage = "Document refresh failed: \(failure)" }
        } else if (text?["pending"] as? Int ?? 0) > 0 {
          if !silent { showToast("Document refresh incomplete (\(secs)). Run Update again to continue.") }
        } else if recorded > 0 {
          if !silent {
            if unfinishedFolders > 0 { showToast("Synced \(recorded) paths (\(secs)) · \(unfinishedFolders) folder\(unfinishedFolders == 1 ? "" : "s") continue next run") }
            else if synced { showToast("Synced \(recorded) paths in \(target.label) (\(secs))") }
            else { showToast("Recorded \(recorded) paths (\(remaining) pending sync · \(secs))") }
          }
        } else if processed > 0 && !(reply["remainingRoots"] as? [String] ?? []).isEmpty {
          if !silent { showToast("Documents checked (\(secs)) · Folder sync continues next run") }
        } else if processed > 0 {
          if !silent { showToast("Checked \(processed) documents in \(target.label) (\(secs))") }
        } else if !silent {
          showToast(unfinishedFolders > 0 ? "No changes yet (\(secs)) · \(unfinishedFolders) folder\(unfinishedFolders == 1 ? "" : "s") continue next run" : "\(target.label) up to date (\(secs))")
        }
      } catch {
        if !Task.isCancelled && !silent { errorMessage = error.localizedDescription }
      }
    }
  }

  func refreshScope(_ target: FEScope) {
    guard !indexing, !backgroundSyncing else { return }
    let isCustomFolder = !FEScope.allCases.contains(target) && target.rawValue != "everything"
    if isCustomFolder, let paths = scopeInfos[target.rawValue]?.paths.filter({ $0 != "/" && FileManager.default.fileExists(atPath: $0) }), !paths.isEmpty {
      indexing = true; errorMessage = nil; indexProgress = nil; indexingTarget = target.label
      indexingStatus = "Smart refreshing \(target.label)…"
      enrichmentTask = Task {
        var refresh = false
        defer {
          finishIndexing()
          if refresh && !Task.isCancelled && target == scope {
            onQueryChange(query, preserveSelection: true, force: true)
          }
        }
        do {
          let out = try await runTool(["extend"] + paths + ["--index", target.rawValue, "--json"])
          let reply = try? JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any]
          let added = reply?["added"] as? Int ?? 0
          let updated = reply?["updated"] as? Int ?? 0
          let removed = reply?["removed"] as? Int ?? 0
          await loadIndexes()
          refresh = true
          try Task.checkCancellation()
          let args = ["--index", target.rawValue, "--json"]
          let status = try await runTool(["content", "status"] + args)
          let cache = try JSONSerialization.jsonObject(with: Data(status.utf8)) as? [String: Any]
          var summary = "Refreshed \(target.label): +\(added) · \(updated) updated · \(removed) pruned"
          if cache?["exists"] as? Bool == true {
            try Task.checkCancellation()
            let out = try await runTool(["content", "refresh", "--max-files", "500", "--seconds", "20"] + args)
            let text = try JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any]
            if (text?["pending"] as? Int ?? 0) > 0 { summary += " · Document refresh incomplete. Refresh again to continue." }
          }
          if !Task.isCancelled { showToast(summary) }
        } catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
      }
      return
    }
    smartCatchUp(for: target)
  }

  func extendWithFolder() {
    guard !indexing else { return }
    let picker = NSOpenPanel()
    picker.title = "Extend or refresh folders in \(scope.label)"
    picker.message = "Scans only the selected folders and updates this index without rebuilding everything."
    picker.prompt = "Extend Index"
    picker.canChooseFiles = false; picker.canChooseDirectories = true
    picker.allowsMultipleSelection = true
    guard picker.runModal() == .OK, !picker.urls.isEmpty else { return }
    let folders = picker.urls.map(\.path)
    let index = scope.rawValue
    indexing = true; errorMessage = nil; indexProgress = nil; indexingTarget = scope.label
    indexingStatus = "Extending \(scope.label) with \(folders.count) folder\(folders.count == 1 ? "" : "s")…"
    enrichmentTask = Task {
      defer { finishIndexing() }
      do {
        let out = try await runTool(["extend"] + folders + ["--index", index, "--json"])
        let reply = try? JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any]
        let added = reply?["added"] as? Int ?? 0
        let updated = reply?["updated"] as? Int ?? 0
        let removed = reply?["removed"] as? Int ?? 0
        await loadIndexes()
        showToast("Extended \(index): +\(added) added · \(updated) updated · \(removed) pruned")
        refreshResults()
      } catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
    }
  }

  func deindexFolder(_ rawPath: String? = nil) {
    guard !indexing else { return }
    let targets: [String]
    if let p = rawPath, !p.isEmpty {
      let indexed = items.first(where: { $0.path == p })?.indexedDirectory
      var isDir: ObjCBool = false
      if indexed == nil { FileManager.default.fileExists(atPath: p, isDirectory: &isDir) }
      let folder = (indexed ?? isDir.boolValue) ? p : (p as NSString).deletingLastPathComponent
      guard folder != "/" && !folder.isEmpty else {
        showToast("Cannot de-index root /; use De-index Scope instead")
        return
      }
      targets = [folder]
    } else {
      let picker = NSOpenPanel()
      picker.title = "De-index folders from \(scope.label)"
      picker.message = "Removes these folders from Find Everything and excludes them from future scans. Your original files are never modified or deleted."
      picker.prompt = "De-index"
      picker.canChooseFiles = false; picker.canChooseDirectories = true
      picker.allowsMultipleSelection = true
      guard picker.runModal() == .OK, !picker.urls.isEmpty else { return }
      targets = picker.urls.map(\.path)
    }
    let index = scope.rawValue
    indexing = true; errorMessage = nil; indexProgress = nil; indexingTarget = scope.label
    indexingStatus = "De-indexing \(targets.count) folder\(targets.count == 1 ? "" : "s")…"
    enrichmentTask = Task {
      defer { finishIndexing() }
      do {
        let out = try await runTool(["deindex"] + targets + ["--index", index, "--json"])
        let reply = try? JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any]
        let removed = reply?["removedFiles"] as? Int ?? 0
        if let list = reply?["exclusions"] as? [String], scope.rawValue == index { excludedFolders = list }
        await loadIndexes()
        showToast("De-indexed \(removed) entries (files untouched)")
        refreshResults()
      } catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
    }
  }

  func restoreExcludedFolder(_ folder: String) {
    guard !indexing else { return }
    let index = scope.rawValue
    indexing = true; errorMessage = nil; indexProgress = nil; indexingTarget = scope.label
    indexingStatus = "Restoring \((folder as NSString).lastPathComponent)…"
    enrichmentTask = Task {
      defer { finishIndexing() }
      do {
        let out = try await runTool(["deindex", "restore", folder, "--index", index, "--json"])
        if let reply = try? JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any],
           let list = reply["exclusions"] as? [String], scope.rawValue == index {
          excludedFolders = list
        }
        var reindexed = 0
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: folder, isDirectory: &isDir), isDir.boolValue,
           let extOut = try? await runTool(["extend", folder, "--index", index, "--json"]),
           let extReply = try? JSONSerialization.jsonObject(with: Data(extOut.utf8)) as? [String: Any] {
          reindexed = (extReply["added"] as? Int ?? 0) + (extReply["updated"] as? Int ?? 0)
        }
        await loadIndexes()
        showToast(reindexed > 0 ? "Restored & indexed \(reindexed) paths" : "Removed exclusion for \((folder as NSString).lastPathComponent)")
        refreshResults()
      } catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
    }
  }

  func deindexScope(_ target: FEScope, confirm: Bool = false) {
    guard !indexing else { return }
    let index = target.rawValue
    let label = target.label
    if confirm {
      let alert = NSAlert()
      alert.alertStyle = .warning
      alert.messageText = "De-index “\(label)”?"
      alert.informativeText = "This deletes only Find Everything's index cache for “\(index)” to free disk space. Your original files on disk are never modified or deleted."
      alert.addButton(withTitle: "De-index Scope")
      alert.addButton(withTitle: "Cancel")
      guard alert.runModal() == .alertFirstButtonReturn else { return }
    }
    indexing = true; errorMessage = nil; indexProgress = nil; indexingTarget = label
    indexingStatus = "Removing index \(label)…"
    enrichmentTask = Task {
      defer { finishIndexing() }
      do {
        let out = try await runTool(["deindex", "scope", "--index", index, "--json"])
        let reply = try? JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any]
        let freed = reply?["freedBytes"] as? Int64 ?? 0
        if scope == target { excludedFolders = [] }
        await loadIndexes()
        let sizeText = ByteCountFormatter.string(fromByteCount: freed, countStyle: .file)
        showToast("Removed \(label) · freed \(sizeText) (files untouched)")
        refreshResults()
      } catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
    }
  }

  func deindexCurrentScope() {
    deindexScope(scope, confirm: true)
  }

  func enrich(repair: Bool = false) {
    guard !indexing else { return }
    indexing = true; errorMessage = nil; indexingStatus = "Reading media metadata…"
    let index = scope.rawValue
    enrichmentTask = Task {
      let deadline = Date().addingTimeInterval(300)
      var processed = 0
      do {
        for _ in 0..<10 {
          let remaining = Int(deadline.timeIntervalSinceNow)
          if Task.isCancelled || remaining < 1 { break }
          let out = try await runTool([repair ? "repair-media" : "enrich", "--json", "--index", index, "--kind", "media", "--max-files", "10000", "--seconds", String(min(30, remaining))])
          guard !Task.isCancelled else { break }
          let reply = try JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any]
          let probed = reply?[repair ? "inspected" : "probed"] as? Int ?? 0
          let pending = reply?["pending"] as? Int ?? 0
          processed += probed
          indexingStatus = "\(processed) checked · \(pending) pending"
          if pending == 0 || probed == 0 { break }
        }
      } catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
      indexing = false
      indexingStatus = "Building index…"
      if errorMessage == nil { onQueryChange(query,force:true) }
    }
  }

  func stopIndexing() {
    enrichmentTask?.cancel()
    if let running=indexProc {running.terminate();DispatchQueue.global().asyncAfter(deadline:.now()+2){if running.isRunning {kill(running.processIdentifier,SIGKILL)}}}
  }

  func analyzeSounds(setup: Bool = false) {
    guard !indexing else { return }
    indexing = true; errorMessage = nil
    indexingStatus = setup ? "Installing local sound model (163 MB)…" : "Analyzing sounds · 5 minutes maximum…"
    let index = scope.rawValue, intent = query
    enrichmentTask = Task {
      do {
        if setup { _ = try await runTool(["semantic", "setup"]) }
        else {
          let deadline = Date().addingTimeInterval(300)
          var processed = 0
          for _ in 0..<10 {
            let remaining = Int(deadline.timeIntervalSinceNow)
            if Task.isCancelled || remaining < 1 { break }
            let out = try await runTool(["semantic", "index", "--index", index, "--query", intent, "--max-files", "10000", "--seconds", String(min(30, remaining)), "--json"])
            guard !Task.isCancelled else { break }
            let reply = try JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any]
            let analyzed = reply?["analyzed"] as? Int ?? 0, pending = reply?["pending"] as? Int ?? 0
            processed += analyzed
            indexingStatus = "\(processed) sounds analyzed · \(pending) pending · Stop keeps saved progress"
            if pending == 0 || analyzed == 0 { break }
          }
        }
      } catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
      indexing = false
      if errorMessage == nil { onQueryChange(query,force:true) }
    }
  }

  func rebuild(exhaustive:Bool=false) {
    guard !indexing else { return }
    let target=scope.rawValue
    indexing=true;errorMessage=nil;indexingTarget=scope.label;indexProgress=IndexingProgress()
    enrichmentTask=Task {
      do {
        _ = try await runTool(["index","--index",target,"--progress-json"] + (exhaustive ? ["--exhaustive"] : []))
        if !Task.isCancelled {await loadIndexes()}
      } catch {if !Task.isCancelled {errorMessage=error.localizedDescription}}
      finishIndexing()
      if errorMessage == nil && !Task.isCancelled {showToast("Search index ready");onQueryChange(query,force:true)}
    }
  }

  /// Runs bounded index and configuration commands and returns stdout.
  private func runTool(_ args: [String]) async throws -> String {
    #if FE_NATIVE_TESTS
    if let testRunTool {return try await testRunTool(args)}
    #endif
    guard let fe = fePath else { throw NSError(domain: "fe", code: 1, userInfo: [NSLocalizedDescriptionKey: "fe is missing. Complete tool setup first."]) }
    return try await withCheckedThrowingContinuation { cont in
      DispatchQueue.global().async {
        let p = Process()
        let pipe = Pipe()
        let errors = Pipe()
        let errorLock = NSLock()
        var errorData = Data()
        p.executableURL = URL(fileURLWithPath: fe)
        let lifetime=Pipe()
        p.arguments = args.contains("--progress-json") ? args+["--parent-bound"] : args
        // EOF cancels even a paused job if this native app crashes. The writer remains
        // owned by the Process object in this app; no polling or private PID lookup.
        if args.contains("--progress-json") {p.standardInput=lifetime}
        p.standardOutput = pipe
        p.standardError = errors
        #if FE_NATIVE_TESTS
        if let environment=self.testProcessEnvironment {p.environment=environment}
        #endif
        errors.fileHandleForReading.readabilityHandler = { handle in
          let data = handle.availableData
          errorLock.lock(); errorData.append(data.prefix(max(0, 4096 - errorData.count))); errorLock.unlock()
        }
        do { try p.run() } catch { errors.fileHandleForReading.readabilityHandler = nil; cont.resume(throwing: error); return }
        if ["index","enrich","repair-media","semantic","prepare","properties","combine","content"].contains(args.first ?? "") {
          Task { @MainActor in
            self.indexProc = p
            if self.enrichmentTask?.isCancelled == true { p.terminate() }
          }
        }
        let limit = args.first == "learn" ? 4 : args.first == "combine" ? 320 : args.first == "semantic" && args.contains("setup") ? 190 : 130
        var timedOut = false
        let timeout = DispatchWorkItem {
          if p.isRunning {
            errorLock.lock(); timedOut = true; errorLock.unlock()
            p.terminate()
            DispatchQueue.global().asyncAfter(deadline: .now() + 2) {
              if p.isRunning { kill(p.processIdentifier, SIGKILL) }
            }
          }
        }
        let streaming=args.contains("--progress-json")
        // The supervisor owns active-time budgets; a pause must not hit this wall timer.
        if !streaming {DispatchQueue.global().asyncAfter(deadline: .now() + .seconds(limit), execute: timeout)}
        var protocolError: Error?
        let data: Data
        if streaming {
          var decoder=IndexingProgressDecoder()
          while true {
            let chunk=pipe.fileHandleForReading.availableData
            if chunk.isEmpty {break}
            do {
              for event in try decoder.append(chunk) {Task { @MainActor in self.acceptIndexProgress(event,from:p)}}
            } catch {protocolError=error;if p.isRunning {p.terminate()};break}
          }
          data=Data()
        } else {data=pipe.fileHandleForReading.readDataToEndOfFile()}
        p.waitUntilExit()
        timeout.cancel()
        Task { @MainActor in
          if self.indexProc === p { self.indexProc = nil }
        }
        errors.fileHandleForReading.readabilityHandler = nil
        if let protocolError {cont.resume(throwing:protocolError)}
        else if p.terminationStatus != 0 {
          errorLock.lock(); let message = String(data: errorData, encoding: .utf8) ?? ""; let stopped = timedOut; errorLock.unlock()
          let command = args.first ?? "fe"
          let text = stopped ? "\(command) took longer than \(limit) s and was stopped. Saved progress is kept; retry later."
            : !message.isEmpty ? message.trimmingCharacters(in: .whitespacesAndNewlines)
            : p.terminationReason == .uncaughtSignal ? "\(command) was stopped by macOS (signal \(p.terminationStatus)), for example under memory pressure. Saved progress is kept; retry."
            : "\(command) failed (exit \(p.terminationStatus)). Retry or check fe status."
          cont.resume(throwing: NSError(domain: "fe", code: Int(p.terminationStatus), userInfo: [NSLocalizedDescriptionKey: text]))
        } else { cont.resume(returning: String(data: data, encoding: .utf8) ?? "") }
      }
    }
  }

  // MARK: actions

  var currentItem: FEItem? {
    guard !selectionNeedsConfirmation,displayedQuery==viewKey else {return nil};return cachedResult(at:selected)
  }
  var canSearchWeb:Bool {
    !selectionNeedsConfirmation && !indexing && errorMessage == nil && inputHint == nil && displayedQuery==viewKey && !resultIsProvisional && !usingPartialLookup && !usingEarlierLookup && lookupUnavailable==nil && ResultNavigation.shouldSearchWeb(count:resultCount,searching:searching,query:query)
  }

  var visibleItems: [FEItem] {
    items
  }

  func setLearningEnabled(_ enabled:Bool) {
    Task {defer {onQueryChange(query,force:true)};do {_ = try await runTool(["learn",enabled ? "enable" : "disable"])} catch {errorMessage=error.localizedDescription}}
  }
  func resetSearchLearning() {
    Task {do {_ = try await runTool(["learn","reset"]);onQueryChange(query,force:true)} catch {errorMessage=error.localizedDescription}}
  }
  private func actionFailure(_ text:String) {actionError=text;showToast(text)}

  /// Resolve the entire selection against one generation and snapshot before acting.
  private func withSelectedItems(_ action:@escaping ([FEItem])->Void) {
    actionError=nil
    let chosen=selectedRows,generation=searchGeneration,snapshot=resultSnapshot
    guard let rows=ResultSelection.batchRows(chosen,limit:1000),!rows.isEmpty else {
      actionFailure("Select at most 1,000 files at a time");return
    }
    guard !selectionNeedsConfirmation,displayedQuery==viewKey,!searching else {
      actionFailure("Wait for the current search or select files again");return
    }
    if resultIsProvisional && rows.contains(where:{cachedResult(at:$0)==nil}) {
      actionFailure("Wait for the current search to finish");return
    }
    let prefix=resultPrefix,local=rows.filter{$0<prefix.count}.map{prefix[$0]},searchRows=rows.filter{$0>=prefix.count}.map{$0-prefix.count}
    let offsets=Set(searchRows.map{VirtualResults<FEItem>.offset(for:$0)})
    guard offsets.count<=100 else {actionFailure("Selection spans too many pages; narrow the selection");return}
    let currentQuery=query,index=scope.rawValue
    Task {
      do {
        let found=local+(searchRows.isEmpty ? [] : try await ResultSelection.resolve(searchRows,pageSize:VirtualResults<FEItem>.pageSize,
          cached:{self.resultCache.value(at:$0)},fetch:{offset in
            guard snapshot != nil else {throw NSError(domain:"FindEverything",code:1,userInfo:[NSLocalizedDescriptionKey:"Wait for the result snapshot"])}
            let reply=try await self.fetchSearch(currentQuery,index:index,offset:offset,limit:VirtualResults<FEItem>.pageSize,generation:generation)
            guard reply.snapshotId==snapshot else {throw CancellationError()}
            return self.indexedItems(reply)
          },isCurrent:{generation==self.searchGeneration && chosen==self.selectedRows && snapshot==self.resultSnapshot}))
        action(found)
      } catch is CancellationError {actionFailure("Results or selection changed; select files again")}
      catch {actionFailure("Could not load selection: \(error.localizedDescription)")}
    }
  }

  func open(_ p:String) {openItems([FEItem(path:p)])}
  func openSelection(with application:URL?=nil) {
    if application == nil && selectedRows.count<=1 {performSelected(.open);return}
    withSelectedItems {self.openItems($0,with:application)}
  }
  private func openItems(_ items:[FEItem],with explicit:URL?=nil) {
    actionError=nil
    guard !items.isEmpty else {return}
    let context=query,index=scope.rawValue
    // Preserve the system's normal behavior for individual files and apps.
    if items.count==1,explicit==nil,openingPreferences.application(forFileName:items[0].name)==nil {
      let path=items[0].path
      guard NSWorkspace.shared.open(items[0].url) else {actionFailure("The file could not be opened");return}
      recordQuery(context);recordOpen(path)
      if display.habitRanking && !context.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty {
        Task {do {_ = try await runTool(["learn","open",path,"--query",context,"--index",index])} catch {errorMessage=error.localizedDescription}}
      }
      hidePanel?();return
    }
    var groups:[URL:[FEItem]]=[:]
    for item in items {
      guard FileManager.default.fileExists(atPath:item.path) else {actionFailure("A selected file no longer exists: \(item.name)");return}
      let configured=openingPreferences.application(forFileName:item.name).map{URL(fileURLWithPath:$0)}
      guard let app=explicit ?? configured ?? NSWorkspace.shared.urlForApplication(toOpen:item.url),
        FileManager.default.fileExists(atPath:app.path) else {actionFailure("No available application for \(item.name); check Opening settings");return}
      groups[app,default:[]].append(item)
    }
    Task {
      var successes:[String]=[],failures:[String]=[]
      for (app,group) in groups {
        let error:Error? = await withCheckedContinuation {continuation in
          NSWorkspace.shared.open(group.map(\.url),withApplicationAt:app,configuration:NSWorkspace.OpenConfiguration()) {_,error in continuation.resume(returning:error)}
        }
        if let error {failures.append("\(app.lastPathComponent): \(error.localizedDescription)")}
        else {successes.append(contentsOf:group.map(\.path))}
      }
      if !successes.isEmpty {
        recordQuery(context);recordOpened(successes)
        // Keep single-file learning without starting hundreds of processes for a batch.
        if successes.count==1,display.habitRanking,!context.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty {
          let path=successes[0]
          Task {do {_ = try await runTool(["learn","open",path,"--query",context,"--index",index])} catch {errorMessage=error.localizedDescription}}
        }
      }
      if failures.isEmpty {hidePanel?()}
      else {actionFailure("Opened \(successes.count)/\(items.count). \(failures.joined(separator:"; "))")}
    }
  }
  func revealSelection() {
    if selectedRows.count<=1,let item=currentItem {reveal(item.path);return}
    withSelectedItems {NSWorkspace.shared.activateFileViewerSelecting($0.map(\.url))}
  }
  func openSelectionFolder() {
    if selectedRows.count<=1,let item=currentItem {openFolder(item.path);return}
    revealSelection()
  }
  func selectAllResults() {
    guard canInteractWithResults, resultCount > 0 else { return }
    let limit = min(resultCount, 1000)
    let start = windowStart == 0 ? 0 : windowStart + resultPrefix.count
    let end = min(resultCount, start + limit)
    let range = start..<end
    guard !range.isEmpty else { return }
    focusResults(); selectionNeedsConfirmation = false; selectionWasExplicit = true
    selectedRows = IndexSet(integersIn: range)
    selected = range.lowerBound
    selectionAnchor = range.lowerBound
    showToast("Selected \(selectedRows.count) file\(selectedRows.count == 1 ? "" : "s")")
  }
  func clearMultiSelection() {
    guard resultCount > 0 else { return }
    let row = max(0, min(selected, resultCount - 1))
    selectRows(IndexSet(integer: row), lead: row)
  }
  var selectedSummaryText: String {
    let count = selectedRows.count
    guard count > 1 else { return "" }
    var totalBytes: Int64 = 0, knownCount = 0
    for row in selectedRows.prefix(1000) {
      if let sz = cachedResult(at: row)?.indexedSize {
        totalBytes += Int64(sz); knownCount += 1
      }
    }
    if knownCount > 0 {
      let sizeStr = ByteCountFormatter.string(fromByteCount: totalBytes, countStyle: .file)
      return "\(count) selected · \(sizeStr)"
    }
    return "\(count) selected"
  }
  func copySelectionPaths() {
    if selectedRows.count<=1,let item=currentItem {copyPath(item.path);return}
    withSelectedItems {items in
      let pb = NSPasteboard.general; pb.clearContents()
      pb.setString(items.map(\.path).joined(separator:"\n"), forType:.string)
      self.showToast("Copied \(items.count) paths")
    }
  }
  func copySelectionNames() {
    if selectedRows.count<=1,let item=currentItem {copyName(item.path);return}
    withSelectedItems {items in
      let pb = NSPasteboard.general; pb.clearContents()
      pb.setString(items.map(\.name).joined(separator:"\n"), forType:.string)
      self.showToast("Copied \(items.count) names")
    }
  }
  func copySelectionDetails() {
    withSelectedItems {items in
      let df = DateFormatter(); df.dateFormat = "yyyy-MM-dd HH:mm"
      var lines = ["Name\tSize\tModified\tPath"]
      var totalBytes: Int64 = 0
      for it in items {
        let sizeStr: String
        if let sz = it.indexedSize {
          totalBytes += Int64(sz)
          sizeStr = ByteCountFormatter.string(fromByteCount: Int64(sz), countStyle: .file)
        } else { sizeStr = "-" }
        let modStr = it.indexedMtime.map { df.string(from: Date(timeIntervalSince1970: $0 / 1000)) } ?? "-"
        lines.append("\(it.name)\t\(sizeStr)\t\(modStr)\t\(it.path)")
      }
      if items.count > 1 && totalBytes > 0 {
        lines.append("Total (\(items.count) items)\t\(ByteCountFormatter.string(fromByteCount: totalBytes, countStyle: .file))\t\t")
      }
      let pb = NSPasteboard.general; pb.clearContents()
      pb.setString(lines.joined(separator: "\n"), forType: .string)
      self.showToast("Copied details for \(items.count) item\(items.count == 1 ? "" : "s")")
    }
  }
  func copySelectionShellPaths() {
    withSelectedItems {items in
      let quoted = items.map { "'" + $0.path.replacingOccurrences(of: "'", with: "'\\''") + "'" }.joined(separator: " ")
      let pb = NSPasteboard.general; pb.clearContents()
      pb.setString(quoted, forType: .string)
      self.showToast("Copied \(items.count) shell path\(items.count == 1 ? "" : "s")")
    }
  }
  func copySelectionMarkdownLinks() {
    withSelectedItems {items in
      let links = items.map { "[\($0.name)](\($0.url.absoluteString))" }.joined(separator: "\n")
      let pb = NSPasteboard.general; pb.clearContents()
      pb.setString(links, forType: .string)
      self.showToast("Copied \(items.count) Markdown link\(items.count == 1 ? "" : "s")")
    }
  }
  func copySelectionFiles() {
    if selectedRows.count<=1,let item=currentItem {copyFile(item.path);return}
    withSelectedItems {items in
      let urls = items.map { NSURL(fileURLWithPath: $0.path) }
      let pb = NSPasteboard.general; pb.clearContents()
      pb.writeObjects(urls)
      self.showToast("Copied \(items.count) files for Finder")
    }
  }
  func trashSelection() {
    if selectedRows.count<=1,let item=currentItem {trash(item.path);return}
    withSelectedItems {items in
      let alert = NSAlert()
      alert.alertStyle = .warning
      alert.messageText = "Move \(items.count) selected items to Trash?"
      alert.informativeText = "You can restore them from macOS Trash if needed."
      alert.addButton(withTitle: "Move to Trash")
      alert.addButton(withTitle: "Cancel")
      guard alert.runModal() == .alertFirstButtonReturn else { return }
      var d = self.opens
      var trashed = 0
      for it in items {
        d.removeValue(forKey: it.path)
        if (try? FileManager.default.trashItem(at: it.url, resultingItemURL: nil)) != nil { trashed += 1 }
      }
      self.saveOpens(d)
      self.onQueryChange(self.query, force: true)
      self.showToast("Moved \(trashed) item\(trashed == 1 ? "" : "s") to Trash")
    }
  }
  func filterSelectionTypes() {
    withSelectedItems {items in
      let extensions=Set(items.compactMap{OpeningPreferences.normalizedExtension($0.url.pathExtension)}).sorted()
      guard !extensions.isEmpty else {self.actionFailure("Selected items have no file extensions");return}
      guard let filter=SearchQueryOptions.extensionFilter(extensions.joined(separator:";")) else {self.actionFailure("Select fewer different file types");return}
      self.query=ResultColumn.type.clearing(in:self.query)
      self.columnFilter = .type
      self.setQueryOption("ext",filter)
    }
  }
  func chooseApplicationForSelection() {
    let picker=NSOpenPanel();picker.title="Open with";picker.prompt="Open"
    picker.canChooseFiles=true;picker.canChooseDirectories=false;picker.allowedContentTypes=[.applicationBundle]
    picker.directoryURL=URL(fileURLWithPath:"/Applications",isDirectory:true)
    if picker.runModal() == .OK,let application=picker.url {openSelection(with:application)}
  }
  func openFolder(_ p: String) {
    var isDir: ObjCBool = false
    FileManager.default.fileExists(atPath: p, isDirectory: &isDir)
    let dir = isDir.boolValue ? p : (p as NSString).deletingLastPathComponent
    NSWorkspace.shared.open(URL(fileURLWithPath: dir))
    hidePanel?()
  }
  func searchInFolder(_ p:String) {
    guard !p.isEmpty else {return}
    let indexed=items.first(where:{$0.path==p})?.indexedDirectory
    var isDirectory:ObjCBool=false
    if indexed == nil {FileManager.default.fileExists(atPath:p,isDirectory:&isDirectory)}
    let folder=(indexed ?? isDirectory.boolValue) ? p : (p as NSString).deletingLastPathComponent
    query=SearchQueryOptions.restricting(query,to:folder)
    columnFilter = .path;showActions=false
    onQueryChange(query);focusSearch()
  }
  func reveal(_ p: String) {
    recordOpen(p)
    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: p)])
    hidePanel?()
  }
  /// No-results fallback: ↵ with a dead query opens a web search instead
  /// of being a dead end (Raycast fallback-command pattern).
  func searchWeb(_ q: String) {
    #if FE_NATIVE_TESTS
    if let testWebAction {testWebAction(q);return}
    #endif
    let e = q.addingPercentEncoding(
      withAllowedCharacters: .urlQueryAllowed) ?? q
    if let u = URL(string: "https://duckduckgo.com/?q=\(e)") {
      NSWorkspace.shared.open(u)
    }
    hidePanel?()
  }
  func quickLook(_ p: String) {
    recordOpen(p)
    showQuickPreview?(p)
  }
  func trash(_ p: String) {
    #if FE_NATIVE_TESTS
    if let testTrashAction {testTrashAction(p);return}
    #endif
    var d = opens
    d.removeValue(forKey: p)
    saveOpens(d)
    try? FileManager.default.trashItem(
      at: URL(fileURLWithPath: p), resultingItemURL: nil)
    recents.removeAll { $0.path == p }
    onQueryChange(query,preserveSelection:true)
    showToast("Moved to Trash")
  }
  func duplicate(_ p: String) {
    let ns = p as NSString
    let dir = ns.deletingLastPathComponent
    let ext = ns.pathExtension
    let stem = (ns.lastPathComponent as NSString).deletingPathExtension
    var n = 1, dst = ""
    repeat {
      let suffix = n == 1 ? " copy" : " copy \(n)"
      dst = "\(dir)/\(stem)\(suffix)\(ext.isEmpty ? "" : ".\(ext)")"
      n += 1
    } while FileManager.default.fileExists(atPath: dst) && n < 100
    do {
      try FileManager.default.copyItem(atPath: p, toPath: dst)
      showToast("Duplicated")
    } catch { showToast("Duplicate failed") }
  }
  func compress(_ p: String) {
    let dst = p + ".zip"
    guard !FileManager.default.fileExists(atPath: dst)
    else { showToast("Archive exists already"); return }
    let pr = Process()
    pr.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
    pr.arguments = ["-c", "-k", "--sequesterRsrc", "--keepParent", p, dst]
    pr.terminationHandler = { [weak self] _ in
      Task { @MainActor in self?.showToast("Compressed") }
    }
    try? pr.run()
    showToast("Compressing…")
  }
  func copyContents(_ p: String) {
    let ext = (p as NSString).pathExtension.lowercased()
    guard DetailView.textExts.contains(ext),
          let s = try? String(contentsOfFile: p, encoding: .utf8)
    else { showToast("No text content"); return }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(s, forType: .string)
    showToast("Contents copied")
  }
  func getInfo(_ p: String) {
    let safe = p.replacingOccurrences(of: "\"", with: "\\\"")
    let pr = Process()
    pr.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
    pr.arguments = [
      "-e",
      "tell application \"Finder\" to open information window of (POSIX file \"\(safe)\" as alias)",
      "-e", "tell application \"Finder\" to activate",
    ]
    try? pr.run()
  }
  func share(_ p: String) {
    let picker = NSSharingServicePicker(items: [URL(fileURLWithPath: p)])
    if let v = AppDelegate.shared?.panel?.contentView {
      picker.show(
        relativeTo: NSRect(x: v.bounds.midX, y: 8, width: 1, height: 1),
        of: v, preferredEdge: .minY)
    }
  }
  func copyPath(_ p: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(p, forType: .string)
    recordOpen(p)
    showToast("Path copied")
  }
  func copyName(_ p: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(
      (p as NSString).lastPathComponent, forType: .string)
    showToast("Name copied")
  }
  func copyFile(_ p: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setData(
      nil, forType: .fileContents)
    NSPasteboard.general.writeObjects([NSURL(fileURLWithPath: p)])
    showToast("File copied")
  }
  func openTerminal(_ p: String) {
    var isDir: ObjCBool = false
    FileManager.default.fileExists(atPath: p, isDirectory: &isDir)
    let dir = isDir.boolValue ? p : (p as NSString).deletingLastPathComponent
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    proc.arguments = ["-a", "Terminal", dir]
    try? proc.run()
    hidePanel?()
  }

  // ⌘K action panel — the Raycast habit. Typing filters, →/↵ enters
  // submenus (Open With, Switch Scope), ←/Esc steps back one level.
  enum ActMenu { case root, openWith, scopes }
  struct ActItem {
    let title: String; let hint: String
    let run: (Model, String) -> Void
  }

  func showActionsPanel() {
    actMenu = .root; actSel = 0; actFilter = ""
    showActions = true; showHelp = false
  }
  func showHelpPanel() { showHelp = true; showActions = false }

  var actItems: [ActItem] {
    switch actMenu {
    case .openWith:
      return openWithApps.map { app in
        ActItem(title: app.deletingPathExtension().lastPathComponent,
                hint: "↵") { m, _ in
          m.actMenu = .root;m.openSelection(with:app)
        }
      }.filtered(actFilter)
    case .scopes:
      return availableScopes.map { s in
        ActItem(
          title: s.label,
          hint: FEScope.allCases.firstIndex(of: s).map { "⌘\($0 + 1)" } ?? ""
        ) { m, _ in m.scope = s }
      }.filtered(actFilter)
    case .root: break
    }
    let curPath = currentItem?.path ?? ""
    let isPinned = pinnedSet.contains(curPath)
    let list: [ActItem] = [
      ActItem(title: "Open", hint: "↵") { m, _ in m.openSelection() },
      ActItem(title: "Open Containing Folder", hint: "⌘↵") { m, _ in m.openSelectionFolder() },
      ActItem(title: "Search in This Folder", hint: "⌘⌥F") {m,_ in m.performSelected(.folder)},
      ActItem(title: "Reveal in Finder", hint: "⌘O") { m, _ in m.revealSelection() },
      ActItem(title: "Open With…", hint: "→") { m, _ in m.pushOpenWith() },
      ActItem(title: "Open in Terminal", hint: "⌘⌥T") { m, p in m.openTerminal(p) },
      ActItem(title: "Quick Look Preview", hint: "Space / ⌘Y") { m, _ in m.performSelected(.preview) },
      ActItem(title: "Focus Search", hint: "⌘F") {m,_ in m.focusSearch(selectAll:true)},
      ActItem(title:isPinned ? "Remove from favorites" : "Add to favorites",hint:"⌘P") {m,p in m.togglePin(p)},
      ActItem(title: "Copy Path(s)", hint: "⌘C") { m, _ in m.copySelectionPaths() },
      ActItem(title: "Copy Name(s)", hint: "⌘⇧C") { m, _ in m.copySelectionNames() },
      ActItem(title: "Copy Details (Name · Size · Date · Path)", hint: "⌘⌥⇧C") { m, _ in m.copySelectionDetails() },
      ActItem(title: "Copy Quoted Shell Paths", hint: "") { m, _ in m.copySelectionShellPaths() },
      ActItem(title: "Copy as Markdown Links", hint: "") { m, _ in m.copySelectionMarkdownLinks() },
      ActItem(title: "Copy File(s) for Finder", hint: "⌘⌥C") { m, _ in m.copySelectionFiles() },
      ActItem(title: "Copy Contents", hint: "") { m, p in m.copyContents(p) },
      ActItem(title: "Select All Results", hint: "⌘⌥A") { m, _ in m.selectAllResults() },
      ActItem(title: "Duplicate", hint: "") { m, p in m.duplicate(p) },
      ActItem(title: "Compress", hint: "") { m, p in m.compress(p) },
      ActItem(title: "Share…", hint: "") { m, p in m.share(p) },
      ActItem(title: "Get Info", hint: "⌘I") { m, p in m.getInfo(p) },
      ActItem(title: "Switch Scope", hint: "→") { m, _ in
        m.actMenu = .scopes; m.actSel = 0; m.actFilter = ""
      },
      ActItem(title: "Toggle Details", hint: "⌘D") { m, _ in m.showDetail.toggle() },
      ActItem(title: "Switch Window / Popup", hint: "⌘⇧W") { m, _ in m.toggleWindowMode?() },
      ActItem(title: "Storage Inspector…", hint: "⌥⌘S") {m,_ in m.showStorageInspector=true},
      ActItem(title: "Index Media Properties", hint: "") { m, _ in m.enrich() },
      ActItem(title: "Copy Performance Diagnostics", hint: "") { m, _ in
        let payload: [String: Any] = ["events": m.interactionEvents, "lastSearchMs": m.lastMs,
          "mode": m.windowMode ? "window" : "popup", "resultCount": m.items.count]
        if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
           let text = String(data: data, encoding: .utf8) {
          NSPasteboard.general.clearContents(); NSPasteboard.general.setString(text, forType: .string)
          m.showToast("Diagnostics copied")
        }
      },
      ActItem(title: "Refresh Results", hint: "⌘R") { m, _ in m.refreshResults() },
      ActItem(title: "Smart Catch-Up Index", hint: "") { m, _ in m.smartCatchUp() },
      ActItem(title: "Extend Index with Folder…", hint: "") { m, _ in m.extendWithFolder() },
      ActItem(title: "De-index This Folder", hint: "") { m, p in m.deindexFolder(p) },
      ActItem(title: "Rebuild Index", hint: "⌘⇧R") { m, _ in m.rebuild() },
      ActItem(title: "Index Folder or Project…", hint: "") { m, _ in m.indexFolder() },
      ActItem(title: "Reload Saved Indexes", hint: "") { m, _ in Task { await m.loadIndexes() } },
      ActItem(title: "Keyboard Shortcuts", hint: "⌘/") { m, _ in m.showHelp = true },
      ActItem(title: "Move to Trash", hint: "⌘⌫") { m, p in m.trash(p) },
      ActItem(title: "Quit Find Everything", hint: "⌘Q") { _, _ in NSApp.terminate(nil) },
    ]
    let uninstall=selectedRows.count==1 && UninstallStore.eligible(curPath)
      ? [ActItem(title:"Uninstall…",hint:"") {m,p in m.reviewUninstall(p)}] : []
    return (uninstall+list).filtered(actFilter)
  }

  func pushOpenWith() {
    guard let p = currentItem?.path else { return }
    openWithApps = NSWorkspace.shared
      .urlsForApplications(toOpen: URL(fileURLWithPath: p))
    actMenu = .openWith; actSel = 0; actFilter = ""
  }

  func runAction(_ i: Int) {
    guard let a = actItems[safe: i] else { return }
    let global = ["Focus Search", "Switch Scope", "Toggle Details", "Switch Window / Popup", "Index Media Properties", "Copy Performance Diagnostics", "Smart Catch-Up Index", "Extend Index with Folder…", "Rebuild Index", "Index Folder or Project…", "Reload Saved Indexes", "Keyboard Shortcuts", "Quit Find Everything"]
    guard currentItem != nil || actMenu == .scopes || global.contains(a.title) else { return }
    a.run(self, currentItem?.path ?? "")
    // A submenu push keeps the panel open; everything else closes it.
    if actMenu != .root { actSel = 0; actFilter = "" }
    else { showActions = false; actFilter = "" }
  }

  func cycleScope(_ direction: Int) {
    let all = availableScopes
    let current = all.firstIndex(of: scope) ?? 0
    scope = all[(current + direction + all.count) % all.count]
  }
}

#if FE_NATIVE_TESTS
extension Model {
  func testSeed(paths:[String],query:String,snapshot:String?,selection:IndexSet,lead:Int,total:Int,provisional:Bool=false) {
    searchTask?.cancel();resultTask?.cancel()
    self.query=query;lastInput=query;displayedQuery=viewKey;searching=false;indexing=false;inputHint=nil
    items=paths.map{FEItem(path:$0)};resultCache.removeAll()
    resultCache.insert(items,at:0,cost:items.reduce(0){$0+$1.path.utf8.count*2+256})
    totalMatches=total;resultSnapshot=snapshot;resultIsProvisional=provisional
    selectionNeedsConfirmation=false;deferredSelectionRefresh=false;selectionWasExplicit=true
    selectedRows=selection;selected=lead;selectionAnchor=lead;wantedResults=0..<min(total,items.count)
    searchGeneration=1;actionError=nil
  }
  var testRefreshDeferred:Bool {deferredSelectionRefresh}
  var testSnapshot:String? {resultSnapshot}
  func testAcceptPage(_ reply:SearchReply,offset:Int) -> Bool {acceptResultPage(reply,offset:offset)}
  func testPublishExactPreview(_ reply:SearchReply) -> Bool {publishExactPreservingSelection(reply,query:query,start:0)}
  func testPublishRefresh(_ reply:SearchReply,initialSelection:IndexSet,initialLead:Int) -> Bool {
    publishFinalReply(reply,query:query,start:0,publishedPreview:false,preserveSelection:true,initialSelection:initialSelection,initialLead:initialLead).published
  }
  var testPendingQuickAction:Bool {pendingQuickAction != nil}
  var testPaging:Bool {resultTask != nil}
  func testWaitForPage() async {await resultTask?.value}
  func testWaitForSearch() async {await searchTask?.value}
  func testCancelSearch() {searchGeneration += 1;searchTask?.cancel();searchTask=nil;foregroundFetch?.cancel();foregroundFetch=nil}
}
#endif

extension Array where Element == Model.ActItem {
  func filtered(_ f: String) -> [Model.ActItem] {
    f.isEmpty ? self
      : filter { $0.title.localizedCaseInsensitiveContains(f) }
  }
}

// MARK: - Views

func relTime(_ d:Date?,now:Date=Date()) -> String {
  guard let d else {return ""}
  let s=now.timeIntervalSince(d)
  if s < -60 {return "future"}
  if s < 60 {return "now"}
  if s < 3600 {return "\(Int(s / 60))m"}
  if s < 86400 {return "\(Int(s / 3600))h \(Int(s / 60) % 60)m"}
  if s < 86400 * 7 { return "\(Int(s / 86400))d" }
  if s < 86400 * 30 { return "\(Int(s / 604800))w" }
  if s < 86400 * 365 { return "\(Int(s / 2592000))mo" }
  return "\(Int(s / 31536000))y"
}

enum ResultSection: Hashable {
  case group(id: String, title: String, icon: String, count: Int, collapsed: Bool)
  case all
}

/// A small label with a hairline that separates the foldable blocks from the full list.
/// The result table handles clicks on it (cells do not receive mouse events).
struct ResultSectionMarker: View {
  static let height: CGFloat = 22
  let section: ResultSection
  var body: some View {
    switch section {
    case .group(_, let title, _, let count, let collapsed):
      line(icon: collapsed ? "chevron.right" : "chevron.down", title: title, count: count)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(title), \(count) items, \(collapsed ? "collapsed" : "expanded")")
        .accessibilityAddTraits(.isHeader)
    case .all:
      line(icon: "list.bullet", title: "All files", count: nil)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
  }
  private func line(icon: String, title: String, count: Int?) -> some View {
    HStack(spacing: 6) {
      Image(systemName: icon).font(.system(size: 9, weight: .semibold)).frame(width: 10)
      Text(title.uppercased()).font(.system(size: 9, weight: .semibold)).tracking(0.6)
      if let count { Text("\(count)").font(.system(size: 9)).foregroundStyle(.tertiary) }
      Rectangle().fill(Color.secondary.opacity(0.25)).frame(height: 1)
    }
    .foregroundStyle(.secondary)
    .padding(.horizontal, 14)
    .frame(height: Self.height)
    .contentShape(Rectangle())
  }
}

struct RowView: View {
  var narrow = false
  // The virtual table already refreshes visible cells on selection, metadata or display changes.
  let display:DisplayPreferences
  let sort:String?
  @Environment(\.colorScheme) var scheme
  let item: FEItem
  let selected: Bool
  let meta: [FileAttributeKey: Any]?
  var pinned = false
  var stripe = false
  var directory: Bool { item.indexedDirectory ?? ((meta?[.type] as? FileAttributeType) == .typeDirectory) }
  var fullDirectory: String { (item.path as NSString).deletingLastPathComponent.replacingOccurrences(of:Model.homeDirectory,with:"~") }
  var sizeValue: Double? {
    if sort == "big" || sort == "small" { return item.indexedSize }
    return item.indexedSize ?? (meta?[.size] as? NSNumber)?.doubleValue
  }
  var modifiedValue: Date? {
    let cached = item.indexedMtime.map { Date(timeIntervalSince1970:$0/1000) }
    if sort == "new" || sort == "old" { return cached }
    return cached ?? meta?[.modificationDate] as? Date
  }
  var body: some View {
    let palette=SearchPalette.forScheme(scheme)
    let label:Color=selected && palette.theme.gradient ? .white : palette.text
    let secondary=selected ? label : palette.muted
    HStack(spacing: 10) {
      // Keep the header's filter-button gutter even when file icons are hidden.
      Group {
        if display.showIcons { Image(nsImage:ResultIcons.icon(for:item.path,directory:directory)).resizable() }
        else { Color.clear }
      }.frame(width:display.compact ? 16 : 24,height:display.compact ? 16 : 24)
      if display.compact && display.showPath && !narrow {
        HStack(spacing:4) {
          if pinned {Image(systemName:"star.fill").font(.system(size:10)).foregroundStyle(secondary).accessibilityLabel("Favorite")}
          Text(item.name).font(.system(size:display.fontSize,weight:selected ? .semibold : .regular)).lineLimit(1).truncationMode(.middle)
        }.foregroundStyle(label).frame(minWidth:96,maxWidth:display.nameColumnWidth,alignment:.leading).layoutPriority(1)
        Text(fullDirectory).font(.system(size:display.fontSize-1)).foregroundStyle(secondary).lineLimit(1).truncationMode(.middle).frame(minWidth:120,maxWidth:.infinity,alignment:.leading)
      } else {
        VStack(alignment:.leading,spacing:3) {
          HStack(spacing:4) {
            if pinned {Image(systemName:"star.fill").font(.system(size:10)).foregroundStyle(secondary).accessibilityLabel("Favorite")}
            Text(item.name).font(.system(size:display.fontSize,weight:selected ? .semibold : .regular)).lineLimit(1).truncationMode(.middle)
          }.foregroundStyle(label)
          if !display.compact && display.showPath { Text(fullDirectory).font(.system(size:display.fontSize-1)).foregroundStyle(secondary).lineLimit(1).truncationMode(.middle) }
        }.frame(minWidth:96,maxWidth:.infinity,alignment:.leading)
      }
      if display.showType && !narrow { Text(ResultFileType.label(for:item.path,directory:directory)).lineLimit(1).frame(width:48,alignment:.leading) }
      if display.showSize { Text(directory ? "—" : sizeValue.map(humanSize) ?? "—").monospacedDigit().frame(width:68,alignment:.trailing) }
      if display.showModified {
        Text(modifiedValue.map {relTime($0)} ?? "—")
          .monospacedDigit().frame(width:72,alignment:.trailing)
          .help(modifiedValue.map{DateFormatter.localizedString(from:$0,dateStyle:.medium,timeStyle:.medium)} ?? "Modification date is not indexed")
      }
    }
    .font(.system(size:display.fontSize-1)).foregroundStyle(secondary)
    .padding(.horizontal,14).padding(.vertical,display.compact ? 5 : 8)
    .frame(minHeight:display.compact ? 28 : 44)
    .background {
      if selected && palette.theme.gradient { palette.fill }
      else if selected { palette.highlight }
      else { stripe && display.stripedRows ? palette.stripe : palette.paper }
    }
    .overlay(alignment:.leading) {
      if selected && !palette.theme.gradient { Rectangle().fill(palette.accentText).frame(width:3) }
    }
    .accessibilityAddTraits(selected ? .isSelected : [])
    .contentShape(Rectangle())
  }
}

struct ResultColumnsView: View {
  var narrow = false
  @EnvironmentObject var m: Model
  @Environment(\.colorScheme) var scheme
  private var palette:SearchPalette {.forScheme(scheme)}
  private func heading(_ column:ResultColumn) -> some View {
    let filtered = !column.filters(in:m.query).isEmpty
    let direction=column.direction(in:m.query)
    return HStack(spacing:4) {
      Button {
        if let sort=column.nextSort(in:m.query) {m.setQueryOption("sort",sort)}
      } label: {
      HStack(spacing:3) {
        Text(column.title).lineLimit(1)
        if let direction { Image(systemName:direction).font(.system(size:9,weight:.bold)).foregroundStyle(palette.accentText) }
        if filtered { Circle().fill(palette.accentText).frame(width:4,height:4) }
      }.foregroundStyle(filtered || direction != nil ? palette.text : palette.muted).contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityLabel("Sort by \(column.title)")
        .help("Sort by \(column.title) · click again to reverse · right-click to filter")
        .contextMenu {Button("Filter \(column.title)…") {m.columnFilter=column}}
    }
  }
  var body: some View {
    VStack(spacing:0) {
      HStack(spacing:10) {
        Button {m.columnFilter=m.columnFilter == nil ? .name : nil} label:{Image(systemName:"line.3.horizontal.decrease.circle")}
          .buttonStyle(.plain).frame(width:m.display.compact ? 16 : 24).accessibilityLabel(m.columnFilter == nil ? "Expand filter bar" : "Collapse filter bar")
          .help("Filters · ⌘⇧3")
          // The filters live in their own popover so opening them never pushes the results down.
          .popover(isPresented:Binding(get:{m.columnFilter != nil},set:{if !$0 {m.columnFilter=nil}}),arrowEdge:.bottom) {ResultFiltersView().environmentObject(m)}
        if m.display.compact && m.display.showPath && !narrow {
          heading(.name)
            .frame(minWidth:96,maxWidth:m.display.nameColumnWidth,alignment:.leading).layoutPriority(1)
            .overlay(alignment:.trailing) {
              ColumnResizeDivider(width:$m.display.nameColumnWidth,palette:palette)
            }
          heading(.path).frame(minWidth:120,maxWidth:.infinity,alignment:.leading)
        } else {
          heading(.name).frame(minWidth:96,maxWidth:.infinity,alignment:.leading)
        }
        if m.display.showType && !narrow {heading(.type).frame(width:48,alignment:.leading)}
        if m.display.showSize {heading(.size).frame(width:68,alignment:.trailing)}
        if m.display.showModified {heading(.modified).frame(width:72,alignment:.trailing)}
      }.font(.system(size:11,weight:.semibold)).padding(.leading,14)
        .padding(.trailing,14 + VirtualResultTable.scrollerWidth).padding(.vertical,8)
      let active=ResultColumn.allCases.filter{!$0.filters(in:m.query).isEmpty}
      let activeFolder=SearchQueryOptions.unquoted(SearchQueryOptions.value("in",in:m.query)).trimmingCharacters(in:.whitespacesAndNewlines)
      if activeFolder.hasPrefix("/") || activeFolder.hasPrefix("~") {
        let normalized=(activeFolder as NSString).expandingTildeInPath.trimmingCharacters(in:CharacterSet(charactersIn:"/"))
        let parts=normalized.isEmpty ? [] : normalized.split(separator:"/").map(String.init)
        HStack(spacing:6) {
          Image(systemName:"folder.fill").font(.system(size:11)).foregroundStyle(palette.accentText)
          ScrollView(.horizontal,showsIndicators:false) {
            HStack(spacing:4) {
              Button("/") {m.query=SearchQueryOptions.restricting(m.query,to:"/");m.onQueryChange(m.query)}
                .buttonStyle(.plain).font(.system(size:11,weight:.semibold))
              ForEach(Array(parts.enumerated()),id:\.offset) {idx,part in
                Image(systemName:"chevron.right").font(.system(size:8,weight:.bold)).foregroundStyle(palette.muted)
                let target="/"+parts.prefix(idx+1).joined(separator:"/")
                Button(part) {m.query=SearchQueryOptions.restricting(m.query,to:target);m.onQueryChange(m.query)}
                  .buttonStyle(.plain)
                  .font(.system(size:11,weight:idx==parts.count-1 ? .semibold : .regular))
              }
            }
          }
          if parts.count > 1 {
            let parent="/"+parts.dropLast().joined(separator:"/")
            Button {m.query=SearchQueryOptions.restricting(m.query,to:parent);m.onQueryChange(m.query)} label:{Image(systemName:"arrow.up.left").font(.system(size:10,weight:.semibold))}
              .buttonStyle(.plain).help("Step up to parent folder").accessibilityLabel("Parent folder")
          }
          Button {m.query=ResultColumn.path.clearing(in:m.query);m.onQueryChange(m.query)} label:{Image(systemName:"xmark.circle.fill").font(.system(size:11))}
            .buttonStyle(.plain).help("Exit folder filter").accessibilityLabel("Exit folder filter")
        }.padding(.horizontal,14).padding(.bottom,6)
      }
      if !active.isEmpty || SearchQueryOptions.value("favorites",in:m.query)=="true" {
        HStack(spacing:8) {
          ScrollView(.horizontal,showsIndicators:false) {
            HStack(spacing:6) {
              if SearchQueryOptions.value("favorites",in:m.query)=="true" {
                Button {m.setQueryOption("favorites",nil)} label:{Label("Favorites ×",systemImage:"star.fill").padding(.horizontal,7).padding(.vertical,4).background(palette.paper).cornerRadius(4)}.buttonStyle(.plain).accessibilityLabel("Clear favorites filter")
              }
              ForEach(active) {column in
                Button {m.query=column.clearing(in:m.query);m.onQueryChange(m.query)} label: {
                  HStack(spacing:4) {Text(column.title+": "+column.summary(in:m.query)).lineLimit(1);Image(systemName:"xmark").font(.system(size:8,weight:.bold))}
                    .padding(.horizontal,7).padding(.vertical,4).background(palette.paper).cornerRadius(4)
                }.buttonStyle(.plain).accessibilityLabel("Clear \(column.title) filter")
              }
            }
          }
          Button("Clear filters") {m.query=SearchQueryOptions.setting("favorites",nil,in:ResultColumn.allCases.reduce(m.query){$1.clearing(in:$0)});m.onQueryChange(m.query)}.buttonStyle(.borderless)
        }.font(.system(size:11)).padding(.horizontal,14).padding(.bottom,6)
      }
    }.foregroundStyle(palette.text).background(palette.surface)
  }
}

private struct ColumnResizeDivider: View {
  @Binding var width: Double
  let palette: SearchPalette
  @State private var dragStart: Double?
  @State private var hovering = false
  var body: some View {
    Rectangle()
      .fill(hovering || dragStart != nil ? palette.selection : palette.border.opacity(0.4))
      .frame(width: hovering || dragStart != nil ? 2 : 1, height: 14)
      .frame(width: 10, height: 18)
      .contentShape(Rectangle())
      .onHover { inside in
        hovering = inside
        if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
      }
      .gesture(
        DragGesture(minimumDistance: 1, coordinateSpace: .global)
          .onChanged { value in
            let start = dragStart ?? width
            if dragStart == nil { dragStart = start }
            width = min(560, max(120, (start + value.translation.width).rounded()))
          }
          .onEnded { _ in dragStart = nil }
      )
      .onTapGesture(count: 2) { width = 240 }
      .help("Drag to resize Name column · double-click to reset")
  }
}

func humanSize(_ v: Double) -> String {
  let u = ["B", "KB", "MB", "GB"]; var x = v, i = 0
  while x >= 1024 && i < u.count - 1 { x /= 1024; i += 1 }
  return i == 0 ? "\(Int(x)) \(u[i])" : String(format: "%.1f %@", x, u[i])
}

struct DetailView: View {
  let item: FEItem
  @State private var attrs: [FileAttributeKey: Any] = [:]
  @State private var preview: String? = nil
  static let textExts: Set<String> = [
    "md","txt","swift","ts","tsx","js","jsx","json","py","sh","zsh","bash",
    "yml","yaml","xml","csv","log","conf","cfg","ini","toml","html","css",
    "rb","go","rs","c","h","cpp","java","sql","env","plist","gitignore",
    "editorconfig","lock","diff","patch","tex","rtf",
  ]
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let img = NSImage(contentsOfFile: item.path),
         ["png","jpg","jpeg","gif","webp","heic","tiff","bmp","svg","ico"]
           .contains((item.path as NSString).pathExtension.lowercased()) {
        Image(nsImage: img).resizable().scaledToFit()
          .frame(maxHeight: 160).cornerRadius(6)
      } else {
        Image(nsImage: NSWorkspace.shared.icon(forFile: item.path))
          .resizable().frame(width: 48, height: 48)
      }
      Text(item.name).font(.headline).lineLimit(2)
      Group {
        Labeled("Path", value: item.path)
        Labeled("Size", value: sizeText)
        Labeled("Modified", value: mtimeText)
      }
      .font(.system(size: 11))
      if let preview {
        ScrollView {
          Text(preview)
            .font(.system(size: 9, design: .monospaced))
            .foregroundStyle(.secondary)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(6).background(.quaternary.opacity(0.5)).cornerRadius(6)
      }
      Spacer()
    }
    .padding(14).frame(maxWidth: .infinity, alignment: .leading)
    .onAppear { stat() }
    .onChange(of: item) { _ in stat() }
  }
  func stat() {
    attrs = (try? FileManager.default
      .attributesOfItem(atPath: item.path)) ?? [:]
    preview = loadPreview()
  }
  func loadPreview() -> String? {
    let ext = (item.path as NSString).pathExtension.lowercased()
    guard DetailView.textExts.contains(ext),
          let data = try? Data(contentsOf: URL(fileURLWithPath: item.path),
                               options: .mappedIfSafe),
          data.count < 4_000_000,
          let s = String(data: data.prefix(100_000), encoding: .utf8)
    else { return nil }
    return String(s.prefix(6_000))
  }
  var sizeText: String {
    if let n = attrs[.size] as? NSNumber {
      let u = ["B","KB","MB","GB"]; var v = n.doubleValue; var i = 0
      while v >= 1024 && i < u.count-1 { v /= 1024; i += 1 }
      return String(format: i == 0 ? "%.0f %@" : "%.1f %@", v, u[i])
    }
    return "—"
  }
  var mtimeText: String {
    (attrs[.modificationDate] as? Date)?.description ?? "—"
  }
}

struct Labeled: View {
  @Environment(\.colorScheme) var scheme
  let title: String; let value: String
  init(_ t: String, value: String) { title = t; self.value = value }
  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      let palette = SearchPalette.forScheme(scheme)
      Text(title.uppercased()).font(.system(size: 10, weight: .semibold))
        .foregroundStyle(palette.muted)
      Text(value).textSelection(.enabled).lineLimit(3)
        .foregroundStyle(palette.text)
    }
  }
}

struct SetupView: View {
  @EnvironmentObject var m: Model
  var body: some View {
    VStack(spacing: 16) {
      Image(nsImage: NSApp.applicationIconImage).frame(width: 48, height: 48)
      Text("Find Everything").font(.title2.weight(.semibold))
      Text("Install fd, ripgrep and fzf with a package manager you trust.\nThis preview does not download or run missing tools for you.")
        .multilineTextAlignment(.center).foregroundStyle(.secondary)
        .font(.system(size: 12))
      Text(m.setupLog).font(.system(size: 11, design: .monospaced))
        .foregroundStyle(.secondary).lineLimit(3)
      Text("brew install fd ripgrep fzf").font(.system(size: 12, design: .monospaced)).textSelection(.enabled)
      Link("Read setup instructions", destination: URL(string: "https://github.com/Supersynergy/find-everything#build-from-source")!)
      Button("Check tools again") { m.bootstrap() }
        .keyboardShortcut(.defaultAction)
    }
    .padding(28).frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

struct SearchView: View {
  @State private var narrow = false
  @EnvironmentObject var m: Model
  @Environment(\.colorScheme) var scheme
  var palette: SearchPalette { .forScheme(scheme) }

  var body: some View {
    VStack(spacing: 0) {
      SearchTabBar(palette:palette)
      HStack(spacing: 8) {
        HStack(spacing: 9) {
          Image(systemName: "magnifyingglass").font(.system(size:16,weight:.medium)).foregroundStyle(palette.accentText)
          SearchInput(color:palette.text).frame(maxWidth:.infinity).frame(height:24)
            .accessibilityLabel("Search files and folders")
            .padding(.trailing, m.query.isEmpty ? 0 : 26)
            .overlay(alignment:.leading) {
              if m.query.isEmpty {
                ViewThatFits(in:.horizontal) {
                  Text("Search files, folders or filters…")
                  Text("Search files…")
                  Text("Search")
                }.font(.system(size:SearchInput.fontSize)).lineLimit(1).foregroundStyle(palette.muted).allowsHitTesting(false).accessibilityHidden(true)
              }
            }
            // Cancel button like NSSearchField: one click clears, Esc and ⌘Z
            // stay equivalent.
            .overlay(alignment:.trailing) {
              if !m.query.isEmpty {
                Button {m.clearQuery()} label: {
                  Image(systemName:"xmark.circle.fill")
                    .font(.system(size:14,weight:.medium)).frame(width:24,height:24)
                    .foregroundStyle(palette.muted)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Clear search · Esc · ⌘⌫")
                .accessibilityLabel("Clear search")
              }
            }
          Divider().frame(height:20)
          ScopePickerButton()
        }
          .padding(.leading,13).padding(.trailing,4).frame(height:44).background(palette.paper)
          .contentShape(Rectangle())
          .onTapGesture { if !m.showScopePicker { m.focusSearch() } }
          .themedOutline(palette,focused:m.inputFocus == .search)
          .onChange(of: m.query) { m.onQueryChange($0) }
          .onAppear { m.focusSearch() }
          .onReceive(
            NotificationCenter.default.publisher(
              for: NSWindow.didBecomeKeyNotification)
          ) { note in
            guard let window=note.object as? NSWindow,window === AppDelegate.shared?.panel,
              !m.showOptions,!m.showStorageInspector,m.columnFilter == nil else {return}
            if window.firstResponder is NSText {return}
            if let view=window.firstResponder as? NSView, view !== window.contentView {
              if view is NSTableView {if !m.resultFocused {m.inputFocus = .results};return}
            }
            if m.resultFocused {m.focusResults()} else {m.focusSearch()}
          }
        Toggle(isOn:Binding(get:{m.includesFileContents},set:{m.setIncludeFileContents($0)})) {
          Label(m.includesFileContents ? "Names + contents" : "Names",
                systemImage:m.includesFileContents ? "doc.text.fill" : "doc")
        }
        .toggleStyle(.button).controlSize(.regular).fixedSize()
        .accessibilityLabel("Include file contents")
        .help(m.includesFileContents ? "Search names only · ⌘⇧I" : "Also search indexed text inside files · ⌘⇧I")
        Menu {
          Button("Save current search") { m.saveSearch() }.keyboardShortcut("d",modifiers:[.command,.shift])
          if !m.savedSearches.isEmpty {
            Divider()
            ForEach(m.savedSearches) { saved in Button(saved.title) { m.openSearch(saved) } }
            Divider()
            Menu("Delete saved search") {
              ForEach(m.savedSearches) { saved in Button("Remove “\(saved.title)”") { m.removeSearch(saved) } }
            }
          }
        } label: { Image(systemName: m.savedSearches.isEmpty ? "bookmark" : "bookmark.fill") }
          .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().accessibilityLabel("Saved searches").help("Saved searches & bookmarks")
        Button {m.showSortBar.toggle()} label:{
          Image(systemName:"arrow.up.arrow.down")
            .foregroundStyle(m.showSortBar || SearchQueryOptions.value("sort", in: m.query) != nil ? palette.accentText : palette.text)
        }.buttonStyle(.borderless)
          .accessibilityLabel(m.showSortBar ? "Collapse sort bar" : "Expand sort bar").help("Sort options · ⌘⇧S")
        Button {m.setQueryOption("favorites",SearchQueryOptions.value("favorites",in:m.query)=="true" ? nil : "true")} label:{
          Image(systemName:SearchQueryOptions.value("favorites",in:m.query)=="true" ? "star.fill" : "star")
            .foregroundStyle(SearchQueryOptions.value("favorites",in:m.query)=="true" ? palette.accentText : palette.text)
        }.buttonStyle(.borderless).accessibilityLabel("Filter favorites").help("Favorites only · combine with other filters")
        Divider().frame(height: 16)
        Button { m.showDetail.toggle() } label: {
          Image(systemName: "sidebar.right")
            .foregroundStyle(m.showDetail ? palette.accentText : palette.text)
        }
          .buttonStyle(.borderless)
          .accessibilityLabel(m.showDetail ? "Hide preview pane" : "Show preview pane")
          .help("Toggle preview pane · ⌘D")
        Menu {
          Button("Refresh index: \(m.scope.label)") { m.refreshScope(m.scope) }.disabled(m.indexing || m.backgroundSyncing)
          Button("Index folder or project…") { m.indexFolder() }.disabled(m.indexing)
          Button("Storage Inspector…") { m.showStorageInspector = true }
          Divider()
          Button(m.windowMode ? "Switch to popup" : "Switch to window") { m.toggleWindowMode?() }
        } label: { Image(systemName:"ellipsis.circle") }
          .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
          .accessibilityLabel("Index and window options").help("Index folders, inspect storage or change window mode")
          .sheet(isPresented:$m.showStorageInspector,onDismiss:{m.focusSearch()}) {
            SpaceInspector(executable:m.fePath,initialRoot:m.storageRoot) { query in
              m.query = query
              m.onQueryChange(query, force: true)
            }
          }
        Button { m.showOptions.toggle() } label: { Image(systemName: "gearshape") }
          .buttonStyle(.borderless).accessibilityLabel("Search options")
          .help("Settings & De-index · ⌘,")
          .popover(isPresented: $m.showOptions, arrowEdge: .bottom) { SearchOptionsView().environmentObject(m) }
      }
      .foregroundStyle(palette.text).padding(.horizontal,14).padding(.top,12)
      .padding(.bottom,QuickFilterBar.isVisible(m.display) ? 5 : 12).background(palette.paper)
      if QuickFilterBar.isVisible(m.display) {
        QuickFilterBar()
      }
      Divider()
      // The header keeps the same width as the rows when the preview pane is open.
      ResultColumnsView(narrow:narrow)
        .onGeometryChange(for:Bool.self) { $0.size.width < 550 } action: { narrow = $0 }
        .padding(.trailing, m.showDetail && m.currentItem != nil && !m.items.isEmpty ? 281 : 0).background(palette.surface)
      ResultSortBar()
      if let error = m.actionError ?? m.errorMessage ?? m.shortcutWarning {
        HStack {
          Text(error).font(.system(size: 11)).foregroundStyle(.red).lineLimit(3)
          Spacer()
          if m.actionError != nil {
            if m.selectionRefreshPaused {Button("Refresh") {m.refreshDeferredResults()}}
            Button("Dismiss") {m.actionError=nil}
          }
          else if error.contains("semantic setup") {
            Button("Set up sound search") { m.analyzeSounds(setup: true) }.disabled(m.indexing)
          } else if m.needsIndex {
            Button("Index \(m.scope.label)") { m.rebuild() }.disabled(m.indexing)
            Button("Index Folder…") { m.indexFolder() }.disabled(m.indexing)
          } else if SearchRecovery.needsPreparation(error) {
            Button("Prepare") {m.prepareLookup()}.disabled(m.indexing)
          } else if m.errorMessage != nil { Button("Retry") { m.onQueryChange(m.query) }.disabled(m.indexing) }
        }.padding(10)
      }
      Group {
        if m.indexing && m.indexProgress == nil {
          VStack(spacing: 8) {
            ProgressView().scaleEffect(0.8)
            Text(m.indexingStatus).font(.system(size: 12))
              .foregroundStyle(.secondary)
            Button("Stop") { m.stopIndexing() }
          }.frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if !m.showingCurrentResults && !m.items.isEmpty {
          Color.clear
        } else {
          HStack(spacing: 0) {
            VirtualResultTable(narrow:narrow) {item,row in
              AnyView(VStack(spacing:0) {
                if m.hasResultGroups {
                  Text(m.headerBefore(row) ?? "").font(.system(size:9,weight:.semibold)).foregroundStyle(.secondary).frame(maxWidth:.infinity,alignment:.leading).padding(.horizontal,14).frame(height:20)
                } else {
                  ForEach(m.sectionMarkers(at:row),id:\.self) {section in ResultSectionMarker(section:section)}
                }
                RowView(narrow:narrow,display:m.display,sort:SearchQueryOptions.value("sort",in:m.query),
                        item:item,selected:m.selectedRows.contains(row),meta:(item.indexedSize == nil || item.indexedDirectory == nil) ? m.meta(for:item.path) : nil,
                        pinned:m.pinnedSet.contains(item.path),stripe:row % 2 == 1)
              })
            }
            if m.showDetail, let it = m.currentItem {
              Divider()
              DetailView(item: it)
                .frame(width: 280)
            }
          }
          .overlay {
            if m.items.isEmpty && m.resultPrefix.isEmpty && !m.emptySearchMessage.isEmpty {
              VStack(spacing: 6) {
                Text(m.emptySearchMessage)
                  .font(.system(size: 12)).foregroundStyle(.secondary)
                if m.showingCurrentResults, m.lookupUnavailable == "prepare" {
                  Button("Prepare") {m.prepareLookup()}.disabled(m.indexing)
                } else if m.showingCurrentResults, m.lookupUnavailable == "busy" {
                  Button("Retry") {m.onQueryChange(m.query,force:true)}
                } else if !m.indexing && !m.searching && m.errorMessage == nil && m.query.count > 1 && (m.resultCountIsExact || m.unknownProperties>0) {
                  Text(m.unknownProperties>0 ? "Size/date are unknown for \(m.unknownProperties) matching paths. See Search details." : "Try a name, ext:pdf, or open search help.")
                    .font(.system(size: 10)).foregroundStyle(.tertiary)
                }
              }
              .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
          }
        }
      }
      .frame(maxHeight: .infinity)
      Divider()
      HStack(spacing: 10) {
          Button { m.showOptions = true } label: { Image(systemName:"info.circle").frame(width:16,height:16) }
            .buttonStyle(.plain).help("Search details and index coverage").accessibilityLabel("Search details")
        if m.indexing {IndexingFooter(palette:palette)}
        else if m.lookupProgress?.active == true {IndexingFooter(palette:palette,readOnly:true)}
        else if m.backgroundSyncing {
          HStack(spacing: 6) {
            ProgressView().controlSize(.mini)
            Text(m.backgroundSyncNote).font(.system(size: 10)).foregroundStyle(palette.muted).lineLimit(1)
          }
        }
        else if m.selectedRows.count > 1 {
          HStack(spacing: 6) {
            Text(m.selectedSummaryText).font(.system(size: 10.5, weight: .semibold)).foregroundStyle(palette.accentText)
            Button("Copy Paths") { m.copySelectionPaths() }.buttonStyle(.plain).font(.system(size: 10)).padding(.horizontal, 5).padding(.vertical, 1).background(palette.paper).cornerRadius(4)
            Button("Copy Details") { m.copySelectionDetails() }.buttonStyle(.plain).font(.system(size: 10)).padding(.horizontal, 5).padding(.vertical, 1).background(palette.paper).cornerRadius(4)
            Button("Copy Files") { m.copySelectionFiles() }.buttonStyle(.plain).font(.system(size: 10)).padding(.horizontal, 5).padding(.vertical, 1).background(palette.paper).cornerRadius(4)
            Button("Open") { m.openSelection() }.buttonStyle(.plain).font(.system(size: 10)).padding(.horizontal, 5).padding(.vertical, 1).background(palette.paper).cornerRadius(4)
            Button { m.clearMultiSelection() } label: { Image(systemName: "xmark.circle.fill").font(.system(size: 10)).foregroundStyle(palette.muted) }.buttonStyle(.plain).help("Clear multi-selection")
          }
        }
        else if let hint=m.inputHint {
          Text(hint).font(.system(size:10)).foregroundStyle(palette.muted).lineLimit(1)
        } else if let archive=m.restoreFromToast {
          HStack(spacing:5) {
            Text(m.toast.isEmpty ? "Uninstall archive saved" : m.toast).font(.system(size:10)).lineLimit(1)
            Button("Restore") {m.restoreUninstalled(archive)}.controlSize(.small).disabled(m.uninstallBusy)
            Button {m.restoreFromToast=nil} label:{Image(systemName:"xmark")}.buttonStyle(.plain).accessibilityLabel("Dismiss uninstall message")
          }
        } else if !m.toast.isEmpty {
          Text(m.toast).font(.system(size: 10))
            .foregroundStyle(.secondary)
            .transition(.opacity)
        } else if m.viewOptions.keyboardHints {
          Text(m.resultFocused ? "Space Preview · ↵ Open · Tab Actions" : "↑↓ Results · ⌘F Search · ⌘K Actions")
            .font(.system(size:10)).foregroundStyle(palette.muted).lineLimit(1).frame(width:230,alignment:.leading)
        }
        if !m.indexing {
        Spacer()
        if let partial=m.lookupFooter {
          Text(partial).font(.system(size:10,weight:.medium)).lineLimit(1)
            .padding(.horizontal,6).padding(.vertical,2).background(palette.paper,in:Capsule()).help(m.searchNote)
        }
        if m.dateCoverageWarning {
          Label("Dates may be incomplete",systemImage:"clock.badge.exclamationmark")
            .font(.system(size:10)).foregroundStyle(palette.muted)
            .help(m.searchNote)
        }
        if m.currentItem != nil {
          Button {m.performSelected(.folder)} label:{Image(systemName:"folder.badge.gearshape").frame(width:16,height:16)}
            .buttonStyle(.plain).help("Search in selected folder · ⌥-Click row · ⌘⌥F").accessibilityLabel("Search in selected folder")
        }
        Button { m.smartCatchUp() } label: {
          HStack(spacing: 4) {
            if m.backgroundSyncing {
              ProgressView().controlSize(.mini).scaleEffect(0.75)
            } else {
              Image(systemName: "arrow.triangle.2.circlepath").font(.system(size: 10.5, weight: .medium))
            }
            Text(m.backgroundSyncing ? "Updating…" : "Update").font(.system(size: 10.5, weight: .medium))
          }
          .padding(.horizontal, 7).padding(.vertical, 2)
          .background(palette.paper, in: Capsule())
        }
        .buttonStyle(.plain)
        .disabled(m.indexing || m.backgroundSyncing || m.needsIndex)
        .help("Quick index update (changed files only, zero writes if up to date) · ⌘⌥R")
        .accessibilityLabel("Update index")
        Button {m.refreshResults()} label:{Image(systemName:"arrow.clockwise").frame(width:16,height:16)}
          .buttonStyle(.plain).help("Refresh results · ⌘R").accessibilityLabel("Refresh results")
        Text(m.showingCurrentResults && !m.items.isEmpty
          ? m.showingStartupCache ? "\((m.totalMatches ?? m.items.count).formatted()) cached paths" : "\((m.totalMatches ?? m.items.count).formatted()) \(m.resultCountIsExact ? "results" : "results so far") · \(m.lastMs) ms"
          : m.scope.label)
          .font(.system(size: 11)).monospacedDigit().foregroundStyle(palette.muted)
        Button { m.showHelp = true } label: {
          Image(systemName: "questionmark.circle").accessibilityLabel("Search help")
            .font(.system(size: 13)).foregroundStyle(.secondary)
        }
        .buttonStyle(.plain).help("Keyboard shortcuts ⌘/")
        Button { m.showActionsPanel() } label: {
          Image(systemName: "ellipsis.circle")
            .font(.system(size: 13)).foregroundStyle(.secondary)
        }
        .buttonStyle(.plain).help("Actions ⌘K").accessibilityLabel("Actions")
        }
      }
      .foregroundStyle(palette.muted).padding(.horizontal,14).padding(.vertical,7).background(palette.surface)
    }
    .overlay(alignment: .trailing) {
      if m.showActions {
        ZStack(alignment:.trailing) {
          Color.black.opacity(0.001).contentShape(Rectangle()).onTapGesture {m.showActions=false}
          ActionPanelView().environmentObject(m)
        }
      }
    }
    .sheet(item:$m.uninstallPlan) {plan in AppUninstallView(plan:plan).environmentObject(m)}
    .onChange(of:m.columnFilter) {value in if value == nil {if m.resultFocused {m.focusResults()} else {m.focusSearch()}}}
    .overlay(alignment: .center) {
      if m.showHelp {
        ZStack {
          Color.black.opacity(0.001).contentShape(Rectangle()).onTapGesture {m.showHelp=false}
          HelpView().environmentObject(m)
        }
      }
    }
  }
}

struct ActionPanelView: View {
  @Environment(\.colorScheme) var scheme
  @EnvironmentObject var m: Model
  var menuTitle: String {
    switch m.actMenu {
    case .root: "ACTIONS"
    case .openWith: "← OPEN WITH"
    case .scopes: "← SCOPE"
    }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Text(m.actFilter.isEmpty
        ? menuTitle
        : "FILTER: \(m.actFilter.uppercased())")
        .font(.system(size: 9, weight: .semibold))
        .foregroundStyle(.tertiary)
        .padding(.horizontal, 12).padding(.top, 10).padding(.bottom, 5)
      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(spacing: 0) {
            ForEach(m.actItems.indices, id: \.self) { i in
              HStack {
                Text(m.actItems[i].title).font(.system(size: 12))
                Spacer()
                Keycaps(m.actItems[i].hint)
              }
              .padding(.horizontal, 12).padding(.vertical, 6)
              .background(
                i == m.actSel ? SearchPalette.forScheme(scheme).glow.opacity(0.25) : .clear)
              .id(i)
              .contentShape(Rectangle())
              .onTapGesture { m.actSel = i; m.runAction(i) }
            }
          }
        }
        .onChange(of: m.actSel) { i in
          withAnimation(.none) { proxy.scrollTo(i, anchor: .center) }
        }
      }
      if m.actItems.isEmpty {
        Text("No matches").font(.system(size: 11))
          .foregroundStyle(.secondary).padding(12)
      }
    }
    .frame(width: 240).frame(maxHeight: 380)
    .background(.ultraThinMaterial)
    .cornerRadius(10)
    .overlay(RoundedRectangle(cornerRadius: 10)
      .stroke(.quaternary, lineWidth: 1))
    .padding(10)
  }
}

/// Raycast-style keycaps: each character of a hint like "⌘⇧C" becomes
/// its own little key. "→"/"↵" submenu and enter markers render the same.
struct Keycaps: View {
  let hint: String
  init(_ h: String) { hint = h }
  var body: some View {
    HStack(spacing: 3) {
      ForEach(Array(hint.enumerated()), id: \.offset) { _, ch in
        Text(String(ch))
          .font(.system(size: 10, weight: .medium, design: .rounded))
          .foregroundStyle(.secondary)
          .padding(.horizontal, 5).padding(.vertical, 2)
          .background(Color.primary.opacity(0.09))
          .cornerRadius(4)
          .overlay(
            RoundedRectangle(cornerRadius: 4)
              .stroke(Color.primary.opacity(0.14), lineWidth: 0.5)
              .padding(0.5)
          )
      }
    }
  }
}

struct SectionLabel: View {
  let title: String
  init(_ t: String) { title = t }
  var body: some View {
    Text(title.uppercased())
      .font(.system(size: 9, weight: .semibold))
      .foregroundStyle(.tertiary)
      .padding(.horizontal, 14).padding(.top, 8).padding(.bottom, 4)
      .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// ⌘/ help card — every shortcut, grouped. Not cluttering the field.
struct HelpView: View {
  @EnvironmentObject var m: Model
  let groups: [(String, String)] = [
    ("Navigate", "↑ ↓ · ^N ^P · PgUp PgDn · ⌘↑ ⌘↓ · Home End"),
    ("History", "⌥↑ / ⌥↓ past queries · ⌘⌫ clear line · ⌘Z restore"),
    ("Path", "⇧Tab parent dir · ⌘L / ⌘F search field · ⌘A select all"),
    ("Open", "↵ open · ⌘↵ folder · ⌥↵ reveal · Space / ⌘Y preview"),
    ("Actions", "⌘K or Tab · type to filter · → submenu · ← back"),
    ("File", "⌘C path · ⌘⇧C name · ⌘⌥C file · ⌘⌥⇧C contents"),
    ("File 2", "⌘I info · ⌘P pin · ⌘⌫ trash"),
    ("Search tabs", "⌘T new · ⌘W close · ⌘⇧T reopen · ⌃Tab next · ⌃⇧Tab previous"),
    ("Tools", "⌘⌥T terminal · ⌘R refresh results · ⌘⇧R rebuild index"),
    ("Scope", "⌘1–⌘6 · ⌘⌥← ⌘⌥→ cycle"),
    ("Query", "ext:md · *.pdf · type:image · !tmp · \"exact\" · a|b"),
    ("Query 2", "audio: duration:<1s · channels:1 · samplerate:>=44.1k"),
    ("Describe", "(kurze düstere Lasersounds) · local audio ranking"),
    ("Options", "⌘, · automatic updates · details · audio tools"),
    ("Panel", "⌘⇧W window / popup · ⌥Space toggle · ⌘W hide"),
  ]
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Text("KEYBOARD SHORTCUTS")
        .font(.system(size: 9, weight: .semibold))
        .foregroundStyle(.tertiary)
        .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 6)
      ForEach(groups.indices, id: \.self) { i in
        HStack {
          Text(groups[i].0)
            .font(.system(size: 11, weight: .medium))
            .frame(width: 70, alignment: .leading)
          Text(groups[i].1).font(.system(size: 11))
            .foregroundStyle(.secondary)
          Spacer()
        }
        .padding(.horizontal, 14).padding(.vertical, 4)
      }
      Text("any key closes")
        .font(.system(size: 9)).foregroundStyle(.tertiary)
        .padding(.horizontal, 14).padding(.vertical, 8)
    }
    .frame(width: 380)
    .background(.ultraThinMaterial)
    .cornerRadius(10)
    .overlay(RoundedRectangle(cornerRadius: 10)
      .stroke(.quaternary, lineWidth: 1))
  }
}

// MARK: - Panel & hotkey

final class KeyPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { true }
  override func sendEvent(_ event: NSEvent) {
    if isVisible, event.type == .leftMouseDown || event.type == .rightMouseDown {
      if !NSApp.isActive { NSApp.activate(ignoringOtherApps: true) }
      if !isKeyWindow { makeKey() }
    }
    super.sendEvent(event)
  }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
  static var shared: AppDelegate!
  let model = Model()
  var panel: KeyPanel!
  var hotkeyRef: EventHotKeyRef?
  var hotkeyHandler: EventHandlerRef?
  var statusItem: NSStatusItem?
  let quickPreview=QuickPreviewController()
  var hotkeyRegistration: OSStatus = noErr
  var hotkeyHandlerStatus: OSStatus = noErr
  var hotkeyEvents = 0
  var keyMonitor: Any?
  var serviceProcess: Process?
  var terminationSignal: DispatchSourceSignal?
  private var visibilityPollTimer: Timer?

  private func startVisibilityPolling() {
    guard visibilityPollTimer == nil else { return }
    visibilityPollTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
      Task { @MainActor in
        guard let self else { return }
        guard self.panel?.isVisible == true else { self.stopVisibilityPolling(); return }
        await self.model.pollLookupProgress(); await self.model.pollUpdates()
      }
    }
  }

  private func stopVisibilityPolling() {
    visibilityPollTimer?.invalidate()
    visibilityPollTimer = nil
    model.cancelBackgroundPaging()
  }

  private func hidePanelWindow() {
    panel?.orderOut(nil)
    stopVisibilityPolling()
  }

  func windowWillClose(_ notification: Notification) { stopVisibilityPolling() }
  func applicationDidResignActive(_ notification: Notification) {
    if panel?.hidesOnDeactivate == true || panel?.isVisible != true { stopVisibilityPolling() }
  }

  func applicationDidFinishLaunching(_ n: Notification) {
    AppDelegate.shared = self
    signal(SIGTERM, SIG_IGN)
    let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    termination.setEventHandler { NSApp.terminate(nil) }
    termination.resume(); terminationSignal = termination
    applyDockVisibility()
    installApplicationMenu()

    let p = KeyPanel(
      contentRect: NSRect(x: 0, y: 0, width: 640, height: 420),
      styleMask: [.nonactivatingPanel, .titled, .fullSizeContentView],
      backing: .buffered, defer: false)
    p.titleVisibility = .hidden
    p.title = "Find Everything"
    p.isReleasedWhenClosed = false
    p.titlebarAppearsTransparent = true
    p.isMovableByWindowBackground = true
    p.isFloatingPanel = true
    p.level = .floating
    // FE_KEEP_VISIBLE=1 keeps the panel up for screenshots/UI tests.
    p.hidesOnDeactivate =
      ProcessInfo.processInfo.environment["FE_KEEP_VISIBLE"] != "1"
    p.collectionBehavior = [.moveToActiveSpace]
    p.isOpaque = true
    p.backgroundColor = .windowBackgroundColor
    let host = NSHostingView(rootView: RootView().environmentObject(model))
    p.contentView = host
    p.center()
    p.delegate = self
    panel = p

    model.hidePanel = { [weak self] in if self?.model.windowMode != true { self?.hidePanelWindow() } }
    model.toggleWindowMode = { [weak self] in self?.switchWindowMode() }
    model.updateDockVisibility = { [weak self] in self?.applyDockVisibility() }
    model.showQuickPreview = { [weak self] path in guard let self else {return};self.quickPreview.toggle(path,parent:self.panel,autoplay:self.model.viewOptions.autoplayPreview) }
    model.showQuickPreviews = { [weak self] paths in guard let self else {return};self.quickPreview.toggle(paths,parent:self.panel,autoplay:self.model.viewOptions.autoplayPreview) }
    model.selectionDidChange = { [weak self] in
      guard let self,self.quickPreview.isVisible else {return}
      if let item=self.model.currentItem {self.quickPreview.update(item.path)} else if self.model.resultCount==0 {self.quickPreview.close()}
    }
    model.ensureSearchService = { [weak self] in self?.startSearchService() }
    model.updateLiveService = { [weak self] in
      guard let self else { return }
      if let process = self.serviceProcess, process.isRunning {
        process.terminationHandler = { [weak self] _ in Task { @MainActor in self?.serviceProcess = nil; self?.startSearchService() } }
        process.terminate()
      } else { self.startSearchService() }
    }
    applyWindowMode()
    startSearchService()
    // A local monitor sees every key BEFORE the responder chain — the
    // text field's editor would otherwise swallow arrows, return and
    // characters long before they reached the panel's keyDown.
    keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) {
      [weak self] ev in
      guard let self else {return ev}
      if ev.window === self.quickPreview.panel {
        if [49,53].contains(ev.keyCode) {self.quickPreview.close();self.panel.makeKeyAndOrderFront(nil);self.model.focusResults();return nil}
        if [125,126].contains(ev.keyCode) {
          let direction=ev.keyCode == 125 ? 1 : -1
          if !self.quickPreview.step(direction) {self.model.select(self.model.selected+direction,trigger:.keyboard)}
          return nil
        }
        return ev
      }
      guard ev.window === self.panel else { return ev }
      return self.handleKey(ev) ? nil : ev
    }
    // FE_REMOTE=1: deterministic remote control for UI tests and power
    // users — write "query <text>" or "key <keycode> <modflags>" to
    // /tmp/fe-cmd and the app runs it through the real handlers.
    if ProcessInfo.processInfo.environment["FE_REMOTE"] == "1" {
      Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) {
        [weak self] _ in
        guard let self,
              let s = try? String(contentsOfFile: "/tmp/fe-cmd")
        else { return }
        try? FileManager.default.removeItem(atPath: "/tmp/fe-cmd")
        Task { @MainActor in self.handleRemote(s.trimmingCharacters(in: .whitespacesAndNewlines)) }
      }
    }
    installStatusItem()
    registerHotkey()
    model.bootstrap()
    showPanel()
  }

  func handleKey(_ ev: NSEvent) -> Bool {
    let m = model
    // Only real modifiers — arrows/nav keys carry .function on physical
    // keyboards and .numericPad on keypads; masking those out is what
    // makes ↑↓ actually fire on real hardware.
    let mods = ev.modifierFlags.intersection(
      [.command, .option, .control, .shift])
    if mods.isEmpty && ev.keyCode == 53 {
      if m.showHelp {m.showHelp=false;return true}
      if m.showActions {m.showActions=false;m.actFilter="";return true}
      if m.showOptions {m.showOptions=false;return true}
      if m.columnFilter != nil {m.columnFilter=nil;return true}
      if m.showSortBar {m.showSortBar=false;return true}
    }
    // These work from anywhere — panel open, action menu open, typing.
    switch (mods, ev.keyCode) {
    case ([.command], 12): NSApp.terminate(nil); return true      // ⌘Q
    case ([.command],17): m.newTab();return true
    case ([.command,.shift],17): m.newTab(reopen:true);return true
    case ([.control],48): m.cycleTab(1);return true
    case ([.control,.shift],48): m.cycleTab(-1);return true
    case ([.command], 13): menuCloseWindow(); return true      // ⌘W
    case ([.command, .shift], 13): switchWindowMode(); return true
    case ([.command], 43): m.showOptions.toggle(); return true
    case ([.command, .shift], 2): m.saveSearch(); return true
    case ([.command], 37),([.command],3):
      m.focusSearch(selectAll:true);return true
    case ([.command],9):
      if m.resultFocused {m.focusSearch(selectAll:true)};return false
    case ([.command,.shift],3):m.columnFilter=m.columnFilter == nil ? .name : nil;return true
    case ([.command,.shift],34):m.setIncludeFileContents(!m.includesFileContents);return true
    case ([.command,.option],3):m.performSelected(.folder);return true
    case ([.command,.shift],1):m.showSortBar.toggle();return true
    case ([.command,.shift],35):m.setQueryOption("favorites",SearchQueryOptions.value("favorites",in:m.query)=="true" ? nil : "true");return true
    case ([.command], 40):                                        // ⌘K
      m.showActions ? (m.showActions = false) : m.showActionsPanel()
      return true
    default: break
    }
    if m.editingColumnFilter {return false}
    if m.showOptions {
      if mods.isEmpty && ev.keyCode == 53 { m.showOptions = false; return true }
      return false
    }
    // Help overlay: everything closes it, nothing else.
    if m.showHelp {
      m.showHelp = false
      return true
    }
    if mods == [.command] && ev.keyCode == 44 {                    // ⌘/
      if m.showHelp { m.showHelp = false } else { m.showHelpPanel() }
      return true
    }
    // Action panel: its own navigation — arrows, type-to-filter, submenus.
    if m.showActions {
      switch (mods, ev.keyCode) {
      case ([],48):m.showActions=false;return true
      case ([], 125), ([.control], 45):
        m.actSel = min(m.actSel + 1, m.actItems.count - 1); return true
      case ([], 126), ([.control], 35):
        m.actSel = max(m.actSel - 1, 0); return true
      case ([.command], 126): m.actSel = 0; return true
      case ([.command], 125):
        m.actSel = max(0, m.actItems.count - 1); return true
      case ([], 36), ([], 76), ([], 124):
        m.runAction(m.actSel); return true                        // ↵ or →
      case ([], 123):                                             // ← back
        if m.actMenu != .root {
          m.actMenu = .root; m.actSel = 0; m.actFilter = ""
        }
        return true
      case ([], 53):                                              // esc
        if !m.actFilter.isEmpty { m.actFilter = "" }
        else if m.actMenu != .root { m.actMenu = .root }
        else { m.showActions = false }
        m.actSel = 0
        return true
      case ([], 51):                                              // ⌫ edits filter
        if !m.actFilter.isEmpty { m.actFilter.removeLast(); m.actSel = 0 }
        return true
      default:
        // type-to-filter: printable characters narrow the action list
        if (mods.isEmpty || mods == [.shift]),let s=ev.characters,ResultNavigation.isSearchText(s) {
          m.actFilter += s; m.actSel = 0
        }
        return true
      }
    }
    switch (mods, ev.keyCode) {
    case ([.shift],125) where m.resultFocused: m.extendSelection(1);return true
    case ([.shift],126) where m.resultFocused: m.extendSelection(-1);return true
    case ([],49):
      if ResultNavigation.previewOnSpace(resultFocused:m.resultFocused,editingFilter:m.editingColumnFilter) {
        m.performSelected(.preview);return true
      }
      return false
    case ([], 125), ([.control], 45):                             // ↓ / ^N
      m.select(ResultNavigation.arrow(1,current:m.selected,count:m.resultCount,focus:m.inputFocus), trigger:.keyboard)
      return true
    case ([], 126), ([.control], 35):                             // ↑ / ^P
      m.select(ResultNavigation.arrow(-1,current:m.selected,count:m.resultCount,focus:m.inputFocus), trigger:.keyboard);return true
    case ([.option], 126): _ = m.historyUp(); return true
    case ([.option], 125): _ = m.historyDown(); return true
    case ([], 116):                                               // PgUp
      m.select(m.selected - max(1, Int((panel.frame.height - 110) / 40)), trigger: .keyboard); return true
    case ([], 121):                                               // PgDn
      m.select(m.selected + max(1, Int((panel.frame.height - 110) / 40)), trigger: .keyboard)
      return true
    // While the caret is in the search field, Home/End and ⌘↑/⌘↓ stay
    // text navigation instead of stealing the line jumps.
    case ([], 115), ([.command], 126):                            // Home / ⌘↑
      guard m.resultFocused else {return false}
      m.jumpBoundary(last: false); return true
    case ([], 119), ([.command], 125):                            // End / ⌘↓
      guard m.resultFocused else {return false}
      m.jumpBoundary(last: true); return true
    case ([], 36), ([], 76):                                      // ↵ open
      if m.canSearchWeb {m.searchWeb(m.query)}
      else {m.openSelection()}
      return true
    case ([.command], 36), ([.command], 76):                      // ⌘↵ folder
      m.openSelectionFolder()
      return true
    case ([.option], 36), ([.option], 76):                        // ⌥↵ reveal
      if let it = m.currentItem { m.reveal(it.path) }
      return true
    case ([], 53):                                                // esc
      if m.resultFocused {m.focusSearch()} else if !m.query.isEmpty {m.clearQuery()} else {hidePanelWindow()}
      return true
    case ([.command], 6):                                         // ⌘Z
      if m.inputFocus == .search, m.restoreClearedQuery() {return true}
      return false
    case ([],123) where m.resultFocused:m.focusSearch();return true
    case ([],124) where m.resultFocused:m.showActionsPanel();return true
    case ([],51) where m.resultFocused:
      if !m.query.isEmpty {m.query.removeLast()};m.focusSearch();return true
    case ([], 48): m.showActionsPanel(); return true              // tab
    case ([.shift], 48):                                          // ⇧Tab
      // Path mode: pop one path component (Raycast's ⇧Tab = parent dir).
      let q = m.query
      if q.hasPrefix("/") || q.hasPrefix("~") {
        var s = q.hasSuffix("/") ? String(q.dropLast()) : q
        s = (s as NSString).deletingLastPathComponent
        if s.isEmpty || s == "~" { s = s.isEmpty ? "/" : "~/" }
        m.query = s
        m.onQueryChange(s)
        return true
      }
      return false
    case ([.command], 2): m.showDetail.toggle(); return true      // ⌘D
    case ([.command], 34):                                        // ⌘I
      if let it = m.currentItem { m.getInfo(it.path) }; return true
    case ([.command], 35):                                        // ⌘P
      if let it = m.currentItem { m.togglePin(it.path) }; return true
    case ([.command], 31):                                        // ⌘O
      m.revealSelection(); return true
    case ([.command], 8):                                         // ⌘C
      if !m.resultFocused {return false}
      m.copySelectionPaths(); return true
    case ([.command, .shift], 8):                                 // ⌘⇧C
      if let it = m.currentItem { m.copyName(it.path) }; return true
    case ([.command, .option], 8):                                // ⌘⌥C
      if let it = m.currentItem { m.copyFile(it.path) }; return true
    case ([.command, .option, .shift], 8):                        // ⌘⌥⇧C
      if let it = m.currentItem { m.copyContents(it.path) }; return true
    case ([.command,.option], 17):                                // ⌘⌥T
      if let it = m.currentItem { m.openTerminal(it.path) }; return true
    case ([.command], 16):                                        // ⌘Y
      m.performSelected(.preview);return true
    case ([.command], 15): m.refreshResults();return true         // ⌘R
    case ([.command,.shift], 15): m.rebuild();return true          // ⌘⇧R
    case ([.command], 51):                                        // ⌘⌫
      // Typing: the standard macOS way to delete the whole line.
      // In the results it keeps moving the selected file to the Trash.
      if m.resultFocused {if let it = m.currentItem { m.trash(it.path) }}
      else {m.clearQuery()}
      return true
    case ([.command, .option], 124): m.cycleScope(1); return true
    case ([.command, .option], 123): m.cycleScope(-1); return true
    // ⌘1..⌘6 scope switching
    case ([.command], 18): m.scope = .home; return true
    case ([.command], 19): m.scope = .downloads; return true
    case ([.command], 20): m.scope = .documents; return true
    case ([.command], 21): m.scope = .applications; return true
    case ([.command], 23): m.scope = .all; return true
    case ([.command], 22): m.scope = .custom; return true
    default:
      if m.resultFocused,(mods.isEmpty || mods == [.shift]),let text=ev.characters,ResultNavigation.isSearchText(text) {
        m.query=SearchQueryOptions.replacingText(text,in:m.query);m.focusSearch();return true
      }
      return false
    }
  }

  /// Remote-test channel (FE_REMOTE=1): same code path as real keys.
  func handleRemote(_ s: String) {
    let parts = s.split(separator: " ", maxSplits: 1)
    switch parts.first {
    case "query":
      let q = parts.count > 1 ? String(parts[1]) : ""
      if panel?.isVisible != true { showPanel() }
      model.query = q
      model.onQueryChange(q)
    case "key":
      let kv = parts.count > 1 ? parts[1].split(separator: " ") : []
      guard let code = kv.first.flatMap({ Int($0) }) else { return }
      let mods = NSEvent.ModifierFlags(
        rawValue: UInt(kv.dropFirst().first.flatMap { Int($0) } ?? 0))
      if let ev = NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: mods,
        timestamp: 0, windowNumber: panel?.windowNumber ?? 0,
        context: nil, characters: "", charactersIgnoringModifiers: "",
        isARepeat: false, keyCode: UInt16(code)) {
        _ = handleKey(ev)
      }
    case "type":
      let text = parts.count > 1 ? String(parts[1]) : ""
      for ch in text {
        if let ev = NSEvent.keyEvent(
          with: .keyDown, location: .zero, modifierFlags: [],
          timestamp: 0, windowNumber: panel?.windowNumber ?? 0,
          context: nil, characters: String(ch),
          charactersIgnoringModifiers: String(ch),
          isARepeat: false, keyCode: 0) {
          _ = handleKey(ev)
        }
      }
    case "toggle-recents": model.toggleSection("recent")
    case "toggle-apps": model.toggleSection("apps")
    case "state":
      let m = model
      let s = """
        query=\(m.query)
        items=\(m.items.count) top=\(m.items.prefix(3).map(\.name))
        recents=\(m.recents.count) rtop=\(m.recents.prefix(4).map(\.name))
        selected=\(m.selected) actSel=\(m.actSel) actMenu=\(m.actMenu)
        showActions=\(m.showActions) filter=\(m.actFilter)
        pinned=\(m.pinnedPaths) lastMs=\(m.lastMs) toast=\(m.toast)
        help=\(m.showHelp) sec=\(m.visibleItems.indices.prefix(6).map { m.headerBefore($0) ?? "-" })
        prefix=\(m.resultPrefix.count) count=\(m.resultCount) note=\(m.searchNote.prefix(80))
        rows=\((0..<min(m.resultCount,24)).map { m.sectionMarkers(at:$0).map { "[\($0)] " }.joined() + (m.cachedResult(at:$0)?.name ?? "…") })
        visible=\(panel?.isVisible == true)
        """
      try? s.write(toFile: "/tmp/fe-state",
                   atomically: true, encoding: .utf8)
    case "show": showPanel()
    case "hide": hidePanelWindow()
    default: break
    }
  }

  @objc func showPanel() {
    model.refreshNewestOnReopen()
    model.loadTopApps()
    preparePanelFocus()
    panel?.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    startVisibilityPolling()
    // Target the search field directly; never send selectAll to the results table.
    DispatchQueue.main.async { [weak self] in self?.focusPanelSearch() }
  }
  func preparePanelFocus() {model.inputFocus = .search}
  func focusPanelSearch() {
    guard model.inputFocus == .search else {return}
    model.focusSearch(selectAll:true)
  }

  private func menuAction(_ title: String, _ action: Selector, _ key: String = "", modifiers: NSEvent.ModifierFlags = [.command], target: AnyObject? = nil) -> NSMenuItem {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
    if !key.isEmpty { item.keyEquivalentModifierMask = modifiers }
    item.target = target
    return item
  }

  private func installApplicationMenu() {
    let menu = NSMenu()

    // App menu
    let applicationItem = NSMenuItem(), applicationMenu = NSMenu(title: "Find Everything")
    applicationMenu.addItem(menuAction("About Find Everything", #selector(showAboutPanel), "", target: self))
    applicationMenu.addItem(.separator())
    applicationMenu.addItem(menuAction("Settings…", #selector(openSettings), ",", target: self))
    applicationMenu.addItem(menuAction("Smart Catch-Up Current Index", #selector(runSmartCatchUp), "r", modifiers: [.command, .option], target: self))
    applicationMenu.addItem(menuAction("Switch Window / Popup", #selector(switchWindowMode), "w", modifiers: [.command, .shift], target: self))
    applicationMenu.addItem(.separator())
    applicationMenu.addItem(menuAction("Hide Find Everything", #selector(NSApplication.hide(_:)), "h"))
    applicationMenu.addItem(menuAction("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", modifiers: [.command, .option]))
    applicationMenu.addItem(menuAction("Show All", #selector(NSApplication.unhideAllApplications(_:))))
    applicationMenu.addItem(.separator())
    applicationMenu.addItem(menuAction("Quit Find Everything", #selector(NSApplication.terminate(_:)), "q"))
    applicationItem.submenu = applicationMenu; menu.addItem(applicationItem)

    // File menu
    let fileItem = NSMenuItem(), fileMenu = NSMenu(title: "File")
    fileMenu.addItem(menuAction("Open Selected", #selector(menuOpenSelected), "", target: self))
    fileMenu.addItem(menuAction("Open Containing Folder", #selector(menuOpenFolder), "", target: self))
    fileMenu.addItem(menuAction("Reveal in Finder", #selector(menuRevealInFinder), "o", target: self))
    fileMenu.addItem(menuAction("Quick Look Preview", #selector(menuQuickLook), "y", target: self))
    fileMenu.addItem(menuAction("Open in Terminal", #selector(menuOpenTerminal), "t", modifiers: [.command,.option], target: self))
    fileMenu.addItem(.separator())
    fileMenu.addItem(menuAction("Add Folder or Project to Index…", #selector(chooseFolder), "", target: self))
    fileMenu.addItem(menuAction("Extend Current Index with Folder…", #selector(menuExtendFolder), "", target: self))
    fileMenu.addItem(menuAction("De-index Folder…", #selector(menuDeindexFolder), "", target: self))
    fileMenu.addItem(.separator())
    fileMenu.addItem(menuAction("New Search Tab", #selector(menuNewTab), "t", target: self))
    fileMenu.addItem(menuAction("Reopen Closed Search Tab", #selector(menuReopenTab), "t", modifiers:[.command,.shift], target:self))
    fileMenu.addItem(menuAction("Close Tab or Window", #selector(menuCloseWindow), "w", target: self))
    fileItem.submenu = fileMenu; menu.addItem(fileItem)

    // Edit menu
    let editItem = NSMenuItem(), editMenu = NSMenu(title: "Edit")
    editMenu.addItem(menuAction("Undo", Selector(("undo:")), "z"))
    editMenu.addItem(menuAction("Redo", Selector(("redo:")), "Z", modifiers: [.command, .shift]))
    editMenu.addItem(.separator())
    for (title, action, key) in [("Cut", "cut:", "x"), ("Copy", "copy:", "c"), ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] {
      editMenu.addItem(NSMenuItem(title: title, action: Selector(action), keyEquivalent: key))
    }
    editMenu.addItem(.separator())
    editMenu.addItem(menuAction("Copy Selected Path(s)", #selector(menuCopyPaths), "c", modifiers: [.command, .option], target: self))
    editMenu.addItem(menuAction("Copy Selected Name(s)", #selector(menuCopyName), "c", modifiers: [.command, .shift], target: self))
    editMenu.addItem(menuAction("Copy Details (Name · Size · Date · Path)", #selector(menuCopyDetails), "c", modifiers: [.command, .option, .shift], target: self))
    editMenu.addItem(menuAction("Copy Quoted Shell Paths", #selector(menuCopyShellPaths), "", target: self))
    editMenu.addItem(menuAction("Copy as Markdown Links", #selector(menuCopyMarkdown), "", target: self))
    editMenu.addItem(menuAction("Copy File(s) for Finder", #selector(menuCopyFiles), "", target: self))
    editMenu.addItem(.separator())
    editMenu.addItem(menuAction("Select All Results", #selector(menuSelectAllResults), "a", modifiers: [.command, .option], target: self))
    editMenu.addItem(menuAction("Focus Search", #selector(menuFocusSearch), "f", target: self))
    editMenu.addItem(menuAction("Search in Selected Folder", #selector(menuSearchInFolder), "f", modifiers: [.command, .option], target: self))
    editItem.submenu = editMenu; menu.addItem(editItem)

    // View menu
    let viewItem = NSMenuItem(), viewMenu = NSMenu(title: "View")
    viewMenu.addItem(menuAction("Toggle Preview Pane", #selector(menuToggleDetail), "d", target: self))
    viewMenu.addItem(menuAction("Toggle Quick Filter Bar", #selector(menuToggleQuickFilters), "", target: self))
    viewMenu.addItem(menuAction("Toggle Sort Bar", #selector(menuToggleSortBar), "s", modifiers: [.command, .shift], target: self))
    viewMenu.addItem(menuAction("Toggle Compact Rows", #selector(menuToggleCompact), "", target: self))
    viewMenu.addItem(menuAction("Toggle Names + Contents", #selector(menuToggleContents), "i", modifiers: [.command, .shift], target: self))
    viewMenu.addItem(menuAction("Favorites Only", #selector(menuToggleFavorites), "", target: self))
    viewMenu.addItem(.separator())
    viewMenu.addItem(menuAction("Refresh Results", #selector(menuRefreshResults), "r", target: self))
    viewMenu.addItem(menuAction("Storage Inspector…", #selector(menuStorageInspector), "s", modifiers: [.command, .option], target: self))
    viewMenu.addItem(.separator())
    let presetsItem = NSMenuItem(title: "Smart Filter Presets", action: nil, keyEquivalent: "")
    let presetsMenu = NSMenu(title: "Smart Filter Presets")
    presetsMenu.addItem(menuAction("Largest Files (>100 MB)", #selector(menuPresetLargest), "", target: self))
    presetsMenu.addItem(menuAction("Stale Files (>90 Days)", #selector(menuPresetStale), "", target: self))
    presetsMenu.addItem(menuAction("AI Models (GGUF, SafeTensors, ONNX)", #selector(menuPresetModels), "", target: self))
    presetsMenu.addItem(menuAction("Modified Today", #selector(menuPresetToday), "", target: self))
    presetsMenu.addItem(menuAction("All PDFs (ext:pdf)", #selector(menuPresetPDFs), "", target: self))
    presetsItem.submenu = presetsMenu
    viewMenu.addItem(presetsItem)
    viewItem.submenu = viewMenu; menu.addItem(viewItem)

    // Index menu
    let indexItem = NSMenuItem(), indexMenu = NSMenu(title: "Index")
    indexMenu.addItem(menuAction("Smart Catch-Up Index", #selector(runSmartCatchUp), "", target: self))
    indexMenu.addItem(menuAction("Extend Index with Folder…", #selector(menuExtendFolder), "", target: self))
    indexMenu.addItem(menuAction("Add Folder or Project…", #selector(chooseFolder), "", target: self))
    indexMenu.addItem(.separator())
    indexMenu.addItem(menuAction("De-index Selected Folder", #selector(menuDeindexSelected), "", target: self))
    indexMenu.addItem(menuAction("De-index Folder…", #selector(menuDeindexFolder), "", target: self))
    indexMenu.addItem(menuAction("De-index Current Scope…", #selector(menuDeindexScope), "", target: self))
    indexMenu.addItem(.separator())
    indexMenu.addItem(menuAction("Switch Scope: Home", #selector(menuScopeHome), "1", target: self))
    indexMenu.addItem(menuAction("Switch Scope: Downloads", #selector(menuScopeDownloads), "2", target: self))
    indexMenu.addItem(menuAction("Switch Scope: Documents", #selector(menuScopeDocuments), "3", target: self))
    indexMenu.addItem(menuAction("Switch Scope: Applications", #selector(menuScopeApplications), "4", target: self))
    indexMenu.addItem(menuAction("Switch Scope: All (/)", #selector(menuScopeAll), "5", target: self))
    indexMenu.addItem(.separator())
    indexMenu.addItem(menuAction("Rebuild Current Index", #selector(menuRebuild), "r", modifiers: [.command, .shift], target: self))
    indexMenu.addItem(menuAction("Manage Indexes & Exclusions…", #selector(openSettings), "", target: self))
    indexItem.submenu = indexMenu; menu.addItem(indexItem)

    // Window menu
    let windowItem = NSMenuItem(), windowMenu = NSMenu(title: "Window")
    windowMenu.addItem(menuAction("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"))
    windowMenu.addItem(menuAction("Zoom", #selector(NSWindow.performZoom(_:))))
    windowMenu.addItem(.separator())
    windowMenu.addItem(menuAction("Switch Window / Popup", #selector(switchWindowMode), "", target: self))
    windowMenu.addItem(menuAction("Bring All to Front", #selector(NSApplication.arrangeInFront(_:))))
    windowItem.submenu = windowMenu; menu.addItem(windowItem)
    NSApp.windowsMenu = windowMenu

    // Help menu
    let helpItem = NSMenuItem(), helpMenu = NSMenu(title: "Help")
    helpMenu.addItem(menuAction("Keyboard Shortcuts", #selector(menuShowHelp), "/", target: self))
    helpMenu.addItem(menuAction("Action Panel", #selector(menuShowActions), "k", target: self))
    helpItem.submenu = helpMenu; menu.addItem(helpItem)
    NSApp.helpMenu = helpMenu

    NSApp.mainMenu = menu
  }

  func startSearchService() {
    guard serviceProcess?.isRunning != true, let fe = model.fePath else { return }
    // An existing service is shared, never terminated by this app.
    if FileManager.default.fileExists(atPath: SearchSocket.path + ".json") {
      if let data = try? Data(contentsOf: URL(fileURLWithPath: SearchSocket.path + ".json")),
         let info = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let pid = info["pid"] as? Int32, kill(pid, 0) == 0 { return }
    }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: fe)
    process.arguments = ["serve", "--socket", SearchSocket.path, "--parent"] + (model.autoUpdate ? ["--live"] : ["--idle-seconds", "1800"])
    process.standardOutput = FileHandle.nullDevice; process.standardError = FileHandle.nullDevice
    do { try process.run(); serviceProcess = process }
    catch { model.errorMessage = "Search service could not start: \(error.localizedDescription)" }
  }

  @objc func switchWindowMode() {
    model.windowMode.toggle()
    UserDefaults.standard.set(model.windowMode, forKey: "windowMode")
    model.recordInteraction("nav", trigger: model.windowMode ? "window" : "popup")
    applyWindowMode(); showPanel()
  }

  func applyWindowMode() {
    guard let panel else { return }
    panel.becomesKeyOnlyIfNeeded = false
    if model.windowMode {
      panel.styleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
      panel.titleVisibility = .visible; panel.titlebarAppearsTransparent = false
      panel.isMovableByWindowBackground = false
      panel.isFloatingPanel = false; panel.level = .normal; panel.hidesOnDeactivate = false
      panel.collectionBehavior = [.managed, .fullScreenAuxiliary]
      panel.setContentSize(NSSize(width: 960, height: 620)); panel.center()
    } else {
      panel.styleMask = [.nonactivatingPanel, .titled, .fullSizeContentView]
      panel.titleVisibility = .hidden; panel.titlebarAppearsTransparent = true
      panel.isMovableByWindowBackground = true
      panel.isFloatingPanel = true; panel.level = .floating
      panel.hidesOnDeactivate = ProcessInfo.processInfo.environment["FE_KEEP_VISIBLE"] != "1"
      panel.collectionBehavior = [.moveToActiveSpace]
      panel.setContentSize(NSSize(width: 640, height: 420)); panel.center()
    }
    panel.minSize = NSSize(width: 640, height: 420)
  }

  func applyDockVisibility() {
    NSApp.setActivationPolicy(model.showDockIcon ? .regular : .accessory)
  }

  func togglePanel() {
    if NSApp.isActive && panel?.isVisible == true && panel?.isOnActiveSpace == true {
      hidePanelWindow()
    } else { showPanel() }
  }

  func installStatusItem() {
    guard statusItem == nil else {return}
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    item.autosaveName="FindEverything.Search"
    item.isVisible=true
    let image=NSImage(systemSymbolName:"magnifyingglass.circle.fill",accessibilityDescription:"Find Everything")
    image?.isTemplate=true
    item.button?.image=image
    item.button?.toolTip = "Find Everything"
    let menu = NSMenu()
    let show = NSMenuItem(title: "Show Find Everything", action: #selector(showPanel), keyEquivalent: "")
    show.target = self; menu.addItem(show)
    let catchUp = NSMenuItem(title: "Smart Catch-Up Index", action: #selector(runSmartCatchUp), keyEquivalent: "")
    catchUp.target = self; menu.addItem(catchUp)
    let folder = NSMenuItem(title: "Add Folder or Project…", action: #selector(chooseFolder), keyEquivalent: "")
    folder.target = self; menu.addItem(folder)
    let settings = NSMenuItem(title: "Settings & De-index…", action: #selector(openSettings), keyEquivalent: "")
    settings.target = self; menu.addItem(settings)
    menu.addItem(.separator())
    let mode = NSMenuItem(title: "Switch Window / Popup", action: #selector(switchWindowMode), keyEquivalent: "")
    mode.target = self; menu.addItem(mode)
    menu.addItem(.separator())
    let quit = NSMenuItem(title: "Quit Find Everything", action: #selector(quitApp), keyEquivalent: "")
    quit.target = self; menu.addItem(quit)
    item.menu = menu
    statusItem = item
  }

  @objc func showAboutPanel() {
    let style = NSMutableParagraphStyle()
    style.alignment = .center
    style.lineSpacing = 3
    let credits = NSMutableAttributedString(
      string: "Made by SuperSynergy\n",
      attributes: [
        .font: NSFont.systemFont(ofSize: 12, weight: .semibold),
        .foregroundColor: NSColor.labelColor,
        .paragraphStyle: style,
      ]
    )
    credits.append(NSAttributedString(
      string: "Local-first file search for macOS\n",
      attributes: [
        .font: NSFont.systemFont(ofSize: 11),
        .foregroundColor: NSColor.secondaryLabelColor,
        .paragraphStyle: style,
      ]
    ))
    credits.append(NSAttributedString(
      string: "github.com/Supersynergy",
      attributes: [
        .font: NSFont.systemFont(ofSize: 11, weight: .medium),
        .link: URL(string: "https://github.com/Supersynergy")!,
        .paragraphStyle: style,
      ]
    ))
    credits.append(NSAttributedString(
      string: "  ·  ",
      attributes: [
        .font: NSFont.systemFont(ofSize: 11),
        .foregroundColor: NSColor.tertiaryLabelColor,
        .paragraphStyle: style,
      ]
    ))
    credits.append(NSAttributedString(
      string: "find-everything",
      attributes: [
        .font: NSFont.systemFont(ofSize: 11),
        .link: URL(string: "https://github.com/Supersynergy/find-everything")!,
        .paragraphStyle: style,
      ]
    ))
    NSApp.activate(ignoringOtherApps: true)
    NSApp.orderFrontStandardAboutPanel(options: [
      .credits: credits,
      .init(rawValue: "Copyright"): "© 2026 SuperSynergy · MIT License",
    ])
  }

  @objc func openSettings() { showPanel(); model.showOptions = true }
  @objc func runSmartCatchUp() { showPanel(); model.refreshScope(model.scope) }
  @objc func chooseFolder() { showPanel(); model.indexFolder() }
  @objc func menuExtendFolder() { showPanel(); model.extendWithFolder() }
  @objc func menuDeindexFolder() { showPanel(); model.deindexFolder() }
  @objc func menuDeindexSelected() { showPanel(); if let p = model.currentItem?.path { model.deindexFolder(p) } else { model.deindexFolder() } }
  @objc func menuDeindexScope() { showPanel(); model.deindexCurrentScope() }
  @objc func menuOpenSelected() { model.openSelection() }
  @objc func menuOpenFolder() { model.openSelectionFolder() }
  @objc func menuRevealInFinder() { model.revealSelection() }
  @objc func menuQuickLook() { model.performSelected(.preview) }
  @objc func menuOpenTerminal() { if let p = model.currentItem?.path { model.openTerminal(p) } }
  @objc func menuNewTab() {showPanel();model.newTab()}
  @objc func menuReopenTab() {showPanel();model.newTab(reopen:true)}
  @objc func menuCloseWindow() {
    if model.tabs.count>1 {model.closeTab(model.activeTab)} else {hidePanelWindow()}
  }
  @objc func menuCopyPaths() { model.copySelectionPaths() }
  @objc func menuCopyName() { model.copySelectionNames() }
  @objc func menuCopyDetails() { model.copySelectionDetails() }
  @objc func menuCopyShellPaths() { model.copySelectionShellPaths() }
  @objc func menuCopyMarkdown() { model.copySelectionMarkdownLinks() }
  @objc func menuCopyFiles() { model.copySelectionFiles() }
  @objc func menuSelectAllResults() { model.selectAllResults() }
  @objc func menuFocusSearch() { showPanel(); model.focusSearch(selectAll: true) }
  @objc func menuSearchInFolder() { model.performSelected(.folder) }
  @objc func menuToggleDetail() { model.showDetail.toggle() }
  @objc func menuToggleQuickFilters() { model.display.showQuickFilters.toggle() }
  @objc func menuToggleSortBar() { model.showSortBar.toggle() }
  @objc func menuToggleCompact() { model.display.compact.toggle() }
  @objc func menuToggleContents() { model.setIncludeFileContents(!model.includesFileContents) }
  @objc func menuToggleFavorites() { model.setQueryOption("favorites", SearchQueryOptions.value("favorites", in: model.query) == "true" ? nil : "true") }
  @objc func menuRefreshResults() { model.refreshResults() }
  @objc func menuStorageInspector() { showPanel(); model.showStorageInspector = true }
  @objc func menuPresetLargest() { showPanel(); model.query = "size:>100m sort:big"; model.onQueryChange(model.query, force: true) }
  @objc func menuPresetStale() { showPanel(); model.query = "dm:>90d sort:big"; model.onQueryChange(model.query, force: true) }
  @objc func menuPresetModels() { showPanel(); model.query = "type:model sort:big"; model.onQueryChange(model.query, force: true) }
  @objc func menuPresetToday() { showPanel(); model.query = "dm:today sort:new"; model.onQueryChange(model.query, force: true) }
  @objc func menuPresetPDFs() { showPanel(); model.query = "ext:pdf sort:new"; model.onQueryChange(model.query, force: true) }
  @objc func menuRebuild() { showPanel(); model.rebuild() }
  @objc func menuScopeHome() { showPanel(); model.selectScope(.home) }
  @objc func menuScopeDownloads() { showPanel(); model.selectScope(.downloads) }
  @objc func menuScopeDocuments() { showPanel(); model.selectScope(.documents) }
  @objc func menuScopeApplications() { showPanel(); model.selectScope(.applications) }
  @objc func menuScopeAll() { showPanel(); model.selectScope(.all) }
  @objc func menuShowHelp() { showPanel(); model.showHelpPanel() }
  @objc func menuShowActions() { showPanel(); model.showActions.toggle() }
  @objc func quitApp() { NSApp.terminate(nil) }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    showPanel()
    return true
  }

  func recordHotkeyStatus() {
    let data: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier,
      "registrationStatus": Int(hotkeyRegistration), "handlerStatus": Int(hotkeyHandlerStatus),
      "events": hotkeyEvents, "active": NSApp.isActive, "panelVisible": panel?.isVisible ?? false]
    do {
      try FileManager.default.createDirectory(at: FEDirs.support, withIntermediateDirectories: true)
      let url = FEDirs.support.appendingPathComponent("hotkey-status.json")
      try JSONSerialization.data(withJSONObject: data).write(to: url, options: .atomic)
      try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    } catch { NSLog("Find Everything hotkey diagnostics: %@", error.localizedDescription) }
  }

  // Carbon global hotkey: Option+Space
  func registerHotkey() {
    var spec = EventTypeSpec(
      eventClass: OSType(kEventClassKeyboard),
      eventKind: UInt32(kEventHotKeyPressed))
    hotkeyHandlerStatus = InstallEventHandler(GetApplicationEventTarget(), { _, _, _ -> OSStatus in
      Task { @MainActor in
        guard let app = AppDelegate.shared else { return }
        app.hotkeyEvents += 1
        app.togglePanel()
        app.recordHotkeyStatus()
      }
      return noErr
    }, 1, &spec, nil, &hotkeyHandler)
    let id = EventHotKeyID(signature: OSType(0x4645), id: 1) // 'FE'
    if hotkeyHandlerStatus == noErr {
      // Exclusive: without it macOS notifies every app that registered the same
      // combination, so ⌥Space opened Find Everything and the other launcher.
      hotkeyRegistration = RegisterEventHotKey(UInt32(kVK_Space), UInt32(optionKey), id,
                          GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &hotkeyRef)
    } else { hotkeyRegistration = hotkeyHandlerStatus }
    if hotkeyHandlerStatus != noErr || hotkeyRegistration != noErr {
      model.shortcutWarning = hotkeyRegistration == eventHotKeyExistsErr
        ? "⌥Space is already owned by another app. Free it there or open Find Everything from the menu bar icon."
        : "⌥Space is unavailable. Open Find Everything from the menu bar icon."
    }
    recordHotkeyStatus()
  }

  func applicationWillTerminate(_ notification: Notification) {
    model.saveTabs()
    model.saveStartupView()
    quickPreview.shutdown()
    model.stopIndexing()
    if serviceProcess?.isRunning == true { serviceProcess?.terminate() }
    if let hotkeyRef { UnregisterEventHotKey(hotkeyRef) }
    if let hotkeyHandler { RemoveEventHandler(hotkeyHandler) }
    if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
  }

  func applicationShouldTerminateAfterLastWindowClosed(
    _ s: NSApplication) -> Bool { false }
}

struct RootView: View {
  @EnvironmentObject var m: Model
  @Environment(\.colorScheme) var scheme
  var body: some View {
    Group {
      if m.setupNeeded { SetupView() } else { SearchView() }
    }
    .frame(minWidth: 640, maxWidth: .infinity, minHeight: 420, maxHeight: .infinity)
    .background(SearchPalette.forScheme(scheme).paper)
    .tint(SearchPalette.forScheme(scheme).accentText)
    .preferredColorScheme(m.display.colorScheme)
    .onChange(of:m.display.habitRanking) { _ in m.onQueryChange(m.query,force:true) }
    // The titled window already has rounded corners; rounding the content again draws a second corner under the title bar.
    .cornerRadius(m.windowMode ? 0 : 12)
    .shadow(radius: m.windowMode ? 0 : 20)
  }
}

extension Collection {
  subscript(safe i: Index) -> Element? {
    indices.contains(i) ? self[i] : nil
  }
}

MainActor.assumeIsolated {
  let app = NSApplication.shared
  let delegate = AppDelegate()
  app.delegate = delegate
  withExtendedLifetime(delegate) { app.run() }
}
