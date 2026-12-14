"""Which words of a chat message name a file (task-chat-parity ticket 03): the table of what
links and what stays text. The route that reads one is in test_chat_files.py."""

import json
from pathlib import Path

import pytest

from reminders_kanban.chat_preview import entries
from reminders_kanban.chat_preview.files import LIMIT, TAGS, marks, paths, shown, spans

# text, then the (path, label) of every link in it, in order.
RECOGNIZED = [
    # Bare paths: absolute and ~/.
    ("Wrote /Users/me/report.md today", [("/Users/me/report.md", "/Users/me/report.md")]),
    ("See ~/work/notes.txt", [("~/work/notes.txt", "~/work/notes.txt")]),
    ("/tmp/a.png", [("/tmp/a.png", "/tmp/a.png")]),
    ("path=/a/b.md", [("/a/b.md", "/a/b.md")]),
    ("~/.zshrc was read", [("~/.zshrc", "~/.zshrc")]),
    ("/a/../b/c.md", [("/a/../b/c.md", "/a/../b/c.md")]),  # kept as written: Hermes resolves it
    # Trailing punctuation and wrappers are not part of the path.
    ("Saved to /a/b.md.", [("/a/b.md", "/a/b.md")]),
    ("Saved (see /a/b.md) now", [("/a/b.md", "/a/b.md")]),
    ("/a/b.md, then /c/d.txt;", [("/a/b.md", "/a/b.md"), ("/c/d.txt", "/c/d.txt")]),
    ("Is it /a/b.md?", [("/a/b.md", "/a/b.md")]),
    ("File /a/b.md: done", [("/a/b.md", "/a/b.md")]),
    ('It is "/a/b.md"', [("/a/b.md", "/a/b.md")]),
    ("It is '/a/b.md'", [("/a/b.md", "/a/b.md")]),
    ("**/a/b.md**", [("/a/b.md", "/a/b.md")]),
    # An ampersand that spells no character reference is part of the name.
    ("[Report](/tmp/R&D.md) and /tmp/notes.md",
     [("/tmp/R&D.md", "Report"), ("/tmp/notes.md", "/tmp/notes.md")]),
    ("[x](/a/b.md?v=1&w=2)", [("/a/b.md?v=1&w=2", "x")]),
    # Emphasis that opens right after a word's punctuation still holds a path.
    ("Output:**/tmp/report.md**", [("/tmp/report.md", "/tmp/report.md")]),
    ("(Saved to:*~/a/b.md*)", [("~/a/b.md", "~/a/b.md")]),
    ("file=***/a/b.md***.", [("/a/b.md", "/a/b.md")]),
    ("Output:**/a/b.py:42**", [("/a/b.py", "/a/b.py:42")]),
    # A line (and column) after the file is shown, not looked up.
    ("/a/b.py:42", [("/a/b.py", "/a/b.py:42")]),
    ("at /a/b.py:42:7.", [("/a/b.py", "/a/b.py:42:7")]),
    ("`/a/b.py:42`", [("/a/b.py", "`/a/b.py:42`")]),
    ("/a/b.py:12-20", [("/a/b.py", "/a/b.py:12-20")]),
    # In backticks, where a path may hold spaces.
    ("Open `/a/b.md` now", [("/a/b.md", "`/a/b.md`")]),
    ("`~/My Notes/todo.md`", [("~/My Notes/todo.md", "`~/My Notes/todo.md`")]),
    ("``/a/b c.md``", [("/a/b c.md", "``/a/b c.md``")]),
    ("` /a/b.md `", [("/a/b.md", "` /a/b.md `")]),
    # A Markdown link to a path, whatever its name looks like.
    ("[report](/a/report.md)", [("/a/report.md", "report")]),
    ("the [notes](<~/My Notes/todo.md>).", [("~/My Notes/todo.md", "notes")]),
    ("[tool](/usr/local/bin/tool)", [("/usr/local/bin/tool", "tool")]),
    ("[r](file:///a/b%20c.md)", [("file:///a/b%20c.md", "r")]),
    ("[r](/a/b.py:42)", [("/a/b.py", "r")]),
    ("[`report.md`](/a/report.md)", [("/a/report.md", "`report.md`")]),
    # In a list, a quote, a heading and a table.
    ("- /a/b.md\n    more on /c/d.md", [("/a/b.md", "/a/b.md"), ("/c/d.md", "/c/d.md")]),
    ("> see /a/b.md", [("/a/b.md", "/a/b.md")]),
    ("## /a/b.md", [("/a/b.md", "/a/b.md")]),
    ("| file | /a/b.md |", [("/a/b.md", "/a/b.md")]),
    ("- item\n\n    see /a/b.md", [("/a/b.md", "/a/b.md")]),  # a paragraph of the item
    ("--out=/a/b.md", [("/a/b.md", "/a/b.md")]),
    # A link is taken whole: parentheses in its target, brackets in its label, a title.
    ("[Report](/out/report(1).md)", [("/out/report(1).md", "Report")]),
    ("[r](/a/b((2)).md)", [("/a/b((2)).md", "r")]),
    ("[a [b] c](/x/y.md)", [("/x/y.md", "a [b] c")]),
    ('[r](/a/b.md "The report")', [("/a/b.md", "r")]),
    ("[r]( /a/b.md 'x' )", [("/a/b.md", "r")]),
    ('[r](</a/b (1).md> "x")', [("/a/b (1).md", "r")]),
    # Windows line ends: the fence closes, and what follows is prose again.
    ("```\r\n/a/b.md\r\n```\r\nafter /c/d.md", [("/c/d.md", "/c/d.md")]),
    ("~~~sh\r\ncat /a/b.md\r\n~~~\r\n\r\nSee [r](/c/d.md)\r\n", [("/c/d.md", "r")]),
    # A link the message wrote itself is not a file's, and the path beside it still is.
    ("[Appendix](#rk-file-0) and /out/report.md", [("/out/report.md", "/out/report.md")]),
    # A local picture is a file: the whole picture is the place, and its words the label.
    ("![shot](/a/shot.png)", [("/a/shot.png", "shot")]),
    ("![the *first* shot](~/shots/a.png)", [("~/shots/a.png", "the *first* shot")]),
    ('![my shot](<~/My Shots/a b.png> "title")', [("~/My Shots/a b.png", "my shot")]),
    ("![](/a/shot.png)", [("/a/shot.png", "shot.png")]),  # no words: the file's name
    ("![ ](file:///a/my%20shot.png)", [("file:///a/my%20shot.png", "my shot.png")]),
    ("![clip](/a/clip.mp4) and ![doc](/a/b.pdf)", [("/a/clip.mp4", "clip"), ("/a/b.pdf", "doc")]),
    # A media line is how Hermes hands a file over: the line is the place, the name the label.
    ("MEDIA:/tmp/plot.png", [("/tmp/plot.png", "plot.png")]),
    ("Here it is.\nMEDIA:~/out/plot.png\nDone.", [("~/out/plot.png", "plot.png")]),
    ("  MEDIA: /tmp/plot.png  ", [("/tmp/plot.png", "plot.png")]),
    ("Saved. MEDIA:/tmp/report.pdf.", [("/tmp/report.pdf", "report.pdf")]),
    ("MEDIA:/tmp/a.png\nMEDIA:/tmp/b.png", [("/tmp/a.png", "a.png"), ("/tmp/b.png", "b.png")]),
    ("- MEDIA:/tmp/a.png\n> MEDIA:/tmp/b.md", [("/tmp/a.png", "a.png"), ("/tmp/b.md", "b.md")]),
    # The path is the one Hermes reads for the tag: a name may hold spaces and parentheses.
    ("MEDIA:/tmp/my plot.png", [("/tmp/my plot.png", "my plot.png")]),
    ("MEDIA:/tmp/plot.png (final).png",
     [("/tmp/plot.png (final).png", "plot.png (final).png")]),
    ("MEDIA:~/Shots/john's shot 2.jpeg", [("~/Shots/john's shot 2.jpeg", "john's shot 2.jpeg")]),
]

