import Foundation
import SwiftUI
import CoreServices
import UniformTypeIdentifiers

enum ContentPreparation {
  /// Broad built-in scopes hold whole projects; their document text means PDFs and Office files, not every source file.
  static let documentScopes:Set<String>=["home","downloads","documents","applications","all","everything"]
  static func arguments(index:String,ocr:Bool) -> [String] {
    ["content","index","--index",index,"--max-files","500","--seconds","30","--json"]
      + (documentScopes.contains(index) ? ["--kinds","documents"] : ["--kinds","all"])
      + (ocr ? ["--ocr","--ocr-pages","32"] : [])
  }
}

enum SearchRecovery {
  /// The scope has a saved path list but its fast lookup is missing or unfinished (e.g. preparation was interrupted).
  static func needsPreparation(_ message:String) -> Bool {
    message.contains("fe prepare --index") || message.range(of:#"^Search exceeded \d+ seconds"#,options:.regularExpression) != nil
  }
  /// Prepare automatically at most once per scope until a search there succeeds again: a slow query on an already
  /// prepared scope must show its error instead of preparing and searching in a loop.
  static func shouldPrepare(_ message:String,scope:String,preparedAutomatically:Set<String>) -> Bool {
    needsPreparation(message) && !preparedAutomatically.contains(scope)
  }
}

enum SearchQueryOptions {
  private static let filterKeys:Set<String>=["name","ext","in","type","is","kind","size","dm","modified","dc","created","sort","content","meaning","duration","channels","samplerate","width","height","favorites","fav","view","omit","learn","audio","video","image","case","word","match","literal","sound","folder","folders","file","files","empty","dupe","dupes","startwith","startswith","endwith","endswith"]
  static func isFilter(_ token:String) -> Bool {
    token.hasPrefix("!") || token.hasPrefix("*.") || token.firstIndex(of:":").map{filterKeys.contains(String(token[..<$0]).lowercased())} == true
  }
  static func replacingText(_ text:String,in query:String) -> String {
    (tokens(query).filter(isFilter)+[text]).joined(separator:" ")
  }
  static func caseOption(_ value:String) -> String? {value == "smart" ? nil : value}
  static let favoriteAliases:Set<String>=["is:favorite","is:favorites","type:favorite","type:favorites"]
  static func tokens(_ query: String) -> [String] {
    var result: [String] = [], word = "", quoted = false, escaped = false, depth = 0
    for c in query {
      if c == "\"", !escaped { quoted.toggle() }
      if !quoted { if c == "(" { depth += 1 }; if c == ")" { depth = max(0,depth-1) } }
      if c.isWhitespace, !quoted, depth == 0 { if !word.isEmpty { result.append(word);word = "" } }
      else { word.append(c) }
      escaped = c == "\\" && !escaped
    }
    if !word.isEmpty { result.append(word) }
    return result
  }
  private static func aliases(_ key:String)->[String] {
    switch key {case "type":["type","is","kind"];case "dm":["dm","modified"];case "dc":["dc","created"];default:[key]}
  }
  static func value(_ key:String,in query:String) -> String? {
    if key=="favorites" {
      return tokens(query).reversed().compactMap {token -> String? in
        let value=token.lowercased()
        if favoriteAliases.contains(value) {return "true"}
        if value.hasPrefix("favorites:") || value.hasPrefix("fav:") {return ["true","yes","1"].contains(String(value.split(separator:":").last ?? "")) ? "true" : "false"}
        return nil
      }.first
    }
    let keys=aliases(key)
    return tokens(query).reversed().compactMap {token -> String? in
      guard let prefix=keys.first(where:{token.lowercased().hasPrefix($0+":")}),key != "type" || !favoriteAliases.contains(token.lowercased()) else {return nil}
      return String(token.dropFirst(prefix.count+1))
    }.first
  }
  static func setting(_ key:String,_ value:String?,in query:String) -> String {
    let keys=aliases(key)
    var parts=tokens(query).filter{token in
      if favoriteAliases.contains(token.lowercased()) {return key != "favorites"}
      if key=="favorites",token.lowercased().hasPrefix("fav:") {return false}
      return !keys.contains(where:{token.lowercased().hasPrefix($0+":")})
    }
    if let value=value {parts.insert(key+":"+value,at:parts.firstIndex(where:{!isFilter($0)}) ?? parts.endIndex)}
    return parts.joined(separator:" ")
  }
  static func creationWindow(_ input:String)->String? {
    let value=input.lowercased()
    if ["today","yesterday","week","thisweek","month","thismonth","year","thisyear"].contains(value) {return value}
    guard value.utf8.count<=32,value.range(of:#"^(?:>=|<=|>|<|in)?[0-9]+[hdw]$"#,options:.regularExpression) != nil else {return nil}
    return value
  }
  /// An OR-list of extensions; accept common separators but reject malformed input.
  static func extensionFilter(_ input:String) -> String? {
    let parts=input.components(separatedBy:CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn:",;"))).filter{!$0.isEmpty}
    guard !parts.isEmpty,parts.count<=100 else {return nil}
    var seen=Set<String>(),values:[String]=[]
    for part in parts {
      guard let value=OpeningPreferences.normalizedExtension(part) else {return nil}
      if seen.insert(value).inserted {values.append(value)}
    }
    let joined=values.joined(separator:";")
    return joined.utf8.count<=2048 ? joined : nil
  }
  static func quoted(_ value:String) -> String {
    let encoder=JSONEncoder();encoder.outputFormatting = .withoutEscapingSlashes
    guard let data=try? encoder.encode(value),let text=String(data:data,encoding:.utf8) else {return "\"\""}
    return text
  }
  static func restricting(_ query:String,to folder:String) -> String {
    setting("in",quoted(folder.hasSuffix("/") ? folder : folder+"/"),in:query)
  }
  static func incompleteHint(_ query:String) -> String? {
    var quoted=false,escaped=false,depth=0
    for c in query {
      if c == "\"",!escaped {quoted.toggle()}
      if !quoted {if c == "(" {depth += 1};if c == ")" {depth -= 1}}
      escaped=c == "\\" && !escaped
    }
    if quoted {return "Close the quote to apply this search"}
    return depth>0 ? "Close ) to apply these filters" : nil
  }
  static func unquoted(_ value:String?) -> String {
    guard let value else {return ""}
    guard value.hasPrefix("\""),let data=value.data(using:.utf8),let text=try? JSONDecoder().decode(String.self,from:data) else {return value}
    return text
  }
}

