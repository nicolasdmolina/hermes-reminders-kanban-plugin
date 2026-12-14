"""Which words of a chat message name a file. Pure: no filesystem, no Hermes imports.

``marks(text)`` is what a chat entry carries for its words. ``files`` lists every file path the
message writes: bare, in backticks, as a Markdown link's or picture's target, or after a
``MEDIA:`` tag (how Hermes hands a file over). Only absolute and ``~/`` paths count; a relative
path is never guessed at. A media tag's path is the one Hermes Desktop reads for it, to the
last character: over spaces to a known extension, to the line's end for a tag alone on its
line (``_sent``). A place the host would draw as a picture in the message is marked
``picture``, and the page opens its preview without a click. The page turns each place into a
link of its own (``ui/src/lib/chat-files.js``) and the preview route reads ``paths(text)[index]``
and nothing else (``api/chat_files.py``), so a file can be read only when the message itself
names it. Nothing here looks at the disk: a file that is gone is still a link, and says so when
opened.

Where Markdown would not show the words as prose, they stay as they are: fenced and indented
code, a code span that is more than one path, a web address. A link is taken whole (its label
with brackets nested once, its target with balanced parentheses or in angle brackets, its title)
or not at all.

``inert`` is the other answer. Hermes Desktop draws a link to a file as a file card of its own, a
local picture through its own file read, and more besides (``MEDIA:`` lines, ``::preview{}``,
``#preview`` links). So a message reaches it with its links alive only when this reader accounts
for every construct in it. Outside code that means: a link or picture goes to the web, a link,
a picture or a media line names a file this reader rewrites, or a link is a plain relative path
the host opens nothing for. Anything else there (raw HTML, another fragment, another scheme, a
relative picture, a media tag whose path is quoted, relative, not a file by its name or
holds a character no bare path does, a character reference in a target) makes the message
inert: it links nothing and is drawn with the host's links switched off. Raw HTML is let
through only as a tag from a short list with nothing in it but its name (``<br>``, ``<b>``,
``<details>``); a tag with an attribute, and any other tag, is the host's, in a file link's or
a picture's label as anywhere else.
Code is this reader's to skip, but the host decides for itself what is code and drops some
characters before it reads (a citation mark, stray backticks), so a file-shaped target is looked
for in the whole text, as written and with those characters gone.
Checked against Hermes Desktop 0.23.6 (``apps/desktop/src/lib/markdown-preprocess.ts``,
``components/assistant-ui/markdown-text.tsx``); the popup checks what was drawn as well
(``ui/src/lib/drawn-files.js``).
"""

import html
import os
import re
from urllib.parse import unquote

LIMIT = 20  # the files one message links; a longer list keeps its first ones
# The files a preview shows as a picture (api/result_files.py IMAGES): a place the host would
# draw as one is marked for the page to open by itself.
PICTURES = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp"})

_START = r"(?:~/|/(?!/))"
_BARE = _START + r"[^\s`<>\"'|\[\](){}*\\]+"
_CODE = r"`[^`\n]*`"
# A link's label: text, one-backtick code, and brackets nested once. Never a backslash.
_LABEL = rf"(?:{_CODE}|\[(?:{_CODE}|[^\]\[`\\])*\]|[^\]\[`\\])*"
# A link's target: no space or escape, and parentheses only in pairs (nested twice).
_PLAIN = r"[^\s()<>\\]"
_TARGET = rf"(?:{_PLAIN}|\((?:{_PLAIN}|\({_PLAIN}*\))*\))*"
_GAP = r"[ \t]*(?:\n[ \t]*)?"
_TITLE = r"(?:\"[^\"\n\\]*\"|'[^'\n\\]*'|\([^()\n\\]*\))"
# A path starts a word, or follows an opening bracket, quote or star, or a tag's end.
_OPENS = r"(?<![^\s(\"'*>])"
# Raw HTML that draws nothing of the host's choosing: one of these tags with nothing in it but
# its name. Each is checked against the host's renderer (ui/test/host-renderer.test.js).
TAGS = ("br", "hr", "b", "i", "em", "strong", "u", "s", "code", "kbd", "sub", "sup",
        "p", "details", "summary")