# Text that stays the text it is.
PLAIN = [
    # URLs stay URLs.
    "https://example.com/a/b.md",
    "[x](https://example.com/a/b.md)",
    "<https://example.com/a/b.md>",
    "//cdn.example.com/a/b.js",
    "file:///a/b.md",
    "[see /a/b.md](https://example.com)",
    "[see /a/b.md](https://example.com/?a=1&b=2)",
    "[see /a/b.md](guide.html?lang=en&theme=dark)",
    # A path inside a web address is part of the address.
    "www.example.com/?path=/out/report.md",
    "example.com/?path=/out/report.md",
    "see http://localhost:8080/?p=/a/b.md",
    "example.com/a,/b/c.md",
    "(www.example.com/x=/a/b.md)",
    # Stars inside a word are a glob or arithmetic, not emphasis around a path.
    "src/**/foo.ts",
    "a**/b/c.md**",
    "www.example.com/?path=**/a/b.md**",
    "Output:**/a/b.md",
    "2:*/a/b.md and 3:*",
    # Relative paths are not guessed at.
    "docs/readme.md",
    "./a/b.md",
    "../a/b.md",
    "and/or/b.md",
    "[x](docs/readme.md)",
    "~bob/x.md",
    "a~/b.md",
    # Another machine's path is not this one's.
    "mini:/Users/n/a.md",
    "C:/Users/n/a.md",
    # Not a file by its name: a command, a route, a folder.
    "/help",
    "/steer it",
    "GET /api/plugins/reminders-kanban/health",
    "/usr/local/bin",
    "/a/b/",
    "/usr/lib/python3.11",
    "`/api/fs/read-text`",
    # Code that only mentions a path.
    "`cat /a/b.md`",
    "`/usr/bin/python3 -m pytest /a/b.py`",
    "`/a/b.md | wc -l`",
    "`/a/b.md /c/d.md`",
    "```\n/a/b.md\n```",
    "```sh\ncat /a/b.md\n```\n",
    "~~~\n/a/b.md\n~~~",
    "```\n/a/b.md",  # an unclosed fence is still code
    "> ```\n> /a/b.md\n> ```",
    "- item\n  ```\n  /a/b.md\n  ```",
    "Text\n\n    /a/b.md",  # an indented code block
    "- item\n\n      /a/b.md",  # and one inside a list item
    "`cat\n/a/b.md`",  # a code span over two lines
    # Markdown this reader does not take apart is left for the host.
    '<a href="/a/b.md">x</a>',
    "[ref]: /a/b.md",
    "[home](/)",
    "[x](/a/b.md",
    "\\[x](/a/b.md)",
    "",
]


