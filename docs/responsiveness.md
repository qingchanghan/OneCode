# Keeping the Mac app responsive

Every freeze so far came from one of five patterns. Each has a rule, and each rule is checked.

| Pattern | What happened | Rule |
| --- | --- | --- |
| Endless animation | `repeatForever` SwiftUI animations (running arc, pulsing dot, spinning refresh) kept the main thread at 100 % and starved polling | No `repeatForever` in SwiftUI. Use `ProgressView` (animated by AppKit) for anything that spins |
| State that moves the layout it is derived from | "Following the bottom" toggled the scroll anchor, which moved the content, which toggled it back | State read from geometry (preferences, `GeometryReader`) must not change the geometry it reads, or must use two thresholds (hysteresis) and never `withAnimation` on the flip |
| Unstable measurement | `NSViewRepresentable.sizeThatFits` for replies with tables returned a different height on a second pass, so the lazy stack re-measured forever | `sizeThatFits` is cached per width and content and never guesses a width |
| Waiting on a slow service | Status and images waited on a 30 s `session/list`; Codex status read a 123 MB thread every 3 s | Ask for exactly one item (`session/projections`, `thread/turns/list`, direct attachment reads); every request has a deadline (`Worker.call`: 60 s, longer for create/sync) |
| Blocking the main thread | `launchctl` ran synchronously from Settings | Processes run off the main thread (`Worker.call`, `Task.detached`) |

## Tools

- **Hang watchdog** (`HangWatchdog.swift`): if the main thread does not answer for 3 s, the app samples itself and keeps the report in `~/Library/Logs/OneCode/hang-*.txt` (newest 20). Read "Sort by top of stack" and the `(in OneCode)` frames.
- **Stress test** (`tools/stress.sh [warm-seconds]`): drives the built app through switching large conversations, scrolling up and down, back-to-bottom, a reply streaming in (`grow`), resizing, find and the stats popover, while sampling CPU. It fails on 5 s of sustained CPU or any watchdog report. Run it after UI changes.
- Verified both ways: the stress test fails on the old following/anchor code (watchdog report full of stack-layout frames) and passes on the current code.
