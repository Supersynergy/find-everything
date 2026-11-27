import AppKit
import SwiftUI

struct SpaceRow: Decodable, Identifiable {
  let path:String
  let name:String
  let kind:String
  let apparentBytes:Int64
  let allocatedBytes:Int64?
  let files:Int
  let directories:Int
  let partial:Bool
  let children:[SpaceRow]?
  let omittedChildren:Int?
  var id:String {path}
  var isDirectory:Bool {kind=="directory"}
  func bytes(_ metric:String)->Int64 {metric=="allocated" ? (allocatedBytes ?? apparentBytes) : apparentBytes}
  func descendant(_ path:String)->SpaceRow? {
    if self.path==path {return self}
    for child in children ?? [] {if let result=child.descendant(path) {return result}}
    return nil
  }
}
struct SpaceReport: Decodable {
  struct Bucket:Decodable, Identifiable {
    let `extension`:String;let files:Int;let apparentBytes:Int64;let allocatedBytes:Int64?
    var id:String {`extension`}
  }
  struct Duplicate:Decodable, Identifiable {
    let paths:[String];let copies:Int;let apparentDuplicateBytes:Int64
    var id:String {paths.first ?? ""}
  }
  struct Skip:Decodable {
    let hidden:Int;let device:Int;let virtualOrCloud:Int;let unreadable:Int;let vanished:Int
    var total:Int {hidden+device+virtualOrCloud+unreadable+vanished}
  }
  let mode:String;let metric:String;let tree:SpaceRow;let complete:Bool;let visited:Int;let matched:Int
  let stopReason:String?;let duplicateReason:String?;let skips:Skip
  let rows:[SpaceRow];let extensions:[Bucket];let duplicates:[Duplicate];let readBytes:Int64
}
struct SpaceVolume:Decodable {
  let totalBytes:Int64;let availableBytes:Int64;let usedBytes:Int64;let freeBytes:Int64
}

@MainActor final class SpaceInspectorModel: ObservableObject {
  @Published private(set) var report:SpaceReport?
  @Published private(set) var volume:SpaceVolume?
  @Published private(set) var running=false
  @Published private(set) var error:String?
  private var process:Process?
  private var generation=0

  func scan(executable:String?,root:String,mode:String,metric:String,term:String,minSize:String,entryType:String) {
    guard !running,let executable else {if executable==nil {error="Find Everything CLI is missing."};return}
    guard root.hasPrefix("/") else {error="Choose an absolute folder path.";return}
    generation += 1; let run=generation
    let child=Process(),out=Pipe(),err=Pipe()
    child.executableURL=URL(fileURLWithPath:executable)
    child.arguments=["space",mode,root,"--json"]
    if mode != "volume" {child.arguments! += ["--metric",metric,"--seconds","15","--max-entries","100000"]}
    if mode=="find" || mode=="top" {
      child.arguments! += ["--type",entryType]
      if !term.isEmpty {child.arguments! += ["--name",term]}
      if !minSize.isEmpty {child.arguments! += ["--min-size",minSize]}
    }
    if mode=="duplicates" && !minSize.isEmpty {child.arguments! += ["--min-size",minSize]}
    child.standardInput=FileHandle.nullDevice;child.standardOutput=out;child.standardError=err
    do {try child.run()}catch {self.error=error.localizedDescription;return}
    error=nil;running=true;process=child
    DispatchQueue.global(qos:.utility).async {
      var data=Data()
      while true {
        let next=out.fileHandleForReading.availableData
        if next.isEmpty {break}
        if data.count+next.count>12*1024*1024 {
          if child.isRunning {child.terminate()}
          break
        }
        data.append(next)
      }
      let diagnostics=err.fileHandleForReading.readDataToEndOfFile().prefix(1024)
      child.waitUntilExit()
      let payload=data,rc=child.terminationStatus
      let failure=String(decoding:diagnostics,as:UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines)
      Task { @MainActor in
        guard self.generation==run else {return}
        self.running=false;self.process=nil
        guard rc==0 else {self.error=failure.isEmpty ? "Storage check stopped (exit \(rc))." : failure;return}
        do {
          if mode=="volume" {self.volume=try JSONDecoder().decode(SpaceVolume.self,from:payload);self.report=nil}
          else {self.report=try JSONDecoder().decode(SpaceReport.self,from:payload);self.volume=nil}
        }catch {self.error="Unexpected storage report: \(error.localizedDescription)"}
      }
    }
    DispatchQueue.main.asyncAfter(deadline:.now()+21){[weak self,weak child] in
      guard let self,self.generation==run,child?.isRunning==true else {return}
      self.stop()
      self.error="Time limit reached. Try a smaller local folder."
    }
  }
  func stop() {
    generation += 1
    if let task=process,task.isRunning {task.terminate()}
    process=nil;running=false
  }
}

