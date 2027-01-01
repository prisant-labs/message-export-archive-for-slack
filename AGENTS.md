# Rules for coding agents

Short rules for an agent that changes this repository. [CONTRIBUTING.md](CONTRIBUTING.md) has the detail: the test workspace, every test, a map of the code, and how to release.

## What this is

A browser extension saves Slack conversations as files (`extension/`), and Python scripts merge those files into one archive with an offline viewer (`merge.py`, `merge_ui.py`, `viewer-template.html`). It is plain JavaScript and the Python standard library. There is no build step.

## Ask the person you work for first

- Never push, tag, open or merge a pull request, or publish a release without a clear yes for that step. Commit on a local branch.
- This repository is public. Before a push, look through the new commits and their messages for names, an employer, real workspace IDs, folder paths and tokens.
- Do not add a dependency or a build step.
- Do not raise the version number outside a release.

## Never

- Never store, print or log the Slack session token, and never send anything to an address that is not Slack's. `isSlackAddress` in `extension/panel.js` decides that.
- Never test against a real Slack workspace. Use the fake one: `python3 tests/mock_slack_server.py`.
- Never commit captures or an archive. `tests/fixtures/captures/` holds made-up ones and is the only exception.
- Never commit anything from `_local/`, and do not quote it in a tracked file.
- Do not raise the default pacing or limits, and do not add anything that hides that the tool is automated.
- Do not delete `extension/bridge.js`. It looks unused, but version 1.5.4 loads it until the extension is reloaded after an update.
- Do not start an installed browser with a person's own profile. The browser tests make their own throwaway one.

## Easy to miss

- Markdown is written in two places: `md_body()` in `merge.py` and `mdBody()` in `viewer-template.html`. Change both. The viewer test compares them.
- The files for AI assistants get their text through `message_lines()` and `mrkdwn_to_md()`. App messages and link previews go through `shown_parts()`.
- Text from a capture is not trusted. In a transcript it passes `one_line()`, `md_safe()` or `web_links_only()`, and a printed line goes through `say()`.
- Merged captures leave the save folder only through `clear_inbox()` in `merge.py`. It deletes a file only when the archive holds all of it. Do not delete captures anywhere else.
- `extension/panel.js` is one long file. Search for its comment headings, which CONTRIBUTING.md lists in order.
- In a browser test, code that looks inside the panel must run through `inPanel()`. Code run in the page sees nothing and would pass without testing anything.

## Tests

On Windows, write `py` where a command says `python3`. The browser tests need Node 18 or later and Google Chrome.

| After a change to | Run |
|---|---|
| `merge.py` | `python3 tests/test_merge.py`, `test_merge_safety.py`, `test_merge_periods.py`, `test_merge_random.py`, and `node tests/test_viewer.mjs` |
| `merge_ui.py` | `python3 tests/test_merge_safety.py`, `python3 tests/test_launcher.py`, `node tests/test_viewer.mjs` |
| `auto_merge.py` | `python3 tests/test_merge_safety.py` |
| `viewer-template.html` | `node tests/test_viewer.mjs`, `python3 tests/test_merge.py` |
| `extension/` | `node tests/test_extension.mjs`, also with `PROMPT=1`, and `test_isolation.mjs`, `test_attachments.mjs`, `test_store.mjs`, `test_completeness.mjs` |
| Documents or version numbers | `python3 tests/test_merge.py`, which checks that every version number agrees |

- Run one browser suite at a time. Each one starts up to four browsers, and more than that can leave some that never answer.
- The safety, random and completeness tests take minutes. Run them in the background.
- When the merge output is meant to change, run `python3 tests/test_merge.py --update` and read the whole diff of `tests/expected/` before you commit it.

## When behaviour changes

- Update [docs/SPEC.md](docs/SPEC.md), and [docs/UI.md](docs/UI.md) for a screen. Update [docs/RISKS.md](docs/RISKS.md) when the tool sends, stores or asks for something else.
- [docs/USAGE.md](docs/USAGE.md) and [docs/user-guide.html](docs/user-guide.html) are the same guide. Change both.
- When you add or remove tests, correct the counts in CONTRIBUTING.md, and in the two guides for the extension test.
- Quote a button or a label exactly as the code writes it.
- Say what was tested only on the fake Slack. Do not claim that something works on a real one unless a person tried it.
