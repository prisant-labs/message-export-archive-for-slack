---
description: Notes for working out a guided getting-started flow with today's panel - what was wrong with the first prototype, what the page can detect, and what to settle before a spec.
tags: [getting started, onboarding, install, prototype, open questions]
verified: { "date": "2026-12-23" }
---

# Notes: a guided getting-started flow

Backlog P2.14. **Not ready to build.** The first prototype was judged not clear, helpful or useful enough, so the next step is a working session on what it should be.

## Decided

- Build the version that installs from a folder. A store version comes later.
- Show today's panel, not one of the new designs.
- Do not ask for the browser or the computer when the page can tell.

## Detecting the browser and computer

A page can read both. In a local file, Chrome reported its own name and macOS to the page. Edge and Windows are reported the same way, but have not been tried here.

| The page finds | What it does |
|---|---|
| Chrome or Edge, on a Mac or Windows | Shows only the matching steps, with a small **Not right?** link |
| Another browser that runs Chrome extensions | Shows the Chrome steps. Some of these browsers report themselves as Chrome |
| Safari or Firefox | Says to open this page in Chrome or Edge, with a button to copy its address |

The prototype asked because it is a demonstration of every version. A real guide has no reason to.

## To settle together

1. **Who is it for first?** Someone you help in person, or a stranger with the folder and no help. This decides how much it explains.
2. **What does it need to get someone to?** The panel open in Slack, a first conversation saved, or that conversation open in the viewer. The last one needs Python today.
3. **Where does it live?** A page in the folder, which works before anything is installed. Or a page the extension opens after installing, which can check progress but misses the hardest step, loading the extension.
4. **Where do people get stuck?** The written [user guide](../user-guide.html) covers setup already. A guided flow is worth building only where it does better.
5. **What was unclear in the prototype?** Go through it screen by screen, and keep or drop each one.

## Must include

The method, the main risks and a link to [RISKS.md](../RISKS.md), before the first request to Slack.
