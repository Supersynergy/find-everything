import AppKit
import Darwin
import Foundation
import Security
import SwiftUI

struct UninstallStore {
  struct Identity:Codable,Equatable {
    let device:Int32
    let inode:UInt64
    static func owned(_ url:URL) throws -> Identity {
      var info=stat()
      guard lstat(url.path,&info)==0 else {throw POSIXError(POSIXErrorCode(rawValue:errno) ?? .EIO)}
      guard info.st_uid==getuid(), (info.st_mode & S_IFMT) != S_IFLNK,
        url.resolvingSymlinksInPath().path==url.path else {throw issue("Not accessible or not owned by you: \(url.path)")}
      return Identity(device:info.st_dev,inode:info.st_ino)
    }
  }
  struct Row:Identifiable {
    let url:URL
    let group:AppLeftovers.Group?
    let identity:Identity?
    let detail:String
    var id:String {url.path}
  }
  struct Plan:Identifiable {
    let app:URL
    let rows:[Row]
    let notes:[String]
    var id:String {app.path}
  }
  struct Manifest:Codable,Identifiable {
    struct Entry:Codable {
      let original:URL
      var destination:URL?
      let identity:Identity
      var restored:Bool=false
    }
    let id:UUID
    let app:URL
    let date:Date
    var entries:[Entry]
    var pending:Bool {entries.contains{!$0.restored}}
  }
  struct Outcome {let manifest:Manifest;let issues:[String]}
  let home:URL
  let root:URL
  private let fm=FileManager.default

