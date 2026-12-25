import AppKit
import Foundation

// 轻量 macOS 原生屏幕几何探测工具：
// 读取 AppKit NSScreen 的 safeAreaInsets 与 auxiliaryTopLeftArea/auxiliaryTopRightArea，
// 精确输出各显示器的物理刘海宽度、高度及换算到 Electron 左上角坐标系的窗口边界。
// 通过 .prohibited 策略以无界面方式初始化 AppKit，确保 NSScreen.screens 与 safeAreaInsets
// 在独立 CLI 进程中可靠返回，且不在 Dock 或菜单栏出现任何图标。

struct ScreenGeometry: Encodable {
  let displayId: UInt32
  let isPrimary: Bool
  let bounds: RectPayload
  let workArea: RectPayload
  let hasNotch: Bool
  let safeAreaTop: Double
  let menuBarHeight: Double
  let notchWidth: Double
  let notchHeight: Double
  let notchX: Double
  let scaleFactor: Double
}

struct RectPayload: Encodable {
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

struct OutputPayload: Encodable {
  let displays: [ScreenGeometry]
}

private func roundCoord(_ value: CGFloat) -> Double {
  guard value.isFinite else { return 0 }
  return (Double(value) * 100.0).rounded() / 100.0
}

private func collectDisplays() -> [ScreenGeometry] {
  let app = NSApplication.shared
  app.setActivationPolicy(.prohibited)

  let screens = NSScreen.screens
  guard let primary = screens.first else {
    return []
  }

  // AppKit 使用主屏左下角为原点（Y 向上），Electron 使用主屏左上角为原点（Y 向下）
  let primaryHeight = primary.frame.height
  let screenNumberKey = NSDeviceDescriptionKey("NSScreenNumber")

  return screens.enumerated().map { index, screen in
    let frame = screen.frame
    let visible = screen.visibleFrame
    let displayId = (screen.deviceDescription[screenNumberKey] as? NSNumber)?.uint32Value ?? 0

    let bounds = RectPayload(
      x: roundCoord(frame.origin.x),
      y: roundCoord(primaryHeight - (frame.origin.y + frame.height)),
      width: roundCoord(frame.width),
      height: roundCoord(frame.height)
    )

    let workArea = RectPayload(
      x: roundCoord(visible.origin.x),
      y: roundCoord(primaryHeight - (visible.origin.y + visible.height)),
      width: roundCoord(visible.width),
      height: roundCoord(visible.height)
    )

    let visibleTopInset = max(0, frame.maxY - visible.maxY)
    var safeAreaTop: CGFloat = 0
    var hasNotch = false
    var notchWidth: CGFloat = 0
    var notchHeight: CGFloat = 0
    var notchX: CGFloat = 0
    var menuBarHeight: CGFloat = visibleTopInset

    if #available(macOS 12.0, *) {
      safeAreaTop = max(0, screen.safeAreaInsets.top)
      if safeAreaTop > 0 {
        hasNotch = true
        notchHeight = safeAreaTop
        if let leftArea = screen.auxiliaryTopLeftArea,
           let rightArea = screen.auxiliaryTopRightArea,
           leftArea.width > 0,
           rightArea.width > 0 {
          let gap = rightArea.minX - leftArea.maxX
          if gap > 0 && gap < frame.width {
            notchWidth = gap
            notchX = leftArea.maxX - frame.minX
          } else {
            notchWidth = 184
            notchX = max(0, (frame.width - notchWidth) / 2.0)
          }
          menuBarHeight = max(menuBarHeight, max(safeAreaTop, max(leftArea.height, rightArea.height)))
        } else {
          notchWidth = 184
          notchX = max(0, (frame.width - notchWidth) / 2.0)
          menuBarHeight = max(menuBarHeight, safeAreaTop)
        }
      }
    }

    return ScreenGeometry(
      displayId: displayId,
      isPrimary: index == 0,
      bounds: bounds,
      workArea: workArea,
      hasNotch: hasNotch,
      safeAreaTop: roundCoord(safeAreaTop),
      menuBarHeight: roundCoord(menuBarHeight),
      notchWidth: roundCoord(notchWidth),
      notchHeight: roundCoord(notchHeight),
      notchX: roundCoord(notchX),
      scaleFactor: roundCoord(screen.backingScaleFactor)
    )
  }
}

let payload = OutputPayload(displays: collectDisplays())
let encoder = JSONEncoder()
let output: String
if let data = try? encoder.encode(payload), let text = String(data: data, encoding: .utf8) {
  output = text + "\n"
} else {
  output = "{\"displays\":[]}\n"
}
try? FileHandle.standardOutput.write(contentsOf: Data(output.utf8))