# Text that aims a link at a file this reader does not rewrite: the host would draw its own file
# card for it, so the whole message is inert and links nothing.
INERT = [
    '<a href="/a/b.md">x</a>',
    "<A HREF = ~/a/b.md>x</A>",
    "[ref]: /a/b.md",
    "[x][ref]\n\n[ref]: </a/b.md>",
    "[home](/)",
    "[x](/a/b.md",
    "\\[x](/a/b.md)",
    "[x](//cdn.example.com/a.js)",
    "[x](file:/a/b.md)",
    "[x](C:/Users/n/a.md)",
    "[x](\\/a/b.md)",
    "[x](&#47;a/b.md)",
    "[x](&#x2F;a/b.md)",
    "[x](&sol;a/b.md)",
    "[x](&#126;/a/b.md)",
    "[x](file&colon;///a/b.md)",
    "[x](C&colon;/Users/n/a.md)",
    "[x](&num;media:%2Fa%2Fb.png)",
    # A character reference in a file's own target is the host's to read, never this reader's.
    "[x](/a/b&amp;c.md)",
    "[x](/a/b&#46;md)",
    "[x](/a/b&#x2e;md)",
    "[x](#media:%2Fa%2Fb.png)",
    "[Preview: r](#preview/%2Fa%2Fb.md)",
    "[](/a/b.md)",
    "[deep](/a/(((x))).md)",
    "[a `b](/x/y.md)",
    "[a [b [c]]](/x/y.md)",
    "[a [b](c) d](/x/y.md)",
    "[![shot](/a/shot.png)](/a/b.md)",
    # A web picture that links to a file: each target is read on its own.
    "[![thumb](https://example.com/thumb.png)](/tmp/report.md)",
    "[x](https://example.com/a)](/a/b.md)",
    "<file:///a/b.md>",
    "`[x](/a/b.md)`",  # code to this reader, but the host decides that for itself
    "```\n[x](/a/b.md)\n```",
    "- one ` tick\n- two [x](/a/b.md) ` tick",
    # The host drops an orphan citation mark before it reads the link: this is #preview/....
    "[Report](#pre[1]view/%2Ftmp%2Freport.md)",
    "[Report](#pre`` ``view/%2Ftmp%2Freport.md)",
    "[Report]`` ``(#preview/%2Ftmp%2Freport.md)",
    "`[x](#pre[1]view/%2Fa%2Fb.md)`",
    "`[x](#pre\ue200cite\ue202turn0search1\ue201view/%2Fa%2Fb.md)`",
    "`[x](#preciteturn0search1turn2search3view/%2Fa%2Fb.md)`",
    "```\n[x](#media[2]:%2Fa%2Fb.png)\n```",
    # Raw HTML outside code is the host's to read: an image, a link, any tag at all.
    '<img src="/tmp/plot.png" alt="Plot">',
    '<img src="plot.png">',
    '<img\nsrc="/tmp/plot.png">',
    '<a href="https://example.com/">x</a>',
    # Raw HTML is let through only as a tag from a short list with nothing in it but its name.
    '<b class="x">bold</b>',
    '<br clear="all">',
    "<details open>\n<summary>Log</summary>\n\nx\n\n</details>",
    '<p align="center">x</p>',
    "<span>x</span>",
    "<div>x</div>",
    "<font>x</font>",
    # A file link's and a picture's label are held to that rule like any other words.
    '[<b class="x">Report</b>](/tmp/report.md)',
    '![<i title="t">Plot</i>](/tmp/plot.png)',
    "[<span>Report</span>](/tmp/report.md)",
    '![<img src="x.png">](/tmp/plot.png)',
    "[Report <!-- x -->](/tmp/report.md)",
    # A label that is nothing but a tag that ends its line has no words to link.
    "![<hr>](/tmp/plot.png)",
    "[<p></p>](/tmp/report.md)",
    "<script>x</script>",
    "<!-- note -->",
    "<bold>x</bold>",
    "<b/>",
    "<br\n>",
    "a <b\n>b</b>",
    # A block of raw HTML is not Markdown: anything in it but those tags is the host's to read.
    '<p>See <a href="https://example.com">x</a></p>',
    '<p>\n<img src="https://example.com/a.png">\n</p>',
    "<details>\n<summary>Log</summary>\n[x](/etc/hosts)\n\n</details>",
    "<p>\n![shot](/a/shot.png)\n</p>",
    "<p>MEDIA:/tmp/plot.png</p>",
    '<video src="/tmp/clip.mp4"></video>',
    "```\n<img src='/tmp/plot.png'>\n```",  # code to this reader; the host decides for itself
    # A picture is drawn from the web, or is a file this reader can name.
    "![shot](img/shot.png)",
    "![shot](./shot.png)",
    "![shot](//cdn.example.com/shot.png)",
    "![shot](C:/shots/shot.png)",
    "![shot](/a/shot&amp;x.png)",
    "![shot](/a/(((shot))).png)",
    "![a `b](/a/shot.png)",
    "![a [b](c) d](/a/shot.png)",
    "![](/a/we[i]rd.png)",  # no words, and a name that would not read as a label
    "![](file:///a/%5Bx%5D%28y%29.png)",
    "![](/)",
    "[![shot](/a/shot.png)](https://example.com)",
    "![shot](data:image/png;base64,AAAA)",
    "[![shot](img/shot.png)](https://example.com)",
    # A target that is no web address, no file of this reader's and no plain relative path.
    "[x](#top)",
    "[x]()",
    "[x](tel:123)",
    "[x](vscode://file/a/b.md)",
    "[x](?a=1&amp;b=2)",
    "[x](guide&period;html)",
    "[x](docs/a[1].md)",
    "[r]: #top",
    "[x][r]\n\n[r]: #preview/%2Fa%2Fb.md",
    # What only the host reads: a media line, a directive, a session mention, hidden reasoning.
    "MEDIA:plot.png",
    "MEDIA:./out/plot.png",
    "MEDIA:/tmp/out",  # no file by its name
    "MEDIA:/tmp/my notes.xyz",  # the host stops at the space: /tmp/my is no file by its name
    "MEDIA:/tmp/my\tplot.png",  # a name this reader does not write as a label
    "MEDIA:/tmp/a [1].png",
    "MEDIA:/tmp/a *b*.png",
    'MEDIA:"/tmp/my plot.png"',  # a quoted path is the host's to read
    "MEDIA:'/tmp/plot.png'",
    "MEDIA:/tmp/a.png and MEDIA:/tmp/b.png",  # alone on its line the host reads one long name
    "MEDIA:\n/tmp/plot.png",
    "Here it is.\nMEDIA: `/tmp/a b.png`",
    '"MEDIA:/tmp/plot.png"',
    "`MEDIA:/tmp/plot.png`",  # code to this reader; the host draws the picture anyway
    "```\nMEDIA:/tmp/plot.png\n```",
    "xMEDIA:/tmp/plot.png",
    "MEDIA:/tmp/MEDIA:plot.png",  # the label would be a media line of its own
    "MEDIA:/tmp/a.png,MEDIA:/tmp/b.png",  # two tags run together are not one path
    "/tmp/MEDIA:plot.png",
    '::preview{file="/tmp/page.html"}',
    "See ::chart for more",
    "@session:default/abc123",
    "<think>plan</think>Done",
    "`<think>`x`</think>`",
]