  init(home:URL = FileManager.default.homeDirectoryForCurrentUser) {
    self.home=home.resolvingSymlinksInPath()
    self.root=self.home.appendingPathComponent("Library/Application Support/Find Everything/Uninstalled",isDirectory:true)
  }
  static func issue(_ text:String) -> NSError {NSError(domain:"FindEverythingUninstall",code:1,userInfo:[NSLocalizedDescriptionKey:text])}
  static func eligible(_ raw:String) -> Bool {
    let url=URL(fileURLWithPath:raw).standardizedFileURL,p=url.path
    return raw.hasPrefix("/") && url.pathExtension.lowercased()=="app" &&
      !["/System","/Library","/usr","/bin","/sbin","/private/preboot"].contains{p.hasPrefix($0+"/")} && p != Bundle.main.bundleURL.path
  }
  func review(_ raw:String) throws -> Plan {
    guard Self.eligible(raw) else {throw Self.issue("Protected apps and Find Everything cannot be uninstalled here.")}
    let app=URL(fileURLWithPath:raw).standardizedFileURL
    let identity=try Identity.owned(app)
    guard let bundle=Bundle(url:app),let bundleID=bundle.bundleIdentifier,AppLeftovers.validID(bundleID) else {throw Self.issue("This is not an application bundle with a valid identifier.")}
    var code:SecStaticCode?, requirement:SecRequirement?, signing:CFDictionary?
    if SecStaticCodeCreateWithPath(app as CFURL,[],&code)==errSecSuccess,let code {
      if SecRequirementCreateWithString("anchor apple" as CFString,[],&requirement)==errSecSuccess,
         let requirement,SecStaticCodeCheckValidity(code,[],requirement)==errSecSuccess {
        throw Self.issue("Apple-signed apps cannot be uninstalled here.")
      }
      _=SecCodeCopySigningInformation(code,SecCSFlags(rawValue:kSecCSSigningInformation),&signing)
    }
    let info=signing as? [String:Any]
    let team=info?[kSecCodeInfoTeamIdentifier as String] as? String
    let entitlements=info?[kSecCodeInfoEntitlementsDict as String] as? [String:Any]
    let groups=Set(entitlements?["com.apple.security.application-groups"] as? [String] ?? [])
    var existing:[String:[String]]=[:],notes:[String]=[]
    for directory in ["Preferences/ByHost","LaunchAgents"] + (team != nil && !groups.isEmpty ? ["Group Containers"] : []) {
      do {existing[directory]=try fm.contentsOfDirectory(atPath:home.appendingPathComponent("Library/"+directory).path)}
      catch {if (error as NSError).code != NSFileReadNoSuchFileError {notes.append("Could not inspect ~/Library/\(directory)")}}
    }
    var rows=[Row(url:app,group:nil,identity:identity,detail:size(app))]
    for candidate in AppLeftovers.candidates(bundleID:bundleID,name:app.deletingPathExtension().lastPathComponent,teamID:team,home:home.path,entries:existing,appGroups:groups) {
      let url=URL(fileURLWithPath:candidate.path),p=url.path
      guard !root.path.hasPrefix(p+"/"),!p.hasPrefix(root.path+"/") else {continue}
      do {let item=try Identity.owned(url);rows.append(Row(url:url,group:candidate.group,identity:item,detail:size(url)))}
      catch let e as POSIXError where e.code == .ENOENT || e.code == .ENOTDIR {continue}
      catch {rows.append(Row(url:url,group:candidate.group,identity:nil,detail:"Not accessible · skipped"))}
    }
    return Plan(app:app,rows:rows,notes:notes)
  }
  private func size(_ url:URL) -> String {
    let keys:Set<URLResourceKey>=[.isDirectoryKey,.isSymbolicLinkKey,.fileSizeKey]
    guard let values=try? url.resourceValues(forKeys:keys) else {return "Size unavailable"}
    var bytes=values.fileSize ?? 0,limited=false,count=0
    let deadline=Date(timeIntervalSinceNow:0.18)
    if values.isDirectory==true {
      guard let walker=fm.enumerator(at:url,includingPropertiesForKeys:Array(keys),errorHandler:{_,_ in limited=true;return true}) else {return "Size unavailable"}
      for case let child as URL in walker {
        guard count<5000,Date()<deadline else {limited=true;break}
        count += 1
        guard let properties=try? child.resourceValues(forKeys:keys) else {limited=true;continue}
        if properties.isSymbolicLink != true,properties.isDirectory != true {bytes += properties.fileSize ?? 0}
      }
    }
    return (limited ? "At least " : "")+ByteCountFormatter.string(fromByteCount:Int64(bytes),countStyle:.file)
  }
  private func archive(_ manifest:Manifest) -> URL {root.appendingPathComponent(manifest.id.uuidString,isDirectory:true)}
  private func save(_ manifest:Manifest) throws {
    let directory=archive(manifest)
    _=try Identity.owned(directory)
    let file=directory.appendingPathComponent("manifest.json")
    try JSONEncoder().encode(manifest).write(to:file,options:.atomic)
  }
  func manifests() -> [Manifest] {
    guard (try? Identity.owned(root)) != nil else {return []}
    return (try? fm.contentsOfDirectory(atPath:root.path))?.compactMap{name in
      guard let id=UUID(uuidString:name),name==id.uuidString else {return nil}
      let folder=root.appendingPathComponent(name,isDirectory:true)
      guard (try? Identity.owned(folder)) != nil else {return nil}
      let file=folder.appendingPathComponent("manifest.json")
      guard (try? Identity.owned(file)) != nil,let size=(try? file.resourceValues(forKeys:[.fileSizeKey]))?.fileSize,size<4*1024*1024,
        let data=try? Data(contentsOf:file),let saved=try? JSONDecoder().decode(Manifest.self,from:data),saved.id==id,saved.pending else {return nil}
      return saved
    }.sorted{$0.date>$1.date} ?? []
  }
  private func createArchive(_ name:Manifest) throws {
    for dir in [home.appendingPathComponent("Library/Application Support",isDirectory:true),root.deletingLastPathComponent(),root,archive(name)] {
      if !fm.fileExists(atPath:dir.path) {try fm.createDirectory(at:dir,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])}
      _=try Identity.owned(dir)
    }
  }
  private func ensureParent(_ target:URL) throws {
    let parent=target.deletingLastPathComponent()
    if fm.fileExists(atPath:parent.path) {
      guard parent.resolvingSymlinksInPath().path==parent.path else {throw Self.issue("Original folder was replaced: \(parent.path)")};return
    }
    guard parent.path.hasPrefix(home.appendingPathComponent("Library").path+"/") else {throw Self.issue("Original folder no longer exists: \(parent.path)")}
    try ensureParent(parent)
    try fm.createDirectory(at:parent,withIntermediateDirectories:false)
  }
  private func move(_ from:URL,_ to:URL) throws {
    // Rename is atomic and exclusive: even a target created during restore is not overwritten.
    guard renamex_np(from.path,to.path,UInt32(RENAME_EXCL))==0 else {throw POSIXError(POSIXErrorCode(rawValue:errno) ?? .EIO)}
  }
  @MainActor static func recycle(_ url:URL) async throws -> URL {
    try await withCheckedThrowingContinuation {continuation in
      NSWorkspace.shared.recycle([url]) {recycled,error in
        if let destination=recycled[url] ?? recycled.first?.value {continuation.resume(returning:destination.standardizedFileURL)}
        else {continuation.resume(throwing:error ?? issue("Finder did not report where it moved \(url.lastPathComponent)."))}
      }
    }
  }
  @MainActor func uninstall(_ plan:Plan,selected:Set<String>,recycle:@MainActor (URL) async throws -> URL=UninstallStore.recycle) async throws -> Outcome {
    let rows=plan.rows.filter{$0.url==plan.app || selected.contains($0.id)}
    guard Self.eligible(plan.app.path),let expected=rows.first?.identity,try Identity.owned(plan.app)==expected else {throw Self.issue("The application changed since review. Open Uninstall again.")}
    let running=NSWorkspace.shared.runningApplications.filter{$0.bundleURL?.standardizedFileURL.path==plan.app.path}
    for app in running where !app.isTerminated {guard app.terminate() else {throw Self.issue("Quit \(plan.app.lastPathComponent) before uninstalling.")}}
    let deadline=Date(timeIntervalSinceNow:6)
    while running.contains(where:{!$0.isTerminated}) && Date()<deadline {try await Task.sleep(for:.milliseconds(125))}
    guard running.allSatisfy(\.isTerminated) else {throw Self.issue("The app is still running. Quit it and try again.")}
    var journal=Manifest(id:UUID(),app:plan.app,date:Date(),entries:[])
    try createArchive(journal)
    let work=rows.filter{$0.identity != nil}
    for (i,row) in work.enumerated() {
      let archived=row.group == .privateData ? archive(journal).appendingPathComponent("\(i)-"+row.url.lastPathComponent) : nil
      journal.entries.append(Manifest.Entry(original:row.url,destination:archived,identity:row.identity!))
    }
    try save(journal)
    var issues:[String]=[]
    for (i,row) in work.enumerated() {
      do {
        guard try Identity.owned(row.url)==journal.entries[i].identity else {throw Self.issue("Item changed since review")}
        if let destination=journal.entries[i].destination {try move(row.url,destination)}
        else {journal.entries[i].destination=try await recycle(row.url)}
      } catch {
        issues.append("\(row.url.path): \(error.localizedDescription)")
        // If Finder moved it without returning a destination, leave the recovery record pending.
        journal.entries[i].restored=(try? Identity.owned(row.url))==journal.entries[i].identity
        if i==0 {
          for remaining in work.indices.dropFirst() {journal.entries[remaining].restored=true}
          try save(journal);break
        }
      }
      do {try save(journal)} catch {issues.append("Could not update the archive manifest. Finder can put Trash items back. \(error.localizedDescription)");break}
    }
    return Outcome(manifest:journal,issues:issues)
  }
  func restore(_ journal:Manifest) throws -> Outcome {
    var journal=journal,issues:[String]=[]
    for i in journal.entries.indices where !journal.entries[i].restored {
      let row=journal.entries[i]
      do {
        if (try? Identity.owned(row.original))==row.identity {journal.entries[i].restored=true;try save(journal);continue}
        guard let from=row.destination else {throw Self.issue("Finder did not return a Trash location. Try Put Back in Finder.")}
        guard (row.original.path==journal.app.path && Self.eligible(row.original.path)) || row.original.path.hasPrefix(home.appendingPathComponent("Library").path+"/"),
          try Identity.owned(from)==row.identity else {throw Self.issue("Saved item is missing or no longer matches the original")}
        try ensureParent(row.original)
        try move(from,row.original);journal.entries[i].restored=true
        try save(journal)
      } catch {issues.append("\(row.original.path): \(error.localizedDescription)")}
    }
    return Outcome(manifest:journal,issues:issues)
  }
  @MainActor func trashArchive(_ manifest:Manifest) async throws {
    let folder=archive(manifest)
    _=try Identity.owned(folder)
    _=try await Self.recycle(folder)
  }
}