enum ResultFileType {
  static func label(for path:String,directory:Bool) -> String {
    let ext=(path as NSString).pathExtension
    if ext.lowercased() == "app" {return "App"}
    if (directory || path.hasSuffix("/")), UTType(filenameExtension:ext)?.conforms(to:.package) != true {return "Folder"}
    return ext.uppercased()
  }
}

enum ResultColumn: String, CaseIterable, Identifiable {
  case name, path, type, size, modified
  var id:String {rawValue}
  var title:String {rawValue == "modified" ? "Modified" : rawValue.capitalized}
  var filterKeys:[String] {switch self {case .name:return ["name"];case .path:return ["in"];case .type:return ["type","is","kind","ext"];case .size:return ["size"];case .modified:return ["dm","modified"]}}
  var key:String {filterKeys[0]}
  var sorts:[(String,String)] {
    switch self {
    case .name:return [("A → Z","name"),("Z → A","name-desc")]
    case .path:return [("A → Z","path"),("Z → A","path-desc")]
    case .size:return [("Smallest first","small"),("Largest first","big")]
    case .modified:return [("Newest first","new"),("Oldest first","old")]
    case .type:return [("A → Z","type"),("Z → A","type-desc")]
    }
  }
  var presets:[(String,String)] {
    switch self {
    case .type:return [("Audio","audio"),("Documents","doc"),("Code","code"),("Images","image"),("Videos","video"),("Archives","zip"),("Apps","app"),("Models","model"),("Folders","folder"),("Files","file"),("Hidden","hidden")]
    case .size:return [("Empty · 0 B","=0"),("Under 1 MB","<1m"),("1–10 MB","1m..10m"),("10–100 MB","10m..100m"),("Over 100 MB",">100m"),("Over 1 GB",">1g")]
    case .modified:return [("Today","today"),("Last 4 hours","4h"),("Last 7 days","week"),("Last 2 weeks","2w"),("Last 31 days","month"),("Last year","year")]
    default:return []
    }
  }
  func nextSort(in query:String) -> String? {
    guard let first=sorts.first else {return nil}
    return SearchQueryOptions.value("sort",in:query)==first.1 ? sorts.last?.1 : first.1
  }
  func filters(in query:String) -> [String] {SearchQueryOptions.tokens(query).filter{token in
    if self == .type,SearchQueryOptions.favoriteAliases.contains(token.lowercased()) {return false}
    return filterKeys.contains(where:{token.lowercased().hasPrefix($0+":")})
  }}
  func summary(in query:String) -> String {filters(in:query).map{SearchQueryOptions.unquoted($0.split(separator:":",maxSplits:1).last.map(String.init))}.joined(separator:", ")}
  func clearing(in query:String) -> String {filterKeys.reduce(query){SearchQueryOptions.setting($1,nil,in:$0)}}
  func direction(in query:String) -> String? {
    guard let sort=SearchQueryOptions.value("sort",in:query),let index=sorts.firstIndex(where:{$0.1==sort}) else {return nil}
    if self == .size {return index == 0 ? "arrow.up" : "arrow.down"}
    if self == .modified {return index == 0 ? "arrow.down" : "arrow.up"}
    return index == 0 ? "arrow.up" : "arrow.down"
  }
}