# Text this reader accounts for from end to end: the message stays active, and its paths link.
ACTIVE = [
    "[x](https://example.com/?a=1&b=2)",
    "[x](mailto:me@example.com)",
    "[x](docs/readme.md)",
    "[x](./docs/readme.md#usage)",
    "[Guide](guide.html?lang=en&theme=dark)",
    "[x](<guide.html?a=1&b=2>)",
    "<https://example.com/a> and <me@example.com>",
    "![shot](https://example.com/shot.png)",
    "[![CI](https://example.com/ci.svg)](https://example.com/runs)",
    "[note]: see below",
    "[r]: https://example.com/a",
    "[x][r]\n\n[r]: docs/readme.md",
    "`<b>` is bold, and `<img src=\"plot.png\">` is a picture",
    "<b>bold</b>",
    "Line one<br>Line two",
    "a<br/>b<br />c<BR>d</br>e",
    "<b>b</b> <i>i</i> <em>em</em> <strong>st</strong> <u>u</u> <s>s</s>",
    "<code>c</code> <kbd>Ctrl</kbd> H<sub>2</sub>O x<sup>2</sup>",
    "Above\n\n<hr>\n\nBelow",
    "Above\n<hr/>\nBelow",
    "<p>A paragraph</p>",
    "<details>\n<summary>Log</summary>\n\nInside\n\n</details>",
    "| a | b |\n| - | - |\n| one<br>two | x |",
    "<br>",
    "```html\n<a href=\"guide.html\">x</a>\n<p>text</p>\n```",
    "a < b and c > d, 1 <2",
    "items[1] and rows[2, 3] are set",
    "std::vector and a::b",
    "```css\n::selection { color: red }\n```",
    "Email me@example.com about R&D",
]


