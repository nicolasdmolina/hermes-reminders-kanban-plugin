"""Run the helper's own undo checks (UndoCompletion.swift) without accessing Reminders (#221)."""
import shutil
import subprocess
import sys
from pathlib import Path

import pytest


@pytest.mark.skipif(sys.platform != "darwin" or not shutil.which("swiftc"), reason="macOS Swift")
def test_only_a_completion_that_can_be_put_back_exactly_is_undoable(tmp_path):
    source = Path(__file__).resolve().parents[1] / "native" / "reminders-helper"
    main = tmp_path / "main.swift"
    main.write_text('''import Foundation
func day(_ n: Int, _ hour: Any = NSNull()) -> [String: Any] {
    ["year": 2030, "month": 3, "day": n, "hour": hour, "minute": NSNull(), "second": NSNull(),
     "timeZone": NSNull(), "calendar": "gregorian", "isLeapMonth": NSNull()]
}
let rule: [String: Any] = ["frequency": 0, "interval": 1, "endCount": NSNull()]
let before: [String: Any] = [
    "id": "one", "externalId": "one", "calendarId": "list", "calendarTitle": "RK Test",
    "title": "[RK-221] Water", "notes": "n", "url": NSNull(), "location": NSNull(), "priority": 0,
    "completed": false, "created": "c", "modified": "m1", "completedAt": NSNull(),
    "start": day(1, 0), "due": day(1), "alarms": [] as [Any], "rules": [rule]]
var after = before; after["due"] = day(2); after["start"] = day(2, 0); after["modified"] = "m2"
var copy = before; copy["id"] = "copy"; copy["externalId"] = "copy"; copy["completed"] = true
copy["completedAt"] = "t"; copy["rules"] = [] as [Any]; copy["modified"] = "c2"
assert(completionUndoable(before, after, copy))

// What EventKit was seen to do that can't be put back, and anything else unexpected.
var counted = after; var less = rule; less["endCount"] = 2; counted["rules"] = [less]
var alarmed = after; alarmed["alarms"] = [["absoluteDate": "later"]]
var last = before; last["completed"] = true; last["modified"] = "m2"
var renamed = after; renamed["title"] = "[RK-221] Other"
var still = after; still["due"] = day(1)
var oneOff = before; oneOff["rules"] = [] as [Any]
var stray = after; stray["extra"] = 1
for wrong in [counted, alarmed, last, renamed, still, stray] {
    assert(!completionUndoable(before, wrong, copy))
}
assert(!completionUndoable(oneOff, after, copy))
var copyRules = copy; copyRules["rules"] = [rule]
var copyOpen = copy; copyOpen["completed"] = false
var copyDue = copy; copyDue["due"] = day(2)
var copySelf = copy; copySelf["id"] = "one"
var copyNotes = copy; copyNotes["notes"] = "other"
var lunar = before; var moon = day(1); moon["calendar"] = "chinese"; lunar["due"] = moon
for wrong in [copyRules, copyOpen, copyDue, copySelf, copyNotes] {
    assert(!completionUndoable(before, after, wrong))
}
assert(!completionUndoable(lunar, after, copy))

// Dates go back exactly as the snapshot shows them.
var timed = day(1, 9); timed["minute"] = 0; timed["second"] = 0
timed["timeZone"] = "America/New_York"
for value in [day(1), day(1, 0), timed] {
    let back = try restoredComponents(value)
    assert(same(components(back), value))
}
let none = try restoredComponents(NSNull())
assert(none == nil)
var missing = day(1); missing.removeValue(forKey: "second")
var zone = timed; zone["timeZone"] = "Nowhere/Never"
for bad in [missing, zone, moon] {
    do { _ = try restoredComponents(bad); fatalError("accepted bad components") }
    catch HelperError.badRequest { }
}

// Put back: only the modification time may differ, and a due date's unset leap-month flag
// reads back as false.
var back = before; back["modified"] = "m3"
var leap = day(1); leap["isLeapMonth"] = false; back["due"] = leap
assert(restoredState(before, back))
assert(!restoredState(before, after))
var edited = back; edited["notes"] = "changed"
assert(!restoredState(before, edited))
print("undo checks passed")
''')
    binary = tmp_path / "undo"
    subprocess.run(["swiftc", *[str(p) for p in source.glob("*.swift") if p.name != "main.swift"],
                    str(main), "-o", str(binary)], check=True, capture_output=True)
    result = subprocess.run([str(binary)], check=True, capture_output=True, text=True)
    assert "undo checks passed" in result.stdout