extension Model {
  func canUninstallApplication(_ path:String) -> Bool {UninstallStore.eligible(path)}
  func reviewUninstall(_ path:String) {
    guard !uninstallBusy,UninstallStore.eligible(path) else {return}
    uninstallBusy=true;uninstallNotice=nil
    Task {
      defer {uninstallBusy=false}
      do {uninstallPlan=try await Task.detached(priority:.userInitiated) {try UninstallStore().review(path)}.value}
      catch {actionError=error.localizedDescription}
    }
  }
  func uninstall(_ plan:UninstallStore.Plan,selected:Set<String>) {
    guard !uninstallBusy else {return}
    uninstallBusy=true;uninstallNotice=nil
    Task {
      defer {uninstallBusy=false}
      do {
        let result=try await UninstallStore().uninstall(plan,selected:selected)
        uninstallPlan=nil;restoreFromToast=result.manifest.pending ? result.manifest : nil
        uninstallNotice=result.issues.isEmpty ? nil : result.issues.joined(separator:"\n")
        if let notice=uninstallNotice {actionError=notice}
        else {showToast("Moved to Trash and archive")}
        await loadUninstalled();onQueryChange(query,force:true)
      } catch {uninstallNotice=error.localizedDescription}
    }
  }
  func loadUninstalled() async {uninstalled=await Task.detached {UninstallStore().manifests()}.value}
  func restoreUninstalled(_ manifest:UninstallStore.Manifest) {
    guard !uninstallBusy else {return}
    uninstallBusy=true;uninstallNotice=nil
    Task {
      defer {uninstallBusy=false}
      do {
        let result=try await Task.detached {try UninstallStore().restore(manifest)}.value
        restoreFromToast=nil
        if result.issues.isEmpty {showToast("Restored to original locations")}
        else {uninstallNotice=result.issues.joined(separator:"\n");actionError=uninstallNotice}
        await loadUninstalled();onQueryChange(query,force:true)
      } catch {uninstallNotice=error.localizedDescription}
    }
  }
  func trashUninstallArchive(_ manifest:UninstallStore.Manifest) {
    guard !uninstallBusy else {return}
    uninstallBusy=true;uninstallNotice=nil
    Task {
      defer {uninstallBusy=false}
      do {try await UninstallStore().trashArchive(manifest);restoreFromToast=nil;await loadUninstalled()}
      catch {uninstallNotice=error.localizedDescription}
    }
  }
}

