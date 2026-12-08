import EventKit
import Foundation

// Undo for a repeating reminder marked done here (#221). Marking one done keeps its identifier
// on the open reminder, moves that reminder's dates on by its repeat, and adds one completed
// copy holding the old dates. Undo puts the dates back and deletes that copy, nothing else.

/// True when marking done did only the plain thing, so it can be put back exactly. `before` is
/// the reminder as it was, `after` the same reminder once saved, `copy` the one completed reminder
/// that appeared. Seen on this Mac (#221): a repeat that ends after a number of times loses one
/// from its count, an alarm at a fixed time moves on, and the last time completes the reminder
/// itself; none of those can be put back, and neither can any change not seen there.
func completionUndoable(_ before: [String: Any], _ after: [String: Any], _ copy: [String: Any]) -> Bool {
    let moved: Set<String> = ["due", "start", "modified"]
    let kept = ["calendarId", "calendarTitle", "title", "notes", "url", "location", "priority", "alarms"]
    guard let id = before["id"] as? String, same(after["id"], id), !same(copy["id"], id),
          before["completed"] as? Bool == false, after["completed"] as? Bool == false,
          copy["completed"] as? Bool == true,
          let rules = before["rules"] as? [Any], !rules.isEmpty,
          let copyRules = copy["rules"] as? [Any], copyRules.isEmpty,
          Set(before.keys) == Set(after.keys), Set(before.keys) == Set(copy.keys),
          before.keys.allSatisfy({ moved.contains($0) || same(before[$0], after[$0]) }),
          !same(before["due"], after["due"]),
          same(copy["due"], before["due"]), same(copy["start"], before["start"]),
          kept.allSatisfy({ same(copy[$0], before[$0]) }),
          (try? restoredComponents(before["due"])) != nil,
          (try? restoredComponents(before["start"])) != nil else { return false }
    return true
}

/// Date components exactly as a snapshot shows them (Read.swift `components`), to set back.
func restoredComponents(_ value: Any?) throws -> DateComponents? {
    if value == nil || value is NSNull { return nil }
    let parts = ["year", "month", "day", "hour", "minute", "second", "timeZone", "calendar", "isLeapMonth"]
    guard let d = value as? [String: Any], Set(d.keys) == Set(parts),
          d["calendar"] is NSNull || d["calendar"] as? String == "gregorian",
          d["timeZone"] is NSNull || (d["timeZone"] as? String).flatMap(TimeZone.init(identifier:)) != nil,
          d["isLeapMonth"] is NSNull || d["isLeapMonth"] is Bool,
          ["year", "month", "day", "hour", "minute", "second"].allSatisfy({ d[$0] is NSNull || d[$0] is Int })
    else { throw HelperError.badRequest("Snapshot date components required") }
    var c = DateComponents()
    if d["calendar"] is String { c.calendar = Calendar(identifier: .gregorian) }
    c.year = d["year"] as? Int; c.month = d["month"] as? Int; c.day = d["day"] as? Int
    c.hour = d["hour"] as? Int; c.minute = d["minute"] as? Int; c.second = d["second"] as? Int
    if let zone = d["timeZone"] as? String { c.timeZone = TimeZone(identifier: zone) }
    if let leap = d["isLeapMonth"] as? Bool { c.isLeapMonth = leap }
    return c
}

/// True when `current` is `before` again: only its modification time may differ.
func restoredState(_ before: [String: Any], _ current: [String: Any]) -> Bool {
    Set(current.keys) == Set(before.keys)
        && before.keys.allSatisfy({ $0 == "modified" || verifiedEqual($0, before[$0], current[$0]) })
}

func undoCompletion(_ request: [String: Any], _ store: EKEventStore) throws -> Any {
    guard let before = request["before"] as? [String: Any], let after = request["after"] as? [String: Any],
          let copy = request["copy"] as? [String: Any], completionUndoable(before, after, copy),
          let id = before["id"] as? String, let copyId = copy["id"] as? String,
          let due = try? restoredComponents(before["due"]),
          let start = try? restoredComponents(before["start"]) else {
        throw HelperError.badRequest("Only a completion that can be put back exactly")
    }
    guard let r = store.calendarItem(withIdentifier: id) as? EKReminder, r.refresh() else {
        throw HelperError.notFound("Reminder not found")
    }
    let found = store.calendarItem(withIdentifier: copyId) as? EKReminder
    // Already undone (this is safe to call twice): nothing to write.
    if found == nil, restoredState(before, snapshot(r)) { return snapshot(r) }
    // The copy and the reminder exactly as marking done left them; anything else (edited since,
    // marked done again, changed on another device) is refused before anything is written.
    guard let found, found.refresh(), NSDictionary(dictionary: snapshot(found)).isEqual(to: copy),
          NSDictionary(dictionary: snapshot(r)).isEqual(to: after),
          r.calendar.allowsContentModifications else {
        throw HelperError.conflict("Changed since it was marked done", current: snapshot(r))
    }
    r.dueDateComponents = due
    r.startDateComponents = start
    do {
        try store.save(r, commit: false)
        try store.remove(found, commit: false)
        try store.commit()
    } catch {
        store.reset()
        throw HelperError.uncertain("Undo failed; reread before retry: \(error)", current: nil)
    }
    let fresh = EKEventStore()
    guard let current = fresh.calendarItem(withIdentifier: id) as? EKReminder,
          fresh.calendarItem(withIdentifier: copyId) == nil,
          restoredState(before, snapshot(current)) else {
        throw HelperError.uncertain("Undo verification failed",
                                    current: (fresh.calendarItem(withIdentifier: id) as? EKReminder).map(snapshot))
    }
    return snapshot(current)
}
