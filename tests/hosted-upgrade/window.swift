import CoreGraphics
import Foundation

let pid = Int(CommandLine.arguments[1])
let windows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
let opened = windows?.contains { window in
    guard window[kCGWindowOwnerPID as String] as? Int == pid,
          window[kCGWindowLayer as String] as? Int == 0,
          let bounds = window[kCGWindowBounds as String] as? [String: CGFloat] else {
        return false
    }
    return (bounds["Width"] ?? 0) >= 640 && (bounds["Height"] ?? 0) >= 400
} ?? false
exit(opened ? 0 : 1)
