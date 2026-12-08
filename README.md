# grok-library-picker-ui
![description](grok-library-picker-ui-preview.png)

> ⚠️ **Vibecoded.** This script was written with an AI assistant. Read it before you run it. It can **delete** items from your Grok account, and deletes cannot be undone. Use at your own risk. No warranty.

> 🔒 **Your data stays with you.** The script does not collect, upload or send your data or media anywhere. It runs only in your own browser tab and talks only to Grok, using your existing session. See [Privacy](#privacy).

A lightweight UI for your Grok library: one script (`grok-picker.js`) you paste into the browser console on your Grok library page. It opens a lightweight gallery on top of the page where you can preview, select, download and delete your generated images and videos.

## Why

With a large Grok library (1000+ generated images and videos), opening a single video makes the page preload every other video, and the tab freezes. That makes it close to impossible to browse, download or clean up the library.

This picker doesn't load all the media at once:

- The library list comes from Grok's own list request, 100 items at a time. The page itself isn't scrolled.
- Cards show Grok's own small preview images, loaded only near the screen and unloaded when you scroll away.
- Only the videos visible on screen are preloaded, top row first, 2 at a time, and at most 12 are kept.
- Only one video plays at a time: the one you hover or open.
- Results are split into pages, so only one page of cards exists at a time.

## How to use

1. Open your Grok library (`grok.com/library`) in a desktop browser while signed in. Chrome or Edge is recommended.
2. Open DevTools (F12, or Cmd+Option+I on Mac) and go to the **Console** tab.
3. Paste the whole contents of `grok-picker.js` and press Enter.
   - If Chrome refuses to paste, type `allow pasting`, press Enter, and paste again.
4. The picker opens over the page and loads the first page of your library. Press **Next ›** for more, or **Scan all** to load everything.
5. Preview, select, download or delete.
6. **✕** or **Esc** hides the picker. The **▦ Open picker** button in the corner brings it back.

To update the script or start fresh, reload the page and paste it again. To remove it completely, reload the page.

## Features

**Loading**
- Reads your library straight from Grok's own list (`GET /rest/assets`, 100 items per request)
- **Scan all** loads the whole library; **Rescan** reloads it from the start to pick up new items
- Downloads get readable names: `date_time_shortid.ext`, e.g. `2026-10-01_163511_1a2b3c4d.mp4`
- If the list request fails, the picker falls back to scrolling the page and collecting the media it shows

**Browsing**
- Grid of cards, newest first
- **Size** slider for card size
- **All / Images / Videos** filter
- Pages: **‹ Prev** and **Next ›**; on the last loaded page the button becomes **Scan next ›** and loads more
- Items per page: 48 / 96 / 200 / 500

**Hover preview**
- Hover a video card to play it, with sound (the **🔊 Hover sound** button turns sound off)
- Hover an image card to see it in full quality; it fades in after a short delay
- Load state, without checkmarks so it can't be mistaken for selection:
  - Video: dim ▶ = not loaded yet, spinner = loading, bright ▶ = ready, plays instantly on hover
  - Image: small spinner while the full-quality version loads, then the badge reads **IMG · HQ**

**Full preview**
- **Double-click** a card to open it: **←/→** to move, **Space** to select, **Esc** to close
- Download, save & delete, and delete buttons
- **📷 Save frame** (or **F**) in a video saves the current frame as a full-resolution PNG, named after the video plus the time in ms, e.g. `2026-10-01_163511_1a2b3c4d_3420ms.png`. Pause first to pick the exact frame.

**Selecting**
- **Click** a card to select or unselect it; **Shift+click** selects a range
- **Select page**, **Select all**, **Clear**
- **Copy URLs** copies the links of the selected items, or of all shown items if none are selected

**Card buttons** (on hover)
- **Blue ⬇** download, **purple ⬇✕** save & delete, **red ✕** delete

**Downloading**
- **Download selected**: in Chrome and Edge you pick a folder and the files are saved straight into it, 3 at a time; other browsers use normal downloads
- Failed downloads are listed in the Console

**Save & delete**
- For items you want to keep on your computer but remove from Grok: the purple button on a card, **⬇✕ Save & delete** in the preview, or **Save & delete (N)** for the selection
- Downloads first, then deletes from Grok **only** the files that were saved. If a download fails, that item is not deleted.

**Deleting**
- The red ✕ on a card, **✕ Delete** in the preview, **Delete selected**, and the **Delete** key all delete right away, with no confirmation
- Sends the same two requests as Grok's own library:
  1. `POST /rest/media/post/delete` with the asset ID, which removes a linked post if there is one. A 404 "not found" here is normal.
  2. `DELETE /rest/assets-metadata/<assetId>`, which actually removes the item.
- An item counts as deleted only when the second request succeeds. Otherwise it stays in the list and the reason is printed in the Console.

**Activity indicator**
- The round button in the bottom-left corner shows whether the picker is busy
- Idle: one slowly blinking white dot. Working (deleting, downloading, loading the library, saving a frame): four orbiting dots that merge back into one when done.
- Hover it to see **Idle** or what's running, with progress, e.g. "Deleting 2/5"

## Keyboard shortcuts

Press **?** or the **⌨** button in the picker to see this list. Hover any button for about half a second to see what it does and its key. Shortcuts don't fire while you type in a field or hold Ctrl/Cmd.

**Library**

| Key | Action |
|---|---|
| ← / → | Previous / next page (loads more when needed) |
| 1 / 2 / 3 | Show all / images / videos |
| A | Select everything on this page |
| Shift+A | Select everything |
| C | Clear the selection |
| D | Download selected |
| S | Save & delete selected |
| Delete / Backspace | Delete selected from Grok |
| L | Load the whole library |
| R | Reload the library from the start |
| − / + | Smaller / bigger cards |
| M | Hover sound on / off |
| ? | Shortcuts list |
| Esc | Hide the picker |

**Preview** (double-click a card)

| Key | Action |
|---|---|
| ← / → | Previous / next item |
| Space | Select / deselect |
| F | Save the current video frame as PNG |
| D | Download |
| S | Save & delete |
| Delete / Backspace | Delete from Grok |
| Esc | Close the preview |

## Privacy

- Runs entirely in your own browser tab. It only sends requests to Grok (`grok.com` and `assets.grok.com`), using your existing session.
- Nothing is uploaded anywhere, and the script contains no personal data.
- Settings (card size, page size, hover sound) are saved in your browser's localStorage under `grokPicker.*`. Cookies, tokens and auth headers are never saved.

## Troubleshooting

- **Nothing loads or the status says the library API failed:** make sure you're signed in on `grok.com/library`, reload the page and paste the script again.
- **Hover has no sound:** browsers only allow sound after you've clicked somewhere on the page. Click anywhere in the picker once.
- **A delete fails:** open the Console and look for `[grok-picker] delete failed for:`. Each line shows the item and the reason.
- **Bug report:** run `__grokPicker.debug()` in the Console. It prints only counts and the current mode, with no URLs or IDs. Don't paste "Copy as cURL" requests anywhere: they contain your login cookies.
- **Grok changes its site:** the list or delete requests may change and break the script.

## License

[MIT](LICENSE): anyone can use, copy, edit and share the script, including in their own projects.

## Disclaimer

Not affiliated with xAI or Grok. Use at your own risk.