struct SearchViewOptions:Codable,Equatable {
  var includeFileContents=false
  var hideSystem=false
  var hideGenerated=false
  var hideHidden=false
  var hideNoise=false
  var refreshSeconds=5
  var autoplayPreview=false
  var cacheMiB=32
  var keyboardHints=true
  init() {}
  enum CodingKeys:String,CodingKey {case includeFileContents,hideSystem,hideGenerated,hideHidden,hideNoise,refreshSeconds,autoplayPreview,cacheMiB,keyboardHints}
  init(from decoder:Decoder) throws {
    self.init();let c=try decoder.container(keyedBy:CodingKeys.self)
    includeFileContents=try c.decodeIfPresent(Bool.self,forKey:.includeFileContents) ?? includeFileContents
    hideSystem=try c.decodeIfPresent(Bool.self,forKey:.hideSystem) ?? hideSystem
    hideGenerated=try c.decodeIfPresent(Bool.self,forKey:.hideGenerated) ?? hideGenerated
    hideHidden=try c.decodeIfPresent(Bool.self,forKey:.hideHidden) ?? hideHidden
    hideNoise=try c.decodeIfPresent(Bool.self,forKey:.hideNoise) ?? hideNoise
    refreshSeconds=try c.decodeIfPresent(Int.self,forKey:.refreshSeconds) ?? refreshSeconds
    autoplayPreview=try c.decodeIfPresent(Bool.self,forKey:.autoplayPreview) ?? autoplayPreview
    cacheMiB=try c.decodeIfPresent(Int.self,forKey:.cacheMiB) ?? cacheMiB
    keyboardHints=try c.decodeIfPresent(Bool.self,forKey:.keyboardHints) ?? keyboardHints
  }
  static let key="searchViewOptions.v1"
  static func load(_ defaults:UserDefaults = .standard) -> Self {
    guard let data=defaults.data(forKey:key),data.count<4096,let value=try? JSONDecoder().decode(Self.self,from:data),[1,3,5,10,30].contains(value.refreshSeconds),[16,32,64].contains(value.cacheMiB) else {return Self()}
    return value
  }
  func persist(_ defaults:UserDefaults = .standard) {
    let encoder=JSONEncoder();encoder.outputFormatting = .sortedKeys
    guard let data=try? encoder.encode(self),defaults.data(forKey:Self.key) != data else {return};defaults.set(data,forKey:Self.key)
  }
  func needsSearchRefresh(comparedTo previous:SearchViewOptions) -> Bool {
    effectiveQuery("") != previous.effectiveQuery("")
  }
  func effectiveQuery(_ rawQuery:String,learning:Bool=true) -> String {
    let query=BrowsingDefaults.addingNewestSort(rawQuery)
    let base:String
    if SearchQueryOptions.value("view",in:query) != nil {base=query}
    else if SearchQueryOptions.value("omit",in:query) != nil {base=query+" view:smart"}
    else {
      let kinds=[hideSystem ? "system" : nil,hideGenerated ? "generated" : nil,hideHidden ? "hidden" : nil,hideNoise ? "noise" : nil].compactMap{$0}
      base=query+" view:smart omit:"+(kinds.isEmpty ? "none" : kinds.joined(separator:";"))
    }
    let scoped=SearchQueryOptions.value("match",in:query) == nil
      ? base+(includeFileContents ? " match:contents" : " match:names")
      : base
    return learning ? scoped : scoped+" learn:off"
  }
}

/// Installed applications for the Apps filter: bundles in the usual app folders, not copies inside
/// projects, archives or other apps; most recently used first.
enum InstalledApps {
  static let appFilters:Set<String>=["type:app","type:apps","is:app","kind:app"]
  /// Free words of a query that only asks for apps; nil when other filters need the index.
  static func searchWords(_ query:String) -> [String]? {
    var isApp=false,words:[String]=[]
    for token in SearchQueryOptions.tokens(query) {
      if appFilters.contains(token.lowercased()) {isApp=true;continue}
      if token.contains(":") || token.hasPrefix("!") || token.contains("\"") || token.contains("(") {return nil}
      words.append(token)
    }
    return isApp ? words : nil
  }
  static func roots(home:String=NSHomeDirectory()) -> [String] {
    ["/Applications","/System/Applications",home+"/Applications"]
  }
  static func list(roots:[String]=roots()) -> [String] {
    let fm=FileManager.default
    var found:[String]=[],seen=Set<String>()
    func scan(_ dir:String,depth:Int) {
      guard let names=try? fm.contentsOfDirectory(atPath:dir) else {return}
      for name in names.sorted() where !name.hasPrefix(".") {
        let full=(dir as NSString).appendingPathComponent(name)
        if name.lowercased().hasSuffix(".app") {
          if seen.insert((full as NSString).resolvingSymlinksInPath).inserted {found.append(full)}
          continue
        }
        // Real folders only: /Applications can contain a symlink back to itself.
        if depth>0,(try? fm.attributesOfItem(atPath:full)[.type] as? FileAttributeType) == .typeDirectory {scan(full,depth:depth-1)}
      }
    }
    for root in roots {scan(root,depth:2)}
    return found
  }
  static func lastUsed(_ path:String) -> Date? {
    guard let item=MDItemCreate(nil,path as CFString) else {return nil}
    return MDItemCopyAttribute(item,kMDItemLastUsedDate) as? Date
  }
  static func displayName(_ path:String) -> String {
    ((path as NSString).lastPathComponent as NSString).deletingPathExtension
  }
  /// Every word must occur in the app name; name prefixes rank first, then the most recently used.
  static func ranked(_ paths:[String],words:[String],lastUsed:(String)->Date?) -> [String] {
    let fold:(String)->String={$0.folding(options:[.caseInsensitive,.diacriticInsensitive],locale:nil)}
    let wanted=words.map(fold)
    let scored=paths.compactMap {path -> (path:String,name:String,prefix:Bool,used:Double)? in
      let name=fold(displayName(path))
      guard wanted.allSatisfy({name.contains($0)}) else {return nil}
      return (path,name,wanted.first.map{name.hasPrefix($0)} ?? false,lastUsed(path)?.timeIntervalSince1970 ?? 0)
    }
    return scored.sorted {a,b in
      if a.prefix != b.prefix {return a.prefix}
      if a.used != b.used {return a.used>b.used}
      return a.name<b.name
    }.map(\.path)
  }
  static func matching(_ words:[String]) -> [String] {ranked(list(),words:words,lastUsed:lastUsed)}
}

