---
description: Whether reading Slack through the signed-in session is a security risk, whether it blocks a Chrome Web Store listing, and what another method would cost.
tags: [session token, security, chrome web store, slack policy, page reading, rewrite]
verified: { "date": "2026-12-22" }
---

# How it reads Slack: risk, store approval, and the alternatives

**Recommendation: keep the current method, and get an answer about Slack's rules before any store listing.** This is a reading of published rules, not legal advice.

## Is it a security risk?

Yes, a moderate one. From when the panel is opened until it is unloaded or the tab is reloaded, its code can do anything your account can do in that workspace. It only reads, but that is a choice in the code, not a limit Slack enforces. The page for people using the tool, with every risk and how to lower it, is [RISKS.md](../RISKS.md). This page covers what a maintainer has to decide.

### Where the token can go

Only to `https` addresses on `slack.com` or its subdomains, or the Slack page's own origin (which keeps the test workspace working). `isSlackAddress` in `extension/panel.js` decides, both when the panel lists the addresses to try and again before every call that carries the token. Those calls never follow a redirect, and Settings refuses any other **API address override** and says why.

Before 1.5.1 there was no such limit. An override, or an address the page had already called that was shaped like an API address, could have received the token. No real leak has been seen. Check 17 in `tests/test_extension.mjs` covers both paths.

If a workspace needs another Slack domain, such as a government one, add that exact domain after confirming it.

## Does it rule out the Chrome Web Store?

Nothing in the Chrome rules we read forbids it, and extensions that work this way are listed. That is precedent, not a promise: each submission is reviewed separately.

| Listed extension | What its listing says |
|---|---|
| [Kirokune Slack Export](https://chromewebstore.google.com/detail/kirokune/fgpfgggechlmaddfldgahgofohnhkdmb) | Uses the same signed-in session and keeps session credentials in memory only |
| [Channel Export](https://chromewebstore.google.com/detail/channel-export-export-sla/dddkefnkidamdnikccdjfgmoeegpmkih) | Uses your existing Slack session; declares that it handles authentication information and personal communications |
| [Slack Channel Export](https://chromewebstore.google.com/detail/slack-channel-export/manbphclgenhgjjokjflindbdndaklae) | Calls the Slack API with the browser's sign-in session |

What Chrome does require:

- A [privacy policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq), even when everything stays on the computer.
- Declaring that the extension handles authentication information and personal communications.
- Clear consent inside the extension before it collects anything.
- [Only the access it needs](https://developer.chrome.com/docs/webstore/program-policies/permissions). The extension gets a Slack tab only when its button is pressed there.

**One unsettled point.** The same FAQ says user data stored at rest needs strong encryption. It does not say whether that covers files a person chooses to save on their own computer. This tool's files are plain. If they are covered, the encrypted archive (P3.3) comes before a listing.

## The bigger question is Slack, not Chrome

Slack's [Developer Policy](https://docs.slack.dev/developer-policy) forbids using unpublished APIs, and its [API terms](https://slack.com/terms-of-service/api) limit bulk export by apps offered outside their own organization. Both are written for apps built on Slack's platform. Neither says whether an extension in your own signed-in tab counts.

The [user terms](https://slack.com/terms-of-service/user) say the workspace's owner controls its messages. The acceptable use policy they point to has a rule about scraping third-party sites, and says nothing we found about saving your own Slack messages.

That leaves P0.4 open: ask Slack or a lawyer.

## Would another method be a rewrite?

A rewrite of the part that collects messages, not of the tool.

| Piece | If the reading method changed |
|---|---|
| Session, request pacing, capture engine (about 560 of the panel's 2,700 lines) | Replaced |
| Panel screens, progress, estimates, watch list | Partly changed: several depend on knowing counts and dates in advance |
| Saved file format, merge, archive, viewer, files for AI assistants | Kept, if the new method can supply the same message details |

The three methods compared:

| | Signed-in session (now) | Read the page by scrolling | Official Slack app |
|---|---|---|---|
| Handles the token | Yes, in memory | No | Its own token, which has to be stored |
| Whole history | Yes | Only what the page loads, slowly | Yes |
| Edits, deletions, updates since last save | Yes | Weak: compares only what was scrolled past | Yes |
| Breaks when | Slack changes its internal API | Slack changes its page layout, which is likely to be more often | Rarely |
| Slack's rules | Unpublished-API question open | Not addressed in what we read; the owner's rules still apply | Published route, but bulk export is limited for apps offered to other organizations |
| Setup | None | None | A workspace app, often with administrator approval |
| Speed limits | Tool's own pacing | Scrolling | [One request a minute, 15 messages each](https://docs.slack.dev/apis/web-api/rate-limits) for apps offered outside the Marketplace; apps internal to one workspace are exempt |

Reading the page would not make Chrome's review easier. Chrome counts scraped page content as user data too, so consent, the privacy policy and declarations all stay. It would remove the token, and with it one declaration.

**Reconsider if** Slack or a lawyer says the current method is not allowed, a store review rejects it for that reason, or Slack closes it off. For one company's own workspace, an internal Slack app is then the first alternative to look at, before page reading.
