import AppKit
import Foundation

@main struct NativeContentTests {
  @MainActor static func main() async throws {
    _ = NSApplication.shared.setActivationPolicy(.prohibited)
    let model = Model()
    model.autoUpdate = false
    model.ensureSearchService = {}
    var calls: [[String]] = []
    model.testRunTool = { args in
      calls.append(args)
      precondition(args.first == "content", "Content preparation must not rebuild or traverse the filesystem")
      if args[1] == "clear" { return "{\"cleared\":true}" }
      return calls.count == 1 ? "{\"indexed\":1,\"skipped\":0,\"pending\":1}" : "{\"indexed\":2,\"skipped\":1,\"pending\":0}"
    }
    model.prepareContents()
    precondition(model.indexing)
    for _ in 0..<4000 { await Task.yield(); if !model.indexing { break } }
    model.testCancelSearch()
    precondition(!model.indexing && model.errorMessage == nil && calls.count == 2)
    precondition(calls.allSatisfy { $0.contains("--max-files") && $0.contains("--seconds") })
    model.prepareContents(clear: true)
    for _ in 0..<4000 { await Task.yield(); if !model.indexing { break } }
    model.testCancelSearch()
    precondition(calls.count == 3 && calls[2][1] == "clear" && !model.indexing)
    model.prepareContents(ocr:true)
    for _ in 0..<4000 { await Task.yield(); if !model.indexing { break } }
    model.testCancelSearch()
    precondition(calls.last!.contains("--ocr") && calls.last!.contains("--ocr-pages"))
    calls.removeAll()
    model.testRunTool = { args in
      calls.append(args);precondition(args.first == "compact")
      return calls.count == 1 ? "{\"rows\":1,\"resumable\":true}" : "{\"rows\":2,\"resumable\":false}"
    }
    model.compactSavedIndex()
    for _ in 0..<4000 { await Task.yield(); if !model.indexing { break } }
    model.testCancelSearch()
    precondition(calls.count == 2 && !model.indexing)
    let sync = Model()
    sync.ensureSearchService = {}
    func seed() {
      sync.testSeed(paths:["/a.txt","/b.txt"],query:"content:comet",snapshot:"old",selection:IndexSet(0...1),lead:0,total:2)
    }
    func catchUp(_ text: String) async {
      sync.testRunTool = { args in
        precondition(args.first == "catch-up")
        return #"{"recorded":0,"contents":\#(text)}"#
      }
      sync.smartCatchUp()
      for _ in 0..<4000 where sync.backgroundSyncing { await Task.yield() }
      precondition(!sync.backgroundSyncing)
    }
    seed()
    await catchUp(#"{"processed":0}"#)
    precondition(!sync.testRefreshDeferred)
    await catchUp(#"{"processed":1}"#)
    precondition(sync.testRefreshDeferred && sync.selectedRows == IndexSet(0...1))
    await catchUp(#"{"error":"locked"}"#)
    precondition(sync.errorMessage?.contains("locked") == true)
    await catchUp(#"{"pending":1}"#)
    precondition(sync.toast.contains("incomplete"))

    let folder = FEScope(rawValue:"reports")!
    sync.scope = folder
    for prepared in [false, true] {
      seed()
      sync.scopeInfos["reports"] = ScopeInfo(name:"reports",paths:["/private/tmp"],count:2,stale:false,exists:true)
      calls.removeAll()
      sync.testRunTool = { args in
        calls.append(args)
        if args.first == "extend" { return "{}" }
        if args.first == "indexes" { return #"[{"name":"reports","paths":["/private/tmp"],"exists":true,"stale":false}]"# }
        if args[1] == "status" { return prepared ? #"{"exists":true}"# : #"{"exists":false}"# }
        precondition(args[1] == "refresh" && args.contains("--seconds") && args.contains("--max-files"))
        return #"{"pending":1}"#
      }
      sync.backgroundSyncing = true
      sync.refreshScope(folder)
      precondition(!sync.indexing && calls.isEmpty)
      sync.backgroundSyncing = false
      sync.refreshScope(folder)
      for _ in 0..<4000 where sync.indexing { await Task.yield() }
      precondition(!sync.indexing && sync.testRefreshDeferred && calls.count == (prepared ? 4 : 3))
      if prepared { precondition(sync.toast.contains("incomplete")) }
    }
    let retained = SearchQueryOptions.replacingText("name:notes", in: "content:\"quarterly revenue\" old")
    precondition(retained.contains("content:\"quarterly revenue\"") && !retained.contains(" old"))
    model.testRunTool = { _ in throw NSError(domain: "fixture", code: 1, userInfo: [NSLocalizedDescriptionKey: "Fixture extraction failed"]) }
    model.prepareContents()
    for _ in 0..<4000 { await Task.yield(); if !model.indexing { break } }
    model.testCancelSearch()
    precondition(!model.indexing && model.errorMessage?.contains("Fixture extraction failed") == true)
    print("Document contents: explicit bounded preparation/resume, clear, retained query filter and failure recovery pass; no real files indexed")
  }
}
