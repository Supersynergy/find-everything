// Model-level regressions run in an invisible process with no external input.
import AppKit
import Foundation
import SwiftUI

@main struct NativeModelTests {
  @MainActor static func main() async throws {
    let app=NSApplication.shared
    if CommandLine.arguments.dropFirst()==["--ax-filter-fixture"] {try runAXFilterFixture(app);return}
    _ = app.setActivationPolicy(.prohibited)
    func reply(_ paths:[String],snapshot:String?,total:Int) throws -> SearchReply {
      var json:[String:Any]=["paths":paths,"coverage":["matched":total]]
      if let snapshot {json["snapshotId"]=snapshot}
      return try JSONDecoder().decode(SearchReply.self,from:JSONSerialization.data(withJSONObject:json))
    }

    // The installed app kept Home selected even though only other saved scopes existed.
    // Inject only the bounded CLI response; exercise the real index-loading path.
    let previousScope=UserDefaults.standard.object(forKey:"scope")
    defer {if let previousScope {UserDefaults.standard.set(previousScope,forKey:"scope")} else {UserDefaults.standard.removeObject(forKey:"scope")}}
    let startup=Model()
    startup.scope = .home
    var inventory="""
      [{"name":"home","paths":["/fixture/home"],"stale":false,"exists":false},
       {"name":"downloads","paths":["/fixture/downloads"],"stale":false,"exists":true},
       {"name":"everything","paths":["/fixture"],"stale":false,"exists":true}]
      """
    startup.testRunTool={args in
      precondition(args == ["indexes","--json"],"Loading saved scopes must never scan folders")
      return inventory
    }
    await startup.loadIndexes()
    precondition(startup.scope.rawValue=="everything","Startup must use the existing combined index instead of unindexed Home")
    precondition(UserDefaults.standard.string(forKey:"scope")=="everything","The recovered startup scope must survive relaunch")
    startup.scope = .downloads
    await startup.loadIndexes()
    precondition(startup.scope == .downloads,"Keep the user's existing saved index")
    startup.scope=FEScope(rawValue:"removed")!
    await startup.loadIndexes()
    precondition(startup.scope.rawValue=="everything","A removed scope must fall back to an existing snapshot")
    inventory="""
    [{"name":"home","paths":["/fixture/home"],"stale":false,"exists":false},
     {"name":"downloads","paths":["/fixture/downloads"],"stale":false,"exists":true},
     {"name":"everything","paths":["/fixture"],"stale":false,"exists":false}]
    """
    startup.scope = .home
    await startup.loadIndexes()
    precondition(startup.scope == .downloads,"A configured but missing combined index must not be selected")
    var serviceStarts=0
    startup.ensureSearchService={serviceStarts += 1}
    startup.testSeed(paths:["/old-result"],query:"missing-index",snapshot:"old",selection:IndexSet(integer:0),lead:0,total:1)
    startup.scope = .home
    startup.onQueryChange(startup.query,force:true)
    precondition(startup.needsIndex && startup.scope == .home && !startup.searching && serviceStarts==0,"An explicit missing scope must not silently switch, scan or start a search")
    precondition(startup.errorMessage?.contains("Home has no saved index") == true && startup.resultCount==0 && startup.currentItem==nil,"Missing scopes need an actionable empty state, not stale results")
    let directPath=FileManager.default.temporaryDirectory.appendingPathComponent("fe-index-path-\(UUID().uuidString)")
    try Data().write(to:directPath)
    defer {try? FileManager.default.removeItem(at:directPath)}
    startup.query=directPath.path;startup.onQueryChange(startup.query,force:true)
    precondition(startup.currentItem?.path==directPath.path && startup.errorMessage==nil && serviceStarts==0,"Direct paths must remain usable without an index")
    inventory="[]"
    startup.scope = .home
    await startup.loadIndexes()
    precondition(startup.scope == .home && startup.needsIndex,"An empty inventory must not invent a saved index")
    inventory="[{\"name\":\"project\",\"paths\":[\"/fixture/project\"],\"stale\":true,\"exists\":true}]"
    await startup.loadIndexes()
    precondition(startup.scope.rawValue=="project" && !startup.needsIndex,"An older existing custom snapshot remains searchable")
    var rebuilt=false
    startup.scope = .home
    startup.testRunTool={args in
      if args == ["index","--index","home","--progress-json"] {rebuilt=true;return ""}
      precondition(args == ["indexes","--json"] && rebuilt)
      return "[{\"name\":\"home\",\"paths\":[\"/fixture/home\"],\"stale\":false,\"exists\":true}]"
    }
    startup.rebuild()
    for _ in 0..<1000 where startup.indexing {await Task.yield()}
    startup.testCancelSearch()
    precondition(rebuilt && !startup.indexing && !startup.needsIndex && startup.scope == .home,"Explicit indexing must reload availability before searching again")
    print("Index startup: existing fallback, persistence, explicit missing scopes, direct paths and rebuild recovery pass")

    let errors=Model()
    errors.testFetchSearch={throw NSError(domain:"fixture",code:1,userInfo:[NSLocalizedDescriptionKey:"Fixture search failed"])}
    errors.testSeed(paths:["/old.app"],query:"type:app",snapshot:"old",selection:IndexSet(integer:0),lead:0,total:1)
    errors.query="type:doc spot"
    errors.onQueryChange(errors.query,force:true)
    await errors.testWaitForSearch()
    precondition(errors.items.isEmpty && errors.resultCount==0 && errors.currentItem==nil)
    precondition(errors.errorMessage=="Fixture search failed" && errors.actionError==nil)
    errors.errorMessage=nil
    errors.testSeed(paths:["/keep.pdf"],query:"type:doc",snapshot:"saved",selection:IndexSet(integer:0),lead:0,total:1)
    errors.onQueryChange(errors.query,preserveSelection:true,force:true)
    await errors.testWaitForSearch()
    precondition(errors.currentItem?.path=="/keep.pdf" && errors.selectedRows==IndexSet(integer:0))
    precondition(errors.errorMessage==nil && errors.actionError==nil && errors.liveNote.contains("Fixture search failed"))

    let settling=Model()
    let bounded=try JSONDecoder().decode(SearchReply.self,from:Data(#"{"paths":["/new.pdf"],"coverage":{"matched":null},"provisional":true,"complete":false}"#.utf8))
    var phases:[Bool]=[]
    settling.testFetchPhase={_,preview in
      phases.append(preview)
      if preview {return bounded}
      throw NSError(domain:"fixture",code:2,userInfo:[NSLocalizedDescriptionKey:"Exact search failed"])
    }
    settling.testSeed(paths:["/old.pdf"],query:"old",snapshot:"old",selection:IndexSet(integer:0),lead:0,total:1)
    settling.query="new";settling.onQueryChange(settling.query,force:true)
    precondition(settling.items.isEmpty && settling.currentItem==nil,"Typing must drop the old list before the next reply")
    await settling.testWaitForSearch()
    precondition(phases==[true,false] && settling.currentItem?.path=="/new.pdf" && settling.resultIsProvisional)
    precondition(settling.totalMatches==nil && settling.errorMessage?.contains("Exact search failed")==true)
    settling.query="other";settling.testFetchPhase={_,_ in
      try JSONDecoder().decode(SearchReply.self,from:Data(#"{"paths":[],"coverage":{"matched":null},"lookupUnavailable":"prepare","complete":false}"#.utf8))
    }
    settling.onQueryChange(settling.query,force:true);await settling.testWaitForSearch()
    precondition(settling.items.isEmpty && settling.emptySearchMessage=="Fast lookup needs preparation")
    var obsoleteRequests=0
    settling.testFetchPhase={_,preview in
      obsoleteRequests += 1
      if preview {return bounded}
      settling.query="typed while search was running"
      return try reply(["/obsolete.pdf"],snapshot:"obsolete",total:1)
    }
    settling.query="obsolete";settling.onQueryChange(settling.query,force:true);await settling.testWaitForSearch()
    precondition(obsoleteRequests==2 && !settling.showingCurrentResults && settling.currentItem==nil)
    precondition(!settling.items.contains{$0.path=="/obsolete.pdf"})
    settling.testFetchPhase={_,_ in try JSONDecoder().decode(SearchReply.self,from:Data(#"{"paths":[],"coverage":{"matched":0},"complete":true}"#.utf8))}
    settling.onQueryChange(settling.query,force:true);await settling.testWaitForSearch()
    precondition(settling.emptySearchMessage=="No matches")
    settling.testSeed(paths:["/first.pdf","/chosen.pdf"],query:"preview",snapshot:"bounded",selection:IndexSet(integer:1),lead:1,total:2,provisional:true)
    settling.testFetchPhase={_,_ in try reply(["/chosen.pdf","/first.pdf"],snapshot:"complete",total:2)}
    settling.onQueryChange(settling.query,preserveSelection:true,force:true);await settling.testWaitForSearch()
    precondition(settling.currentItem?.path=="/chosen.pdf" && settling.selectedRows==IndexSet(integer:0))
    settling.testSeed(paths:["/first.pdf","/gone.pdf"],query:"preview",snapshot:"next-bounded",selection:IndexSet(integer:1),lead:1,total:2,provisional:true)
    settling.onQueryChange(settling.query,preserveSelection:true,force:true);await settling.testWaitForSearch()
    precondition(settling.currentItem==nil && settling.selectedRows.isEmpty,"A missing explicit preview selection must never turn into another file")

    var sawPreviewPublished=false
    settling.testFetchPhase={_,preview in
      if preview {return bounded}
      sawPreviewPublished = !settling.searching && settling.resultIsProvisional && settling.items.map(\.path) == ["/new.pdf"] && settling.emptySearchMessage != "Searching…"
      return try reply(["/new.pdf"],snapshot:"newest-exact",total:1)
    }
    settling.query="sort:new";settling.onQueryChange(settling.query,force:true);await settling.testWaitForSearch()
    precondition(sawPreviewPublished && !settling.searching && !settling.resultIsProvisional && settling.totalMatches==1 && settling.items.map(\.path)==["/new.pdf"],"sort:new preview must clear Searching… before the exact follow-up")

    // The delegate must publish matching rows before the next run-loop tick.
    let fast=Model(),field=NSTextField(string:"")
    let input=SearchInput.Coordinator(fast)
    func typeName(_ value:String) {
      field.stringValue=value
      input.controlTextDidChange(Notification(name:NSControl.textDidChangeNotification,object:field))
    }
    var limits:[Int]=[]
    fast.testFetchPhase={query,preview in
      limits.append(fast.testLastLimit)
      if query=="sort:new" {
        if preview {return bounded}
        return try reply(["/new.pdf","/new-note.pdf","/other.txt"],snapshot:"full",total:3)
      }
      if preview {
        return try JSONDecoder().decode(SearchReply.self,from:Data(#"{"paths":["/new-second.pdf"],"coverage":{"matched":1500},"complete":true}"#.utf8))
      }
      return try reply(["/new-second.pdf","/new-note.pdf"],snapshot:"refined",total:2)
    }
    typeName("sort:new")
    precondition(fast.searching && fast.emptySearchMessage.isEmpty && fast.currentItem==nil)
    await fast.testWaitForSearch()
    precondition(limits==[48,1000] && fast.items.count==3)
    typeName("new")
    precondition(fast.items.map(\.path)==["/new.pdf","/new-note.pdf"] && fast.canInteractWithResults && fast.totalMatches==nil)
    typeName("new-")
    precondition(!fast.searching && fast.resultIsProvisional && fast.currentItem?.path=="/new-note.pdf" && fast.items.count==1)
    fast.select(0,trigger:.keyboard)
    fast.onQueryChange(fast.query) // SwiftUI binding replay must not drop the keyboard selection.
    await fast.testWaitForSearch()
    precondition(limits==[48,1000,48,1000] && fast.selected==1 && fast.currentItem?.path=="/new-note.pdf")
    typeName("sort:new")
    precondition(fast.items.count==3 && fast.currentItem?.path=="/new.pdf" && fast.resultIsProvisional && !fast.searching)
    fast.scope = fast.scope == .downloads ? .home : .downloads
    fast.onQueryChange(fast.query)
    precondition(fast.items.isEmpty && fast.currentItem==nil,"A first screen must never cross index scopes")
    fast.testCancelSearch()
    fast.testFetchPhase=nil

    do {
      let suite="fe-tabs-"+UUID().uuidString
      let defaults=UserDefaults(suiteName:suite)!
      defer {defaults.removePersistentDomain(forName:suite)}
      let t=Model(displayDefaults:defaults),apps="in:/System/Applications/ type:app"
      t.scope = .applications
      let first=t.activeTab,calculator="/System/Applications/Calculator.app"
      t.testFetchPhase={q,_ in
        let paths=q.hasPrefix(apps) ? ["/System/Applications/Books.app",calculator] : ["/Fonts/Test.ttf"]
        return try reply(paths,snapshot:"tab:"+q,total:paths.count)
      }
      t.query=apps+" sort:name";t.onQueryChange(t.query);await t.testWaitForSearch()
      precondition(t.testLastLimit==48)
      t.query=apps+" Calculator";t.onQueryChange(t.query)
      precondition(t.canInteractWithResults && t.items.map(\.path)==[calculator] && t.resultIsProvisional)
      t.query="in:/Other/ type:app Calculator";t.onQueryChange(t.query)
      precondition(t.items.isEmpty && t.currentItem==nil,"Changed folder must not borrow a hit")
      t.query=apps+" Calculator";t.onQueryChange(t.query)
      precondition(t.currentItem?.path==calculator && t.canInteractWithResults,"Canceled refinements must still reuse their original folder")
      t.query=apps+" sort:name";t.onQueryChange(t.query);await t.testWaitForSearch()
      t.select(1,trigger:.keyboard)
      t.newTab()
      precondition(t.query.isEmpty && t.tabs.count==2 && t.inputFocus == .search)
      t.scope = .documents;t.query="ext:ttf sort:big";t.onQueryChange(t.query);await t.testWaitForSearch()
      let second=t.activeTab
      t.switchTab(first)
      precondition(t.query==apps+" sort:name" && t.scope == .applications && t.inputFocus == .search)
      precondition(t.currentItem?.path==calculator && t.canInteractWithResults,"Return to selected result synchronously")
      await t.testWaitForSearch()
      precondition(t.currentItem?.path==calculator)
      t.closeTab(second)
      precondition(t.activeTab==first && t.tabs.count==1)
      t.newTab(reopen:true)
      precondition(t.activeTab==second && t.query=="ext:ttf sort:big" && t.scope == .documents)
      t.testCancelSearch()
      precondition(defaults.data(forKey:SearchSession.key)==nil)
      t.saveTabs()
      let restored=Model(displayDefaults:defaults);restored.restoreTabs()
      precondition(restored.tabs.count==2 && restored.activeTab==second && restored.query==t.query && restored.scope == .documents)
      precondition(restored.tabs.allSatisfy{$0.selection==nil})
      t.display.rememberHistory=false;t.saveTabs()
      precondition(defaults.data(forKey:SearchSession.key)==nil)
      var phases:[Bool]=[]
      t.testFetchPhase={_,preview in
        phases.append(preview)
        if preview {return try JSONDecoder().decode(SearchReply.self,from:Data(#"{"paths":[],"lookupUnavailable":"busy","complete":false}"#.utf8))}
        return try reply(["/Fonts/Found.ttf"],snapshot:"available",total:1)
      }
      t.query="Found";t.onQueryChange(t.query);await t.testWaitForSearch()
      precondition(phases==[true,false] && t.currentItem?.path=="/Fonts/Found.ttf" && t.canInteractWithResults)
      print("Busy lookup: one bounded recovery, no empty final screen")
      print("Search tabs: synchronous filtered hit, scope isolation, selection, reopen, restore, privacy pass")
    }

    let fm=FileManager.default
    let home=fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("fe-uninstall-\(UUID())",isDirectory:true)
    try fm.createDirectory(at:home,withIntermediateDirectories:false)
    defer {try? fm.removeItem(at:home)}
    let appURL=home.appendingPathComponent("Fixture Test App.app")
    let contents=appURL.appendingPathComponent("Contents")
    let fixtureID="org.fixture.example"
    let junk=home.appendingPathComponent("Library/Caches/"+fixtureID)
    let privateFile=home.appendingPathComponent("Library/Preferences/"+fixtureID+".plist")
    let trash=home.appendingPathComponent("Fixture Trash")
    for folder in [contents,junk,privateFile.deletingLastPathComponent(),trash] {try fm.createDirectory(at:folder,withIntermediateDirectories:true)}
    let info:[String:Any]=["CFBundleIdentifier":fixtureID,"CFBundlePackageType":"APPL","CFBundleName":"Fixture Test App"]
    try PropertyListSerialization.data(fromPropertyList:info,format:.xml,options:0).write(to:contents.appendingPathComponent("Info.plist"))
    try Data("private content".utf8).write(to:privateFile)
    let uninstallStore=UninstallStore(home:home)
    let plan=try uninstallStore.review(appURL.path)
    precondition(plan.rows.map(\.url.path).sorted()==[appURL.path,junk.path,privateFile.path].sorted())
    let moved=try await uninstallStore.uninstall(plan,selected:Set(plan.rows.map(\.id)),recycle:{url in
      let target=trash.appendingPathComponent(url.lastPathComponent)
      try fm.moveItem(at:url,to:target);return target
    })
    precondition(moved.issues.isEmpty && !fm.fileExists(atPath:appURL.path) && !fm.fileExists(atPath:privateFile.path) && !fm.fileExists(atPath:junk.path))
    precondition(uninstallStore.manifests().map(\.id)==[moved.manifest.id])
    let archived=moved.manifest.entries.first{$0.original==privateFile}!.destination!
    precondition(archived.path.hasPrefix(uninstallStore.root.path))
    try Data("new file".utf8).write(to:privateFile)
    let collision=try uninstallStore.restore(moved.manifest)
    let collisionContents=try String(contentsOf:privateFile,encoding:.utf8)
    precondition(collision.issues.count==1 && collisionContents=="new file" && fm.fileExists(atPath:archived.path))
    try fm.moveItem(at:privateFile,to:home.appendingPathComponent("new file preserved"))
    let restored=try uninstallStore.restore(collision.manifest)
    let privateContents=try String(contentsOf:privateFile,encoding:.utf8)
    precondition(restored.issues.isEmpty && privateContents=="private content" && fm.fileExists(atPath:appURL.path) && fm.fileExists(atPath:junk.path))
    precondition(uninstallStore.manifests().isEmpty && !UninstallStore.eligible("/System/Applications/Calendar.app"))
    print("Uninstall fixture: journal, archive, Trash mapping, conflict refusal and restore pass")

    let changed=Model()
    changed.testSeed(paths:["/a.mp3","/b.mp3"],query:"music",snapshot:"old",selection:IndexSet([0,1]),lead:1,total:1001)
    let changedPage=try reply(["/wrong.mp3"],snapshot:"new",total:1001)
    precondition(!changed.testAcceptPage(changedPage,offset:1000))
    precondition(changed.testSnapshot=="old" && changed.selectedRows==IndexSet([0,1]))
    precondition(changed.cachedResult(at:0)?.path=="/a.mp3" && changed.cachedResult(at:1)?.path=="/b.mp3")
    precondition(changed.testRefreshDeferred,"A changed snapshot must never rebind selected indexes")

    let prefetch=Model()
    prefetch.testSeed(paths:["/a.mp3","/b.mp3"],query:"sort:new",snapshot:"old",selection:IndexSet(integer:0),lead:0,total:2001)
    var prefetchRestarted=false
    prefetch.testFetchPhase={_,_ in prefetchRestarted=true;return try reply(["/x.mp3"],snapshot:"new",total:2001)}
    let stalePrefetch=try reply(["/offscreen.mp3"],snapshot:"new",total:2001)
    precondition(!prefetch.testAcceptPage(stalePrefetch,offset:1000))
    precondition(!prefetch.searching && prefetch.testSnapshot=="old" && !prefetchRestarted,"An offscreen prefetch snapshot mismatch must not restart the search")

    let large=Model()
    large.testSeed(paths:(0..<1000).map{"/doc-\($0)"},query:"doc",snapshot:"large",selection:IndexSet(integer:0),lead:0,total:1_401_484)
    var pages=0
    large.testFetchPhase={_,_ in
      pages+=1
      return try reply(["/doc-1000"],snapshot:"large",total:1_401_484)
    }
    large.requestResults(0..<40)
    precondition(!large.testPaging,"The first viewport must not schedule distant pages")
    large.requestResults(960..<990)
    await large.testWaitForPage()
    precondition(pages==1 && large.cachedResult(at:1000)?.path=="/doc-1000","Fetch one adjacent page near the boundary")
    large.onQueryChange(large.query,preserveSelection:true,force:true)
    large.requestResults(2000..<2020)
    precondition(!large.testPaging,"Background pages must not race a foreground refresh")
    large.testCancelSearch()

    let background=Model()
    background.testSeed(paths:["/a.mp3","/b.mp3"],query:"music",snapshot:"old",selection:IndexSet([0,1]),lead:1,total:2)
    background.onQueryChange(background.query,preserveSelection:true,force:true)
    precondition(background.testRefreshDeferred && background.selectedRows==IndexSet([0,1]))
    precondition(background.cachedResult(at:0)?.path=="/a.mp3" && background.cachedResult(at:1)?.path=="/b.mp3")
    background.selectRows(IndexSet(integer:0),lead:0)
    precondition(!background.testRefreshDeferred,"Refreshing resumes when multi-selection ends")
    background.testCancelSearch()
    let explicitRefresh=Model()
    explicitRefresh.testSeed(paths:["/a.mp3","/b.mp3"],query:"music",snapshot:"old",selection:IndexSet([0,1]),lead:1,total:2)
    explicitRefresh.onQueryChange(explicitRefresh.query,preserveSelection:true,force:true)
    explicitRefresh.refreshDeferredResults()
    precondition(!explicitRefresh.selectionRefreshPaused && explicitRefresh.selectionNeedsConfirmation && explicitRefresh.selectedRows.isEmpty)
    explicitRefresh.testCancelSearch()

    let duringRefresh=Model()
    duringRefresh.testSeed(paths:["/a.mp3","/b.mp3","/c.mp3"],query:"music",snapshot:"old",selection:IndexSet([0,1]),lead:1,total:3)
    let refreshed=try reply(["/c.mp3","/b.mp3","/a.mp3"],snapshot:"new",total:3)
    precondition(duringRefresh.testPublishRefresh(refreshed,initialSelection:IndexSet(integer:0),initialLead:0))
    precondition(duringRefresh.selectedRows==IndexSet([1,2]) && duringRefresh.cachedResult(at:1)?.path=="/b.mp3" && duringRefresh.cachedResult(at:2)?.path=="/a.mp3")
    let missingDuringRefresh=Model()
    missingDuringRefresh.testSeed(paths:["/a.mp3","/b.mp3"],query:"music",snapshot:"old",selection:IndexSet([0,1]),lead:1,total:2)
    let changedResults=try reply(["/other.mp3","/b.mp3"],snapshot:"new",total:2)
    precondition(!missingDuringRefresh.testPublishRefresh(changedResults,initialSelection:IndexSet(integer:0),initialLead:0))
    precondition(missingDuringRefresh.testRefreshDeferred && missingDuringRefresh.testSnapshot=="old" && missingDuringRefresh.selectedRows==IndexSet([0,1]))
    let movedSingle=Model()
    movedSingle.testSeed(paths:["/a.mp3","/b.mp3","/c.mp3"],query:"music",snapshot:"old",selection:IndexSet(integer:1),lead:1,total:3)
    let reorderedSingle=try reply(["/b.mp3","/c.mp3","/a.mp3"],snapshot:"new",total:3)
    precondition(movedSingle.testPublishRefresh(reorderedSingle,initialSelection:IndexSet(integer:0),initialLead:0))
    precondition(movedSingle.currentItem?.path=="/b.mp3" && movedSingle.selected==0)

    let preview=Model()
    preview.testSeed(paths:["/a.mp3","/b.mp3","/c.mp3"],query:"music",snapshot:"old",selection:IndexSet([0,1]),lead:1,total:3,provisional:true)
    let exact=try reply(["/c.mp3","/b.mp3","/a.mp3"],snapshot:"new",total:3)
    precondition(preview.testPublishExactPreview(exact))
    precondition(preview.selectedRows==IndexSet([1,2]) && preview.selected==1)
    precondition(preview.cachedResult(at:1)?.path=="/b.mp3" && preview.cachedResult(at:2)?.path=="/a.mp3")
    let partial=Model()
    partial.testSeed(paths:["/a.mp3","/b.mp3"],query:"music",snapshot:"old",selection:IndexSet([0,1]),lead:1,total:2,provisional:true)
    let missing=try reply(["/b.mp3","/different.mp3"],snapshot:"new",total:2)
    precondition(!partial.testPublishExactPreview(missing))
    precondition(partial.testRefreshDeferred && partial.resultIsProvisional && partial.testSnapshot=="old")
    precondition(partial.cachedResult(at:0)?.path=="/a.mp3" && partial.selectedRows==IndexSet([0,1]))
    let missingSingle=Model()
    missingSingle.testSeed(paths:["/a.mp3"],query:"music",snapshot:"old",selection:IndexSet(integer:0),lead:0,total:1,provisional:true)
    let noLongerPresent=try reply(["/different.mp3"],snapshot:"new",total:1)
    precondition(missingSingle.testPublishExactPreview(noLongerPresent))
    precondition(missingSingle.selectionNeedsConfirmation && missingSingle.selectedRows.isEmpty && missingSingle.currentItem==nil)
    missingSingle.performSelected(.open)
    precondition(missingSingle.actionError != nil && !missingSingle.testPendingQuickAction,"Missing selected files must not be opened or queued")

    let paging=Model()
    paging.testSeed(paths:["/a.mp3"],query:"music",snapshot:"same",selection:IndexSet([0,1000]),lead:1000,total:1001)
    var previewChanges=0
    paging.selectionDidChange={previewChanges += 1}
    let page=try reply(["/b.mp3"],snapshot:"same",total:1001)
    precondition(paging.testAcceptPage(page,offset:1000))
    precondition(previewChanges==0 && paging.selectedRows==IndexSet([0,1000]))

    let delegate=AppDelegate(),model=delegate.model
    model.testSeed(paths:[],query:"nothing found",snapshot:"empty",selection:IndexSet(),lead:0,total:0)
    var openedWeb:String?
    model.testWebAction={openedWeb=$0}
    let enter=NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:[],timestamp:0,windowNumber:0,context:nil,characters:"\r",charactersIgnoringModifiers:"\r",isARepeat:false,keyCode:36)!
    precondition(delegate.handleKey(enter) && openedWeb=="nothing found","Enter on a settled empty search must use the web fallback")
    openedWeb=nil;model.searching=true
    precondition(delegate.handleKey(enter) && openedWeb==nil,"Pending searches must not open the web")
    model.searching=false;model.errorMessage="Search unavailable"
    precondition(delegate.handleKey(enter) && openedWeb==nil,"A failed search must not trigger the web fallback")
    model.errorMessage=nil
    model.testSeed(paths:["/a.mp3","/b.mp3"],query:"music",snapshot:"focus",selection:IndexSet([0,1]),lead:1,total:2)
    var selectedSearch=false
    model.inputFocus = .results;model.focusSearchField={selectedSearch=$0}
    delegate.preparePanelFocus();delegate.focusPanelSearch()
    precondition(selectedSearch && model.inputFocus == .search && model.selectedRows==IndexSet([0,1]),"Reopening must select the search text, not all result rows")
    selectedSearch=false;model.inputFocus = .results;delegate.focusPanelSearch()
    precondition(!selectedSearch,"A later user focus change must not be overwritten")

    // ⌘⌫ edits the line while the caret is in the search field; in the
    // results it still moves the selected file to the Trash.
    model.testSeed(paths:["/a.mp3","/b.mp3"],query:"music",snapshot:"clear",selection:IndexSet(integer:0),lead:0,total:2)
    model.inputFocus = .search
    var trashed:[String]=[]
    model.testTrashAction={trashed.append($0)}
    func key(_ code:UInt16,_ flags:NSEvent.ModifierFlags,_ chars:String) -> NSEvent {
      NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:flags,timestamp:0,windowNumber:0,context:nil,characters:chars,charactersIgnoringModifiers:chars,isARepeat:false,keyCode:code)!
    }
    do {
      let appTabs=AppDelegate(),m=appTabs.model
      m.testFetchPhase={_,_ in try reply([],snapshot:"empty",total:0)}
      m.query="sort:new";m.onQueryChange(m.query)
      precondition(appTabs.handleKey(key(17,[.command],"t")) && m.query.isEmpty && m.tabs.count==2)
      m.query="ext:ttf";m.onQueryChange(m.query)
      precondition(appTabs.handleKey(key(48,[.control],"\t")) && m.query=="sort:new")
      precondition(appTabs.handleKey(key(48,[.control,.shift],"\t")) && m.query=="ext:ttf")
      precondition(appTabs.handleKey(key(13,[.command],"w")) && m.tabs.count==1 && m.query=="sort:new")
      precondition(appTabs.handleKey(key(17,[.command,.shift],"T")) && m.tabs.count==2 && m.query=="ext:ttf")
      precondition(m.inputFocus == .search)
      m.testCancelSearch()
      print("Tab shortcuts: new, cycle both directions, close, reopen and focus pass")
    }
    let savedView=model.viewOptions
    model.viewOptions.includeFileContents=false
    model.testSeed(paths:["/a.mp3"],query:"video sort:new ext:mp4",snapshot:"scope",selection:IndexSet(integer:0),lead:0,total:1)
    model.inputFocus = .results
    precondition(delegate.handleKey(key(34,[.command,.shift],"I")))
    precondition(model.includesFileContents && model.query=="video sort:new ext:mp4" && model.inputFocus == .search)
    precondition(delegate.handleKey(key(34,[.command,.shift],"I")))
    precondition(!model.includesFileContents && model.query=="video sort:new ext:mp4" && model.inputFocus == .search)
    model.viewOptions=savedView
    model.testCancelSearch()
    model.testSeed(paths:["/a.mp3","/b.mp3"],query:"music",snapshot:"clear",selection:IndexSet(integer:0),lead:0,total:2)
    model.inputFocus = .search
    let cmdBackspace=key(51,[.command],"\u{7f}")
    precondition(delegate.handleKey(cmdBackspace),"⌘⌫ must be handled while typing")
    precondition(model.query.isEmpty && trashed.isEmpty,"⌘⌫ while typing must clear the line, not trash the selection")
    precondition(model.inputFocus == .search,"Clearing must keep the caret in the search field")
    model.testFetchPhase={query,_ in
      precondition(query=="music")
      return try reply(["/a.mp3","/b.mp3"],snapshot:"restored",total:2)
    }
    precondition(delegate.handleKey(key(6,[.command],"z")) && model.query=="music","⌘Z must bring a cleared query back")
    await model.testWaitForSearch()
    model.testFetchPhase=nil
    model.inputFocus = .results
    precondition(delegate.handleKey(cmdBackspace) && trashed==["/a.mp3"],"⌘⌫ in the results must still move the file to the Trash")
    model.testCancelSearch()
    model.testSeed(paths:["/a.mp3","/b.mp3","/c.mp3"],query:"music",snapshot:"home",selection:IndexSet(integer:1),lead:1,total:3)
    model.inputFocus = .search
    precondition(!delegate.handleKey(key(115,[],"")),"Home must stay text navigation while the caret is in the search field")
    model.inputFocus = .results
    precondition(delegate.handleKey(key(115,[],"")) && model.selected==0,"Home in the results must jump to the first row")

    let filter=Model()
    filter.testSeed(paths:["/a.wav","/b.flac"],query:"ext:mp3",snapshot:"filter",selection:IndexSet([0,1]),lead:1,total:2)
    let host=NSHostingView(rootView:ColumnFilterRow(column:.type).environmentObject(filter))
    let window=NSWindow(contentRect:NSRect(x:0,y:0,width:700,height:160),styleMask:[.titled],backing:.buffered,defer:false)
    window.contentView=host;host.layoutSubtreeIfNeeded()
    settleUI()
    guard let field=descendants(host).compactMap({$0 as? NSTextField}).first(where:{$0.isEditable}) else {fatalError("Filter text field not found")}
    precondition(field.stringValue=="mp3")
    filter.filterSelectionTypes()
    for _ in 0..<1000 where SearchQueryOptions.value("ext",in:filter.query) != "flac;wav" {await Task.yield()}
    precondition(SearchQueryOptions.value("ext",in:filter.query)=="flac;wav")
    filter.testCancelSearch()
    settleUI()
    precondition(field.stringValue=="flac;wav","An open type-filter field must follow an external filter change")
    guard let presets=descendants(host).compactMap({$0 as? NSScrollView}).first else {fatalError("Preset list not found")}
    let actions=descendants(host).compactMap{$0 as? NSButton}.filter{!$0.isDescendant(of:presets)}
    precondition(actions.count==2 && actions[0].isEnabled,"Expected Apply and Clear controls")
    actions[0].performClick(nil)
    precondition(SearchQueryOptions.value("ext",in:filter.query)=="flac;wav","Apply must not restore the old filter")
    filter.testCancelSearch()
    try await verifyCreatedFilterJourney()
    let now=Date(timeIntervalSince1970:1_800_000_000)
    precondition(relTime(now.addingTimeInterval(-3601),now:now)=="1h 0m")
    precondition(relTime(now.addingTimeInterval(-7000),now:now)=="1h 56m")
    precondition(relTime(now.addingTimeInterval(180),now:now)=="future")

    // Regression: clicking into SearchView from an inactive window or while results
    // were focused must accept first mouse, never drag by background in window mode,
    // never steal focus back to the table, and keep provisional preview rows clickable.
    let clickDelegate=AppDelegate()
    let clickModel=clickDelegate.model
    clickModel.ensureSearchService={}
    clickModel.testSeed(paths:["/tmp/alpha.pdf","/tmp/sub/beta.txt"],query:"alpha",snapshot:"snap-1",selection:IndexSet(integer:0),lead:0,total:2,provisional:true)
    clickModel.searching=true
    precondition(clickModel.canInteractWithResults,"Provisional preview results must remain immediately clickable while exact count finishes")
    clickModel.query="changed-unfetched"
    precondition(!clickModel.canInteractWithResults,"Stale rows for an outdated query must never accept clicks")
    clickModel.testSeed(paths:["/tmp/alpha.pdf","/tmp/sub/beta.txt"],query:"alpha",snapshot:"snap-1",selection:IndexSet(integer:0),lead:0,total:2,provisional:false)

    let clickPanel=KeyPanel(contentRect:NSRect(x:0,y:0,width:960,height:620),styleMask:[.titled,.closable,.resizable,.fullSizeContentView],backing:.buffered,defer:false)
    clickDelegate.panel=clickPanel
    AppDelegate.shared=clickDelegate
    clickModel.windowMode=true
    clickDelegate.applyWindowMode()
    precondition(!clickPanel.isMovableByWindowBackground && !clickPanel.becomesKeyOnlyIfNeeded,"Window mode must not hijack toolbar/input clicks for background dragging")
    let searchHost=NSHostingView(rootView:SearchView().environmentObject(clickModel))
    clickPanel.contentView=searchHost
    searchHost.layoutSubtreeIfNeeded()
    settleUI()
    guard let searchField=descendants(searchHost).compactMap({$0 as? NSTextField}).first(where:{$0.isEditable}),
          let resultsTable=descendants(searchHost).compactMap({$0 as? NSTableView}).first else {
      fatalError("SearchView controls not mounted")
    }
    precondition(searchField.acceptsFirstMouse(for:nil) && resultsTable.acceptsFirstMouse(for:nil),"Both search input and results table must accept first-mouse clicks")
    clickModel.focusResults()
    settleUI()
    precondition(clickModel.resultFocused,"Expected results focus before clicking search input")
    // Simulate clicking directly into the search field while results were focused
    _ = clickPanel.makeFirstResponder(searchField)
    NotificationCenter.default.post(name:NSWindow.didBecomeKeyNotification,object:clickPanel)
    settleUI()
    precondition(clickModel.inputFocus == .search && (clickPanel.firstResponder is NSText || clickPanel.firstResponder === searchField),"didBecomeKey and table updates must never steal focus out of the clicked search input")
    searchField.stringValue="alph"
    searchField.delegate?.controlTextDidChange?(Notification(name:NSControl.textDidChangeNotification,object:searchField))
    precondition(clickModel.items.map(\.path)==["/tmp/alpha.pdf"] && clickModel.canInteractWithResults && !clickModel.searching)
    precondition(clickModel.inputFocus == .search && (clickPanel.firstResponder is NSText || clickPanel.firstResponder === searchField))
    clickModel.testCancelSearch()
    clickModel.searchInFolder("/tmp/sub/beta.txt")
    precondition(SearchQueryOptions.unquoted(SearchQueryOptions.value("in",in:clickModel.query))=="/tmp/sub/","Folder drill-down must restrict search to containing directory")
    clickPanel.contentView=nil

    print("Native model: snapshot safety, preserved selections, preview paging, focus, click-in, folder drill-down, web fallback and filter synchronization pass")
  }
  @MainActor static func runAXFilterFixture(_ app:NSApplication) throws {
    precondition(AXIsProcessTrusted(),"Live fixture requires existing Accessibility permission")
    let suite="fe-ax-filters-"+UUID().uuidString
    let defaults=UserDefaults(suiteName:suite)!
    defer {defaults.removePersistentDomain(forName:suite)}
    let model=Model(displayDefaults:defaults);model.query="fixture report"
    let result=try JSONDecoder().decode(SearchReply.self,from:Data(#"{"paths":[],"complete":true,"coverage":{"matched":0}}"#.utf8))
    model.testFetchPhase={_,_ in result}
    let window=NSWindow(contentRect:NSRect(x:0,y:0,width:840,height:180),styleMask:[.titled,.closable],backing:.buffered,defer:false)
    window.title="Find Everything AX filter fixture";window.center()
    window.contentView=NSHostingView(rootView:VStack {QuickFilterBar();SearchInput(color:.primary).frame(height:28)}.environmentObject(model))
    _ = app.setActivationPolicy(.accessory)
    window.hidesOnDeactivate=false
    DispatchQueue.main.async {app.activate();window.makeKeyAndOrderFront(nil)}
    print("AX filter fixture ready (pid \(ProcessInfo.processInfo.processIdentifier))");fflush(stdout)
    withExtendedLifetime(window) {app.run()}
  }
  @MainActor static func verifyCreatedFilterJourney() async throws {
    let suite="fe-native-filters-"+UUID().uuidString
    let defaults=UserDefaults(suiteName:suite)!
    defer {defaults.removePersistentDomain(forName:suite)}
    let window=NSWindow(contentRect:NSRect(x:0,y:0,width:820,height:240),styleMask:[.titled],backing:.buffered,defer:false)
    defer {window.contentView=nil}
    func mount(_ body:some View)->NSView {
      let host=NSHostingView(rootView:body);window.contentView=host;host.layoutSubtreeIfNeeded();settleUI();return host
    }
    func edit(_ field:NSTextField,_ text:String) {
      precondition(window.makeFirstResponder(field),"The hosted native input must receive the edit")
      guard let editor=field.currentEditor() as? NSTextView else {fatalError("Native field editor not mounted")}
      editor.insertText(text,replacementRange:NSRange(location:0,length:editor.string.utf16.count))
      settleUI()
    }
    func buttons(_ view:NSView)->[NSButton] {descendants(view).compactMap{$0 as? NSButton}}
    func press(_ button:NSButton) {
      precondition(button.isEnabled,"The native control must be enabled")
      button.performClick(nil);settleUI()
    }
    let result=try JSONDecoder().decode(SearchReply.self,from:Data(#"{"paths":[],"complete":true,"coverage":{"matched":0}}"#.utf8))
    let model=Model(displayDefaults:defaults);model.query="Q4 Invoice dm:7d"
    model.testFetchPhase={_,_ in result}
    let editor=mount(ColumnFilterRow(column:.modified,attribute:.dc).environmentObject(model))
    let field=descendants(editor).compactMap{$0 as? NSTextField}.first{$0.isEditable}!
    let scroll=descendants(editor).compactMap{$0 as? NSScrollView}.first!
    let controls=buttons(editor).filter{!$0.isDescendant(of:scroll)}
    precondition(controls.count==2)
    edit(field,"4h");press(controls[0])
    precondition(SearchQueryOptions.value("dc",in:model.query)=="4h")
    edit(field,"2w");press(controls[0])
    precondition(SearchQueryOptions.value("dc",in:model.query)=="2w" && SearchQueryOptions.value("dm",in:model.query)=="7d")
    var saved=false
    let form=mount(SaveCurrentFiltersForm {saved=true}.environmentObject(model))
    let name=descendants(form).compactMap{$0 as? NSTextField}.first{$0.isEditable}!
    let formControls=buttons(form)
    precondition(formControls.count==2 && !formControls[1].isEnabled)
    edit(name,"Recent invoices");press(formControls[1])
    precondition(saved && model.display.customFilters.count==1)
    model.testCancelSearch()
    let reloaded=Model(displayDefaults:UserDefaults(suiteName:suite)!);reloaded.query="Q4 Invoice"
    var requests:[String]=[]
    reloaded.testFetchPhase={query,_ in requests.append(query);return result}
    precondition(reloaded.display.customFilters.first?.tokens==["dm:7d","dc:2w"])
    let savedFilter=reloaded.display.customFilters[0]
    let savedChip=mount(QuickFilterControl(m:reloaded,filters:reloaded.query,chip:savedFilter.chip,custom:savedFilter,short:false,hovered:false).buttonStyle(.bordered).environmentObject(reloaded))
    let savedControls=buttons(savedChip);precondition(savedControls.count==1)
    press(savedControls[0])
    await reloaded.testWaitForSearch()
    precondition(requests.last=="dm:7d dc:2w Q4 Invoice")
    let activeChip=mount(ActiveQueryFilterChip(m:reloaded,attribute:.dc,value:"2w",short:false,edit:{},closeEditor:{}).buttonStyle(.bordered).environmentObject(reloaded))
    let activeControls=buttons(activeChip);precondition(activeControls.count==2)
    press(activeControls[1])
    precondition(reloaded.query=="dm:7d Q4 Invoice")
    let search=mount(SearchView().environmentObject(reloaded))
    let input=descendants(search).compactMap{$0 as? NSTextField}.first{$0.isEditable}!
    edit(input,"dm:7d Q4 Invoice receipt")
    await reloaded.testWaitForSearch()
    precondition(requests.last=="dm:7d Q4 Invoice receipt" && SearchQueryOptions.value("dc",in:reloaded.query)==nil)
    precondition(DisplayPreferences.load(defaults).customFilters.first?.tokens==["dm:7d","dc:2w"])
    precondition(!window.isVisible && !NSApp.isActive)
    print("Native filters: Added, edited, saved, reloaded, applied, removed, and typed in hosted AppKit controls")
  }
  @MainActor static func settleUI() {RunLoop.current.run(until:Date(timeIntervalSinceNow:0.15))}
  @MainActor static func descendants(_ view:NSView)->[NSView] {
    [view]+view.subviews.flatMap{descendants($0)}
  }
}