_TAGS = f"(?:{'|'.join(TAGS)})"
_TAG = rf"(?i:</?{_TAGS}[ \t]*>|<(?:br|hr)[ \t]*/>)"
# A tag that ends the line it is on. Inside a link's label it would cut the link in pieces, so
# the link the page writes has a space in its place (ui/src/lib/chat-files.js does the same).
# Code in a label is one-backtick code, and is left as it is.
_BLOCKS = re.compile(r"(?i)(`[^`\n]*`)|</?(?:p|details|summary|hr)[ \t]*>|<hr[ \t]*/>")
_TOKEN = re.compile(
    # A code span, over lines too, so a path inside one is never taken for a bare one.
    r"(?P<code>(?<!`)(?P<ticks>`+)(?!`)(?P<inner>(?s:.+?))(?<!`)(?P=ticks)(?!`))"
    # An escaped character and the word it starts: never a link or a path.
    r"|(?P<escaped>\\(?s:.)[^\s`\[\]!<\\]*)"
    rf"|(?P<link>(?P<image>!)?\[(?P<label>{_LABEL})\]\({_GAP}"
    rf"(?:<(?P<angle>[^<>\n\\]*)>|(?P<target>{_TARGET}))"
    rf"(?:(?:[ \t]+|[ \t]*\n[ \t]*){_TITLE})?{_GAP}\))"
    # A web or mail autolink, and a web address: skipped whole.
    r"|(?P<skip><(?:https?://|mailto:)[^\s<>]*>|<[^\s<>@:/]+@[^\s<>]+>"
    r"|[A-Za-z][A-Za-z0-9+.-]*://\S*)"
    # A harmless tag: skipped, and the words around it are read on.
    rf"|(?P<tag>{_TAG})"
    # Raw HTML (a tag, a comment, another autolink) and a ``::directive``: the host's to read.
    r"|(?P<host><(?=[A-Za-z/!?])(?:[^>\n]*>)?|(?<!\S)::[a-z])"
    # A file handed over on a media line: the tag and its path are one place.
    rf"|(?P<media>(?<!\S)MEDIA:[ \t]*(?P<sent>{_BARE}))"
    # A value given to a name that starts the word: path=/a/b.md, --out=/a/b.md.
    rf"|{_OPENS}-{{0,2}}[A-Za-z_][\w.-]*=(?P<valued>{_BARE})"
    # A bare path, never the target of a link this reader did not take.
    rf"|{_OPENS}(?<!\]\()(?P<bare>{_BARE})"
    # A word that ends in punctuation right where emphasis opens around a path
    # (Output:**/a/b.md**): the word stops there, and the path is read as a bare one.
    rf"|(?P<lead>[^\s`\[\]!<\\(\"'*/][^\s`\[\]!<\\*/]*(?<![^\W_])"
    rf"(?=(?P<stars>\*{{1,3}}){_START}[^\s*]+(?P=stars)(?!\*)))"
    # Any other word is read to its end, so a path is never found inside one
    # (www.example.com/?path=/a/b.md, src/**/b.md).
    r"|(?P<word>[^\s`\[\]!<\\(\"'*][^\s`\[\]!<\\]*)"
)
_IN_CODE = re.compile(_START + r"[^\n`<>\"'|\[\](){}*\\]+")
_ARGUMENT = re.compile(r"\s(?:-\S|/|~)")  # a second path or a flag: a command, not a path
_LINE = re.compile(r"(?P<path>.*?)(?P<line>:\d+(?:[:-]\d+)?)?", re.S)
# A bare or backticked path is a file by its name: /help, an API route and a folder are not.
_FILE = re.compile(r"(?s:.*)/[^/]*\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,10}")
_FENCE = re.compile(r"[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(?P<fence>`{3,}|~{3,})")
_ITEM = re.compile(r"[ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]+")
_DEFINITION = re.compile(r" {0,3}\[[^\]]+\]:")
# Where Markdown stops reading and hands the lines to HTML as they are, up to the next blank
# line (CommonMark's HTML blocks): a line that opens with a block tag, wherever it stands, and a
# line that is one tag and nothing else where no paragraph is running.
_OPENS_BLOCK = re.compile(r"(?i)</?(?:p|details|summary|hr)(?=[ \t>]|/>|$)")
_ONE_TAG = re.compile(rf"{_TAG}[ \t]*")
_HEADING = re.compile(r"#{1,6}(?:[ \t]|$)")
_TAGGED = re.compile(_TAG)
# A reference definition wherever Markdown may read one: at the start of a line, a quote, an item.
_DEFINED = re.compile(r"(?m)^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?\[[^\]\n]+(?=\]:)")
# Where Markdown or HTML gives a link its target: an inline link or image, a reference
# definition, an href, a file autolink. Read anywhere in the text, whatever is around it: the
# target is only looked ahead at, so one that sits inside another's (a picture that is a link)
# is read too.
_AIMED = re.compile(r"(?i)(?P<by>\]\(|\]:|\b(?:href|src|srcset|poster)\s*=|<(?=file:))"
                    r"(?=[\s\"'<]*(?P<target>[^\s\"'<>]*))")
