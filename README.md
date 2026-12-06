# toy-age-of — The Garden of Earthly Delights (web port)

A TypeScript + raw WebGL2 port of [AgeOf](https://github.com/neilsonnn/AgeOf), the Unity/Photon
online chatroom for the animals of Age of Empires II, set inside Bosch's triptych.

```bash
npm install
npm run dev        # http://127.0.0.1:5173
npm run build      # static site in dist/
```

## What changed from the Unity version

- Starts straight into the world on the **Map** slot (the whole painting framed, no animal): no name
  prompt, no fullscreen gate, no zoom/dither intro. Press the animal button to come in as a wolf.
- Full-window canvas, no credits or page chrome.
- Switching animal happens in place by default; `T` (or `?teleport=1`) makes it travel to that
  animal's herd instead (`↑/↓` always do the opposite of the current mode).
- Each animal keeps its own field of view at half strength (its difference from the default camera
  view is halved), and the zoom (and the camera on a herd jump) moves linearly in 0.14 s.
- After the last animal comes **Map**: no animal, a static view to watch the painting.
  - Phones: one panel's painting rendered edge to edge. Gold ‹ › arrows bottom-left (or a horizontal
    swipe) page Eden → Earth → Hell with a fast linear camera move. Tweak `MAP_PANEL` and `PAGE_SECONDS` at
    the top of `src/main.ts`.
  - Desktop: the whole triptych fitted to the screen width. Cycle again to come back as a wolf.
- Your animal wanders with its herd (same herd AI as the NPCs) from the first frame and whenever
  you stop giving input for a second.
- On-screen controls in the Age of Kings style (1px gold border, small hard drop shadow): bottom-right,
  a button with your current animal's sprite and name (press it to switch), and a "Chat" button
  (bottom-left on desktop; on phones the animal button sits just left of Chat, bottom-right), plus a
  folded-map button right of Chat while you're an animal — it jumps to the Map view, and the animal
  button then brings that same animal back; on phones/tablets only,
  a minimap-diamond joystick with a gold diamond knob on the left half of the screen. The chat line
  opens bottom-middle, above the on-screen keyboard.
- The page is exactly `100dvw × 100dvh` with no scrolling or overscroll of any kind.
- Point sampling everywhere (ground + sprites, no mipmaps, `image-rendering: pixelated`), matching
  the original Unity import settings.
- Multiplayer uses serverless WebRTC (trystero, Nostr signaling) instead of Photon. The earliest
  player in the room acts as Photon's master client (villagers, herds, kills, corpses).

## Controls (desktop)

| Key | Action |
| --- | --- |
| `W A S D` | move |
| `← →` | transform (in place; travels to the herd when travel mode is on) — the slot after the last animal is "Map" |
| `T` | toggle travel mode |
| `Enter` / `Space` | chat |
| `M` | mute (remembered) · `F` fullscreen |
| `Alt+C` | lock camera on the whole painting |
| `Alt+O` | go offline/online · `Alt+B` black background · `Alt+-/=` zoom |

The side panels of the triptych are slid toward the centre so there's no white gutter between frames:
`GUTTER` in `src/panels.ts` (default `0` — frames touch; the original painting is ≈ `1.15`), or try
values live with `?gutter=0.6`. It's render-only — each panel is a walled-off part of the world, so
gameplay coordinates never change.

URL params: `?gutter=…`, `?mute`, `?name=…`, `?room=…`, `?offline`, `?teleport=1`, `?debug` (`Q` kills yourself), `?autoplay`.

## Performance

- One instanced draw call for every sprite (atlas pages live in a `TEXTURE_2D_ARRAY`), one quad per
  terrain panel with splat blending that only samples layers with weight.
- Simulation + sprite sorting is ~0.5 ms/frame on desktop; zero per-frame allocations in the hot path.
- Adaptive render scale (DPR capped at 2) steps down if frames miss the display's refresh.
- 19 KB gzipped JS on the critical path; the world renders with flat terrain colors immediately and
  textures stream in by priority (scenery + deer first, other animals next, death/decay sheets last).
  Music streams; SFX decode on demand.

## Asset pipeline (`tools/`)

The Unity scene is extracted directly from the original project (expects it cloned at `../original`):

```bash
python3 -m venv tools/.venv && tools/.venv/bin/pip install pyyaml UnityPy Pillow numpy
npm run assets
```

- `unityyaml.py` resolves Unity's text YAML with nested prefabs and overrides.
- `extract.py` walks `World.unity`: herds, animals, villagers, colliders, sprite renderers, terrains,
  SpriteAssets, audio references.
- `pack.py` trims + dedupes every sprite frame into lossless WebP atlas pages (ordered by load
  priority), pre-projects static sprites into the camera's view plane, converts terrain splat maps,
  downsizes the painting frame and transcodes audio.