/// A query made only of type/date filters ("browse Docs", "browse Today"), used to show matching recent files on top.
struct BrowseFilter: Equatable {
  // Mirrors TYPE_MACROS in src/engine.ts.
  static let typeMacros:[String:String]=[
    "doc":"txt|md|markdown|mdx|pdf|rtf|rtfd|odt|ods|odp|doc|docx|pages|numbers|key|xlsx?|pptx?|csv|tsv|tex|epub|mobi|azw3|djvu|fb2|org|rst|adoc",
    "image":"png|jpe?g|jfif|gif|webp|svg|heic|heif|avif|jxl|tiff?|bmp|ico|icns|psd|psb|ai|eps|raw|cr2|cr3|nef|nrw|arw|srf|dng|orf|rw2|pef|raf|exr|hdr|tga|dds|qoi",
    "video":"mp4|m4v|mov|mkv|avi|webm|wmv|flv|f4v|ogv|3gp|3g2|mts|m2ts|mpeg|mpg|mpe|vob|mxf|prores|r3d|braw|asf|rm|rmvb|divx|xvid|hevc|h264|h265|av1|y4m",
    "audio":"mp3|wav|wave|aac|flac|m4a|m4b|m4p|m4r|ogg|oga|opus|aif|aiff|aifc|caf|wma|mid|midi|alac|amr|weba|mp2|ac3|eac3|dts|mka|wv|ape|dsf|dff|au|snd|spx|tak|tta|mpc|thd",
    "zip":"zip|tar|tgz|gz|bz2|tbz2|xz|txz|zst|zstd|lz4|lzma|br|rar|7z|cab|iso|img|sitx|ar|cpio|deb|rpm|jar|war|ear|apk|ipa|crx|xpi",
    "code":"py|js|ts|tsx|jsx|mjs|cjs|swift|rs|go|c|h|cpp|cc|hpp|mm|m|java|kt|kts|rb|php|sh|zsh|bash|fish|pl|lua|sql|html|htm|css|scss|sass|less|json|jsonc|ya?ml|toml|xml|zig|nim|dart|ex|exs|vue|svelte|astro|graphql|proto|tf|dockerfile",
    "model":"gguf|safetensors|onnx|pt|pth|ckpt|mlmodel|mlpackage|tflite|pb|h5|mlx",
  ]
  /// Expands "jpe?g" into jpg and jpeg.
  static func extensions(_ macro:String) -> Set<String> {
    Set(macro.split(separator:"|").flatMap {part -> [String] in
      let p=String(part)
      guard let q=p.firstIndex(of:"?") else {return [p]}
      let optional=p.index(before:q)
      return [String(p[..<optional])+String(p[p.index(after:q)...]),String(p[...optional])+String(p[p.index(after:q)...])]
    })
  }
  var extensions:Set<String>?
  var withinSeconds:Double?
  init?(_ query:String) {
    for token in SearchQueryOptions.tokens(query) {
      let lower=token.lowercased()
      guard let colon=lower.firstIndex(of:":") else {return nil}
      let key=String(lower[..<colon]),value=String(lower[lower.index(after:colon)...])
      switch key {
      case "type","is","kind":
        guard let macro=Self.typeMacros[value] else {return nil}
        extensions=Self.extensions(macro)
      case "dm","modified":
        guard let seconds=Self.window(value) else {return nil}
        withinSeconds=seconds
      case "sort": continue
      default: return nil
      }
    }
    if extensions==nil && withinSeconds==nil {return nil}
  }
  static func window(_ value:String) -> Double? {
    let v=value.hasPrefix("<") ? String(value.dropFirst()) : value
    let named:[String:Double]=["today":1,"yesterday":2,"week":7,"thisweek":7,"month":31,"thismonth":31,"year":366,"thisyear":366]
    if let days=named[v] {return days*86400}
    guard let unit=v.last,let n=Double(v.dropLast()),n>0 else {return nil}
    switch unit {case "d": return n*86400;case "h": return n*3600;case "w": return n*7*86400;default: return nil}
  }
  func matches(path:String,usedAt:Double,now:Double) -> Bool {
    if let withinSeconds,now-usedAt>withinSeconds {return false}
    if let extensions {
      let ext=URL(fileURLWithPath:path.hasSuffix("/") ? String(path.dropLast()) : path).pathExtension.lowercased()
      if !extensions.contains(ext) {return false}
    }
    return true
  }
}