struct AppUninstallView:View {
  @EnvironmentObject var m:Model
  @Environment(\.colorScheme) private var scheme
  let plan:UninstallStore.Plan
  @State private var selected:Set<String>
  init(plan:UninstallStore.Plan) {
    self.plan=plan
    _selected=State(initialValue:Set(plan.rows.filter{$0.group != nil && $0.identity != nil && !$0.url.path.contains("/Group Containers/")}.map(\.id)))
  }
  var body:some View {
    let palette=SearchPalette.forScheme(scheme)
    VStack(alignment:.leading,spacing:12) {
      Text("Uninstall \(plan.app.deletingPathExtension().lastPathComponent)?").font(.title2.weight(.semibold))
      Text("Find Everything asks the app to quit. The app and junk go to the Trash. Private data goes into a separate archive that survives emptying the Trash.")
        .foregroundStyle(palette.muted).fixedSize(horizontal:false,vertical:true)
      ScrollView {
        VStack(alignment:.leading,spacing:8) {
          if let app=plan.rows.first {Text("Application").fontWeight(.semibold);fileRow(app)}
          group(.junk)
          group(.privateData)
          ForEach(plan.notes,id:\.self){Text($0).foregroundStyle(palette.muted)}
          if let notice=m.uninstallNotice {Text(notice).foregroundStyle(palette.muted).textSelection(.enabled)}
        }.frame(maxWidth:.infinity,alignment:.leading)
      }.frame(minHeight:125,maxHeight:310)
      Divider()
      HStack(spacing:8) {
        Text("Dedicated uninstallers:").foregroundStyle(palette.muted)
        Link("AppCleaner (free)",destination:URL(string:"https://freemacsoft.net/appcleaner/")!)
        Link("Pearcleaner (on hold)",destination:URL(string:"https://github.com/alienator88/Pearcleaner")!)
          .help("Homebrew: brew install --cask pearcleaner")
      }.font(.caption)
      HStack {
        Spacer()
        if m.uninstallBusy {ProgressView().controlSize(.small)}
        Button("Cancel",role:.cancel) {m.uninstallPlan=nil}
        Button("Move to Trash and Archive") {m.uninstall(plan,selected:selected)}
          .buttonStyle(.borderedProminent)
      }.disabled(m.uninstallBusy)
    }.padding(20).frame(width:600).background(palette.paper).foregroundStyle(palette.text)
      .interactiveDismissDisabled(m.uninstallBusy)
  }
  @ViewBuilder private func group(_ group:AppLeftovers.Group) -> some View {
    let rows=plan.rows.filter{$0.group==group}
    if !rows.isEmpty {
      Divider()
      Text(group.rawValue).fontWeight(.semibold)
      if group == .privateData {Text("May contain settings or personal files. Shared group data is not selected by default.").font(.caption).foregroundStyle(.secondary)}
      ForEach(rows) {row in
        Toggle(isOn:Binding(get:{selected.contains(row.id)},set:{if $0 {selected.insert(row.id)} else {selected.remove(row.id)}})) {fileRow(row)}
          .disabled(row.identity==nil || m.uninstallBusy)
      }
    }
  }
  private func fileRow(_ row:UninstallStore.Row) -> some View {
    HStack(alignment:.top) {
      Text(row.url.path).lineLimit(2).truncationMode(.middle).help(row.url.path)
      Spacer(minLength:6)
      Text(row.detail).font(.caption).foregroundStyle(.secondary).fixedSize()
    }.font(.callout)
  }
}

