import AppKit
import SwiftUI

struct SearchInput: NSViewRepresentable {
  @EnvironmentObject var m:Model
  static let fontSize: CGFloat = 17
  let color:Color
  func makeCoordinator() -> Coordinator {Coordinator(m)}
  func makeNSView(context:Context) -> NSTextField {
    let field=SearchTextField(string:m.query)
    field.focused = { [weak model=m] in if model?.inputFocus != .search {model?.inputFocus = .search} }
    field.isBordered=false;field.isBezeled=false;field.drawsBackground=false
    field.isEditable=true;field.isSelectable=true;field.focusRingType = .none
    field.font = .systemFont(ofSize:Self.fontSize);field.delegate=context.coordinator
    field.usesSingleLineMode = true; field.cell?.isScrollable = true
    // Search expressions aren't prose. Don't load Writing Tools on the first edit.
    if #available(macOS 15.2,*) {field.allowsWritingTools=false}
    field.setAccessibilityLabel("Search files and folders")
    field.setAccessibilityIdentifier("fe.search")
    field.setContentCompressionResistancePriority(.defaultLow,for:.horizontal)
    m.focusSearchField = { [weak field,weak model=m] selectAll in
      guard let field,let model else {return}
      if field.stringValue != model.query {field.stringValue=model.query}
      if let window=field.window,window.firstResponder !== field,window.firstResponder !== field.currentEditor() {
        window.makeFirstResponder(field)
      }
      if let editor=field.currentEditor() as? NSTextView {
        if editor.string != model.query {editor.string=model.query}
        editor.setSelectedRange(selectAll ? NSRange(location:0,length:editor.string.utf16.count) : NSRange(location:editor.string.utf16.count,length:0))
      }
    }
    return field
  }
  func updateNSView(_ field:NSTextField,context:Context) {
    field.textColor=NSColor(color)
    if field.stringValue != m.query {
      field.stringValue=m.query
      if let editor=field.currentEditor() as? NSTextView,editor.string != m.query {
        editor.string=m.query;editor.setSelectedRange(NSRange(location:editor.string.utf16.count,length:0))
      }
    }
  }
  @MainActor final class Coordinator:NSObject,NSTextFieldDelegate {
    let model:Model
    init(_ model:Model){self.model=model}
    func controlTextDidBeginEditing(_ notification:Notification) {model.inputFocus = .search}
    func controlTextDidChange(_ notification:Notification) {
      guard let field=notification.object as? NSTextField,model.query != field.stringValue else {return}
      model.query=field.stringValue
      // Start before SwiftUI renders this edit. The request gate coalesces its onChange.
      model.onQueryChange(model.query)
    }
  }
}

private final class SearchTextField:NSTextField {
  var focused:(()->Void)?
  override func acceptsFirstMouse(for event:NSEvent?) -> Bool { true }
  override func mouseDown(with event:NSEvent) {
    focused?()
    if let window, window.isVisible {
      if !NSApp.isActive { NSApp.activate(ignoringOtherApps: true) }
      if !window.isKeyWindow { window.makeKeyAndOrderFront(nil) }
    }
    super.mouseDown(with:event)
  }
  override func becomeFirstResponder() -> Bool {
    let accepted=super.becomeFirstResponder()
    if accepted {
      if let editor=currentEditor() as? NSTextView {
        editor.isAutomaticQuoteSubstitutionEnabled=false;editor.isAutomaticDashSubstitutionEnabled=false
        editor.isAutomaticTextReplacementEnabled=false;editor.isAutomaticSpellingCorrectionEnabled=false
        editor.isContinuousSpellCheckingEnabled=false
      }
      focused?()
    }
    return accepted
  }
}
