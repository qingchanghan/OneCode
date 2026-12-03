import Foundation

@main
enum LibraryChecks {
    struct Row: LibrarySession {
        let agent: String
        let title = "会话"
        let id, project: String
        let updated: Double
        init(id: String, project: String, updated: Double, agent: String = "Codex") {
            self.agent = agent
            self.id = id; self.project = project; self.updated = updated
        }
        let archived: Bool? = nil, subagent: Bool? = nil
    }
    static func main() {
        let rows = [Row(id: "a", project: "/one/repo", updated: 5), Row(id: "b", project: "/two/repo", updated: 4), Row(id: "c", project: "/one/repo", updated: 3)]
        for (mode, count) in [(BrowseMode.machine, 2), (.agent, 1), (.project, 3)] {
            let groups = LibraryGroup.make(rows, order: BrowseOrder(mode), search: "", host: { $0.id == "c" ? "mac" : "linux" })
            precondition(groups.count == count && groups.flatMap(\.items).count == 3)
        }
        var order = BrowseOrder(rawValue: "机器")!
        order.toggle(.agent)
        order.toggle(.project)
        precondition(order.levels == [.machine,.agent,.project])
        precondition(BrowseOrder(rawValue: order.rawValue) == order)
        let fixture = rows + [Row(id: "d", project: "/two/repo", updated: 7, agent: "DeepSeek Harness")]
        let host: (Row) -> String = { $0.id == "c" ? "mac" : "linux" }
        let tree = LibraryGroup.make(fixture, order: order, search: "", host: host)
        let linux = tree.first { $0.title == "linux" }!
        let linuxCodex = linux.children.first { $0.title == "Codex" }!
        let macCodex = tree.first { $0.title == "mac" }!.children.first!
        precondition(linux.children.count == 2 && linuxCodex.id != macCodex.id)
        precondition(linuxCodex.children.count == 2 && linuxCodex.children.allSatisfy { $0.items.count == 1 })
        let leaves = tree.flatMap(\.children).flatMap(\.children)
        precondition(Set(leaves.map(\.id)).count == 4 && Set(leaves.flatMap(\.items).map(\.id)) == ["a","b","c","d"])
        let matching = LibraryGroup.make(fixture, order: order, search: "DeepSeek", host: host)
        precondition(matching.count == 1 && matching.first?.children.first?.children.first?.items.first?.id == "d")
        order.toggle(.machine)
        order.toggle(.machine)
        precondition(order.levels == [.agent,.project,.machine])
        precondition(LibraryGroup.make(fixture, order: order, search: "", host: host).first?.title == "DeepSeek Harness")
        precondition(BrowseOrder(rawValue: "机器|机器") == nil)
        let events = ["user","summary","tool","assistant","user","tool","assistant"].map { Event(kind: $0, text: $0, truncated: false) }
        let blocks = ActivityBlock.timeline(events, start: 35)
        precondition(blocks.map(\.id) == [35,36,38,39,40,41] && blocks[1].isProcess && !blocks[2].isProcess)
        let timed = Event(kind: "tool", text: "read", truncated: false, turnId: "a", turnDurationMs: 72000)
        let next = Event(kind: "tool", text: "write", truncated: false, turnId: "b", turnDurationMs: 700)
        let withTimes = ActivityBlock.timeline([timed, events[3], timed, next], start: 100)
        precondition(withTimes.map(\.durationText) == [nil, nil, "1 分 12 秒", "0.7 秒"])
        var call = Event(kind:"tool",text:"exec",truncated:false)
        call.callID="a";call.command="pwd"
        var other=call;other.callID="b";other.command="date"
        var reply=Event(kind:"tool",text:"/work",truncated:false,activityType:"result")
        reply.callID="a"
        let grouped=ActivityStep.group(ActivityBlock(id:50,events:[call,other,reply],isProcess:true))
        precondition(grouped.count==2 && grouped[0].id==50 && grouped[0].title=="pwd" && grouped[0].output=="/work")
        var bare=Event(kind:"tool",text:"bash",truncated:false)
        bare.toolName="bash";bare.callID="z"
        let empty=ActivityStep.group(ActivityBlock(id:0,events:[bare],isProcess:true))[0]
        precondition(empty.title=="bash" && empty.name=="bash" && empty.output.isEmpty, "a call without arguments must not repeat its name")
        var described=bare;described.command="git status";described.summary="Check repo"
        precondition(ActivityStep.group(ActivityBlock(id:0,events:[described],isProcess:true))[0].title=="Check repo")
        var read=Event(kind:"tool",text:"read",truncated:false);read.toolName="read";read.subject="/a/b.swift"
        precondition(ActivityStep.group(ActivityBlock(id:0,events:[read],isProcess:true))[0].title=="b.swift")

        let md = Markdown.parse("""
        # Title
        Intro line
        second line

        1. one
           - nested
           - [x] done
        2. two

        > quoted
        > more

        | a | b |
        |:--|--:|
        | 1 | x \\| y |
        | 2 |

        ---
        ```swift
        let x = 1
        ```
        - [ ] todo
        """.components(separatedBy: "\n"))
        guard case .heading(1, "Title") = md[0], case .paragraph("Intro line\nsecond line") = md[1],
              case .list(true, 1, let items) = md[2], items.count == 2,
              case .list(false, _, let nested) = items[0].blocks[1], nested.count == 2, nested[1].checked == true,
              case .quote(let quote) = md[3], case .paragraph("quoted\nmore") = quote[0],
              case .table(let header, let aligns, let rows) = md[4], header == ["a","b"], aligns == [0,2],
              rows == [["1","x | y"],["2",""]],
              case .rule = md[5], case .code("swift", "let x = 1") = md[6],
              case .list(false, _, let todo) = md[7], todo[0].checked == false
        else { preconditionFailure("markdown blocks: \(md)") }
        let shots = Markdown.parse(["![Mac 欢迎页](</tmp/a.png>) ![iPhone](/tmp/b.png)", "", "见 ![内联](x.png) 文字"])
        guard shots.count == 3, case .image("Mac 欢迎页", "/tmp/a.png") = shots[0], case .image("iPhone", "/tmp/b.png") = shots[1],
              case .paragraph = shots[2] else { preconditionFailure("markdown images: \(shots)") }
        let sample = "let x = \"if\" // return 1\nfunc go() { return 42 }"
        let kinds = CodeTokens.tokens(sample, language: "swift").map { (String(sample[$0.range]), $0.kind) }
        precondition(kinds.contains { $0 == ("let", .keyword) } && kinds.contains { $0 == ("\"if\"", .string) }
                     && kinds.contains { $0 == ("// return 1", .comment) } && kinds.contains { $0 == ("42", .number) }
                     && !kinds.contains { $0.0 == "if" || $0.0 == "1" }, "code tokens: \(kinds)")
        precondition(CodeTokens.tokens("anything", language: "text").isEmpty)
        let goal = Event(kind: "user", text: "<goal_round>\nObjective: \"x\"\nRound: 20/256\n\nContinue.\n</goal_round>", truncated: false)
        precondition(goal.goalRound == "第 20/256 轮" && Event(kind: "user", text: "hi", truncated: false).goalRound == nil, "goal round")
        let talk = [Event(kind: "user", text: "问题", truncated: false),
                    Event(kind: "tool", text: "ls", truncated: false),
                    Event(kind: "assistant", text: "进度说明", truncated: false, activityType: "commentary"),
                    Event(kind: "assistant", text: "| a | b |\n|---|---|\n| 1 | 2 |", truncated: false),
                    Event(kind: "user", text: "追问", truncated: false)]
        precondition(MessageSpan.messages(talk, start: 10, 14, 10).count == 3, "span keeps user and final replies only")
        precondition(MessageSpan.rangeMarkdown(talk, start: 10, agent: "Codex", 10, 13)
                     == "**你：**\n\n问题\n\n---\n\n**Codex：**\n\n| a | b |\n|---|---|\n| 1 | 2 |", "span markdown")
        precondition(ActivityStep.unmarked("**Comparing Log Snippets**") == "Comparing Log Snippets" && ActivityStep.unmarked("### 对比 `log`") == "对比 log", "reasoning titles")
        let notice = Event(kind: "user", text: "background job bash-07ba73d51ba64fc2 (bash: cd /x && tail -n 15 a.log; ps -p $(cat p) || echo \"chain exited\") finished [status: completed, exit code: 0]. Read its output with job_output.", truncated: false).backgroundNotice
        precondition(notice == .init(job: "bash-07ba73d51ba64fc2", command: "cd /x && tail -n 15 a.log; ps -p $(cat p) || echo \"chain exited\"", status: "completed", exitCode: "0"), "notice \(String(describing: notice))")
        precondition(Event(kind: "user", text: "hello", truncated: false).backgroundNotice == nil)
        precondition(PastedText.isCodeLike("ve 的日志\n[worker-3] WARN: ./requirements.txt not found\n[worker-3] [notice] A new release of pip\n[worker-3] INFO launching"), "log paste")
        precondition(PastedText.isCodeLike("['--model', 'x', '--tp', '8', '--page-size', '64', '--disaggregation-mode', 'decode', '--host', '0.0.0.0']"), "argv paste")
        precondition(!PastedText.isCodeLike("帮我看看这个问题\n为什么启动这么慢"), "prose")
        precondition(ModelName.pretty("claude-opus-5-5") == "Claude Opus 5.5" && ModelName.pretty("gpt-6.2-astra") == "GPT-6.2 Astra"
                     && ModelName.pretty("gemini-4-neon") == "Gemini 4 Neon", "model names")
        precondition(TitleSpacing.apply("Mac软件界面优化建议") == "Mac 软件界面优化建议" && TitleSpacing.apply("审查 MR 1180") == "审查 MR 1180", "title spacing")
        let okStep = ActivityStep(id: 0, event: Event(kind: "tool", text: "ls", truncated: false, command: "ls", at: 1000),
                                  results: [Event(kind: "tool", text: "a.txt\n[exit code: 0]", truncated: false, activityType: "result", at: 1800)])
        let failStep = ActivityStep(id: 1, event: Event(kind: "tool", text: "false", truncated: false, command: "false", at: 2000),
                                    results: [Event(kind: "tool", text: "boom\n[exit code: 2]", truncated: false, activityType: "result", at: 20000)])
        precondition(okStep.exitCode == 0 && failStep.exitCode == 2 && failStep.failed, "exit code parsing")
        precondition(okStep.shortDuration == nil && failStep.shortDuration == "18 秒" && ActivityStep.compactDuration(133_000) == "2 分 13 秒" && ActivityBlock.formatDuration(300_000) == "5 分", "step durations")
        // P0 #3 & P1 #4: todo_write not edit, clock hidden, reasoning phase grouping & duplicate merging
        let todoEv = Event(kind: "tool", text: "todo_write", truncated: false, toolName: "todo_write", summary: "更新待办 · 3/5 完成")
        let todoStep = ActivityStep(id: 2, event: todoEv)
        precondition(todoStep.isTodoStep && !todoStep.isEditStep && todoStep.typeTag == "待办" && todoStep.title == "更新待办 · 3/5 完成", "todo classification")
        let e1 = Event(kind: "tool", text: "edit", truncated: false, toolName: "edit", subject: "/a/index.html", diff: "+a\n-b", added: 20, removed: 4)
        let e2 = Event(kind: "tool", text: "edit", truncated: false, toolName: "edit", subject: "/a/index.html", diff: "+c", added: 14, removed: 2)
        let r1 = Event(kind: "summary", text: "**Optimizing Task Preparation**\nDetails", truncated: false)
        let phases = ActivityPhase.group([ActivityStep(id: 10, event: r1), ActivityStep(id: 11, event: e1), ActivityStep(id: 12, event: e2)])
        precondition(phases.count == 1 && phases[0].heading?.title == "优化 任务准备" && phases[0].items.count == 1 && phases[0].items[0].count == 2 && phases[0].items[0].addedLines == 34 && phases[0].items[0].removedLines == 6, "phase + merge: \(phases)")
        let clockOnly = ActivityBlock.timeline([Event(kind: "activity", text: "now", truncated: false, activityType: "clock")], start: 0)
        precondition(clockOnly.isEmpty, "clock hidden")
        // Images immediately following a list line (with angle brackets / spaces) parse as .image blocks
        let imgBlocks = Markdown.parse(["- 结果：", "  ![截图](</tmp/a b.png>)", "---", "结尾"])
        if case .list(_, _, let items) = imgBlocks.first, items.first?.blocks.count == 2,
           case .image(let alt, let src) = items.first?.blocks[1] {
            precondition(alt == "截图" && src == "/tmp/a b.png", "nested image parse")
        } else { preconditionFailure("expected nested image block: \(imgBlocks)") }
        precondition(imgBlocks.contains(.rule), "rule block parsed")

        // TranscriptPlanMemo isolation & invalidation regression tests:
        // 1. Two independent conversations with identical start, revision=1, count, isRunning, first 40 chars and last 40 chars
        //    must NEVER share a plan or reply copy text.
        let sharedFirst = String(repeating: "A", count: 48) + " common-head"
        let sharedLast = "common-tail " + String(repeating: "Z", count: 48)
        let sessionA = [
            Event(kind: "user", text: sharedFirst, truncated: false),
            Event(kind: "assistant", text: "Session-A unique body", truncated: false),
            Event(kind: "assistant", text: sharedLast, truncated: false)
        ]
        let sessionB = [
            Event(kind: "user", text: sharedFirst, truncated: false),
            Event(kind: "assistant", text: "Session-B completely different body", truncated: false),
            Event(kind: "assistant", text: sharedLast, truncated: false)
        ]
        let memoA = TranscriptPlanMemo()
        let memoB = TranscriptPlanMemo()
        let planA = memoA.plan(events: sessionA, start: 0, revision: 1, isRunning: false)
        let planB = memoB.plan(events: sessionB, start: 0, revision: 1, isRunning: false)
        precondition(planA !== planB, "independent sessions must never share a TranscriptPlan instance")
        precondition(planA.blocks[1].events.first?.text == "Session-A unique body", "session A keeps its own blocks")
        precondition(planB.blocks[1].events.first?.text == "Session-B completely different body", "session B keeps its own blocks")
        precondition(planA.replies[2]?.text == "Session-A unique body\n\n" + sharedLast, "session A copy text matches A")
        precondition(planB.replies[2]?.text == "Session-B completely different body\n\n" + sharedLast, "session B copy text matches B")

        // 2. O(1) reuse when (start, revision, isRunning) are unchanged, and rebuild on start or isRunning change.
        let planAReused = memoA.plan(events: sessionA, start: 0, revision: 1, isRunning: false)
        precondition(planAReused === planA, "unchanged (start, revision, isRunning) must hit O(1) memo")
        let planAPaged = memoA.plan(events: sessionA, start: 100, revision: 1, isRunning: false)
        precondition(planAPaged !== planA && planAPaged.blocks[0].id == 100, "changing pageStart must rebuild")
        let planARunning = memoA.plan(events: sessionA, start: 0, revision: 1, isRunning: true)
        precondition(planARunning !== planA, "changing isRunning must rebuild")

        // 3. Same-session middle-event update (same count, same first 40 chars, same last 40 chars) must NEVER reuse old plan.
        let sessionAUpdated = [
            Event(kind: "user", text: sharedFirst, truncated: false),
            Event(kind: "assistant", text: "Session-A UPDATED middle message", truncated: false),
            Event(kind: "assistant", text: sharedLast, truncated: false)
        ]
        let planA2 = memoA.plan(events: sessionAUpdated, start: 0, revision: 2, isRunning: false)
        precondition(planA2 !== planA && planA2.blocks[1].events.first?.text == "Session-A UPDATED middle message", "middle update with bumped revision must rebuild")
        precondition(planA2.replies[2]?.text == "Session-A UPDATED middle message\n\n" + sharedLast, "updated copy text matches new middle content")

        // 4. Fallback revision==0 path also detects middle-event changes by full [Event] equality.
        let fallbackMemo = TranscriptPlanMemo()
        let f1 = fallbackMemo.plan(events: sessionA, start: 0, revision: 0, isRunning: false)
        let f1Again = fallbackMemo.plan(events: sessionA, start: 0, revision: 0, isRunning: false)
        precondition(f1Again === f1, "revision==0 reuses when events are identical")
        let f2 = fallbackMemo.plan(events: sessionAUpdated, start: 0, revision: 0, isRunning: false)
        precondition(f2 !== f1 && f2.replies[2]?.text == "Session-A UPDATED middle message\n\n" + sharedLast, "revision==0 rebuilds when middle event changes")

        // Codex ::code-comment{...} parsing & grouping across blank lines
        let ccBlocks = Markdown.parse([
            "建议暂缓合入。",
            "",
            "::code-comment{title=\"[P0] 冷启动预算抛异常\" body=\"每卡 32 个新请求 \\\"quote\\\" 细节\" file=\"/a/b/c/budget.py\" start=152 end=155 priority=0}",
            "",
            "::code-comment{title=\"[P1] 历史提交冲突\" body=\"第二条说明\" file=\"/a/b/c/dspark_target.py\" start=78 end=92 priority=1}",
            "",
            "验证范围完成。"
        ])
        precondition(ccBlocks.count == 3, "expected paragraph + grouped codeComments + paragraph, got \(ccBlocks.count)")
        if case .codeComments(let comments) = ccBlocks[1] {
            precondition(comments.count == 2, "two comments grouped")
            precondition(comments[0].severity == "P0" && comments[0].cleanTitle == "冷启动预算抛异常" && comments[0].body.contains("\"quote\"") && comments[0].shortLocation == "…/b/c/budget.py:152-155")
            precondition(comments[1].severity == "P1" && comments[1].start == 78 && comments[1].end == 92)
        } else { preconditionFailure("expected .codeComments block") }

        // TodoTask dock extraction & summary formatting
        let todoEvent = Event(kind: "tool", text: "todo_write", truncated: false, toolName: "todo_write",
                              subject: "✓ 第一步\n✓ 第二步\n◌ 进行中的步骤\n○ 待开始步骤")
        let parsedTodos = TodoTask.latest(from: [todoEvent])
        precondition(parsedTodos.count == 4 && parsedTodos[0].isCompleted && parsedTodos[2].isInProgress && !parsedTodos[3].isCompleted, "todo parse")
        precondition(TodoTask.summary(parsedTodos) == "2 已完成 · 1 进行中 · 1 待开始", "todo summary: \(TodoTask.summary(parsedTodos))")
        precondition(TodoTask.summary([TodoTask(content: "a", status: "completed")]) == "1 全部完成")

        // Codex interactive HTML visualization directive parsing
        let vizBlocks = Markdown.parse([
            "正文说明",
            "\u{E200}visualize\u{E202}{\"path\":\"/tmp/demo.html\",\"mode\":\"wide\",\"title\":\"界面改版示意\"}\u{E201}"
        ])
        precondition(vizBlocks.count == 2, "expected paragraph + visualize")
        if case .visualize(let vt, let vp, let vm) = vizBlocks[1] {
            precondition(vt == "界面改版示意" && vp == "/tmp/demo.html" && vm == "wide", "visualize fields")
        } else { preconditionFailure("expected .visualize block") }
        // P0 #1: Agent question separates from user bubble
        let qaEvent = Event(kind: "user", text: "<send_user_message_question_reply>\n[{\"question\":\"请确认共享机？\",\"answer\":\"可以用\"}]\n</send_user_message_question_reply>", truncated: false)
        precondition(qaEvent.questionReplies?.count == 1 && qaEvent.questionReplies?[0].question == "请确认共享机？" && qaEvent.displayText == "可以用", "Q&A separation")
        // P0 #2 & #3 & P1 #6: Unwrap tools.exec_command, strip // @exec:, heredoc titles
        let wrapped = ToolCommand.parse("const w=\"/data/work/repo\";text(await tools.exec_command({workdir:load(\"w\"),login:false,cmd:`set -euo pipefail\ncat > orchestrate.sh <<'SH'\n#!/bin/bash\necho hi\necho bye\nSH`}))")
        precondition(!wrapped.shell.contains("tools.exec_command") && wrapped.workdir == "work/repo" && wrapped.title == "写入 orchestrate.sh · 3 行", "unwrap + heredoc: \(wrapped)")
        let pyScript = ToolCommand.parse("python3 - <<'PY'\nimport sys\nprint(1)\nPY")
        precondition(pyScript.title == "运行 Python 脚本 · 2 行" && !pyScript.isMonospaceTitle, "python heredoc: \(pyScript)")
        let execWait = ToolCommand.parse("// @exec: {\"yield_time_ms\": 1000}\ntext(await tools.write_stdin({session_id:9715,chars:\"\",yield_time_ms:58000}))")
        precondition(!execWait.title.contains("@exec") && execWait.title.contains("等待") && execWait.shell.isEmpty, "wait step: \(execWait)")
        // P1 #7: commentary is promoted out of process runs
        precondition(!Event(kind: "assistant", text: "进展说明", truncated: false, activityType: "commentary").isActivity, "commentary promoted")
        let token = ConnectionToken.encode(Data(repeating: 0x05, count: 32))
        let key = ConnectionToken.encode(Data(repeating: 0x2a, count: 32))
        let url = "https://example.com:8443/#t=\(token)&k=\(key)"
        let first = ConnectionToken(url)!
        let restored = ConnectionToken(first.portable)!
        precondition(restored.origin == "https://example.com:8443" && restored.secret == key && restored.token == token)
        for bad in [url + "&t=x", url.replacingOccurrences(of: "https:", with: "http:"), "HD1.bad.123.456"] {
            precondition(ConnectionToken(bad) == nil)
        }
        print("Single and stacked grouping, path identity, saved order, activity boundaries, token import and restoration passed")
    }
}
