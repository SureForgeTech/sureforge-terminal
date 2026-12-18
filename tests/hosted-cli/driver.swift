import AppKit
import ApplicationServices
import Foundation

let appURL = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let fixture = URL(fileURLWithPath: CommandLine.arguments[2])

func launchApp() throws -> NSRunningApplication {
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = true
    configuration.createsNewApplicationInstance = true
    let environmentKeys = [
        "PATH", "HOME", "SHELL", "ZDOTDIR", "TERMINAL_FIXTURE", "TERMINAL_CURSOR",
        "OPENCODE_DISABLE_AUTOUPDATE", "OPENCODE_DISABLE_DEFAULT_PLUGINS",
        "AGENT_CLI_CREDENTIAL_STORE", "CURSOR_NO_AUTO_UPDATE", "NO_OPEN_BROWSER"
    ]
    configuration.environment = ProcessInfo.processInfo.environment.filter { environmentKeys.contains($0.key) }
    var outcome: Result<NSRunningApplication, Error>?
    NSWorkspace.shared.openApplication(at: appURL, configuration: configuration) { app, error in
        if let app {
            outcome = .success(app)
        } else {
            outcome = .failure(error ?? CocoaError(.fileReadUnknown))
        }
    }
    let deadline = Date().addingTimeInterval(45)
    while outcome == nil && Date() < deadline {
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
    }
    guard let outcome else { throw CocoaError(.userCancelled) }
    return try outcome.get()
}

guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else {
    print("Hosted runner has no Accessibility or keyboard event permission.")
    exit(77)
}
let application: NSRunningApplication
do {
    application = try launchApp()
} catch {
    print("Launch Services failed to open the packaged app: \(error)")
    exit(1)
}
let process = application.processIdentifier
try String(process).write(to: fixture.appendingPathComponent("app.pid"), atomically: true, encoding: .utf8)

func read<T>(_ element: AXUIElement, _ attribute: String) -> T? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &result) == .success else {
        return nil
    }
    return result as? T
}

func find(_ element: AXUIElement, named name: String, depth: Int = 0) -> AXUIElement? {
    if depth > 24 { return nil }
    let names = [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, kAXValueAttribute]
        .compactMap { read(element, $0) as String? }
    if names.contains(name) { return element }
    let children: [AXUIElement] = read(element, kAXChildrenAttribute) ?? []
    for child in children {
        if let match = find(child, named: name, depth: depth + 1) { return match }
    }
    return nil
}

func click(_ point: CGPoint) {
    for kind in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
        let event = CGEvent(mouseEventSource: nil, mouseType: kind, mouseCursorPosition: point, mouseButton: .left)
        event?.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.07)
    }
}

func click(_ element: AXUIElement) -> Bool {
    guard let position: AXValue = read(element, kAXPositionAttribute),
          let dimensions: AXValue = read(element, kAXSizeAttribute) else { return false }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(position, .cgPoint, &point),
          AXValueGetValue(dimensions, .cgSize, &size),
          size.width > 1, size.height > 1 else { return false }
    click(CGPoint(x: point.x + size.width / 2, y: point.y + size.height / 2))
    return true
}

func focusShellInput() -> Bool {
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]]
    guard let window = windows?.first(where: {
        $0[kCGWindowOwnerPID as String] as? Int == Int(process)
            && $0[kCGWindowLayer as String] as? Int == 0
            && ($0[kCGWindowBounds as String] as? [String: CGFloat])?["Width"] ?? 0 > 600
    }), let bounds = window[kCGWindowBounds as String] as? [String: CGFloat],
       let x = bounds["X"], let y = bounds["Y"],
       let width = bounds["Width"], let height = bounds["Height"] else {
        return false
    }
    click(CGPoint(x: x + width * 0.50, y: y + height * 0.67))
    return true
}

func key(_ code: CGKeyCode, flags: CGEventFlags = []) {
    for down in [true, false] {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { continue }
        event.flags = flags
        event.post(tap: .cghidEventTap)
    }
    Thread.sleep(forTimeInterval: 0.25)
}

func typeCommand(_ command: String, submit: Bool = true) {
    let keys: [Character: CGKeyCode] = [
        "a": 0, "b": 11, "c": 8, "d": 2, "e": 14, "f": 3, "g": 5, "h": 4, "i": 34,
        "j": 38, "k": 40, "l": 37, "m": 46, "n": 45, "o": 31, "p": 35,
        "q": 12, "r": 15, "s": 1, "t": 17, "u": 32, "v": 9, "w": 13, "x": 7, "y": 16, "z": 6,
        " ": 49, "/": 44, "-": 27, "0": 29, "1": 18, "2": 19, "3": 20, "4": 21,
        "5": 23, "6": 22, "7": 26, "8": 28, "9": 25,
    ]
    for char in command {
        guard let code = keys[char] else {
            print("The test command contains a character outside the key map.")
            exit(2)
        }
        key(code)
    }
    if submit { key(36) }
}

