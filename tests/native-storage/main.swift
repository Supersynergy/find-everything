import AppKit
import Foundation

@main struct NativeStorage {
  @MainActor static func main() async throws {
    let app=NSApplication.shared;_ = app.setActivationPolicy(.prohibited)
    let model=SpaceInspectorModel(),exe=CommandLine.arguments[1]
    let root=FileManager.default.temporaryDirectory.appendingPathComponent("fe-native-space-"+UUID().uuidString)
    try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true)
    defer {try? FileManager.default.removeItem(at:root)}
    let nested=root.appendingPathComponent("nested");try FileManager.default.createDirectory(at:nested,withIntermediateDirectories:true)
    try Data("hello".utf8).write(to:nested.appendingPathComponent("fixture.txt"))
    let canonical=root.resolvingSymlinksInPath().path
    precondition(!model.running && model.report==nil,"Opening the tool does not start a scan")
    model.scan(executable:exe,root:canonical,mode:"tree",metric:"apparent",term:"",minSize:"",entryType:"any")
    await wait(model)
    guard let measured=model.report else {fatalError(model.error ?? "No native report")}
    precondition(measured.complete && measured.tree.files==1 && measured.tree.directories==2)
    precondition(measured.tree.children?.first?.children?.first?.name=="fixture.txt")
    model.scan(executable:exe,root:canonical,mode:"volume",metric:"allocated",term:"",minSize:"",entryType:"any")
    await wait(model)
    precondition((model.volume?.totalBytes ?? 0)>0,"Volume report reaches the UI model")
    model.scan(executable:exe,root:canonical,mode:"tree",metric:"allocated",term:"",minSize:"",entryType:"any")
    model.stop()
    precondition(!model.running)
    try await Task.sleep(nanoseconds:120_000_000)
    precondition(model.report==nil && model.volume != nil,"Stopped process may not publish over the current result")
    print("Storage inspector: no automatic scan, live CLI results, volume, nested tree and cancellation passed")
  }
  @MainActor static func wait(_ model:SpaceInspectorModel) async {
    let deadline=Date().addingTimeInterval(10)
    while model.running && Date()<deadline {try? await Task.sleep(nanoseconds:20_000_000)}
    precondition(!model.running)
  }
}
