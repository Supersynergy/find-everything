import SwiftUI

struct SearchTab: Identifiable, Codable {
  let id:UUID
  var query:String
  var scope:String
  var contents:Bool
  // Selection and undo never go to disk.
  var selection:String?
  var undo=""
  enum CodingKeys:String,CodingKey {case id,query,scope,contents}
}

struct SearchSession:Codable {
  static let key="searchTabs.v1"
  static let limit=16
  var tabs:[SearchTab]
  var active:UUID
  var valid:Bool {
    (1...Self.limit).contains(tabs.count) && Set(tabs.map(\.id)).count==tabs.count &&
      tabs.contains{$0.id==active} && tabs.allSatisfy{FEScope(rawValue:$0.scope) != nil && $0.query.utf8.count<=16384}
  }
}

struct SearchTabBar:View {
  @EnvironmentObject var m:Model
  let palette:SearchPalette
  private func tabButton(_ tab:SearchTab,number:Int) -> some View {
    let active=tab.id==m.activeTab
    let query=active ? m.query : tab.query
    let label=query.isEmpty ? "New search" : query
    let scope=active ? m.scope.label : (FEScope(rawValue:tab.scope)?.label ?? tab.scope)
    let title="Search tab \(number): \(label)"
    return HStack(spacing:3) {
      Button {m.switchTab(tab.id)} label:{
        HStack(spacing:6) {
          Image(systemName:"magnifyingglass").font(.system(size:10,weight:.semibold))
          Text(label).lineLimit(1).truncationMode(.middle)
            .font(.system(size:12,weight:active ? .semibold : .regular))
        }.frame(minWidth:90,maxWidth:185,alignment:.leading).frame(height:26).contentShape(Rectangle())
      }
      .help(Text(verbatim:label+" · "+scope))
      .accessibilityIdentifier("fe.tab.\(number)")
      .accessibilityLabel(Text(verbatim:title))
      .accessibilityAddTraits(active ? .isSelected : [])
      if m.tabs.count>1 {
        Button {m.closeTab(tab.id)} label:{
          Image(systemName:"xmark").font(.system(size:9,weight:.semibold)).frame(width:20,height:24).contentShape(Rectangle())
        }.help("Close search tab").accessibilityIdentifier("fe.closeTab.\(number)").accessibilityLabel("Close search tab \(number)")
      }
    }
    .padding(.leading,9).padding(.trailing,m.tabs.count>1 ? 3 : 9)
    .foregroundStyle(active ? palette.accentText : palette.muted)
    .background(active ? palette.highlight : Color.clear,in:RoundedRectangle(cornerRadius:7))
  }
  var body:some View {
    HStack(spacing:6) {
      ScrollViewReader { reader in
        ScrollView(.horizontal,showsIndicators:false) {
          HStack(spacing:4) {
            ForEach(Array(m.tabs.enumerated()),id:\.element.id) { index,tab in
              tabButton(tab,number:index+1).id(tab.id)
            }
          }
        }
        .onChange(of:m.activeTab) {reader.scrollTo($0)}
        .onAppear {reader.scrollTo(m.activeTab)}
      }
      Button {m.newTab()} label:{
        Image(systemName:"plus").font(.system(size:13,weight:.semibold)).frame(width:26,height:26)
          .foregroundStyle(palette.accentText).contentShape(Rectangle())
      }.accessibilityIdentifier("fe.newTab").accessibilityLabel("New search tab").help("New search tab (⌘T)")
        .disabled(m.tabs.count>=SearchSession.limit)
    }.buttonStyle(.plain).padding(.horizontal,14).padding(.top,7).frame(height:34)
  }
}