func describe(_ element: AXUIElement, depth: Int = 0) {
    if depth > 18 { return }
    let role: String = read(element, kAXRoleAttribute) ?? ""
    let names = [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute]
        .compactMap { read(element, $0) as String? }
        .filter { !$0.isEmpty }
    if !names.isEmpty {
        print("AX \(role) \(String(names.joined(separator: " | ").prefix(120)))")
    }
    let children: [AXUIElement] = read(element, kAXChildrenAttribute) ?? []
    for child in children { describe(child, depth: depth + 1) }
}

func waitForFrontmost() -> Bool {
    for _ in 0..<60 {
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == process { return true }
        if application.isTerminated { return false }
        application.activate()
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
    }
    return false
}

func chooseTerminal() -> Bool {
    let root = AXUIElementCreateApplication(process)
    for _ in 0..<20 {
        if let button = find(root, named: "Open local terminal"), click(button) {
            return true
        }
        Thread.sleep(forTimeInterval: 0.5)
    }
    return false
}

guard waitForFrontmost() else {
    print("The packaged app never became frontmost. Launch finished: \(application.isFinishedLaunching). Terminated: \(application.isTerminated). Activation policy: \(application.activationPolicy.rawValue).")
    describe(AXUIElementCreateApplication(process))
    exit(1)
}
guard chooseTerminal() else {
    print("Could not activate the local shell control in the packaged app.")
    exit(1)
}
let root = AXUIElementCreateApplication(process)
for _ in 0..<20 {
    if find(root, named: "Disconnect") != nil || find(root, named: "localShell · connected") != nil { break }
    Thread.sleep(forTimeInterval: 0.5)
}
guard find(root, named: "Disconnect") != nil || find(root, named: "localShell · connected") != nil else {
    print("The packaged app did not report a connected local shell.")
    describe(root)
    exit(1)
}
print("The packaged app reported a connected local shell.")
guard focusShellInput(), NSWorkspace.shared.frontmostApplication?.processIdentifier == process else {
    print("Could not focus keyboard input in the packaged app.")
    exit(1)
}
if let input = find(root, named: "Terminal input") {
    AXUIElementSetAttributeValue(input, kAXFocusedAttribute as CFString, kCFBooleanTrue)
}
Thread.sleep(forTimeInterval: 0.5)

func waitFor(_ name: String, containing expected: String? = nil, seconds: Int = 30) -> Bool {
    let path = fixture.appendingPathComponent(name)
    for _ in 0..<(seconds * 5) {
        if let expected {
            if let data = try? Data(contentsOf: path) {
                let text = String(decoding: data, as: UTF8.self)
                    .replacingOccurrences(of: #"\u001b\[[0-?]*[ -/]*[@-~]"#, with: "", options: .regularExpression)
                if text.contains(expected) { return true }
            }
        } else if FileManager.default.fileExists(atPath: path.path) {
            return true
        }
        Thread.sleep(forTimeInterval: 0.2)
    }
    return false
}

func require(_ condition: Bool, _ message: String) {
    guard condition else {
        print("FAILED: \(message)")
        exit(1)
    }
    print("PASS: \(message)")
}

func verifyCursor(_ stage: String) {
    let log = "cursor-" + stage
    typeCommand("terminalcursor " + log)
    require(waitFor(log + "-started"), "the shell starts Cursor Agent " + stage)
    require(waitFor(log + ".log", containing: "Press any key to log in", seconds: 45), "Cursor Agent renders the login screen " + stage)
    Thread.sleep(forTimeInterval: 1.5)
    key(8, flags: .maskControl)
    require(waitFor(log + "-returned"), "Cursor Agent returns to the parent shell " + stage)
    Thread.sleep(forTimeInterval: 0.6)
}

verifyCursor("before")
if ProcessInfo.processInfo.environment["TERMINAL_TEST_BASELINE"] != "1" {
    typeCommand("terminalkeys")
    require(waitFor("key-ready"), "local shell exposes xterm-256color and truecolor")
    key(3, flags: .maskControl)
    require(waitFor("key-passed"), "Control-F reaches the local shell as byte 0x06")
    Thread.sleep(forTimeInterval: 0.5)
}
typeCommand("terminalopencode")
require(waitFor("opencode.log", containing: "Loopback fixture", seconds: 45), "OpenCode opens the loopback model in its screen")
typeCommand("terminal-loopback-request")
require(waitFor("opencode.log", containing: "terminal-loopback-response", seconds: 45), "OpenCode displays the streamed model response")
key(8, flags: .maskControl)
if !waitFor("opencode-returned", seconds: 4) {
    key(8, flags: .maskControl)
}
require(waitFor("opencode-returned"), "OpenCode returns to the parent shell")
verifyCursor("after")