_WEB = re.compile(r"(?i)(?:https?://|mailto:)\S")
_PICTURE = re.compile(r"(?i)https?://\S")
# A relative path the host opens nothing for: no scheme, no drive, no fragment or root at its
# start, and none of the characters the host may drop or read as something else.
_RELATIVE = re.compile(r"(?![A-Za-z][A-Za-z0-9+.-]*:)[A-Za-z0-9._-][^\s\\\[\]<>`\"'()]*")
# A target the host would open as a file, as media or as a view of its own.
_HOSTED = re.compile(r"(?i)(?:[/~\\]|file:|[a-z]:[\\/]|#media|#preview|#session)")
# What the host takes out before it reads a message: backtick runs it calls noise (with the
# space between two of them), an orphan citation mark, a search citation's transport marker.
_DROPPED = re.compile(r"`+(?:\s*`+)*|\[\d+(?:\s*,\s*\d+)*\]"
                      r"|\ue200(?:cite)?(?:\ue202?turn\d+search\d+)+\ue201?"
                      r"|citeturn\d+search\d+(?:turn\d+search\d+)*")
# What only the host reads, wherever it is written: a media tag this reader did not take (the
# host finds one in code and inside a word too), a directive with a body, a session mention, a
# block of hidden reasoning.
_HOST_ONLY = re.compile(
    r"MEDIA:\s*\S|(?<!\S)::[a-z][a-z0-9-]*\{|(?<![\w/])@session:\S"
    r"|(?i:</?(?:think|thinking|reasoning|thought|reasoning_scratchpad|scratchpad|analysis)>)")


# A file's name that reads as a link's label just as it is: no bracket, code or escape in it.
_NAMED = re.compile(r"[^\[\]()<>`\\*!]+")

# How Hermes Desktop 0.23.6 reads a media tag (apps/desktop/src/lib/chat-messages/parts.ts,
# ``renderMediaTags``), written out again so a tag here names the file the host would read for
# it. A path that starts at a root runs over spaces to an extension from this list; a tag alone
# on its line is read first, to the line's end; any other path stops at a space. Whitespace, the
# start and the end are JavaScript's. tests/test_host_compatibility.py holds this to a checkout.
MEDIA_EXTS = (
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "tiff", "svg", "mp4", "mov", "avi", "mkv", "webm",
    "3gp", "mp3", "m2a", "wav", "ogg", "opus", "m4a", "flac", "pdf", "docx", "doc", "odt", "rtf",
    "txt", "md", "epub", "xlsx", "xls", "ods", "csv", "tsv", "json", "xml", "yaml", "yml", "kmz",
    "kml", "geojson", "gpx", "pptx", "ppt", "odp", "key", "zip", "tar", "gz", "tgz", "bz2", "xz",
    "7z", "rar", "apk", "ipa", "html", "htm")
_JS = "\t\n\x0b\x0c\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_SPACED = _JS.replace("\n", "")  # whitespace that is not a line's end
_ANCHORED = (rf"(?:~/|/|[A-Za-z]:[/\\])[^{_JS}]+?(?:[{_SPACED}]+[^{_JS}]+?)*?"
             rf"\.(?:{'|'.join(sorted(MEDIA_EXTS, key=len, reverse=True))})"
             rf"(?=[{_JS}`\"'*_,;:)\]}}]|MEDIA:|\Z)")
_VALUE = rf"(?P<value>`[^`\n]+`|\"[^\"\n]+\"|'[^'\n]+'|{_ANCHORED}|[^{_JS}`\"]+)"
_HOST_LINE = re.compile(rf"(?P<lead>\A|\n)[\t ]*[`\"']?(?P<tag>MEDIA:)[{_JS}]*{_VALUE}"
                        rf"[`\"']?[\t ]*(?P<trailer>\n|\Z)")
_HOST_TAG = re.compile(rf"[`\"']?(?P<tag>MEDIA:)[{_JS}]*{_VALUE}[`\"']?")
_HELD = "\ue000"  # stands for what the host has already made a link
# A media path this reader writes as a place: a bare path's characters, and a space, a
# parenthesis or an apostrophe in a name.
_SENT = re.compile(_START + r"(?:[^\s`<>\"|\[\]{}*\\]| )+")


