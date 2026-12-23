import SwiftUI

/// One compact status rail, not a modal screen; all work controls remain native buttons.
struct IndexingFooter: View {
  @EnvironmentObject var m: Model
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let palette: SearchPalette
  var readOnly=false
  private var current:IndexingProgress? {readOnly ? m.lookupProgress?.progress : m.indexProgress}
  private var target:String {readOnly ? m.scope.label : m.indexingTarget}

  var body: some View {
    HStack(spacing: 10) {
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 8) {
          Text(current.map { "\(target) · \($0.activity)" } ?? m.indexingStatus)
            .font(.system(size: 11, weight: .medium)).foregroundStyle(palette.text)
            .lineLimit(1).truncationMode(.tail)
          Spacer(minLength: 4)
          if let progress=current {
            Text(progress.searchable != nil ? (m.lookupProgress?.label ?? "\(progress.searchable ?? 0) searchable") : "\(progress.files.formatted()) files")
              .font(.system(size:10)).foregroundStyle(palette.muted).monospacedDigit().lineLimit(1)
            if !progress.paused,let eta=m.lookupETA {Text(eta).font(.system(size:10)).foregroundStyle(palette.muted).monospacedDigit()}
            if let percent=progress.percent {
              Text(percent).font(.system(size:11,weight:.semibold)).monospacedDigit().foregroundStyle(palette.text).frame(minWidth:30,alignment:.trailing)
            }
          }
        }
        Group {
          if let progress=current,let fraction=progress.fraction {
            GeometryReader { geometry in
              ZStack(alignment:.leading) {
                Capsule().fill(palette.border.opacity(0.45))
                Capsule().fill(palette.selection).frame(width:geometry.size.width*fraction)
              }
            }.frame(height:4)
          } else if current?.paused == true || reduceMotion {
            Capsule().fill(palette.border.opacity(0.55)).frame(height:4)
          } else {
            ProgressView().progressViewStyle(.linear).tint(palette.selection)
          }
        }.frame(height:5)
      }
      .frame(maxWidth:.infinity)
      .accessibilityElement(children:.ignore)
      .accessibilityLabel("Indexing progress for \(target)")
      .accessibilityValue(current?.accessibleValue ?? m.indexingStatus)
      if !readOnly,let progress=current {
        Button {m.toggleIndexingPause()} label: {
          Image(systemName:progress.paused ? "play.fill" : "pause.fill").font(.system(size:11))
        }
        .buttonStyle(.bordered).controlSize(.small).frame(width:28,height:28)
        .disabled(!m.canPauseIndexing || m.indexPausePending)
        .help(progress.paused ? "Continue indexing" : "Pause indexing CPU and disk work")
        .accessibilityLabel(progress.paused ? "Continue indexing" : "Pause indexing")
      }
      if !readOnly { Button {m.stopIndexing()} label: {Image(systemName:"stop.fill").font(.system(size:10))}
        .buttonStyle(.bordered).controlSize(.small).frame(width:28,height:28)
        .help(current?.phase == .scan ? "Cancel the scan; keep the previous saved path index" : "Stop preparing search; keep the completed path index and resume preparation later")
        .accessibilityLabel("Cancel indexing") }
    }.frame(minWidth:240,maxWidth:.infinity)
  }
}