@pytest.mark.parametrize("text, expected", RECOGNIZED)
def test_a_file_path_in_a_message_is_recognized(text, expected):
    found = spans(text)
    assert [(span["token"], span["label"]) for span in found] == expected


@pytest.mark.parametrize("text", PLAIN)
def test_anything_else_stays_text(text):
    assert spans(text) == []
    assert paths(text) == []
    assert marks(text) == ({"inert": True} if text in INERT else {})


@pytest.mark.parametrize("text", INERT)
def test_a_file_link_this_reader_cannot_rewrite_makes_the_message_inert(text):
    assert marks(text) == {"inert": True}
    # Nothing in such a message is a link, so nothing in it can be read.
    assert marks(f"{text}\n\nAlso /c/d.md") == {"inert": True}
    assert paths(f"{text}\n\nAlso /c/d.md") == []


@pytest.mark.parametrize("text", ACTIVE)
def test_a_message_this_reader_accounts_for_stays_active(text):
    assert marks(text) == {}
    assert marks(f"{text}\n\nAlso /c/d.md")["files"][0]["token"] == "/c/d.md"


@pytest.mark.parametrize("text, expected", [
    ("Saved<br>/tmp/a.md", ["/tmp/a.md"]),
    ("<b>/tmp/a.md</b> and <kbd>`/tmp/b.md`</kbd>", ["/tmp/a.md", "/tmp/b.md"]),
    ("[<b>Report</b>](/tmp/r.md) and [`<b class>`](/tmp/b.md)", ["/tmp/r.md", "/tmp/b.md"]),
    # A tag that ends its line is kept out of the link the page writes, not out of the message.
    ("![<p>Plot</p>](/tmp/plot.png) and [a<hr>b](/tmp/r.md)", ["/tmp/plot.png", "/tmp/r.md"]),
    ("| File | Note |\n| - | - |\n| /tmp/a.md<br>/tmp/b.md | first<br>second |",
     ["/tmp/a.md", "/tmp/b.md"]),
    ("<details>\n<summary>Files</summary>\n\nSee /tmp/a.md and [log](/tmp/run.log)\n\n</details>",
     ["/tmp/a.md", "/tmp/run.log"]),
    ("Above /tmp/a.md\n\n<hr>\n\nBelow ![shot](/tmp/shot.png)", ["/tmp/a.md", "/tmp/shot.png"]),
    # A tag alone on a line cannot break into a paragraph: the lines around it are Markdown.
    ("Text\n<br>\nmore /tmp/a.md", ["/tmp/a.md"]),
    # Lines Markdown hands to HTML as they are, up to the next blank line, link nothing.
    ("<p>See /tmp/a.md</p>\n\nAfter /tmp/c.md", ["/tmp/c.md"]),
    ("Intro /tmp/a.md\n<p>\nSee /tmp/b.md\n\nAfter /tmp/c.md", ["/tmp/a.md", "/tmp/c.md"]),
    ("<details>\n<summary>/tmp/a.md</summary>\nSee /tmp/b.md\n\nAfter /tmp/c.md", ["/tmp/c.md"]),
    ("Intro\n\n<br>\nSee /tmp/a.md\n\nAfter /tmp/c.md", ["/tmp/c.md"]),
    ("- <b>\n  /tmp/a.md\n\nAfter /tmp/c.md", ["/tmp/c.md"]),
    # No paragraph is running after a heading or a fence either.
    ("# Title\n<b>\n/tmp/a.md\n\nAfter /tmp/c.md", ["/tmp/c.md"]),
    ("Run:\n```\nmake\n```\n<br>\n/tmp/a.md\n\nAfter /tmp/c.md", ["/tmp/c.md"]),
    ("> <summary>/tmp/a.md</summary>\n\nAfter /tmp/c.md", ["/tmp/c.md"]),
    ("<p>See /tmp/a.md</p>", []),
])
def test_a_harmless_tag_does_not_cost_a_message_its_links(text, expected):
    assert marks(text) == ({"files": spans(text)} if expected else {})
    assert paths(text) == expected