def _plausible(value):
    return "/" in value or "\\" in value or bool(re.search(r"\.[^.]", value))


def _sent_path(value):
    """The host's ``mediaLink``: ``(path, quoted)`` for what a tag captured, or None where the
    host leaves the tag as prose. A capture has no space at either end, so nothing is trimmed."""
    quoted = value[0] in "\"'`" and value[0] == value[-1]
    if quoted:
        path = value[1:-1]
    else:
        path = value[:-1] if value[-1] in "`\"" else value
        while path[-1:] and path[-1] in ".,;:!?" and _plausible(path[:-1]):
            path = path[:-1]
    return (path, quoted) if _plausible(path) else None


def _sent(text):
    """``{where a tag starts: (where its path starts, where it ends)}`` for each media tag the
    host would make a link to a path written just so. A quoted path is left out, and so is every
    tag when the host's second reading runs into a link its first one made."""
    if "MEDIA:" not in text or _HELD in text:
        return {}
    out, held = {}, text

    def take(match):
        read = _sent_path(match["value"])
        if read and not read[1]:
            out[match.start("tag")] = (match.start("value"), match.start("value") + len(read[0]))
        return read

    for match in _HOST_LINE.finditer(text):
        if take(match):
            start, end = match.end("lead"), match.start("trailer")
            held = held[:start] + _HELD * (end - start) + held[end:]
    for match in _HOST_TAG.finditer(held):
        if _HELD in match[0]:
            return {}
        take(match)
    return out


def name_of(token):
    """The file's own name: the last part of the path as the message wrote it."""
    path = unquote(token) if token.lower().startswith("file://") else token
    return os.path.basename(path.rstrip("/"))


def _width(line):
    return len(line[: len(line) - len(line.lstrip(" \t"))].replace("\t", "    "))


def _prose(text, raw=None):
    """``(offset, chunk)`` for each run of lines Markdown shows as prose: a paragraph, a list
    item, a quote, a table. Fenced and indented code, link definitions and blocks of raw HTML
    are left out; ``raw`` collects the lines of those blocks."""
    offset, start, end = 0, None, 0
    fence, after_gap, item, block = None, True, None, False
    running = False  # a paragraph the next line could carry on
    for written in text.split("\n"):
        here, offset = offset, offset + len(written) + 1
        line = written.removesuffix("\r")  # a CRLF line is the same line
        body = line.lstrip(" \t>")
        prose, ran, running = False, running, False
        if fence:
            if body.startswith(fence) and not body.strip(fence[0] + " \t"):
                fence = None
        elif block:
            if line.strip():
                raw is not None and raw.append(line)
            else:
                block, after_gap = False, True
        elif (opened := _FENCE.match(line)) and not (
                opened["fence"][0] == "`" and "`" in line[opened.end():]):
            fence = opened["fence"]
        elif not line.strip():
            after_gap = True
        elif after_gap and _width(line) >= 4 + (item or 0):
            pass  # indented code: it follows a gap, deeper than the text around it
        else:
            listed = _ITEM.match(line)
            inner = line[listed.end():].lstrip(" \t") if listed else body
            if listed:
                item = len(listed[0])
            elif after_gap and not _width(line):
                item = None  # a new paragraph at the margin ends the list
            block = bool(_OPENS_BLOCK.match(inner)
                         or (not (ran and not listed) and _ONE_TAG.fullmatch(inner)))
            after_gap = False
            if block:
                raw is not None and raw.append(line)
            else:
                prose = not _DEFINITION.match(line)
                running = not _HEADING.match(inner)
        if prose:
            start, end = (here if start is None else start), here + len(line)
        elif start is not None:
            yield start, text[start:end]
            start = None
    if start is not None:
        yield start, text[start:end]


def _file(written):
    """``(path, shown)`` when ``written`` names a file, the path without its ``:line``."""
    parts = _LINE.fullmatch(written)
    path = parts["path"]
    return (path, written) if _FILE.fullmatch(path) else None


def _aims(target, picture=False):
    """How a link's or a picture's target reads: ``"file"`` for a path this reader can rewrite,
    ``"plain"`` for one the host opens nothing for (the web, a link's plain relative path), None
    for any other."""
    if (_PICTURE if picture else _WEB).match(target):
        return "plain"
    if html.unescape(target) != target:
        return None  # a character reference is the host's to read, never this reader's
    if target.startswith("~/") or target.lower().startswith("file://") \
            or (target.startswith("/") and not target.startswith("//")):
        return "file"
    return "plain" if not picture and _RELATIVE.fullmatch(target) else None


