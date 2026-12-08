import CoreGraphics
import EventKit

let srgb = CGColorSpace(name: CGColorSpace.sRGB)

func listColor(_ calendar: EKCalendar) -> Any {
    guard let color = calendar.cgColor, let srgb,
          let converted = color.converted(to: srgb, intent: .defaultIntent, options: nil),
          let parts = converted.components, parts.count >= 3,
          parts.prefix(3).allSatisfy({ $0.isFinite }) else { return NSNull() }
    let hex = parts.prefix(3).map { String(format: "%02X", Int((min(max($0, 0), 1) * 255).rounded())) }
    return "#" + hex.joined()
}

func listLists(_ request: [String: Any], _ store: EKEventStore) throws -> Any {
    store.calendars(for: .reminder).map {
        ["id": $0.calendarIdentifier, "title": $0.title, "writable": $0.allowsContentModifications,
         "color": listColor($0)]
    }
}
