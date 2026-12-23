import Foundation
let name="fe-design-test-\(UUID().uuidString)"
precondition(SearchRecovery.needsPreparation("Complete search exceeded 10 seconds; run fe prepare --index home"))
precondition(SearchRecovery.needsPreparation("Search exceeded 12 seconds"))
precondition(ContentPreparation.arguments(index:"documents",ocr:false).suffix(2)==["--kinds","documents"])
precondition(ContentPreparation.arguments(index:"my-project",ocr:true).contains("all") && ContentPreparation.arguments(index:"my-project",ocr:true).contains("--ocr"))
precondition(!SearchRecovery.needsPreparation("Home has no saved index. Choose an indexed scope or create this index explicitly."))
precondition(!SearchRecovery.needsPreparation("Index changed during search; restart pagination"))
precondition(SearchRecovery.shouldPrepare("Search exceeded 12 seconds",scope:"home",preparedAutomatically:["documents"]))
precondition(!SearchRecovery.shouldPrepare("Search exceeded 12 seconds",scope:"home",preparedAutomatically:["home"]))
let defaults=UserDefaults(suiteName:name)!
precondition(SearchQueryOptions.setting("sort","big",in:"engine sort:name ext:ts")=="sort:big engine ext:ts")
precondition(SearchQueryOptions.setting("type",nil,in:"type:audio duration:<1s")=="duration:<1s")
precondition(SearchQueryOptions.setting("sort","name",in:"\"literal sort:big\" (kurze Sounds)")=="sort:name \"literal sort:big\" (kurze Sounds)")
precondition(SearchQueryOptions.value("sort",in:"\"sort:big\" sort:name")=="name")
let intent="(kurze düstere Lasersounds) name:\"alpha laser\" size:1m..10m modified:week sort:name-desc"
precondition(SearchQueryOptions.replacingText("m",in:"old words in:\"/tmp/My Project\" ext:swift sort:name !generated")=="in:\"/tmp/My Project\" ext:swift sort:name !generated m")
precondition(SearchQueryOptions.replacingText("新",in:"(kurze Lasersounds) favorites:true")=="favorites:true 新")
precondition(ResultColumn.name.summary(in:intent)=="alpha laser")
precondition(ResultColumn.name.direction(in:intent)=="arrow.down")
precondition(ResultColumn.path.direction(in:intent)==nil)
precondition(ResultColumn.name.nextSort(in:"")=="name")
precondition(ResultColumn.name.nextSort(in:"sort:name")=="name-desc")
precondition(ResultColumn.name.nextSort(in:"sort:name-desc")=="name")
precondition(ResultColumn.type.nextSort(in:"")=="type")
precondition(ResultColumn.type.nextSort(in:"sort:type")=="type-desc")
precondition(ResultColumn.type.nextSort(in:"sort:type-desc")=="type")
precondition(ResultColumn.type.direction(in:"sort:type")=="arrow.up")
precondition(ResultColumn.type.direction(in:"sort:type-desc")=="arrow.down")
precondition(SearchQueryOptions.setting("dm","today",in:intent).contains("dm:today"))
precondition(!SearchQueryOptions.setting("dm","today",in:intent).contains("modified:"))
precondition(ResultColumn.allCases.reduce(intent){$1.clearing(in:$0)}=="(kurze düstere Lasersounds) sort:name-desc")
let fragment="a \"laser\" (dark) \\ test"
precondition(SearchQueryOptions.unquoted(SearchQueryOptions.quoted(fragment))==fragment)
precondition(SearchQueryOptions.value("favorites",in:"is:favorite ext:wav")=="true")
precondition(SearchQueryOptions.setting("favorites",nil,in:"is:favorite ext:wav")=="ext:wav")
precondition(SearchQueryOptions.setting("type","audio",in:"is:favorite")=="is:favorite type:audio")
precondition(ResultColumn.type.clearing(in:"is:favorite type:audio")=="is:favorite")
precondition(ResultColumn.type.filters(in:"is:favorite").isEmpty)
var searchOptions=SearchViewOptions.load(defaults)
precondition(!searchOptions.hideSystem && !searchOptions.hideGenerated && !searchOptions.hideHidden && !searchOptions.hideNoise && searchOptions.refreshSeconds==5)
precondition(searchOptions.effectiveQuery("laser")=="laser view:smart omit:none match:names")
precondition(searchOptions.effectiveQuery("laser",learning:false).hasSuffix("learn:off"))
precondition(searchOptions.effectiveQuery("laser omit:noise")=="laser omit:noise view:smart match:names")
precondition(SearchQueryOptions.replacingText("report",in:"old learn:off")=="learn:off report")
precondition(searchOptions.effectiveQuery("laser view:all")=="laser view:all match:names")
precondition(!searchOptions.includeFileContents)
precondition(!((try! JSONDecoder().decode(SearchViewOptions.self,from:Data(#"{"hideNoise":true}"#.utf8))).includeFileContents))
var contentsOptions=searchOptions
contentsOptions.includeFileContents=true
precondition(contentsOptions.needsSearchRefresh(comparedTo:searchOptions))
precondition(contentsOptions.effectiveQuery("laser sort:new")=="laser sort:new view:smart omit:none match:contents")
precondition(contentsOptions.effectiveQuery("laser match:names")=="laser match:names view:smart omit:none")
precondition((try! JSONDecoder().decode(SearchViewOptions.self,from:JSONEncoder().encode(contentsOptions))).includeFileContents)
for key in [\SearchViewOptions.hideSystem,\SearchViewOptions.hideGenerated,\SearchViewOptions.hideHidden,\SearchViewOptions.hideNoise] {
  var changed=searchOptions;changed[keyPath:key].toggle()
  precondition(changed.needsSearchRefresh(comparedTo:searchOptions))
  precondition(changed.effectiveQuery("") != searchOptions.effectiveQuery(""))
}
var appearanceOnly=searchOptions;appearanceOnly.keyboardHints.toggle();appearanceOnly.cacheMiB=16
precondition(!appearanceOnly.needsSearchRefresh(comparedTo:searchOptions))
searchOptions.refreshSeconds=10;searchOptions.persist(defaults);precondition(SearchViewOptions.load(defaults)==searchOptions)
defaults.set(Data("{\"hideSystem\":false,\"initialResults\":900,\"refreshSeconds\":10}".utf8),forKey:SearchViewOptions.key)
let migrated=SearchViewOptions.load(defaults)
precondition(!migrated.hideSystem && migrated.cacheMiB==32 && migrated.refreshSeconds==10)
precondition(migrated.keyboardHints)
searchOptions.cacheMiB=16;searchOptions.persist(defaults);precondition(SearchViewOptions.load(defaults).cacheMiB==16)
defer { defaults.removePersistentDomain(forName:name) }
var prefs=DisplayPreferences.load(defaults)
precondition(prefs.compact && prefs.appearance == "system" && prefs.nameColumnWidth == 240)
prefs.appearance="dark";prefs.fontSize=16;prefs.showSize=false;prefs.debounceMs=200;prefs.nameColumnWidth=310
prefs.persist(defaults)
precondition(DisplayPreferences.load(defaults) == prefs)
let raw=defaults.data(forKey:DisplayPreferences.key);prefs.persist(defaults);precondition(raw==defaults.data(forKey:DisplayPreferences.key))
defaults.set(Data("{\"appearance\":\"dark\",\"fontSize\":14,\"debounceMs\":0}".utf8),forKey:DisplayPreferences.key)
precondition(DisplayPreferences.load(defaults).nameColumnWidth == 240,"Legacy display preferences must default nameColumnWidth to 240")
var invalidWidth=prefs;invalidWidth.nameColumnWidth=900;invalidWidth.persist(defaults);precondition(DisplayPreferences.load(defaults) == DisplayPreferences())
var invalid=prefs;invalid.fontSize=100;invalid.persist(defaults);precondition(DisplayPreferences.load(defaults) == DisplayPreferences())
let saved=SavedSearch(id:UUID(),query:"(kurze düstere Lasersounds)",index:"sounds")
SavedSearch.persist([saved],defaults);precondition(SavedSearch.load(defaults)==[saved])
let unsafe=SavedSearch(id:UUID(),query:"test",index:"../../outside")
SavedSearch.persist([unsafe],defaults);precondition(SavedSearch.load(defaults).isEmpty)
func luminance(_ hex:String)->Double {
  let v=Int(hex,radix:16)!
  let channels: [Double] = [Double((v >> 16) & 255)/255.0,Double((v >> 8) & 255)/255.0,Double(v & 255)/255.0]
  var rgb: [Double] = []
  for channel in channels { rgb.append(channel <= 0.04045 ? channel/12.92 : pow((channel+0.055)/1.055,2.4)) }
  return rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722
}
func contrast(_ a:String,_ b:String)->Double { let x=luminance(a),y=luminance(b);return(max(x,y)+0.05)/(min(x,y)+0.05) }
for (name,p) in [("light",SearchPalette.light),("dark",SearchPalette.dark)] {
  for (label,fg,bg) in [("name",p.ink,p.background),("path",p.secondary,p.background),("striped metadata",p.secondary,p.panel),("selected text","FFFFFF",p.accent),("footer",p.secondary,p.panel)] {
    let ratio=contrast(fg,bg);precondition(ratio>=4.5,"\(name) \(label): \(ratio)");print("\(name) \(label): \(String(format:"%.2f",ratio)):1")
  }
}
print("Presentation: preferences, validation, saved searches and text contrast passed")
let narrowed=SearchQueryOptions.restricting("laser ext:wav favorites:true in:/old",to:"/Project Sounds (copy)")
precondition(SearchQueryOptions.value("in",in:narrowed).map{SearchQueryOptions.unquoted($0)} == "/Project Sounds (copy)/")
precondition(SearchQueryOptions.value("ext",in:narrowed)=="wav")
precondition(SearchQueryOptions.value("favorites",in:narrowed)=="true")
precondition(narrowed.hasPrefix("in:"))
let rootQuery=SearchQueryOptions.restricting("(kurze düstere Lasersounds)",to:"/")
precondition(SearchQueryOptions.unquoted(SearchQueryOptions.value("in",in:rootQuery))=="/")
precondition(rootQuery.hasSuffix(" (kurze düstere Lasersounds)"))
precondition(SearchQueryOptions.tokens("  laser   ext:\"wave file\"  ").joined(separator:" ")=="laser ext:\"wave file\"")
print("Folder narrowing: filter preservation, quoted names and root boundary pass")
precondition(SearchQueryOptions.quoted("/Users/me/My Folder/")=="\"/Users/me/My Folder/\"")
precondition(SearchQueryOptions.incompleteHint("(PDFs größer als 10 MB") != nil)
precondition(SearchQueryOptions.incompleteHint("(PDFs größer als 10 MB)")==nil)
precondition(SearchQueryOptions.incompleteHint("name:\"Q4 ") != nil)
precondition(SearchQueryOptions.incompleteHint("\"folder (copy)\"")==nil)
precondition(SearchQueryOptions.incompleteHint("(Dateien mit Namen \"report (copy)\")")==nil)
print("Input composition: incomplete clauses wait; quoted parentheses remain literal")
precondition(SearchQueryOptions.extensionFilter(" .MP3, wav;mp3\nFLAC ")=="mp3;wav;flac")
precondition(SearchQueryOptions.extensionFilter("mp3, wav;tar.gz")=="mp3;wav;tar.gz")
precondition(SearchQueryOptions.extensionFilter("mp3,../wav")==nil)
precondition(SearchQueryOptions.extensionFilter(" ")==nil)
precondition(SearchQueryOptions.extensionFilter((0...100).map{"ext\($0)"}.joined(separator:","))==nil)
precondition(SearchQueryOptions.extensionFilter((0..<40).map{String(repeating:"a",count:60)+"\($0)"}.joined(separator:","))==nil)
let recentBatch=OpenRecents.updating(["old":0],adding:(0..<1000).map{"/files/\($0).mp3"},at:1)
precondition(recentBatch.count==150 && recentBatch["old"]==nil && recentBatch.values.allSatisfy{$0==1})
var opening=OpeningPreferences()
precondition(opening.set(application:"/Applications/VLC.app",for:" .MP3 "))
precondition(opening.application(for:"mp3")=="/Applications/VLC.app")
precondition(opening.application(forFileName:"Track.MP3")=="/Applications/VLC.app")
precondition(opening.set(application:"/Applications/Archive.app",for:"tar.gz"))
precondition(opening.set(application:"/Applications/Gzip.app",for:"gz"))
precondition(opening.application(forFileName:"backup.tar.gz")=="/Applications/Archive.app")
precondition(!opening.set(application:"relative.app",for:"wav"))
precondition(!opening.set(application:"/Applications/VLC.app/Contents",for:"wav"))
precondition(!opening.set(application:"/Applications/VLC.app",for:"../wav"))
opening.persist(defaults)
precondition(OpeningPreferences.load(defaults)==opening)
precondition(opening.set(application:nil,for:"mp3"))
precondition(opening.application(for:"MP3")==nil)
print("Opening preferences and multi-extension filter: validation and persistence pass")

let literalSearch="literal:"+SearchQueryOptions.quoted("a|b !(\"c\") \\ 🧪")
precondition(SearchQueryOptions.incompleteHint(literalSearch)==nil)
precondition(SearchQueryOptions.unquoted(SearchQueryOptions.value("literal",in:literalSearch))=="a|b !(\"c\") \\ 🧪")
let modes=SearchQueryOptions.setting("word","yes",in:SearchQueryOptions.setting("case","no",in:literalSearch))
precondition(SearchQueryOptions.value("case",in:modes)=="no" && SearchQueryOptions.value("word",in:modes)=="yes")
precondition(SearchQueryOptions.value("literal",in:modes)==SearchQueryOptions.value("literal",in:literalSearch))
precondition(SearchQueryOptions.replacingText("next",in:"old case:no word:yes")=="case:no word:yes next")
print("Literal punctuation and saved query options round-trip")

precondition(InstalledApps.searchWords("type:app")==[])
precondition(InstalledApps.searchWords("chat type:app")==["chat"])
precondition(InstalledApps.searchWords("type:app size:>1g")==nil)
precondition(InstalledApps.searchWords("type:doc")==nil && InstalledApps.searchWords("chat")==nil)
let appDir=FileManager.default.temporaryDirectory.appendingPathComponent("fe-apps-\(UUID().uuidString)").path
for item in ["Zed.app","ChatGPT.app","Utilities/Terminal.app","Utilities/Terminal.app/Contents/Inner.app",".Hidden.app","._ChatGPT.app","Notes.txt"] {
  try! FileManager.default.createDirectory(atPath:(appDir as NSString).appendingPathComponent(item),withIntermediateDirectories:true)
}
try! FileManager.default.createSymbolicLink(atPath:(appDir as NSString).appendingPathComponent("Applications"),withDestinationPath:appDir)
let apps=InstalledApps.list(roots:[appDir])
precondition(Set(apps.map{($0 as NSString).lastPathComponent})==["Zed.app","ChatGPT.app","Terminal.app"],"\(apps)")
let usedAt:[String:Date]=["Zed":Date(timeIntervalSince1970:200),"Terminal":Date(timeIntervalSince1970:100)]
let byUse=InstalledApps.ranked(apps,words:[],lastUsed:{usedAt[InstalledApps.displayName($0)]})
precondition(byUse.map(InstalledApps.displayName)==["Zed","Terminal","ChatGPT"])
precondition(InstalledApps.ranked(apps,words:["CHAT"],lastUsed:{_ in nil}).map(InstalledApps.displayName)==["ChatGPT"])
try? FileManager.default.removeItem(atPath:appDir)
precondition(BrowsingDefaults.addingNewestSort("type:doc")=="type:doc sort:new")
precondition(BrowsingDefaults.addingNewestSort("type:doc invoice")=="type:doc invoice")
precondition(BrowsingDefaults.addingNewestSort("type:doc sort:big")=="type:doc sort:big")
precondition(BrowsingDefaults.addingNewestSort("type:app")=="type:app")
precondition(BrowsingDefaults.addingNewestSort("size:>100m")=="size:>100m")
print("Apps filter: installed bundles only, recently used first; type filters without words list newest first")

precondition(BrowsingDefaults.addingNewestSort("dm:today")=="dm:today sort:new")
precondition(BrowsingDefaults.addingNewestSort("dm:>90d")=="dm:>90d")
let docs=BrowseFilter("type:doc sort:new")!
precondition(docs.matches(path:"/a/Report.PDF",usedAt:0,now:1) && !docs.matches(path:"/a/song.mp3",usedAt:0,now:1))
precondition(BrowseFilter("type:image")!.matches(path:"/a/x.jpeg",usedAt:0,now:1) && BrowseFilter("type:image")!.matches(path:"/a/x.jpg",usedAt:0,now:1))
let today=BrowseFilter("dm:today")!
precondition(today.matches(path:"/a/b.txt",usedAt:1000,now:1000+3600) && !today.matches(path:"/a/b.txt",usedAt:0,now:2*86400))
precondition(BrowseFilter("invoice type:doc")==nil && BrowseFilter("sort:new")==nil && BrowseFilter("dm:>90d")==nil && BrowseFilter("size:>1g")==nil)
print("Browse filters: recent files per type/date; Today lists newest first")
let arranged=QuickFilterChip.arranged(order:["doc","recent"],hidden:["Apps"]).map(\.id)
precondition(arranged.prefix(2)==["doc","recent"] && !arranged.contains("app") && arranged.count==QuickFilterChip.all.count-1)
precondition(QuickFilterChip.moving("today",by:-1,order:[],hidden:[]).prefix(2)==["today","recent"])
print("Filter bar: user order, hidden chips and moving")

precondition(SearchQueryOptions.setting("case",SearchQueryOptions.caseOption("smart"),in:"type:doc spot case:yes")=="type:doc spot")
precondition(ResultFileType.label(for:"/Apps/TextEdit.app/",directory:true)=="App")
precondition(ResultFileType.label(for:"/Docs/Video.mp4/",directory:true)=="Folder")

let customFilters=CustomFilter(label:" Large PDFs ",tokens:["size:>100m","ext:pdf"])!
let appliedFilter=customFilters.applying(to:"spot today")
precondition(appliedFilter=="size:>100m ext:pdf spot today")
precondition(customFilters.isActive(in:appliedFilter) && customFilters.applying(to:appliedFilter)=="spot today")
precondition(CustomFilter(label:"Too large",tokens:["in:"+String(repeating:"x",count:256)])==nil)
precondition(CustomFilter(label:"Free words",tokens:["size:>100m other"])==nil)
precondition(QuickFilterChip.arranged(order:[customFilters.chipID],hidden:[],custom:[customFilters]).first?.id==customFilters.chipID)
precondition(!QuickFilterChip.arranged(order:[],hidden:[customFilters.chipID],custom:[customFilters]).contains{$0.id==customFilters.chipID})
var filtersDisplay=DisplayPreferences();filtersDisplay.customFilters=[customFilters]
precondition(try! JSONDecoder().decode(DisplayPreferences.self,from:JSONEncoder().encode(filtersDisplay)).customFilters==[customFilters])

let appID="org.example.tool",team="ABCDEF1234",group="ABCDEF1234.org.example.shared"
let leftovers=AppLeftovers.candidates(bundleID:appID,name:"Demo Tool",teamID:team,home:"/Users/fixture",entries:[
  "Group Containers":[group,"ABCDEF1234.org.example.other","OTHERX1234.org.example.shared"],
  "Preferences/ByHost":[appID+".AE714526-4458-4EC9-9A46-C6F359329059.plist",appID+".other.plist"],
  "LaunchAgents":[appID+".helper.plist",appID+"baru.plist"]
],appGroups:[group])
precondition(leftovers.contains{$0.path=="/Users/fixture/Library/Caches/"+appID && $0.group == .junk})
precondition(leftovers.contains{$0.path=="/Users/fixture/Library/Application Support/Demo Tool" && $0.group == .privateData})
precondition(leftovers.contains{$0.path.hasSuffix("/Group Containers/"+group)} && leftovers.filter{$0.path.contains("/Group Containers/")}.count==1)
precondition(leftovers.filter{$0.path.contains("/Preferences/ByHost/")}.count==1)
precondition(leftovers.filter{$0.path.contains("/LaunchAgents/")}.count==1)
precondition(!AppLeftovers.candidates(bundleID:appID,name:"App",teamID:nil,home:"/Users/fixture").contains{$0.path.hasSuffix("/App")})
precondition(AppLeftovers.candidates(bundleID:"../escape",name:"Demo",teamID:nil,home:"/Users/fixture").isEmpty)
precondition(DisplayPreferences().autoCatchUpMinutes==30,"Low-wear periodic default runs every 30 min")
