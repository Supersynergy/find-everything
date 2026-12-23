import Foundation

struct IndexingProgress: Decodable, Equatable {
  enum Phase: String, Decodable { case scan, prepare, complete }
  let phase: Phase
  let files: Int
  let bytesRead: Int?
  let totalBytes: Int?
  let paused: Bool
  let searchable: Int?

  init(phase: Phase = .scan, files: Int = 0, bytesRead: Int? = nil, totalBytes: Int? = nil, paused: Bool = false, searchable:Int? = nil) {
    self.phase=phase;self.files=files;self.bytesRead=bytesRead;self.totalBytes=totalBytes;self.paused=paused;self.searchable=searchable
  }
  var fraction: Double? {
    if phase == .complete { return 1 }
    guard phase == .prepare, let done=bytesRead, let total=totalBytes, total>0 else { return nil }
    // Reading all paths is not completion: SQLite still has to finish its indexes.
    return min(0.99,max(0,Double(done)/Double(total)))
  }
  var percent: String? { fraction.map { "\(Int(($0*100).rounded(.down)))%" } }
  var activity: String {
    if paused { return "Indexing paused" }
    switch phase { case .scan: return "Discovering files"; case .prepare: return "Preparing search"; case .complete: return "Index ready" }
  }
  var accessibleValue: String { "\(activity), \(files.formatted()) files\(percent.map { ", \($0)" } ?? ", total not yet known")" }
  var valid: Bool { files>=0 && (searchable ?? 0)>=0 && (bytesRead ?? 0)>=0 && (totalBytes ?? 0)>=0 }
}

struct LookupProgress: Decodable, Equatable {
  let rows:Int
  let bytesRead:Int
  let totalBytes:Int
  var active:Bool? = nil
  var current:Bool? = nil

  var label:String {
    let done=Self.compact(Double(rows))
    guard bytesRead>0,totalBytes>bytesRead,rows>0 else {return "\(done) searchable"}
    let total=Self.compact(Double(rows)*Double(totalBytes)/Double(bytesRead))
    return "\(done) of ~\(total) searchable"
  }
  func eta(after old:Self,seconds:Double) -> String? {
    guard seconds>0,bytesRead>old.bytesRead,totalBytes>bytesRead else {return nil}
    let left=Double(totalBytes-bytesRead)/Double(bytesRead-old.bytesRead)*seconds
    guard left.isFinite,left<31*86400 else {return nil}
    if left<60 {return "<1 min"}
    let minutes=Int((left/60).rounded(.up))
    return minutes<60 ? "~\(minutes) min" : "~\(minutes/60) h \(minutes%60) min"
  }
  private static func compact(_ number:Double) -> String {
    if number>=1_000_000 {return String(format:"%.1f M",number/1_000_000)}
    if number>=1_000 {return String(format:"%.1f k",number/1_000)}
    return String(format:"%.0f",number)
  }
  var progress:IndexingProgress {IndexingProgress(phase:.prepare,bytesRead:bytesRead,totalBytes:totalBytes,searchable:rows)}
}

/// Incremental NDJSON framing; no unbounded output buffer or trusted PID in progress messages.
struct IndexingProgressDecoder {
  private var pending=Data()
  mutating func append(_ data: Data) throws -> [IndexingProgress] {
    pending.append(data)
    var events:[IndexingProgress]=[]
    while let end=pending.firstIndex(of:10) {
      guard end<=65536 else { throw Self.invalid }
      let line=Data(pending[..<end]);pending.removeSubrange(...end)
      if line.isEmpty {continue}
      let event=try JSONDecoder().decode(IndexingProgress.self,from:line)
      guard event.valid else {throw Self.invalid};events.append(event)
    }
    guard pending.count<=65536 else {throw Self.invalid}
    return events
  }
  private static var invalid: NSError {NSError(domain:"FindEverythingIndex",code:1,userInfo:[NSLocalizedDescriptionKey:"Invalid or oversized index progress message"])}
}
