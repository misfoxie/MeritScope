# MeritScope — BitcoinTalk Local Merit Analytics

A Tampermonkey / Violentmonkey userscript that brings local board merit analytics directly into BitcoinTalk posts, member profiles, and merit pages.

## Metrics tracked (per member)
* **Merit Received:** total Merit received on posts inside the selected local board (and child boards, if enabled).
* **sMerit Generated:** sendable Merit earned from those local Merits (`⌊Merit Received / 2⌋`).
* **Merit Sent:** total Merit awarded to posts inside the selected local board.
* **Return Rate:** percentage of locally generated sMerit sent back into the local board (`Merit Sent / sMerit Generated × 100`).
* **Recent Activity:** Merit received and sent over a configurable rolling window (default: 30 days).

## Where it appears
| Page | What you see |
|---|---|
| Topic / post pages | A compact panel directly under `Merit: N` in each poster's sidebar showing `Received`, `sMerit`, and `Sent (%)`. Hover for the full breakdown (transfers, unique members, earner/sender rank, date range, and 30-day activity). |
| Member profile (`action=profile;u=…`) | Four summary rows under **Merit:** (`Local Merit Received`, `Local sMerit Generated`, `Local Merit Sent`, `30-Day Local Activity`). |
| Merit page (`action=merit;u=…`) | A summary banner at the top of the page. |

## Install
1. Install **Tampermonkey** or **Violentmonkey**.
2. Open the extension dashboard → *Create new script* → paste the contents of `bitcointalk-local-merit.user.js` → save.
3. Visit bitcointalk.org → click the **"MeritScope: click here to select your local board"** pill (bottom-right), or open the extension menu → **MeritScope: Settings**.
4. Choose your local board (or enter a custom board ID) → **Save**.

## Data source & accuracy
* Powered by `https://api.ninjastic.space/merits` (the Ninjastic / BitList archive), which indexes Merit transfers since January 2018 along with each post's board.
* Downloads the full history for your selected board once (~1 request per 1,000 transfers) and caches it locally. Subsequent updates only fetch new transfers (every 3 hours by default).
* Known limitation: merits on posts deleted before Ninjastic archived them may be missing.

## Menu commands
* **MeritScope: Settings** — configure target board, child boards, sync interval, activity window, and display toggles.
* **MeritScope: Sync Now** — fetch new merit transfers immediately.
* **MeritScope: Rebuild Cache** — clear cached data and re-sync from scratch.