def _picture(token):
    """Whether ``token`` names a file a preview shows as a picture."""
    return os.path.splitext(name_of(token))[1].lower() in PICTURES


def shown(label):
    """A label as the page's link shows it: without the tags that would cut the link in pieces."""
    return _BLOCKS.sub(lambda match: match[1] or " ", label).strip()


def _tame(label):
    """Whether a label's raw HTML is all harmless tags: the rule for any other words, which a
    file link's and a picture's label keep to as well."""
    return not any(match["host"] for match in _TOKEN.finditer(label))


def _label(label, at, own):
    """Whether a link's label holds only what this reader accounts for: text, code, and links
    and pictures to the web. ``own`` takes the place of each ``](`` read here."""
    for match in _TOKEN.finditer(label):
        if match["host"]:
            return False
        if match["link"]:
            target = match["angle"] if match["angle"] is not None else match["target"]
            if _aims(target, bool(match["image"])) != "plain":
                return False
            own.add(at + match.end("label"))
    return True


def _read(text):
    """``(found, clear, own, code)``. ``found`` is ``(start, end, label, token, link, picture)``
    in code points for every path, in reading order; ``link`` marks what the host would open
    itself (a Markdown link, a picture, a media line), which must be rewritten, and ``picture``
    what it would draw as a picture. ``clear`` is False when the prose holds something this
    reader does not account for. ``own`` is where each link read here has its ``](``, and
    ``code`` the code spans."""
    found, clear, own, code, raw = [], True, set(), [], []
    sent, past = _sent(text), 0
    for offset, chunk in _prose(text, raw):
        for match in _TOKEN.finditer(chunk):
            start, end = offset + match.start(), offset + match.end()
            if start < past:
                continue  # words inside a media tag's path
            if match["code"]:
                code.append((start, end))
                inner = match["inner"].strip()
                if _IN_CODE.fullmatch(inner) and not _ARGUMENT.search(inner):
                    if file := _file(inner):
                        found.append((start, end, match["code"], file[0], False, False))
            elif match["host"]:
                clear = False
            elif match["media"]:
                # The path is the one the host reads for this tag, to its last character. Where
                # that is not a file by its name, or not a name this reader writes, the tag
                # stays, and ``marks`` finds it left for the host.
                at, till = sent.get(start, (None, None))
                path = text[at:till] if at == offset + match.start("sent") else ""
                if _SENT.fullmatch(path) and "MEDIA:" not in path and _FILE.fullmatch(path):
                    found.append((start, till, name_of(path), path, True, _picture(path)))
                    past = till
            elif match["link"]:
                target = match["angle"] if match["angle"] is not None else match["target"]
                image = bool(match["image"])
                label, aims = match["label"], _aims(target, image)
                own.add(offset + match.end("label"))
                if aims == "file":
                    token = _LINE.fullmatch(target)["path"]
                    name = name_of(token)
                    if image and not label.strip() and _NAMED.fullmatch(name):
                        label = name  # a picture with no words shows its file's name
                    # A label that could hold a link of its own is not this reader's to rewrite,
                    # and neither is one with a tag the host reads for itself.
                    if shown(label) and name and "](" not in label and "][" not in label \
                            and not _hosted(label) and _tame(label):
                        found.append((start, end, label, token, True, _picture(token)))
                    else:
                        clear = False
                elif aims != "plain" or not _label(label, offset + match.start("label"), own):
                    clear = False
            elif written := (match["valued"] or match["bare"] or "").rstrip(".,;:!?"):
                at = offset + match.start("valued" if match["valued"] else "bare")
                if file := _file(written):
                    found.append((at, at + len(written), written, file[0], False, False))
    # A block of raw HTML is the host's to read, unless it holds only harmless tags and text.
    return found, clear and not any("<" in _TAGGED.sub("", line) for line in raw), own, code


def _numbered(found):
    """``(index, start, end, label, token, picture)`` for the paths a message links: the same
    path twice is one file, and paths past ``LIMIT`` are left out."""
    known = {}
    for start, end, label, token, _, picture in found:
        if token not in known:
            if len(known) >= LIMIT:
                continue
            known[token] = len(known)
        yield known[token], start, end, label, token, picture