struct SpaceInspector: View {
  let executable:String?
  @Environment(\.dismiss) private var dismiss
  @StateObject private var model=SpaceInspectorModel()
  @State private var root:String
  @State private var mode="tree"
  @State private var metric="allocated"
  @State private var term=""
  @State private var minSize=""
  @State private var entryType="any"
  @State private var treeView="tree"
  @State private var selection:String?
  @State private var focusPath:String?
  @FocusState private var pathFocused:Bool
  init(executable:String?,initialRoot:String) {
    self.executable=executable;_root=State(initialValue:initialRoot)
  }
  private let modes=[("tree","Folders"),("top","Largest"),("find","Find"),("extensions","Types"),("duplicates","Duplicates"),("volume","Volume")]
  private func label(_ size:Int64)->String {ByteCountFormatter.string(fromByteCount:size,countStyle:.file)}
  private func run(){
    model.scan(executable:executable,root:(root as NSString).expandingTildeInPath,mode:mode,metric:metric,term:term,minSize:minSize,entryType:mode=="top" && entryType=="any" ? "file" : entryType)
  }

  var body:some View {
    VStack(alignment:.leading,spacing:12) {
      HStack {
        Label("Storage Inspector",systemImage:"internaldrive").font(.title2.weight(.semibold))
        Spacer()
        Button("Done"){dismiss()}.keyboardShortcut(.cancelAction)
      }
      HStack {
        TextField("Folder path",text:$root).focused($pathFocused).onSubmit{if !model.running {run()}}
          .accessibilityLabel("Folder path")
        Button("Choose Folder…") {
          let panel=NSOpenPanel();panel.canChooseDirectories=true;panel.canChooseFiles=false
          if panel.runModal() == .OK,let url=panel.url {root=url.path}
        }
        if model.running {Button("Stop",action:model.stop)}
        else {Button("Analyze",action:run).keyboardShortcut(.defaultAction)}
      }
      HStack {
        Picker("Mode",selection:$mode){ForEach(modes,id:\.0){Text($0.1).tag($0.0)}}.pickerStyle(.segmented)
        Picker("Bytes",selection:$metric){Text("On disk").tag("allocated");Text("Logical").tag("apparent")}.fixedSize()
      }.disabled(model.running)
      if mode=="find" || mode=="top" || mode=="duplicates" {
        HStack {
          if mode=="find" || mode=="top" {
            TextField("Filter file or folder name",text:$term)
            Picker("Type",selection:$entryType){Text("Any").tag("any");Text("Files").tag("file");Text("Folders").tag("directory")}.fixedSize()
          }
          TextField("Min. size (e.g. 20MiB)",text:$minSize).frame(width:175)
        }
      }
      if mode=="duplicates" {Text("Explicit content read, up to 64 MiB per scan. Nothing is deleted.").font(.caption).foregroundStyle(.secondary)}
      if model.running {ProgressView("Measuring selected folder…").controlSize(.small)}
      if let error=model.error {Text(error).foregroundStyle(.red).font(.callout)}
      if let volume=model.volume {
        GroupBox("Volume space") {
          VStack(alignment:.leading,spacing:6) {
            Text("\(label(volume.availableBytes)) available · \(label(volume.totalBytes)) total")
            ProgressView(value:Double(volume.usedBytes),total:Double(max(1,volume.totalBytes)))
            Text("\(label(volume.usedBytes)) used · \(label(volume.freeBytes)) free including reserved space").font(.caption).foregroundStyle(.secondary)
          }.padding(8)
        }.frame(maxHeight:.infinity,alignment:.top)
      }else if let report=model.report {reportBody(report)}
      else {
        VStack(spacing:8){
          Image(systemName:"chart.bar.xaxis").font(.system(size:30)).foregroundStyle(.secondary)
          Text("Choose a folder, then Analyze.").font(.headline)
          Text("No search index, background scan or file changes.").foregroundStyle(.secondary)
        }.frame(maxWidth:.infinity,maxHeight:.infinity)
      }
    }.padding(18).frame(minWidth:700,idealWidth:810,minHeight:470,idealHeight:550)
      .onDisappear{model.stop()}
      .onChange(of:model.report?.tree.path) { _ in selection=nil;focusPath=nil }
  }

