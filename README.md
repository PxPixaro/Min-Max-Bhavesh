# Min Max Portal

Browser tool for Raj Group. Files are read on your own device and are never uploaded to this repository.

## Daily use
1. **Data** tab: `Import zip / rar / Excel` (HO, ABD and MH can be imported together). The branch comes from the file name: `09-12-2026` is HO, `09-12-2026 ABD` is ABD, `09-12-2026-MH` is MH.
2. Click any row and it turns light green, so you always know which part you are filling. Changed Min/Max cells turn red.
3. **Scan** tab (works best on a phone): pick the group, press `Auto camera` and hold the phone steady over each page for 2 seconds (photo is taken by itself, then move to the next page; pages are read while you go), or use `Take photo` / `Upload photos`, then `Done`. Gemini reads the ball-pen changes. Sure ones are applied; the rest are shown for you to accept, edit or reject.
4. **Export** makes an Excel with HO, ABD and MH sheets (`HO0000`, code, min, max).
5. **Done · Delete all** (Data tab) downloads the changes and then deletes all data from the app and the Google Sheet.
6. **Activity** tab: pick a date to see which files were loaded and what was changed. When the work is finished, delete that date or everything.

## One-time setup (gear icon)
**Gemini key (free):** create a key at https://aistudio.google.com/apikey and paste it in Settings. Default models, tried in order: `gemini-3.5-flash-lite` (500 free requests a day), `gemini-3.8-flash`, then `gemini-3.1-flash-lite`, `gemini-3.6-flash`, `gemini-3.5-flash`. Scan mode `Fast` tries the first model first, `Accurate` tries the strong one first. Three photos are read at the same time, and a model that takes over 50 seconds is skipped. Change them in Settings (backup box accepts several, separated by commas). `Find working photo models` tests which models can really read a photo.

**Google Sheet backup:**
1. Create a Google Sheet, open `Extensions > Apps Script`, paste `apps-script/Code.gs`, change `TOKEN` to your own secret.
2. `Deploy > New deployment > Web app`, Execute as `Me`, access `Anyone`. Copy the web app URL.
3. In Settings paste the URL and the same token, press `Test connection`.

Every change is sent to the sheet (tabs HO, ABD, MH, columns Branch / Code / Min / Max / Date / Time / Group / Source). If the phone is offline or the page is closed, changes wait on the device and are sent next time the page opens.

Keys and sheet links are stored only in the browser of the device that entered them.

## Run on a computer
    python -m http.server 8765
Then open http://localhost:8765. Internet is needed for the Excel, zip and rar libraries.
