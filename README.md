# Audiofischer/Helix REW-less Tuner

A browser-based tuning workflow for **Helix / Audiotec Fischer car-audio DSPs** (P SIX DSP MK2 and similar models using `.afpx` tune files). It replicates the core of a REW-based tuning workflow — pink-noise level matching, automated EQ matching against a target curve, and a verify/review pass — driven entirely from your laptop, without needing REW or a UMIK measurement mic license.

No cloud service, no account, no telemetry. Everything runs locally: a small Python audio engine talks to your DSP's input over your existing audio interface, and a browser page drives the whole workflow.

## What it does

- **Level matching** — plays pink noise, measures each driver, and helps you set consistent output levels across the system.
- **Automated EQ matching** — measures each driver's frequency response and computes a parametric EQ (PEQ) filter set to match a target curve, using a psychoacoustically-weighted matching algorithm (won't over-cut narrow nulls, caps boost/cut depth, avoids chasing single-point noise).
- **Target curve presets** — built-in curves you can switch between and re-match against your *already-captured* measurements (no re-measuring needed).
- **Verify/review step** — whole-system tonal balance check, plus optional pair-summing checks (e.g. tweeter+midbass, L+R) to catch destructive interference that EQ can't fix and delay/polarity should.
- **Direct `.afpx` read/write** — loads your exported Helix tune file, patches in the computed filters, and re-exports it, so you import a single file back into PC-Tool.

## What it does NOT do

- **No acoustic time alignment.** Earlier versions of this project experimented with chirp-based acoustic time alignment as a replacement for PC-Tool's built-in ATM (Automatic Time Measurement). In practice it did not prove reliably repeatable, so it was removed. **Use PC-Tool's own ATM feature for time alignment**, then use this tool for levels/EQ afterward.
- **No VCP / global EQ emulation.** If your DSP model lacks VCP (Virtual Channel Processing), this tool applies filters via the normal per-channel input/output EQ instead — same end result if you're not band-limited.

## Requirements

- **Windows** (uses `sounddevice`/PortAudio + WASAPI; a Mac/Linux port is plausible but untested).
- **Python 3.9+** — installer will offer to install missing packages automatically.
- **An audio interface** with enough outputs to feed your DSP's digital/analog input, and enough inputs for your measurement microphone.
- **A calibrated (or at least known) measurement microphone.** A UMIK or similar. Uncalibrated mics will still work but your absolute level readings will carry the mic's own frequency response error.
- **PC-Tool** (or your DSP manufacturer's tuning software) to export your current tune as `.afpx` and re-import the tuned file, and to handle crossover/time-alignment settings this tool doesn't touch.

## Setup

1. Clone or download this repo.
2. Run `Launch Tuning Tools.bat`. On first run it will:
   - Check for Python and prompt you to install it if missing.
   - Auto-install required Python packages (`flask`, `flask-cors`, `requests`, `numpy`, `scipy`, `sounddevice`, `soundfile`).
   - Start the local bridge server (`bridge.py`) and the measurement engine (`sd_measure.py`).
3. Open `tuning-session.html` in your browser (the bat file will tell you the local URL, typically `http://localhost:<port>`).
4. In the app's Setup step, select your output device (feeding the DSP) and input device (your measurement mic), and load your microphone's calibration file if you have one.

## Workflow

The app walks you through these steps in order:

1. **Setup** — audio devices, mic calibration, target curve selection.
2. **Levels** — pink-noise level matching across all drivers.
3. **EQ** — solo each driver, measure it, and let the matcher compute a filter set against your target curve. Repeat for every driver (front tweeters, midbass, rear, sub).
4. **Verify** — review the whole-system tonal balance, run any pair-summing checks you want, and export the finished `.afpx`.

Import the exported `.afpx` back into PC-Tool, do a final listen, and use PC-Tool's own ATM for time alignment if you haven't already.

## A note on the EQ matching algorithm

The matcher is intentionally conservative:
- It caps how deep a single cut can go (deep narrow notches usually chase a measurement artifact, not a real problem).
- It's more cautious in the bass region specifically, since low-frequency response varies enormously with microphone position and a single fixed-mic measurement can be misleading there — consider a moving-mic average (MMM) mode for bass if your setup supports it, or a REW-style multi-position average.
- If a driver is already close enough to target, it will report "on target, no EQ needed" rather than inventing filters to chase noise.

If you want more aggressive correction, that's a deliberate design tradeoff you can revisit in the matching code (`tuning-session.html`) — it favors not making things worse over chasing every last dB.

## Files

| File | Purpose |
|---|---|
| `tuning-session.html` | The browser app — all UI and workflow logic. Never touches audio directly. |
| `bridge.py` | Local Flask server bridging the browser to the audio engine. |
| `sd_measure.py` | The measurement engine — pink noise, sweeps, FFT analysis, EQ matching. Has a self-test suite (`python sd_measure.py`). |
| `Launch Tuning Tools.bat` | One-click launcher — installs dependencies and starts everything. |
| `afpx-editor.html` | A separate, standalone REW-based `.afpx` editor tool (older, still functional, uses different endpoints). |
| `pako.min.js` | Vendored zlib library, used to decompress/recompress `.afpx` files in-browser. |

## Adapting to your own DSP / channel layout

The app ships with the Helix P SIX DSP MK2's stock 8-channel layout (2× tweeter, 2× midbass, 2× rear, 2× sub-out) as the **default**, but the channel map is fully editable **from the UI, no code changes needed** — Setup step → **Channel mapping** panel → **Edit as JSON**.

Each channel entry is:

```json
{"on": 2, "name": "Front L Low", "amp": "AMP Out C", "role": "midbass", "pair": 3, "flo": 200, "fhi": 1600, "isRef": true, "levelOffsetDb": 0}
```

- `on` — the DSP output channel number (must match the channel numbering in your `.afpx`).
- `name` — display label.
- `role` — `tweeter` / `midbass` / `rear` / `sub`. Drives EQ band-count limits, target-curve pass-band, and matching conservatism for that channel.
- `pair` — its L/R partner's channel number (used for polarity/balance checks), or omit if it has none.
- `flo`/`fhi` — the Hz passband used for level-matching that channel.
- `isRef` — `true` on exactly one channel; every other channel's level is matched against it.
- `levelOffsetDb` — a fixed house offset from the reference (e.g. rear fill sits ~−10 dB below the front stage).

Paste in as many or as few entries as your DSP has (a 3-way front stage, dual physical subs, no rear fill, 4 output channels total — all fine), click **Apply channel map**, and every step (Levels, EQ, Verify, `.afpx` read/write) picks it up immediately. **Set this once, before you start Levels/EQ** — changing it after you've already measured channels can orphan that channel's stored data, since it's keyed to the channel number.

The optional pair-summing checks on the Verify step (`combinedPairs`, e.g. tweeter+midbass acoustic sum) are edited alongside the channel map in the same JSON panel, or can just be left empty if they don't apply to your layout.

**Microphone calibration is never baked in** — you load your mic's calibration file(s) through the Setup step each session; nothing is hardcoded to a specific mic serial number or calibration curve.

## License

Add a license of your choice (MIT recommended for a tool like this).