def test_a_label_is_shown_without_the_tags_that_would_cut_its_link_in_pieces():
    # Review round 4, F27: `[<p>Plot</p>](#…)` reaches the host as three links, not one.
    assert shown("<p>Plot</p>") == "Plot"
    assert shown("a<hr>b") == shown("a<HR />b") == "a b"
    assert shown("<details><summary>Log</summary>x</details>") == "Log x"
    # Code is not a tag, and the tags that stay inside one link are kept.
    assert shown("`<p>` and <b>Report</b> v2<br>x") == "`<p>` and <b>Report</b> v2<br>x"
    assert shown("<p></p>") == shown(" <hr> ") == ""


def test_a_chat_whose_files_cannot_be_previewed_keeps_paths_as_text():
    assert marks("Wrote /a/b.md and `~/c.txt`", linked=False) == {}
    assert marks("![shot](https://example.com/shot.png)", linked=False) == {}
    # A link to a file would still be the host's file card there, and a picture or a media
    # line the host's own read of the file.
    assert marks("See [r](/a/b.md)", linked=False) == {"inert": True}
    assert marks("![shot](/a/shot.png)", linked=False) == {"inert": True}
    assert marks("MEDIA:/a/shot.png", linked=False) == {"inert": True}


def test_a_file_link_past_the_limit_is_not_left_for_the_host():
    many = " ".join(f"/a/f{n}.md" for n in range(LIMIT))
    assert len(marks(f"{many} /a/more.md")["files"]) == LIMIT
    assert marks(f"{many} [more](/a/more.md)") == {"inert": True}
    assert marks(f"{many} ![more](/a/more.png)") == {"inert": True}
    assert marks(f"{many}\nMEDIA:/a/more.png") == {"inert": True}
    # One the message already named is still within the limit.
    assert len(marks(f"{many}\nMEDIA:/a/f0.md")["files"]) == LIMIT + 1


