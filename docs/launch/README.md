# LogDig reveal

## Decision

Lead with recovering Pi history, not installing another integration. Show the result immediately, with parallel backfill as the mechanism. Obsidian is the original home, not a requirement.

Use **the MP4 on X**, **the PNG in Discord**, and **the lightweight animated WebP at the top of the GitHub README**. The silent demo works without sound. No separate website or cinematic trailer is needed for this first reveal.

### X: two sentences

> I built LogDig to turn saved Pi sessions into a daily Markdown work journal, with parallel backfill and linked summaries. Made for Obsidian, but happy in a plain folder too: https://github.com/Soleone/logdig

Attach `assets/demo.mp4`. Keep the GitHub link in the main post. If people ask how it works, reply with the safe-preview command rather than stuffing installation instructions into the announcement. Suggested video alt/caption: “Ten days of synthetic agent sessions fill in on a map, four at a time, then appear in a daily Markdown note with linked detail. Canned responses; real LogDig backfill pipeline, not a speed benchmark.”

### Pi Discord

> I made **LogDig** because I kept losing track of what happened across my Pi sessions. It turns saved history into project-grouped daily Markdown notes, backfills four sessions at a time by default, and keeps short entries linked to longer summaries.
>
> Originally built for Obsidian, but you can use a plain folder too. There's a read-only preview before any model calls or note changes. I'd love feedback on the journal format and first-run setup.
>
> https://github.com/Soleone/logdig

Attach `assets/hero.png`. Use the server's showcase/self-promotion channel and check its rules. Ask for specific feedback, not stars. For an Obsidian community, lead instead with “I wanted my daily note to remember what I built with Pi, without writing it twice.” Explain that Pi is the supported source; do not imply support for every coding agent or every journal app.

## Assets

| File | Use | Specification |
| --- | --- | --- |
| [assets/hero.png](assets/hero.png) | Discord, static fallback | 1600 × 1000, PNG, about 217 KB |
| [assets/demo.mp4](assets/demo.mp4) | X upload, downloadable demo | 1600 × 1000, about 19 seconds, H.264, 30 fps, yuv420p, no audio, about 855 KB |
| [assets/demo.webp](assets/demo.webp) | GitHub README | 960 × 600, 8 fps, looping, quality 85, about 1.2 MB |
| [assets/demo.gif](assets/demo.gif) | Compatibility fallback | 960 × 600, 8 fps, looping, about 1.9 MB |

### Provenance and limits

The capture runs the **real** session scanner, work-block parser, summary/cache writer, daily-note writer, concurrency scheduler and terminal progress renderer. Its 48 sessions over ten days, project names, transcripts, model responses and response delays are authored synthetic fixtures. No Pi executable, credentials, provider, personal history, or actual vault is used. It verifies 48 entries, four concurrent responses, preserved handwritten content, and a rerun with 48 reused summaries and no extra response calls.

The right-hand view renders the generated Markdown in a small purpose-built preview. It is **not an Obsidian screenshot** or a new LogDig application UI. Its contents are snapshots of the daily file taken as each entry was written. Opening an entry at the end is presentation; its text is real stored content. The buried tiles light up in the recorded completion order, one per work period.

Timing is illustrative, not a speed or summary-quality benchmark. Terminal colors are mapped to tones that suit the scene. The original recording and full generated vault are retained in the output directory for inspection.

Lato by Łukasz Dziedzic is bundled unmodified under the SIL Open Font License; see [Lato-LICENSE.txt](Lato-LICENSE.txt). The terminal uses DejaVu Sans Mono when available, otherwise the browser's monospace font. No stock media, music, generated imagery, or third-party logos are used.

## Reproduce

From a checkout with Node.js 22.19+:

```sh
pnpm demo
```

This writes a **new temporary directory** and prints its path. Open its `index.html` for the local preview. It includes `recording.json`, `terminal.ansi`, 48 synthetic JSONL sessions, and the real generated Markdown vault. A caller-supplied output path must not exist, including symlink aliases. Nothing is reset or deleted.

For automatic media export, install `agent-browser` and its browser separately, and have FFmpeg on PATH. These are developer tools, not LogDig dependencies. On WSL, use the Linux browser. No Remotion or React installation is needed.

```sh
pnpm demo:capture
# Or retain the output under a new chosen directory:
pnpm demo:capture -- /tmp/logdig-reveal-new-take
```

The command uses its own isolated browser session, waits for local fonts, captures the still, records the replay, exports MP4/WebP/GIF, and closes the browser. Output remains outside the repository unless explicitly chosen otherwise. Inspect the actual exports before replacing committed assets:

```sh
ffprobe -v error -show_entries format=duration,size:stream=codec_name,width,height,r_frame_rate,pix_fmt \
  -of json /tmp/logdig-reveal-new-take/assets/demo.mp4
```

Copy only `hero.png`, `demo.mp4`, `demo.webp`, and `demo.gif` into `docs/launch/assets/` after review. Generated recordings carry local absolute paths; they should not be added to the public repo. The capture creates `manifest.json` with provenance and verification results.

### Why not Remotion yet?

The creative-production skill points to [current official Remotion guidance](https://www.remotion.dev/docs/ai/skills) for motion work, rather than embedding old API assumptions. Remotion is useful for a second version with tighter crops, narrated beats, captions, or separately composed portrait/landscape variants. It should assemble real captures, not invent the product UI.

For this reveal, the smallest credible route is **real pipeline → recorded terminal replay + actual Markdown → browser capture → FFmpeg**. It is cheap to update when the CLI changes. If we adopt Remotion later, keep it in a separate tooling workspace and check [current licensing](https://www.remotion.dev/docs/license/pricing) first.

## Before posting

- Commit and push the README, full reference and assets to `main`. README media URLs will not resolve until those files exist on GitHub.
- Verify the repo is public and the media loads on GitHub, including on a phone. If the repo's default branch changes, update the absolute media URLs.
- Check the npm version and do a clean install/preview outside the development checkout. Version `0.2.2` was confirmed published during this preparation.
- Watch the MP4 at real speed and phone-sized, and inspect the animated WebP/still. Technical properties and representative first/middle/final frames were checked here; final editorial approval is yours.
- Use only synthetic or explicitly reviewed data. Keep the synthetic-data disclosure in the media and README.
- Post to X, then tailor the Discord message to each community. No posts, pushes, release or repository-setting changes are performed by this task.

## Direction and review

A dig site: mint sky, green topsoil and warm clay layers, with one buried tile per work period. The tiles light up with the map in the terminal, so the picture and the product tell the same story. The terminal is the largest object and stays readable at README width; the daily note beside it shows the result.

The fixed 1600 × 1000 artboard is a media source, not a responsive public website. Every visual is a function of time (`window.seek(ms)`), so stills and video agree. The full-size still and sampled GIF and MP4 frames were inspected, including exported colors against the artboard.
