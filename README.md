# Lead Dialer Helper

A small Chrome extension that takes the repetitive clicking out of calling a lead list in Spotter TMS. You stay on the line for every call. When nobody answers, one key hangs up, marks the attempt and calls the next lead.

This is an unofficial personal project. It is not made, endorsed or supported by Spotter or RingCentral.

## Status

Early version. The tests run against a fake leads page. Dialing has worked on the real page, but automatic hang up on the real live call screen is not confirmed yet. If the extension cannot tell whether a call is live, it refuses to dial until you say the call is over.

## Install

1. Download this repo (Code, then Download ZIP) and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `extension` folder.
4. Refresh the leads page. The panel appears at the bottom left.

## Use

Set your filters, keep the General Notes column visible, and click **Load list**. Loading does not call anyone.

| Key | What it does |
|---|---|
| F8 | Calls the first lead. After that: hangs up, marks the next attempt, calls the next lead |
| F7 | Calls the next lead without marking the current one. Hang up first |
| F9 | Stops the next call. Does not hang up a live one |

Each no answer moves a lead one step: New or Recycled to 1st, 1st to 2nd, 2nd to 3rd. Leads in any other status are not called.

## Safeguards

- One call at a time, with a countdown of 1 to 30 seconds before each.
- At most 3 calls per lead in a rolling 24 hours. Only calls made with the extension are counted.
- Stops for a decision when a note looks like an opt-out or a wrong number. This is a simple word match and will miss some, so keep your do-not-call statuses up to date.
- Checks that the phone shows the right lead before calling.
- Stores only lead IDs, call times and your countdown setting, in your own browser. It sends nothing anywhere.

## Before you use it

Get your employer's permission. You are responsible for following the calling laws that apply to you, including consent, do-not-call and calling hours rules (in the US, the TCPA and state laws). The extension does not check a lead's local time or any do-not-call registry.

## Test

Open `test/mock.html` in Chrome. It runs the extension against made-up people, makes no calls, and prints PASS or FAIL for each check after a few minutes. Keep the tab in front while it runs.

## License

MIT