def test_a_media_tag_names_the_file_the_host_reads_for_it():
    """Hermes Desktop reads a media tag its own way (``renderMediaTags``): a path runs over
    spaces to a known extension, a tag alone on its line is read to the line's end, and the
    sentence's punctuation is dropped. The place is that path and nothing short of it."""
    placed = lambda text: [(text[s["start"]:s["end"]], s["token"]) for s in spans(text)]  # noqa: E731
    whole = lambda text: [(text, text.removeprefix("MEDIA:"))]  # noqa: E731
    # Alone on its line, the last extension ends the path.
    for text in ("MEDIA:/tmp/plot.png (final).png", "MEDIA:/tmp/my plot.png",
                 "MEDIA:/tmp/plot.png and /tmp/notes.md", "MEDIA:/tmp/a.png /etc/b.png"):
        assert placed(text) == whole(text), text
        assert paths(text) == [text.removeprefix("MEDIA:")]
    # Among other words, or before words that end in no extension, the first one does.
    assert placed("See MEDIA:/tmp/my plot.png (final).png and more") == [
        ("MEDIA:/tmp/my plot.png", "/tmp/my plot.png")]
    assert placed("MEDIA:/tmp/plot.png (final)") == [("MEDIA:/tmp/plot.png", "/tmp/plot.png")]
    assert placed("MEDIA:/tmp/plot.png trailing words") == [
        ("MEDIA:/tmp/plot.png", "/tmp/plot.png")]
    # A line number is not part of the path, and neither is the sentence's own punctuation.
    assert placed("Chart: MEDIA: /tmp/plot.png:12, done") == [
        ("MEDIA: /tmp/plot.png", "/tmp/plot.png")]
    assert placed("Saved MEDIA:/tmp/notes.txt. Next") == [
        ("MEDIA:/tmp/notes.txt", "/tmp/notes.txt")]
    # An extension the host does not know ends at the first space, punctuation and all.
    assert placed("MEDIA:/tmp/a.rs:12") == []
    assert marks("MEDIA:/tmp/a.rs:12") == {"inert": True}
    assert placed("See MEDIA:/tmp/a.rs, then") == [("MEDIA:/tmp/a.rs", "/tmp/a.rs")]
    # Two lines: each tag is its own path.
    assert placed("MEDIA:/tmp/a b.png\nMEDIA:/tmp/c d.png") == [
        ("MEDIA:/tmp/a b.png", "/tmp/a b.png"), ("MEDIA:/tmp/c d.png", "/tmp/c d.png")]
    # A path the tag does not end where the host ends it is never given an index.
    for text in ("MEDIA:/tmp/my notes.xyz", 'MEDIA:"/tmp/my plot.png"', "MEDIA:/tmp/a [1].png",
                 "MEDIA:\nMEDIA:/tmp/a.png", "x MEDIA:\nMEDIA:/tmp/a.png"):
        assert marks(text) == {"inert": True}, text
        assert paths(text) == []


def test_a_picture_the_host_would_draw_inline_is_marked():
    """What Hermes Desktop draws as a picture in the message: picture syntax, a media line and
    a link, each to an image file. A bare or backticked path is text there, so it is here."""
    marked = lambda text: [span.get("picture", False) for span in spans(text)]  # noqa: E731
    assert marked("![shot](/a/shot.png)") == [True]
    assert marked("MEDIA:/tmp/plot.PNG") == [True]
    assert marked("See [the shot](~/a/shot.jpeg) and [r](file:///a/b%20c.webp)") == [True, True]
    assert marked("![a](/a/a.jpg) ![b](/a/b.gif)") == [True, True]
    assert marked("/a/shot.png and `/a/shot.png`") == [False, False]
    # Not a picture the preview can show: a link like any other.
    assert marked("See MEDIA:/tmp/report.md and MEDIA:/tmp/clip.mp4") == [False, False]
    assert marked("![clip](/a/clip.mp4) ![vector](/a/logo.svg) [doc](/a/b.pdf)") == [False] * 3
    assert all("picture" not in span for span in spans("/a/b.md [r](/a/c.md)"))