  @ViewBuilder private func reportBody(_ report:SpaceReport)->some View {
    let measured=report.metric=="allocated" && report.tree.allocatedBytes==nil ? "apparent" : report.metric
    HStack {
      Text(label(report.tree.bytes(measured))).font(.title3.weight(.semibold))
      Text("\(report.tree.files) files · \(report.tree.directories) folders · \(report.visited) checked").foregroundStyle(.secondary)
      Spacer()
      if !report.complete {
        Label("Partial result",systemImage:"exclamationmark.triangle")
          .help(report.stopReason ?? report.duplicateReason ?? "Some paths were unavailable or changed.")
      }
    }
    if measured != report.metric {Text("Allocated size unavailable; showing logical bytes.").font(.caption).foregroundStyle(.secondary)}
    if report.skips.total>0 {Text("\(report.skips.total) entries skipped (scope or access).").font(.caption).foregroundStyle(.secondary)}
    if report.mode=="tree" {
      HStack {
        Picker("View",selection:$treeView){Text("Tree").tag("tree");Text("Treemap").tag("map")}.pickerStyle(.segmented).frame(width:180)
        if focusPath != nil {Button("Scan Root"){focusPath=nil}}
        Spacer()
        if let selection {
          if report.tree.descendant(selection)?.isDirectory==true {
            Button("Analyze This Folder") {root=selection;mode="tree";if !model.running {run()}}.disabled(model.running)
          }
          Button("Show in Finder"){NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath:selection)])}
        }
      }
      let shown=focusPath.flatMap{report.tree.descendant($0)} ?? report.tree
      if treeView=="map" {treemap(shown,metric:measured)}
      else {
        List(selection:$selection) {
          OutlineGroup([shown],children:\.children){row in item(row,metric:measured).tag(row.path)}
        }.accessibilityLabel("Folder sizes")
      }
    }else if report.mode=="extensions" {
      List(report.extensions){row in
        HStack {Text(row.extension.isEmpty ? "(no extension)" : row.extension);Spacer();Text("\(row.files)");Text(label(report.metric=="allocated" ? row.allocatedBytes ?? row.apparentBytes : row.apparentBytes)).monospacedDigit()}
      }
    }else if report.mode=="duplicates" {
      List(report.duplicates){row in
        VStack(alignment:.leading,spacing:4){
          Text("\(row.copies) copies · \(label(row.apparentDuplicateBytes)) logical duplicate bytes").bold()
          ForEach(row.paths,id:\.self){p in Text(p).lineLimit(1).truncationMode(.middle).textSelection(.enabled)}
        }
      }
    }else {
      List(report.rows,selection:$selection){row in item(row,metric:measured).tag(row.path)}
      if let selection {Button("Show in Finder"){NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath:selection)])}}
    }
    Text("Size is not a promise of free space. Shared blocks, snapshots and reserved space may differ.").font(.caption).foregroundStyle(.secondary)
  }

  private func item(_ row:SpaceRow,metric:String)->some View {
    HStack {
      Label(row.name,systemImage:row.isDirectory ? "folder" : "doc").lineLimit(1)
      Spacer(minLength:4)
      if let skipped=row.omittedChildren,skipped>0 {Text("+\(skipped)").font(.caption).foregroundStyle(.secondary).help("More children are counted in this size.")}
      Text(label(row.bytes(metric))).monospacedDigit()
    }.help(row.path)
  }
  private func selectTile(_ child:SpaceRow){
    selection=child.path
    if child.isDirectory && child.children?.isEmpty==false {focusPath=child.path}
  }
  private func mapTile(_ name:String,detail:String,width:CGFloat,height:CGFloat,color:Color)->some View {
    VStack(alignment:.leading,spacing:4){
      if width>48 {Text(name).lineLimit(2);Text(detail).font(.caption)}
    }.padding(4).frame(width:max(0,width),height:height)
      .background(color).overlay(Rectangle().strokeBorder(Color(nsColor:.windowBackgroundColor),lineWidth:1))
  }
  private func treemap(_ row:SpaceRow,metric:String)->some View {
    GeometryReader { geo in
      let children=Array((row.children ?? []).filter{$0.bytes(metric)>0}.prefix(16))
      let size=Double(max(1,row.bytes(metric))),palette:[Color]=[.blue,.teal,.indigo,.purple,.cyan,.orange]
      if children.isEmpty {
        Text("No child sizes to plot. Select a larger folder or show the tree.").frame(maxWidth:.infinity,maxHeight:.infinity).foregroundStyle(.secondary)
      }else{
        HStack(spacing:0) {
          ForEach(Array(children.enumerated()),id:\.element.id){index,child in
            let width=geo.size.width*CGFloat(Double(child.bytes(metric))/size)
            let color=palette[index % palette.count]
            let detail=label(child.bytes(metric))
            Button {selectTile(child)} label: {
              mapTile(child.name,detail:detail,width:width,height:geo.size.height,
                color:color.opacity(selection==child.path ? 0.9 : 0.45))
            }.buttonStyle(.plain).accessibilityLabel(child.name+", "+detail).help(child.path)
          }
          Rectangle().fill(.secondary.opacity(0.15)).help("Unshown items or folder overhead")
        }.clipped()
      }
    }.accessibilityLabel("Treemap by folder size")
  }
}