enum FilterAttribute:String,CaseIterable,Identifiable {
  case type,size,dm,dc,ext,`in`,startwith,endwith,name,hidden,empty,dupe,favorites,sort
  var id:String {rawValue}
  var key:String {self == .hidden ? "type" : rawValue}
  var label:String {
    switch self {
    case .type:"Type";case .size:"Size";case .dm:"Modified";case .dc:"Created";case .ext:"Extension";case .in:"In folder"
    case .startwith:"Name starts with";case .endwith:"Name ends with";case .name:"Name";case .hidden:"Hidden"
    case .empty:"Empty";case .dupe:"Same name";case .favorites:"Favorites";case .sort:"Sort"
    }
  }
  var column:ResultColumn? {
    switch self {
    case .type,.ext:.type;case .size:.size;case .dm,.dc:.modified;case .in:.path;case .startwith,.endwith,.name:.name
    default:nil
    }
  }
  var presets:[(String,String)] {
    if self == .dc {return [("Today","today"),("Last 4 hours","4h"),("Last 7 days","7d"),("Last 2 weeks","2w")]}
    return column?.presets ?? []
  }
  var flag:String? {
    switch self {case .hidden:"hidden";case .empty,.dupe:"";case .favorites:"true";default:nil}
  }
  static let editable=Self.allCases.filter{$0 != .hidden}
  func value(in query:String) -> String? {
    let value=SearchQueryOptions.value(key,in:query)
    if let flag {return value?.lowercased()==flag ? value : nil}
    return value
  }
  func title(for value:String) -> String {
    if flag != nil {return label}
    let found=(self == .sort ? ResultColumn.allCases.flatMap(\.sorts) : presets).first{$0.1==value}?.0
    return "\(label): \(found ?? SearchQueryOptions.unquoted(value))"
  }
  static func savedTokens(in query:String) -> [String] {
    editable.compactMap{attr in
      attr.value(in:query).map{attr.key+":"+$0}
    }
  }
}

struct CustomFilter: Codable,Identifiable,Equatable {
  static let limit=24
  let id:UUID
  let label:String
  let icon:String
  let tokens:[String]
  var chipID:String {"custom-"+id.uuidString}

  init?(label:String,tokens:[String],id:UUID=UUID()) {
    let title=label.trimmingCharacters(in:.whitespacesAndNewlines),query=tokens.joined(separator:" ")
    guard !title.isEmpty,title.utf8.count<=64,title.rangeOfCharacter(from:.controlCharacters)==nil,
      !tokens.isEmpty,query.utf8.count<=256,query.rangeOfCharacter(from:.controlCharacters)==nil,
      SearchQueryOptions.incompleteHint(query)==nil,SearchQueryOptions.tokens(query)==tokens,
      tokens.allSatisfy({token in FilterAttribute.editable.contains{token.hasPrefix($0.key+":")}}) else {return nil}
    self.id=id;self.label=title;icon="line.3.horizontal.decrease.circle";self.tokens=tokens
  }
  var validated:CustomFilter? {CustomFilter(label:label,tokens:tokens,id:id)}
  func isActive(in query:String) -> Bool {tokens.allSatisfy{FilterAttribute.savedTokens(in:query).contains($0)}}
  func applying(to query:String) -> String {
    let remove=isActive(in:query)
    return tokens.reduce(query){result,token in
      guard let colon=token.firstIndex(of:":") else {return result}
      return SearchQueryOptions.setting(String(token[..<colon]),remove ? nil : String(token[token.index(after:colon)...]),in:result)
    }
  }
  var chip:QuickFilterChip {QuickFilterChip(id:chipID,label:label,icon:icon,key:"",value:"")}
}