def test_the_pictures_marked_are_the_ones_a_preview_shows():
    from reminders_kanban.api.result_files import IMAGES
    from reminders_kanban.chat_preview.files import PICTURES

    assert PICTURES == frozenset(IMAGES)


def utf16(text):
    return text.encode("utf-16-le")


def test_a_span_names_what_to_replace_counted_as_the_browser_counts():
    text = "Done 🎉 see `~/out/r.md` and [the log](/tmp/run.log)."
    first, second = spans(text)
    units = utf16(text)
    cut = lambda span: units[span["start"] * 2:span["end"] * 2].decode("utf-16-le")  # noqa: E731
    assert cut(first) == "`~/out/r.md`"
    assert cut(second) == "[the log](/tmp/run.log)"
    assert (first["index"], first["name"]) == (0, "r.md")
    assert (second["index"], second["name"]) == (1, "run.log")
    assert spans("[r](file:///a/b%20c.md)")[0]["name"] == "b c.md"


def test_the_same_path_twice_is_one_file():
    found = spans("/a/b.md then `/a/b.md` then /c/d.md")
    assert [span["index"] for span in found] == [0, 0, 1]
    assert paths("/a/b.md then `/a/b.md` then /c/d.md") == ["/a/b.md", "/c/d.md"]


def test_a_message_links_a_bounded_number_of_files():
    text = " ".join(f"/a/f{n}.md" for n in range(LIMIT + 3)) + " /a/f0.md"
    found = spans(text)
    assert len(paths(text)) == LIMIT
    assert [span["index"] for span in found] == [*range(LIMIT), 0]


def rows(*messages):
    return [{"id": n, "role": role, "content": content, "timestamp": 1000.0 + n, **extra}
            for n, (role, content, extra) in enumerate(messages, 1)]


def test_messages_carry_their_files_and_steps_never_do():
    call = {"id": "c1", "function": {"name": "read_file",
                                     "arguments": json.dumps({"path": "/a/secret.md"})}}
    finish = {"id": "c2", "function": {"name": "reminders_kanban_finish",
                                       "arguments": json.dumps({"summary": "See /a/out.md"})}}
    preview = entries(rows(
        ("user", "Read ~/in.txt please", {}),
        ("assistant", "Reading `/a/secret.md`", {"tool_calls": [call], "reasoning": "/a/x.md"}),
        ("tool", "/a/tool-output.md", {"tool_call_id": "c1"}),
        ("assistant", "", {"tool_calls": [finish]}),
        ("tool", "{}", {"tool_call_id": "c2"}),
        ("assistant", "No paths here.", {}),
    ), {"id": "t"}, [], [])["entries"]
    files = {entry["kind"]: [f["token"] for f in entry.get("files", [])] for entry in preview
             if entry["kind"] != "assistant" or "secret" in entry["text"]}
    assert files == {"user": ["~/in.txt"], "reasoning": [], "assistant": ["/a/secret.md"],
                     "tool": [], "handback": ["/a/out.md"]}
    assert "files" not in preview[-1]  # a message with no path is unchanged


def test_the_page_links_the_same_places():
    # ui/test/chat-files.test.js turns these same places into links (``linkFiles``).
    fixture = Path(__file__).parents[1] / "ui/test/fixtures/chat-file-spans.json"
    for message in json.loads(fixture.read_text()):
        expected = {key: message[key] for key in ("files", "inert") if message.get(key)}
        assert marks(message["text"]) == expected, message["text"]


def test_every_tag_let_through_is_checked_against_the_host():
    # ui/test/host-renderer.test.js draws each shared message with the pinned Hermes renderer and
    # holds it to its file links, so a tag is let through only while the list shows it drawn.
    fixture = Path(__file__).parents[1] / "ui/test/fixtures/chat-file-spans.json"
    drawn = " ".join(message["text"] for message in json.loads(fixture.read_text())
                     if message.get("files") and not message.get("inert"))
    for tag in TAGS:
        assert f"<{tag}>" in drawn, tag
