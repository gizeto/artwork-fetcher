# artwork-fetcher

Find, crop, and upload posters and backgrounds for TMDB movies and whole TV
series. This Tampermonkey userscript supports Amazon/Prime Video, Apple TV,
Kanopy, Disney+, Netflix, HBO Max, and pasted URLs. No API key or backend required.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) and enable userscripts.
2. [Install the script](https://raw.githubusercontent.com/gizeto/artwork-fetcher/main/artwork-fetcher.user.js)
   and allow host permissions.
3. Sign in to TMDB and reload a movie, series, or artwork gallery page.

## Find artwork

Click **Fetch artwork**, then **Fetch background** or **Fetch poster** on a result.
Green indicates a matching title and year.

- JustWatch searches first. Google runs if no matching title has a supported
  link. Use **Search Google** anytime or change JustWatch regions in **Settings**.
- Paste an image or page URL and click **Fetch from URL**. Use public
  `/title/` links for Netflix and `/show/` or `/movie/` links for HBO Max.
  For JavaScript-only pages, paste a direct image URL.
- If blocked, choose **Open source tab**, resolve the challenge, then click
  **Send artwork to TMDB**. For Google, use **Open Google to resolve**.

## Preview and upload

- Click the image to enlarge it, then **View at 100%** to inspect details.
- In **Adjust crop**, drag the frame to move it or a corner to resize it.
  Arrow keys move the frame and **+** or **−** resize it. **Apply crop** saves
  the edit. **Escape** cancels. Crops respect TMDB limits without upscaling.
- **Save JPEG** downloads the preview. **Save original** downloads the source.
- Check the image and language before confirming with **Upload this image**.
  If the outcome is unclear, check the gallery before retrying.
  **Retry language only** never resends the image.

**←** returns to results. **×** closes the dialog and cancels pending searches.
Results are cached for 15 minutes. **Clear cache** keeps settings and saved links.

See [provider notes](DISCOVERY.md) for limitations.

## Development

```sh
npm ci
npm test
node --check artwork-fetcher.user.js
```

Tests use synthetic data and mocked requests. Live Chrome/Tampermonkey testing
is still pending.