struct UninstalledSettings:View {
  @EnvironmentObject var m:Model
  @State private var confirmation:UninstallStore.Manifest?
  var body:some View {
    VStack(alignment:.leading,spacing:10) {
      Text("Uninstalled apps").fontWeight(.semibold)
      Text("Restore moves saved items back without replacing files. If the Trash has been emptied, only archived private data can be restored.")
        .font(.caption).foregroundStyle(.secondary)
      if m.uninstalled.isEmpty {Text("No uninstall archives.").foregroundStyle(.secondary)}
      ForEach(m.uninstalled) {manifest in
        HStack {
          VStack(alignment:.leading,spacing:2) {
            Text(manifest.app.lastPathComponent).fontWeight(.medium)
            Text(manifest.date.formatted(date:.abbreviated,time:.shortened)).font(.caption).foregroundStyle(.secondary)
          }
          Spacer()
          Button("Restore") {m.restoreUninstalled(manifest)}
          Button("Delete archive…") {confirmation=manifest}
        }.disabled(m.uninstallBusy)
      }
      if let notice=m.uninstallNotice {Text(notice).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)}
    }.task {await m.loadUninstalled()}
      .confirmationDialog("Move this archive and its private data to the Trash?",isPresented:Binding(get:{confirmation != nil},set:{if !$0 {confirmation=nil}}),titleVisibility:.visible) {
        if let manifest=confirmation {Button("Move Archive to Trash",role:.destructive) {m.trashUninstallArchive(manifest)}}
      }
  }
}