struct QuickFilterChip: Identifiable {
  let id: String
  let label: String
  let icon: String
  let key: String
  let value: String
  /// Label used when the full bar does not fit the window width.
  var short: String {
    switch id {
    case "recent": "New"
    case "week": "7d"
    case "image": "Img"
    case "video": "Vid"
    case "zip": "Zip"
    case "model": "AI"
    case "large": ">100M"
    case "biggest": "Big"
    case "stale": ">90d"
    default: label
    }
  }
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
  /// Visible chips in the user's order; unknown ids are ignored and new chips keep their default place.
  static func arranged(order: [String], hidden: [String], custom:[CustomFilter]=[]) -> [QuickFilterChip] {
    let all=Self.all+custom.map(\.chip)
    let rank = Dictionary(order.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
    let base = Dictionary(all.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { first, _ in first })
    return all.filter { !hidden.contains($0.label) || $0.id.hasPrefix("custom-") }.filter{!hidden.contains($0.id)}
      .sorted { (rank[$0.id] ?? order.count + base[$0.id]!, base[$0.id]!) < (rank[$1.id] ?? order.count + base[$1.id]!, base[$1.id]!) }
  }
  /// Moves a chip one place among the visible chips and returns the full order to store.
  static func moving(_ id: String, by offset: Int, order: [String], hidden: [String], custom:[CustomFilter]=[]) -> [String] {
    let all=Self.all+custom.map(\.chip)
    var ids = arranged(order: order, hidden: hidden,custom:custom).map(\.id)
    guard let from = ids.firstIndex(of: id) else { return order }
    let to = min(max(0, from + offset), ids.count - 1)
    ids.remove(at: from); ids.insert(id, at: to)
    return ids + all.map(\.id).filter { !ids.contains($0) }
  }
}

enum BrowsingDefaults {
  /// A type or date filter without search words lists files; newest first is more useful than A–Z.
  static func addingNewestSort(_ query:String) -> String {
    let tokens=SearchQueryOptions.tokens(query)
    let typed=tokens.contains {["type:","is:","kind:","dm:","modified:"].contains(where:$0.lowercased().hasPrefix)} && !tokens.contains {$0.lowercased().hasPrefix("dm:>") || $0.lowercased().hasPrefix("modified:>")}
    let words=tokens.contains {!SearchQueryOptions.isFilter($0)}
    guard typed,!words,SearchQueryOptions.value("sort",in:query)==nil,InstalledApps.searchWords(query)==nil else {return query}
    return SearchQueryOptions.setting("sort","new",in:query)
  }
}

enum OpenRecents {
  static func updating(_ existing:[String:Double],adding paths:[String],at time:Double,limit:Int=150) -> [String:Double] {
    guard limit>0 else {return [:]}
    var values=existing
    for path in paths {values[path]=time}
    guard values.count>limit else {return values}
    let newest=values.sorted {a,b in a.value == b.value ? a.key < b.key : a.value > b.value}.prefix(limit)
    return Dictionary(uniqueKeysWithValues:newest.map{($0.key,$0.value)})
  }
}

/// App-local overrides only; never change macOS system-wide defaults.
struct OpeningPreferences:Codable,Equatable {
  private(set) var applications:[String:String]=[:]
  static let key="openingPreferences.v1"
  static func normalizedExtension(_ raw:String) -> String? {
    var value=raw.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()
    if value.hasPrefix(".") {value.removeFirst()}
    guard !value.isEmpty,value.utf8.count<=64 else {return nil}
    let parts=value.split(separator:".",omittingEmptySubsequences:false)
    guard parts.allSatisfy({!$0.isEmpty && $0.utf8.allSatisfy{(97...122).contains($0) || (48...57).contains($0) || $0==45 || $0==95}}) else {return nil}
    return value
  }
  private static func validApplication(_ path:String) -> Bool {
    guard path.hasPrefix("/"),!path.contains("\0"),path.utf8.count<=4096 else {return false}
    let url=URL(fileURLWithPath:path)
    return url.pathExtension.lowercased()=="app" && url.standardizedFileURL.path==url.path
  }
  @discardableResult mutating func set(application:String?,for ext:String) -> Bool {
    guard let key=Self.normalizedExtension(ext),application.map(Self.validApplication) ?? true else {return false}
    guard application == nil || applications[key] != nil || applications.count<100 else {return false}
    applications[key]=application;return true
  }
  func application(for ext:String) -> String? {
    guard let key=Self.normalizedExtension(ext) else {return nil}
    return applications[key]
  }
  func application(forFileName name:String) -> String? {
    let file=name.lowercased()
    guard let key=applications.keys.filter({file.hasSuffix("."+$0)}).max(by:{$0.count<$1.count}) else {return nil}
    return applications[key]
  }
  static func load(_ defaults:UserDefaults = .standard) -> Self {
    guard let data=defaults.data(forKey:key),data.count<=64*1024,
      let value=try? JSONDecoder().decode(Self.self,from:data),value.applications.count<=100,
      value.applications.allSatisfy({normalizedExtension($0.key)==$0.key && validApplication($0.value)}) else {return Self()}
    return value
  }
  func persist(_ defaults:UserDefaults = .standard) {
    let encoder=JSONEncoder();encoder.outputFormatting = .sortedKeys
    guard let data=try? encoder.encode(self),data.count<=64*1024,defaults.data(forKey:Self.key) != data else {return}
    defaults.set(data,forKey:Self.key)
  }
}

struct DisplayPreferences: Codable, Equatable {
  var appearance = "system"
  var compact = true
  var showPath = true
  var showType = true
  var showSize = true
  var showModified = true
  var showIcons = true
  var stripedRows = true
  var groupResults = false
  var habitRanking = true
  var rememberHistory = true
  var fontSize = 13.0
  var debounceMs = 0
  var nameColumnWidth = 240.0
  var showQuickFilters = true
  var autoCatchUpMinutes = 30
  var themeAccent = AppTheme().accent
  var themeAccent2 = AppTheme().accent2
  var themeTint = AppTheme().tint
  var themeRadius = AppTheme().radius
  var gradientOutlines = AppTheme().gradient
  private var themeVersion = 2
  var hiddenFilters: [String] = []
  var customFilters:[CustomFilter]=[]
  /// Chip ids in the user's order; chips missing here keep their default place at the end.
  var filterOrder: [String] = []
  var theme: AppTheme { AppTheme(accent:themeAccent,accent2:themeAccent2,tint:themeTint,radius:themeRadius,gradient:gradientOutlines) }
  mutating func apply(_ theme: AppTheme) {
    themeAccent = theme.accent; themeAccent2 = theme.accent2; themeTint = theme.tint; themeRadius = theme.radius; gradientOutlines = theme.gradient
  }
  init() {}
  enum CodingKeys: String, CodingKey {
    case appearance, compact, showPath, showType, showSize, showModified, showIcons, stripedRows, groupResults, habitRanking, rememberHistory, fontSize, debounceMs, nameColumnWidth, showQuickFilters, autoCatchUpMinutes
    case themeVersion, themeAccent, themeAccent2, themeTint, themeRadius, gradientOutlines, hiddenFilters, filterOrder, customFilters
  }
  init(from decoder: Decoder) throws {
    self.init(); let c = try decoder.container(keyedBy: CodingKeys.self)
    appearance = try c.decodeIfPresent(String.self, forKey: .appearance) ?? appearance
    compact = try c.decodeIfPresent(Bool.self, forKey: .compact) ?? compact
    showPath = try c.decodeIfPresent(Bool.self, forKey: .showPath) ?? showPath
    showType = try c.decodeIfPresent(Bool.self, forKey: .showType) ?? showType
    showSize = try c.decodeIfPresent(Bool.self, forKey: .showSize) ?? showSize
    showModified = try c.decodeIfPresent(Bool.self, forKey: .showModified) ?? showModified
    showIcons = try c.decodeIfPresent(Bool.self, forKey: .showIcons) ?? showIcons
    stripedRows = try c.decodeIfPresent(Bool.self, forKey: .stripedRows) ?? stripedRows
    groupResults = try c.decodeIfPresent(Bool.self, forKey: .groupResults) ?? groupResults
    habitRanking = try c.decodeIfPresent(Bool.self, forKey: .habitRanking) ?? habitRanking
    rememberHistory = try c.decodeIfPresent(Bool.self, forKey: .rememberHistory) ?? rememberHistory
    fontSize = try c.decodeIfPresent(Double.self, forKey: .fontSize) ?? fontSize
    debounceMs = try c.decodeIfPresent(Int.self, forKey: .debounceMs) ?? debounceMs
    nameColumnWidth = try c.decodeIfPresent(Double.self, forKey: .nameColumnWidth) ?? nameColumnWidth
    showQuickFilters = try c.decodeIfPresent(Bool.self, forKey: .showQuickFilters) ?? showQuickFilters
    autoCatchUpMinutes = try c.decodeIfPresent(Int.self, forKey: .autoCatchUpMinutes) ?? autoCatchUpMinutes
    // A damaged theme value falls back on its own; it must not reset the other settings.
    if let v = try c.decodeIfPresent(String.self, forKey: .themeAccent), AppTheme.isHex(v) { themeAccent = v.uppercased() }
    if let v = try c.decodeIfPresent(String.self, forKey: .themeAccent2), AppTheme.isHex(v) { themeAccent2 = v.uppercased() }
    if let v = try c.decodeIfPresent(Double.self, forKey: .themeTint), v.isFinite { themeTint = min(16, max(0, v)) }
    if let v = try c.decodeIfPresent(Double.self, forKey: .themeRadius), v.isFinite { themeRadius = min(14, max(0, v)) }
    gradientOutlines = try c.decodeIfPresent(Bool.self, forKey: .gradientOutlines) ?? gradientOutlines
    // Migrate only the exact 0.3.61 default, never a later explicit choice of Aurora.
    if !c.contains(.themeVersion), theme == AppTheme(accent: "5B57D9", accent2: "12B5CB", tint: 4, radius: 8, gradient: true) {
      apply(AppTheme())
    }
    hiddenFilters = Array((try c.decodeIfPresent([String].self, forKey: .hiddenFilters) ?? []).prefix(64))
    var seen=Set<UUID>()
    let saved=(try? c.decode([CustomFilter].self,forKey:.customFilters)) ?? []
    customFilters=Array(saved.prefix(CustomFilter.limit).compactMap(\.validated).filter{seen.insert($0.id).inserted})
    filterOrder = Array((try c.decodeIfPresent([String].self, forKey: .filterOrder) ?? []).prefix(64))
  }
  static let key = "displayPreferences.v1"
  static func load(_ defaults: UserDefaults = .standard) -> Self {
    guard let data = defaults.data(forKey:key), data.count < 20*1024,
          let value = try? JSONDecoder().decode(Self.self,from:data),
          ["system","light","dark"].contains(value.appearance),
          (12...17).contains(value.fontSize), [0,60,120,200,350].contains(value.debounceMs),
          (120...560).contains(value.nameColumnWidth),
          [0,15,30,60].contains(value.autoCatchUpMinutes) else { return Self() }
    return value
  }
  func persist(_ defaults: UserDefaults = .standard) {
    let encoder = JSONEncoder(); encoder.outputFormatting = .sortedKeys
    guard let data = try? encoder.encode(self), defaults.data(forKey:Self.key) != data else { return }
    defaults.set(data,forKey:Self.key)
  }
  var colorScheme: ColorScheme? { appearance == "dark" ? .dark : appearance == "light" ? .light : nil }
}

struct SavedSearch: Codable, Identifiable, Equatable {
  let id: UUID
  let query: String
  let index: String
  var title: String { query.isEmpty ? "\(index) · All files" : String(query.prefix(64)) }
  static let key = "savedSearches.v1"
  static func load(_ defaults: UserDefaults = .standard) -> [Self] {
    guard let data = defaults.data(forKey:key), data.count <= 262144,
          let values = try? JSONDecoder().decode([Self].self,from:data), values.count <= 32 else { return [] }
    return values.filter { $0.query.count <= 4096 && $0.index.range(of:"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$",options:.regularExpression) != nil }
  }
  static func persist(_ values: [Self], _ defaults: UserDefaults = .standard) {
    let encoder = JSONEncoder(); encoder.outputFormatting = .sortedKeys
    guard values.count <= 32, let data = try? encoder.encode(values), data.count <= 262144,
      defaults.data(forKey:key) != data else { return }
    defaults.set(data,forKey:key)
  }
}

struct SearchPalette {
  let background: String; let panel: String; let ink: String; let secondary: String; let rule: String; let accent: String
  static let light = SearchPalette(background:"FFFFFF",panel:"F5F6F4",ink:"212622",secondary:"555D58",rule:"858B86",accent:AppTheme().accent)
  static let dark = SearchPalette(background:"1C1E1D",panel:"262927",ink:"F5F6F3",secondary:"C6CBC7",rule:"919892",accent:AppTheme().accent)
  var theme = AppTheme()
  static func forScheme(_ scheme: ColorScheme) -> Self { (scheme == .dark ? Self.dark : Self.light).themed(AppTheme.current) }
  func themed(_ theme: AppTheme) -> Self {
    let t = theme.tint / 100
    let tintedPanel = AppTheme.mix(panel,theme.accent,t)
    return SearchPalette(background:AppTheme.mix(background,theme.accent,t),panel:tintedPanel,ink:ink,
      secondary:AppTheme.readable(secondary,on:tintedPanel),rule:rule,
      accent:AppTheme.readable(theme.accent,on:"FFFFFF"),theme:theme)
  }
  static func color(_ hex: String) -> Color {
    let value = UInt32(hex,radix:16) ?? 0
    return Color(.sRGB,red:Double((value >> 16)&255)/255,green:Double((value >> 8)&255)/255,blue:Double(value&255)/255,opacity:1)
  }
  var paper: Color { Self.color(background) }
  var surface: Color { Self.color(panel) }
  var text: Color { Self.color(ink) }
  var muted: Color { Self.color(secondary) }
  var border: Color { Self.color(rule) }
  var selection: Color { Self.color(accent) }
  var stripe: Color { Self.color(AppTheme.mix(background,panel,0.55)) }
  var highlight: Color { Self.color(AppTheme.mix(background,theme.accent,ink == Self.dark.ink ? 0.28 : 0.12)) }
  /// Accent used as text or icon color on the panel.
  var accentText: Color { Self.color(AppTheme.readable(theme.accent,on:panel)) }
  var glow: Color { Self.color(theme.accent) }
  /// Fill behind white text: both ends stay dark enough.
  var fill: LinearGradient { LinearGradient(colors:[selection,Self.color(AppTheme.readable(theme.gradient ? theme.accent2 : theme.accent,on:"FFFFFF"))],startPoint:.leading,endPoint:.trailing) }
  var edge: LinearGradient { LinearGradient(colors:[glow,Self.color(theme.accent2)],startPoint:.topLeading,endPoint:.bottomTrailing) }
}

struct AppLeftovers {
  enum Group:String,Codable {case junk="Junk",privateData="Private data"}
  struct Candidate:Equatable,Identifiable {
    let path:String
    let group:Group
    var id:String {path}
  }
  static func validID(_ value:String) -> Bool {
    value.utf8.count<=255 && value.range(of:#"^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$"#,options:.regularExpression) != nil
  }
  static func candidates(bundleID:String,name:String,teamID:String?,home:String,entries:[String:[String]]=[:],appGroups:Set<String>=[]) -> [Candidate] {
    guard validID(bundleID) else {return []}
    let cleanName=name.trimmingCharacters(in:.whitespacesAndNewlines)
    let validName=cleanName.count>=4 && cleanName.utf8.count<=255 && !cleanName.contains("/") && cleanName.rangeOfCharacter(from:.controlCharacters)==nil
    let names=Array(Set([bundleID]+(validName ? [cleanName] : []))).sorted()
    var result:[Candidate]=[]
    func add(_ folder:String,_ names:[String],_ group:Group) {
      for name in names where !name.contains("/") && name != "." && name != ".." {
        result.append(Candidate(path:URL(fileURLWithPath:home).appendingPathComponent("Library/\(folder)/\(name)").path,group:group))
      }
    }
    add("Caches",[bundleID],.junk);add("Logs",names,.junk)
    add("Saved Application State",[bundleID+".savedState"],.junk)
    for folder in ["HTTPStorages","WebKit"] {add(folder,[bundleID],.junk)}
    add("Cookies",[bundleID+".binarycookies"],.junk)
    add("Application Support",names,.privateData)
    for folder in ["Containers","Application Scripts"] {add(folder,[bundleID],.privateData)}
    add("Preferences",[bundleID+".plist"],.privateData)
    add("Preferences/ByHost",(entries["Preferences/ByHost"] ?? []).filter {value in
      guard value.hasPrefix(bundleID+"."),value.hasSuffix(".plist") else {return false}
      return UUID(uuidString:String(value.dropFirst(bundleID.count+1).dropLast(6))) != nil
    },.privateData)
    add("LaunchAgents",(entries["LaunchAgents"] ?? []).filter {$0 == bundleID+".plist" || ($0.hasPrefix(bundleID+".") && $0.hasSuffix(".plist"))},.privateData)
    if let teamID,teamID.range(of:#"^[A-Z0-9]{10}$"#,options:.regularExpression) != nil {
      add("Group Containers",(entries["Group Containers"] ?? []).filter {$0.hasPrefix(teamID+".") && validID($0) && appGroups.contains($0)},.privateData)
    }
    return result
  }
}
