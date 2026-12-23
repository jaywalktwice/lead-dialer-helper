# Lead Dialer Helper

A small Chrome extension that takes the repetitive clicking out of calling a lead list in Spotter TMS. You stay on the line for every call. When nobody answers, one key hangs up, sends a text from your template, adds a note, marks the attempt and calls the next lead.

This is an unofficial personal project. It is not made, endorsed or supported by Spotter or RingCentral.

## Status

Early version. The tests run against a fake leads page. Dialing and hanging up have worked on the real page. Sending texts and saving notes there are not confirmed yet, so check the first few yourself. If the extension cannot tell whether a call is live, it refuses to dial until you say the call is over.

## Install

1. Download this repo (Code, then Download ZIP) and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `extension` folder.
4. Refresh the leads page. The panel appears at the bottom left.

## Use

Set your filters, keep the General Notes column visible (without it the extension still calls and texts, but cannot warn you about a note), tick which leads to call (Recycled / New, 1st attempt, 2nd attempt), and click **Load list**. Only leads shown by your filters are loaded. Loading does not call anyone.

| Key | What it does |
|---|---|
| F8 | Calls the first lead. After that: hangs up, texts, adds a note, marks the next attempt, calls the next lead |
| F6 | They answered: opens a form for your note and the lead's status. You can fill it in during the call |
| F7 | Calls the next lead and saves nothing for the current one. Hang up first |
| F9 | Stops the next call. Does not hang up a live one |

Each no answer moves a lead one step: New or Recycled to 1st, 1st to 2nd, 2nd to 3rd. Leads in any other status are not called.

Drag the panel by its top bar to move it, or press **Minimise** to shrink it. The keys still work while it is small.

## Texts and notes

Pick a template next to **Text on no answer**, or leave it on "Don't text". Under **Text settings** you can set your name and company, and edit, add or delete templates. `[Name]`, `[Me]` and `[Company]` fill in by themselves.

By default the extension fills in the message and you press send. Tick **Press send for me** once you have seen it work.

Every no answer gets a note: `Na'txt` if a text went, `Na` if not.

When someone answers, press **They answered (F6)**, type your note and pick a status. After you hang up, press **Save and call next**. It saves both, sends no text, and never hangs up on a live call.

## STOP replies

Tick **Before 1st and 2nd attempts, check for a STOP reply** to turn this on. It is off by default because it adds a few seconds per lead. Before calling a 1st or 2nd attempt lead, the extension then opens the text window and looks for RingCentral's own "This recipient has opted out" notice, which appears once someone has replied STOP. If it is there and the number matches the phone window, the lead gets a note, is marked NOT INTERESTED and is not called. If it cannot tell, it asks you. Even with the check off, the same notice blocks a text after a no answer, and the lead is marked the same way.

It does not read the conversation, so a reply like "please leave me alone" is not caught.

## Safeguards

- One call at a time, with a countdown of 1 to 30 seconds before each.
- At most 3 calls per lead in a rolling 24 hours. Only calls made with the extension are counted.
- Stops for a decision when a note looks like an opt-out or a wrong number. This is a simple word match and will miss some, so keep your do-not-call statuses up to date.
- Checks that the phone shows the right lead before calling.
- At most 1 text per lead in a rolling 24 hours, and none to leads whose General Notes look like an opt-out. It does not read the full notes log.
- Presses send by itself only when the number in the text window matches the lead. Otherwise it asks you.
- Refuses to send a text that still has a blank in it.
- Stores lead IDs, call and text times, your settings and your templates in your own browser. It has no server and collects nothing.

## Before you use it

Get your employer's permission. You are responsible for following the calling laws that apply to you, including consent, do-not-call, texting and calling hours rules (in the US, the TCPA and state laws). The extension does not check a lead's local time or any do-not-call registry.

## Test

Open `test/mock.html` in Chrome. It runs the extension against made-up people, makes no calls, sends no texts, and prints PASS or FAIL for each check after several minutes. Chrome must be started with `--allow-file-access-from-files` for the text tests.

## License

MIT
