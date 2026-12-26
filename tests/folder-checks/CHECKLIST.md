# Folder checks: one sitting, Chrome and then Edge

These checks show whether an extension can keep saving into a folder you pick. They use a small test extension that is in this folder. It never touches Slack or the Message Archive extension, and you can remove it afterwards.

It takes about 20 minutes for each browser.

## Before you start

- Make sure you have this folder, `tests/folder-checks`, on your computer.
- Make two new, empty folders, for example on the Desktop: `folder-checks-test` for Chrome and `folder-checks-test-edge` for Edge. Pick these folders only, never a folder that holds your own files.
- Save your work in other tabs, because you will quit the browser twice or three times.
- In Chrome, and later in Edge, make a **new browser profile** just for this (the profile picture at the top right, then add a profile) and do everything in it. Do not sign in or turn on sync in it. The reason: check T3 makes the browser delete what websites have stored, which in your everyday profile can also be old Message Archive data still kept in the Slack page (a watch list or save history that the extension has not taken over yet).

## Chrome

1. In the new profile, type `chrome://extensions` in the address bar and turn on **Developer mode** (top right).
2. Press **Load unpacked** and choose the `folder-checks` folder. **Folder checks (test - safe to remove)** appears.
3. Press its button in the toolbar (look under the puzzle-piece icon). A page with seven cards opens.
4. Do the cards from top to bottom. Each one says what to press. They are in the order T1, T5, T7, T4, T2, T3, T6.
   - For **T4**, the setting is at `chrome://settings/downloads`.
   - For **T2** and **T3**, quit with the menu and then **Exit** (on a Mac, Cmd+Q). Closing the window may not be enough. Then open the same test profile again.
   - If a card still says to quit after you have, the browser is still running in the background. Look for its icon near the clock and quit it there, or search the settings for "background" and turn that off for this test.
   - For **T3**, the setting is at `chrome://settings/content/siteData`: "Delete data sites have saved to your device when you close all windows". All data that websites stored in this profile is deleted when you quit.
5. Press **Copy all results** at the bottom and paste them somewhere safe.

## Edge

Open Edge yourself, make a new profile there too, and do the same in it, with these differences:

- Edge can sign a new profile in by itself with the account you use in Windows. Look at the profile picture before you start. If it shows your account, open `edge://settings/profiles/sync` and turn sync off in this profile first.
- The extensions page is `edge://extensions`, and **Developer mode** is at the left or bottom.
- Pick the folder `folder-checks-test-edge`.
- For **T4**, look at `edge://settings/downloads` for the setting that asks what to do with each download.
- For **T3**, look at `edge://settings/clearBrowsingDataOnClose` and turn on **Cookies and other site data**.
- Press **Copy all results** again and paste them under the Chrome ones.

The names of settings change from time to time. If you cannot find one, write that down and go on.

## What a good result is

Every card says **✓ Passed**. In detail:

| Check | Good result |
|---|---|
| T1 | A folder can be picked from the page and from the side panel |
| T5 | Saving twice leaves one file |
| T7 | A file of more than 64 MiB arrives whole, and the zip opens |
| T4 | Files reach the folder with no Save window |
| T2 | After a restart, saving works with no new question. It is fine if the browser asked once and you chose "Allow on every visit" |
| T3 | The folder is still remembered after site data was cleared |
| T6 | The extension notices that the permission is gone, and **Allow access** brings it back |

If T7 says that the background worker could not write the file, that is useful too, even with a tick: copy the results as they are.

A **✗ Failed** is a useful answer too. Do not try to make it pass: copy the results as they are, and add what you saw. For T1, say also what the folder window did, and for T2 whether "Allow on every visit" was offered at all.

## Undo everything

1. In each browser, go back to your everyday profile and delete the test profile. This removes the test extension, what it remembered and the settings you changed.
2. Delete the two test folders, and `folder-checks-download.txt` from Downloads if it is there.

## What an automated test already covers

`node tests/test_folder_checks.mjs` presses these cards in a browser with no window. It uses the browser's private folder in place of a picked one. A private folder is not a picked folder: it needs no permission and you cannot see it. So that test shows only that the cards work, and is half a proof at most. This sitting is the other half.