def _file_shaped(target):
    """Whether the host would open ``target`` itself: as written, and as Markdown reads it,
    with its character references decoded."""
    return bool(_HOSTED.match(target) or _HOSTED.match(html.unescape(target).lstrip())
                or "\\" in target)


def _hosted(text):
    """Whether anything in ``text`` aims a link at a file, at media or at a view of the host's."""
    return any(_file_shaped(match["target"]) for match in _AIMED.finditer(text)
               if match["target"] and not _WEB.match(match["target"]))


def _stray(text, taken, own, code):
    """Whether ``text`` aims a link somewhere this reader has not accounted for. ``taken`` are
    the places it rewrites, ``own`` the links it read whole, ``code`` its code spans."""
    prose = [(offset, offset + len(chunk)) for offset, chunk in _prose(text)]
    defined = {match.end() for match in _DEFINED.finditer(text)}
    within = lambda at, spans: any(start <= at < end for start, end in spans)  # noqa: E731
    for match in _AIMED.finditer(text):
        at, target = match.start(), match["target"]
        if at in own or within(at, taken) or not target or _WEB.match(target):
            continue
        if at in defined or (match["by"] == "](" and within(at, prose)
                             and not within(at, code)):
            # A definition, and a link in prose this reader could not take whole: only a
            # plain relative path is left for it (read up to where its parentheses close).
            written = target if at in defined else target.split(")")[0]
            if not _RELATIVE.fullmatch(written) or html.unescape(written) != written:
                return True
        elif _file_shaped(target):
            return True  # code to this reader, an attribute: the host decides for itself
    return False


def _as_drawn(text, numbered):
    """``text`` as the host is handed it: each place a link of the page's own."""
    out, at = "", 0
    for index, start, end, label, _, _ in numbered:
        out, at = out + text[at:start] + f"[{shown(label)}](#rk-file-{index})", end
    return out + text[at:]


def _places(text, numbered):
    """The links as the page reads them: offsets counted as a browser counts a string."""
    out, wide, at = [], 0, 0
    for index, start, end, label, token, picture in numbered:
        wide += sum(ord(char) > 0xFFFF for char in text[at:start])
        inside = sum(ord(char) > 0xFFFF for char in text[start:end])
        out.append({"index": index, "start": start + wide, "end": end + wide + inside,
                    "label": label, "token": token, "name": name_of(token),
                    **({"picture": True} if picture else {})})
        wide, at = wide + inside, end
    return out


def spans(text):
    """Every place ``text`` names a file, in reading order: ``{"index", "start", "end",
    "label", "token", "name"}``, and ``"picture": True`` where the host would draw a picture.

    ``start`` and ``end`` bound what a link replaces (the path, its code span, the whole
    Markdown link or picture, or a media tag with the path Hermes reads for it), counted as a
    browser counts a string (UTF-16 units). ``label`` is the Markdown the link shows. ``token``
    is the path as written (``~`` kept, a ``:line`` dropped) and ``index`` its place among the
    message's distinct paths: the same path twice is one file.
    """
    text = text or ""
    return _places(text, _numbered(_read(text)[0]))


def marks(text, linked=True):
    """What a chat entry carries for its words: ``{"files": spans}`` when this reader accounts
    for all of it and it names a file, ``{"inert": True}`` when something in it would be left
    for the host to open, ``{}`` when it names no file.

    ``linked=False`` is a chat whose files cannot be previewed here: paths stay text, and a
    message that links a file is inert.
    """
    text = text or ""
    found, clear, own, code = _read(text)
    numbered = list(_numbered(found)) if linked else []
    taken = [(start, end) for _, start, end, _, _, _ in numbered]
    # A link to a file that is not rewritten (no preview here, past the limit) is the host's.
    left = any(link and (start, end) not in taken for start, end, _, _, link, _ in found)
    # Searched as the host is handed it: a media tag made a link is no longer the host's.
    drawn = _as_drawn(text, numbered)
    if not clear or left or _HOST_ONLY.search(drawn) or _stray(text, taken, own, code):
        return {"inert": True}
    # What the host drops can join two halves of a target: read it again with that gone.
    if (bare := _DROPPED.sub("", drawn)) != drawn and _hosted(bare):
        return {"inert": True}
    return {"files": _places(text, numbered)} if numbered else {}


def paths(text):
    """The distinct paths ``text`` links, in the order of their ``index``: what ``marks`` gives
    the page, so an inert message has none."""
    found = []
    for span in marks(text).get("files", ()):
        if span["index"] == len(found):
            found.append(span["token"])
    return found
