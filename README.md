```text
                                        ██               █▀
▄██▄ ███▄ ████      ████ ▄██▄  ███ ▄███ ████       █ ▄█ ██   ▄▀█▄▄█  █ ▄██▄ ▄███
▀█▄▄ █  █  ▄▀  ▀▀▀▀ ████ ██ █  █   ██ ████ ██ ▀▀▀  █▄█   █   █▄██ ████ ████ ██
█▄█▀ ████ ██▄▄      ████ ▀█▄█  █   ██▄█ ██ █▀      ▀█▀  ▄██  █▄█▀ █▀█▀ █▄█▀ ██
     █                             ██
```

A web viewer for [Niantic SPZ](https://github.com/nianticlabs/spz) Gaussian splat
point clouds, with smooth morph transitions between models. Built with
React + Three.js + Vite; splats are rendered with a custom WebGL pipeline and a
depth-sort Web Worker.

## Features

- Decodes and renders `.spz` point clouds directly in the browser
- Smooth morph animation between any two loaded splats
- Model picker, prev/next navigation, adjustable morph duration
- Autoplay mode (auto-advances every 6 s) and 180° flip toggle
- FPS / splat-count stats panel
- Debug rendering flags via URL query (see below)

## Getting started

```bash
npm install
npm run dev
```

Then open the printed URL (default <http://localhost:5173>).

`npm run dev` first runs the splat sync script and then starts Vite.

## Configuration

The viewer loads its models from `public/splats/`. A sync script copies `.spz`
files from a local source directory (e.g. a ComfyUI output folder) into
`public/splats/` and regenerates the model list in `src/App.tsx`.

| Variable        | Required | Description                                             |
| --------------- | -------- | ------------------------------------------------------- |
| `SPZ_SOURCE_DIR` | No      | Directory containing your `.spz` files to sync from.    |

- Set it before running the dev server:

  ```bash
  # bash / Git Bash
  SPZ_SOURCE_DIR=/path/to/spz/files npm run dev

  # PowerShell
  $env:SPZ_SOURCE_DIR = 'C:/path/to/spz/files'; npm run dev

  # cmd
  set SPZ_SOURCE_DIR=C:\path\to\spz\files && npm run dev
  ```

- If `SPZ_SOURCE_DIR` is **not set**, the sync is skipped with a notice and the
  viewer uses whatever is already in `public/splats/`.
- If it is set but the directory is missing/unreadable, the sync fails with an
  error (so misconfiguration is caught early).

You can also drop `.spz` files into `public/splats/` manually and run
`npm run sync:splats` (without the variable) — the script always regenerates
the model list from the current contents of `public/splats/`. Note that `.spz`
files are git-ignored on purpose (point cloud data is large; keep it local).

## Scripts

| Command               | Description                                                        |
| --------------------- | ------------------------------------------------------------------ |
| `npm run dev`         | Sync splats (if `SPZ_SOURCE_DIR` is set), then start Vite dev server |
| `npm run sync:splats` | Run the splat sync / model-list regeneration only                  |
| `npm run build`       | Type-check and build for production (`dist/`)                      |
| `npm run preview`     | Preview the production build                                       |
| `npm run test:decode` | Decode sanity test for the SPZ loader (`scripts/test-decode.ts`)   |

## Debug flags

Append `?debug=...` (comma-separated) to the URL:

- `nosort` — bypass the depth-sort worker (identity draw order)
- `fixedsize` — force every splat to a fixed 10 px radius (skip covariance)
- `solid` — force rgb=white, opacity=1

Example: `http://localhost:5173/?debug=fixedsize,solid`

`window.__app` exposes the app instance in dev tools for poking at state.

## Project layout

```
src/
  spz/       SPZ decoder (gzip + packed splat format)
  render/    WebGL splat renderer, morph logic, depth-sort worker
  ui/        Control bar and stats panel
scripts/
  sync-splats.mjs  copies .spz files + regenerates the model list
  test-decode.ts   SPZ decoder sanity test
public/splats/     local .spz files (git-ignored)
```
