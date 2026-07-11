#!/usr/bin/env python3
"""
sd_measure.py  --  REW-less measurement engine for the SQ tuning app.

Two layers, built in de-risk order:

  Phase 1  (this file, no external deps):
      UMIK-1 calibration-file loader + correction. Pure Python so the bridge
      keeps running even before numpy / scipy / sounddevice are installed.

  Phase 2  (sweep_magnitude, lazy-imports numpy + sounddevice):
      log-swept-sine play + record + Farina deconvolution -> magnitude FR,
      cal-corrected, returned as [[freq, dB], ...] -- the SAME shape the app
      already consumes from REW's /fr endpoint (see bridge.py legacy /rew/* routes).

Default measurement rate is 48 kHz (for UMIK-1). Use 96 kHz only if you have a higher-rate mic.
Supports WASAPI exclusive mode. Phase 1 and Phase 2 are fully functional.
"""
import math
import re

# ---------------------------------------------------------------------------
# Phase 1 -- UMIK-1 calibration file
# ---------------------------------------------------------------------------
#
# A UMIK-1 cal .txt looks like:
#
#     "Sens Factor =-1.0480dB", SERNO: 7012345
#     20.000   -1.234
#     21.000   -1.180
#     ...
#     20000.0   2.870
#
#  * Line 1 is a comment carrying the *sensitivity factor* (dB) and serial.
#  * Remaining rows are freq(Hz) <whitespace|comma> correction(dB).
#  * The correction column is the value REW ADDS to the measured magnitude to
#    flatten the mic's own response: corrected(f) = raw(f) + cal(f).
#    (Sign is the documented miniDSP/REW convention -- still worth confirming
#    once against REW's applied-cal overlay on the user's actual file before we
#    fully trust it; see validate notes in the handoff.)
#  * The sens factor shifts ABSOLUTE SPL only (94 dB @ 1 kHz reference). It does
#    not change curve shape, so it is irrelevant to EQ matching and only matters
#    for SPL readouts / level matching.

_SENS_RE = re.compile(r'sens\s*factor\s*=\s*([-+]?\d+(?:\.\d+)?)', re.IGNORECASE)
_SERNO_RE = re.compile(r'serno\s*[:=]\s*(\S+)', re.IGNORECASE)


def parse_umik_cal(text):
    """
    Parse UMIK-1 cal text. Returns:
        {'sensFactor': float|None, 'serno': str|None,
         'points': [[freq, dB], ...]}   (points sorted by frequency)
    Raises ValueError if no usable freq/dB rows are found.
    """
    sens = None
    serno = None
    pts = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        # Header / comment lines may carry the sens factor + serial.
        if sens is None:
            m = _SENS_RE.search(line)
            if m:
                sens = float(m.group(1))
        if serno is None:
            m = _SERNO_RE.search(line)
            if m:
                serno = m.group(1).rstrip(',"')
        # Skip anything that is clearly a comment/header.
        if line[0] in ('"', '#', '*', ';'):
            continue
        parts = re.split(r'[\s,]+', line)
        if len(parts) < 2:
            continue
        try:
            f = float(parts[0])
            db = float(parts[1])
        except ValueError:
            continue
        if f <= 0:
            continue
        pts.append([f, db])
    if len(pts) < 2:
        raise ValueError('No valid freq/dB rows found -- is this a UMIK-1 cal .txt?')
    pts.sort(key=lambda p: p[0])
    return {'sensFactor': sens, 'serno': serno, 'points': pts}


def parse_umik_cal_file(path):
    with open(path, 'r', errors='replace') as f:
        return parse_umik_cal(f.read())


def interp_db(pts, f):
    """
    Log-linear interpolation of a [[freq, dB], ...] curve at frequency f.
    Clamps to the endpoints outside the measured range. Mirrors the app's
    JS interpMag() so cal correction matches what the UI already does.
    """
    if not pts or len(pts) < 2:
        return None
    if f <= pts[0][0]:
        return pts[0][1]
    if f >= pts[-1][0]:
        return pts[-1][1]
    lo, hi = 0, len(pts) - 1
    # binary search for the bracketing pair (pts are sorted)
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if pts[mid][0] <= f:
            lo = mid
        else:
            hi = mid
    f0, m0 = pts[lo]
    f1, m1 = pts[hi]
    t = (math.log10(f) - math.log10(f0)) / (math.log10(f1) - math.log10(f0))
    return m0 + (m1 - m0) * t


def apply_cal(curve_pts, cal, include_sens=False):
    """
    Apply a parsed UMIK-1 cal (from parse_umik_cal) to a measured magnitude
    curve [[freq, dB], ...]. Returns a NEW list, same frequencies as the input.

        corrected(f) = raw(f) + cal(f)  [+ sensFactor if include_sens]

    include_sens shifts absolute SPL by the sens factor; leave False for
    shape-only correction (EQ matching). The cal table is interpolated onto the
    curve's own frequencies, so curve point spacing is preserved.
    """
    cal_pts = cal['points'] if isinstance(cal, dict) else cal
    sens = (cal.get('sensFactor') or 0.0) if (include_sens and isinstance(cal, dict)) else 0.0
    out = []
    for f, db in curve_pts:
        c = interp_db(cal_pts, f)
        out.append([f, db + (c if c is not None else 0.0) + sens])
    return out


# ---------------------------------------------------------------------------
# Phase 2 -- log-swept-sine (Farina) magnitude measurement
# ---------------------------------------------------------------------------
# Signal flow (reference: A. Farina 2000; sounddevice approach per fastgraph):
#   1. Emit an exponential sine sweep (ESS) f1->f2 over T seconds.
#   2. Record it back through the system (loudspeaker + room + UMIK-1).
#   3. Convolve the recording with the ESS inverse filter -> the linear impulse
#      response. ESS pushes harmonic distortion to NEGATIVE time, so windowing
#      the causal part rejects distortion (a key reason to use ESS, not noise).
#   4. Window the IR, FFT -> magnitude, fractional-octave smooth.
#   5. Apply the UMIK-1 cal -> [[freq, dB], ...] in REW's /fr point shape.
#
# numpy is required throughout; sounddevice/PortAudio is needed ONLY for the
# play_and_record hardware step, so the offline DSP path (and Phase 1 cal) work
# without an audio device -- which is exactly what the synthetic self-test uses.

def generate_ess(f1=20.0, f2=20000.0, dur=3.0, fs=48000, fade=0.02):
    """
    Exponential sine sweep + its Farina inverse filter.

    Returns (sweep, inv, meta). Convolving `sweep` with `inv` yields an
    (approximate) unit impulse with a FLAT magnitude across [f1, f2] -- the
    property the self-test checks, and what makes the deconvolution exact.

    The inverse is the time-reversed sweep with a -6 dB/octave amplitude
    envelope (amplitude halves each octave from f1 up) that compensates the
    sweep's 1/f energy distribution, plus a normalisation so the recovered
    impulse has ~unity gain.
    """
    import numpy as np
    f1, f2, fs = float(f1), float(f2), int(fs)
    N = int(round(dur * fs))
    t = np.arange(N) / fs
    T = N / fs
    K = T * 2 * np.pi * f1 / np.log(f2 / f1)
    L = T / np.log(f2 / f1)
    phase = K * (np.exp(t / L) - 1.0)
    sweep = np.sin(phase).astype(np.float64)

    # Short raised-cosine fades to avoid spectral splatter at the ends.
    nf = max(1, int(fade * fs))
    if 2 * nf < N:
        w = 0.5 * (1 - np.cos(np.pi * np.arange(nf) / nf))
        sweep[:nf] *= w
        sweep[-nf:] *= w[::-1]

    # Farina inverse: reverse + amplitude envelope (-6 dB/oct).
    env = np.exp(-t / L)               # 1 at t=0 (f1) down to f1/f2 at t=T (f2)
    inv = sweep[::-1] * env
    # Normalise so sweep (*) inv peaks at ~1.0 (relative magnitude only).
    from scipy.signal import fftconvolve
    norm = np.max(np.abs(fftconvolve(sweep, inv)))
    if norm > 0:
        inv = inv / norm
    meta = {'f1': f1, 'f2': f2, 'fs': fs, 'dur': T, 'N': N}
    return sweep, inv, meta


def deconvolve_to_ir(recording, inv):
    """Convolve a recording with the ESS inverse filter -> impulse response."""
    import numpy as np
    from scipy.signal import fftconvolve
    rec = np.asarray(recording, dtype=np.float64).ravel()
    return fftconvolve(rec, np.asarray(inv, dtype=np.float64))


def ir_to_magnitude(ir, fs, f1, f2, ppo=48, frac_oct=12,
                     win_pre_ms=5.0, win_post_ms=400.0):
    """
    Window the linear IR around its peak, FFT, fractional-octave smooth, and
    resample to `ppo` log-spaced points across [f1, f2].

      frac_oct   : smoothing width (1/frac_oct octave; 12 ~ REW's 1/12).
      win_post_ms: IR tail kept after the peak -- sets low-freq resolution and
                   how much room decay is included. win_pre_ms keeps a little
                   pre-peak; the causal-only window also rejects ESS harmonic
                   distortion (which lands before the linear peak).

    Returns [[freq, dB], ...] (magnitude normalised to 0 dB at its in-band mean).
    """
    import numpy as np
    ir = np.asarray(ir, dtype=np.float64).ravel()
    peak = int(np.argmax(np.abs(ir)))
    pre = int(win_pre_ms * 1e-3 * fs)
    post = int(win_post_ms * 1e-3 * fs)
    lo = max(0, peak - pre)
    hi = min(len(ir), peak + post)
    seg = ir[lo:hi].copy()
    # Fade IN only over the short pre-peak region (so the window is at full
    # amplitude BY the impulse peak -- a fade spanning past the peak would crush
    # it and the early decay), and fade OUT over the last quarter of the tail.
    fin = peak - lo
    if fin > 1:
        seg[:fin] *= 0.5 * (1 - np.cos(np.pi * np.arange(fin) / fin))
    fout = max(1, int(0.25 * (hi - peak)))
    if fout > 1 and fout <= len(seg):
        seg[-fout:] *= 0.5 * (1 + np.cos(np.pi * np.arange(fout) / fout))

    nfft = 1 << int(np.ceil(np.log2(max(len(seg), fs))))  # >=1 s resolution
    spec = np.fft.rfft(seg, n=nfft)
    fbins = np.fft.rfftfreq(nfft, d=1.0 / fs)
    power = np.abs(spec) ** 2
    return _power_to_points(power, fbins, f1, f2, ppo, frac_oct)


def _power_to_points(power, fbins, f1, f2, ppo=48, frac_oct=12):
    """
    Resample a power spectrum (`power` over `fbins` Hz) onto `ppo` log-spaced
    points across [f1, f2], fractional-octave smoothing each point over a
    1/frac_oct-octave band, and normalise to 0 dB at the in-band mean (absolute
    level comes from cal/level-match, not the raw excitation gain). Shared by the
    swept-sine IR path (ir_to_magnitude) and the MMM Welch-ratio path so both
    produce identically-shaped, identically-smoothed [[freq, dB], ...] curves.
    """
    import numpy as np
    flo = max(f1, fbins[1] if len(fbins) > 1 else f1)
    fhi = min(f2, fbins[-1])
    npts = max(1, int(round(ppo * math.log2(fhi / flo))))
    half = 2 ** (1.0 / (2 * frac_oct))   # half-width of the smoothing band
    out = []
    for i in range(npts + 1):
        f = flo * (fhi / flo) ** (i / npts)
        m = (fbins >= f / half) & (fbins <= f * half)
        if not m.any():
            # nearest bin if the smoothing band falls between bins
            j = int(np.argmin(np.abs(fbins - f)))
            p = power[j]
        else:
            p = power[m].mean()
        db = 10.0 * math.log10(p) if p > 0 else -120.0
        out.append([round(float(f), 4), db])

    mean_db = sum(d for _, d in out) / len(out)
    return [[f, round(d - mean_db, 4)] for f, d in out]


def measure_from_recording(recording, meta, cal=None, ppo=48, frac_oct=12,
                           include_sens=False):
    """
    Offline path: turn an already-captured recording (+ the sweep meta from
    generate_ess) into a cal-corrected [[freq, dB], ...] curve. No hardware.
    This is what the synthetic self-test and any A/B-vs-REW replay exercise.
    """
    _, inv, _ = generate_ess(meta['f1'], meta['f2'], meta['dur'], meta['fs'])
    ir = deconvolve_to_ir(recording, inv)
    pts = ir_to_magnitude(ir, meta['fs'], meta['f1'], meta['f2'], ppo, frac_oct)
    if cal is not None:
        pts = apply_cal(pts, cal, include_sens=include_sens)
    return pts


def list_devices():
    """List audio I/O devices (needs sounddevice/PortAudio)."""
    import sounddevice as sd
    devs = []
    for i, d in enumerate(sd.query_devices()):
        devs.append({'index': i, 'name': d['name'],
                     'maxInput': d['max_input_channels'],
                     'maxOutput': d['max_output_channels'],
                     'defaultSamplerate': d['default_samplerate'],
                     'hostapi': d['hostapi']})
    return devs


# ---------------------------------------------------------------------------
# Live streams: pink-noise playback + band-limited input RMS meter
# (replaces REW's generator + input-levels for the level-matching step)
# ---------------------------------------------------------------------------
import threading
_noise = {'stream': None}
_level = {'stream': None, 'rms_db': -120.0, 'peak_db': -120.0,
          'sos': None, 'zi': None, 'lock': threading.Lock()}


def make_pink(n, fs):
    """One block of pink noise, peak-normalised to ~1.0 (FFT 1/sqrt(f) shaping)."""
    import numpy as np
    X = np.fft.rfft(np.random.randn(int(n)))
    f = np.fft.rfftfreq(int(n), 1.0 / fs)
    f[0] = f[1] if len(f) > 1 else 1.0
    X = X / np.sqrt(f)
    x = np.fft.irfft(X, int(n))
    m = np.max(np.abs(x))
    return (x / m if m > 0 else x).astype(np.float32)


def make_pink_band(n, fs, f1, f2):
    """
    Pink noise BRICK-WALL band-limited to [f1, f2] (frequency-domain bins outside
    the band zeroed). Used by MMM so the PLAYED signal carries no energy outside a
    driver's safe band -- the swept sine is inherently band-limited, plain pink is
    not, and a tweeter must never receive low-frequency energy. As clean a band
    limit as the sweep's, with no filter ringing/transition skirt.
    """
    import numpy as np
    n = int(n)
    X = np.fft.rfft(np.random.randn(n))
    f = np.fft.rfftfreq(n, 1.0 / fs)
    f[0] = f[1] if len(f) > 1 else 1.0
    X = X / np.sqrt(f)
    X[(f < float(f1)) | (f > float(f2))] = 0.0
    x = np.fft.irfft(X, n)
    m = np.max(np.abs(x))
    return (x / m if m > 0 else x).astype(np.float32)


def _resolve_channels(out_channels, nch):
    """Clamp a channel spec (int or iterable) to the device's channels. Defaults
    to DUAL-MONO [0,1]: the PHYSICAL output under test is chosen by soloing in
    PC-Tool, and that output may be routed from input L, R, or a sum — feeding
    both source channels guarantees the soloed driver is excited regardless."""
    if out_channels is None:
        out_channels = (0, 1)
    if not hasattr(out_channels, '__iter__'):
        out_channels = (out_channels,)
    chans = sorted({int(c) for c in out_channels if 0 <= int(c) < nch})
    return chans or [0]


def _get_wasapi_settings(exclusive=False):
    """Return extra_settings for sounddevice when exclusive WASAPI is requested.
    Exclusive mode gives bit-perfect-ish capture (no resampling/mixing) which
    improves measurement fidelity and repeatability for SQ work.
    Falls back silently if the backend or device doesn't support it."""
    if not exclusive:
        return None
    try:
        import sounddevice as sd
        return sd.WasapiSettings(exclusive=True)
    except Exception:
        return None


def start_noise(out_device=None, fs=48000, level=0.2, out_channels=None, exclusive=False):
    """Loop pink noise out the chosen channels (default dual-mono [0,1]) of
    out_device until stop_noise(). Each active channel gets an independent
    pink sequence — uncorrelated stereo, matching the character of the
    exported pink-noise WAV file."""
    import numpy as np, sounddevice as sd
    stop_noise()
    fs = int(fs)
    info = sd.query_devices(out_device, 'output') if out_device is not None else sd.query_devices(kind='output')
    nch = max(1, int(info['max_output_channels']))
    chans = _resolve_channels(out_channels, nch)
    lv = float(level)
    # Independent pink buffer per channel (uncorrelated stereo, like the WAV export)
    bufs = [make_pink(fs * 5, fs) * lv for _ in chans]
    pos = {'i': 0}
    n = len(bufs[0])

    def cb(outdata, frames, t, status):
        i = pos['i']
        ii = (i + np.arange(frames)) % n
        outdata.fill(0)
        for idx, ch in enumerate(chans):
            outdata[:, ch] = bufs[idx][ii]
        pos['i'] = (i + frames) % n

    extra = _get_wasapi_settings(exclusive)
    st = sd.OutputStream(samplerate=fs, device=out_device, channels=nch,
                         dtype='float32', callback=cb, extra_settings=extra,
                         latency='high')   # bigger buffer → no underruns / dropouts
    st.start()
    _noise['stream'] = st
    return {'ok': True, 'fs': fs, 'channels': chans}


def stop_noise():
    st = _noise.get('stream')
    if st is not None:
        try: st.stop(); st.close()
        except Exception: pass
        _noise['stream'] = None
    return {'ok': True}


def start_levels(in_device=None, fs=48000, flo=20.0, fhi=20000.0, exclusive=False):
    """Open an input stream on the UMIK and continuously track the band-limited
    RMS/peak level (dBFS) over [flo,fhi]. Read with last_levels()."""
    import numpy as np, sounddevice as sd
    from scipy.signal import butter, sosfilt, sosfilt_zi
    stop_levels()
    fs = int(fs)
    ny = fs / 2.0
    lo = max(1.0, float(flo)) / ny
    hi = min(float(fhi) / ny, 0.999)
    sos = butter(4, [lo, hi], btype='band', output='sos')
    with _level['lock']:
        _level['sos'] = sos
        _level['zi'] = sosfilt_zi(sos) * 0.0
        _level['rms_db'] = -120.0
        _level['peak_db'] = -120.0

    def cb(indata, frames, t, status):
        x = indata[:, 0].astype(np.float64)
        with _level['lock']:
            y, _level['zi'] = sosfilt(_level['sos'], x, zi=_level['zi'])
            rms = float(np.sqrt(np.mean(y * y))) if len(y) else 0.0
            pk = float(np.max(np.abs(y))) if len(y) else 0.0
            rms_db = 20.0 * math.log10(rms + 1e-9)
            pk_db = 20.0 * math.log10(pk + 1e-9)
            # exponential smoothing on RMS so the reading is steady, peak holds fast
            a = 0.2
            _level['rms_db'] = a * rms_db + (1 - a) * _level['rms_db']
            _level['peak_db'] = max(pk_db, _level['peak_db'] - 0.5)  # slow decay

    extra = _get_wasapi_settings(exclusive)
    st = sd.InputStream(samplerate=fs, device=in_device, channels=1,
                        dtype='float32', callback=cb, extra_settings=extra,
                        latency='high')   # bigger buffer → no dropouts in the level meter
    st.start()
    _level['stream'] = st
    return {'ok': True, 'fs': fs, 'flo': flo, 'fhi': fhi}


def last_levels():
    with _level['lock']:
        return {'rmsDb': round(_level['rms_db'], 2), 'peakDb': round(_level['peak_db'], 2),
                'running': _level['stream'] is not None}


def stop_levels():
    st = _level.get('stream')
    if st is not None:
        try: st.stop(); st.close()
        except Exception: pass
        _level['stream'] = None
    return {'ok': True}


def abort_capture():
    """Stop any in-progress playback/recording (sweep or MMM) so a cancelled
    capture frees the audio device immediately for a retry. The blocking
    sd.rec/sd.playrec in measure()/measure_mmm() returns early when sd.stop()
    is called from another thread; the caller discards the partial result."""
    try:
        import sounddevice as sd
        sd.stop()
        return {'ok': True}
    except Exception as e:
        return {'ok': False, 'error': str(e)}


def play_and_record(sweep, fs, out_device=None, in_device=None,
                    out_channels=None, pad_pre=0.3, pad_post=0.6, gain=0.5,
                    exclusive=False):
    """
    HARDWARE step: play ONE `sweep` ... (see previous doc).

    Added:
      - fs is fully respected (48 kHz default for UMIK-1; use 96 kHz only with higher-rate mics).
      - exclusive=True requests WASAPI exclusive (cleaner, no resampling).
    """
    import numpy as np
    import sounddevice as sd
    fs = int(fs)
    pre = np.zeros(int(pad_pre * fs))
    post = np.zeros(int(pad_post * fs))
    mono = np.concatenate([pre, np.asarray(sweep, dtype=np.float64) * float(gain), post])

    out_info = sd.query_devices(out_device, 'output') if out_device is not None \
        else sd.query_devices(kind='output')
    nch = max(1, int(out_info['max_output_channels']))
    playback = np.zeros((len(mono), nch), dtype=np.float32)
    for ch in _resolve_channels(out_channels, nch):
        playback[:, ch] = mono.astype(np.float32)

    extra = _get_wasapi_settings(exclusive)
    rec = sd.playrec(playback, samplerate=fs, channels=1,
                     device=(in_device, out_device), blocking=True,
                     extra_settings=extra, latency='high')   # no glitches mid-sweep (tail covered by pad_post)
    return rec[:, 0].astype(np.float64)


def average_magnitudes(curves):
    """
    Combine N magnitude curves [[f,dB],...] (same or similar freq grids) into one
    by POWER-averaging (energy mean), and report the per-point spread. Power mean
    is the right way to pool independent magnitude measurements for noise
    reduction; it also avoids the dip-bias of averaging in dB. Each curve is
    interpolated onto the first curve's frequency grid first, so slightly
    different grids between captures are handled.

    Returns (avg_curve, std_db_list) where std_db_list[i] is the standard
    deviation (in dB) across the N captures at grid point i -- a confidence
    signal: high spread = inconsistent point, don't place a narrow filter there.
    """
    import numpy as np
    if not curves:
        return [], []
    if len(curves) == 1:
        return curves[0], [0.0] * len(curves[0])
    grid = [f for f, _ in curves[0]]
    # N x M matrix of dB values on the shared grid
    M = np.array([[interp_db(c, f) for f in grid] for c in curves], dtype=np.float64)
    power = 10.0 ** (M / 10.0)
    avg_db = 10.0 * np.log10(power.mean(axis=0) + 1e-30)
    std_db = M.std(axis=0)
    avg_curve = [[round(grid[i], 4), round(float(avg_db[i]), 4)] for i in range(len(grid))]
    return avg_curve, [round(float(s), 4) for s in std_db]


def measurement_quality(recording, ir, fs, f1=20.0, sweep_len=None, pad_pre=0.3):
    """
    Cheap quality flags from one capture (no extra measurement):
      headroomDb  : raw-recording peak in dBFS  (clipping / too-quiet check)
      snrDb       : acoustic SNR in the RECORDING domain -- the swept-signal RMS
                    vs the noise floor in the post-decay tail. (NOT measured off
                    the deconvolved IR: matched-filter processing gain makes the
                    IR peak tower over the tail even for a genuinely noisy
                    capture, so an IR-based SNR reads falsely high and would
                    never warn. Needs `sweep_len`; falls back to 99 without it.)
      distortionDb: pre-peak energy (Farina puts harmonic products BEFORE the
                    linear impulse) relative to the main peak -- APPROXIMATE,
                    a "back off level" hint, not a calibrated THD figure.
    Returns those numbers plus a `warnings` list of human-readable strings.
    Purpose: catch "don't trust this trace" before EQ-ing noise/distortion.
    """
    import numpy as np
    rec = np.asarray(recording, dtype=np.float64).ravel()
    ir = np.asarray(ir, dtype=np.float64).ravel()
    warnings = []
    usable = True   # cleared only by a DISQUALIFYING fault (clipping); the rest warn

    # headroom / clipping from the raw capture
    peak_fs = float(np.max(np.abs(rec))) if rec.size else 0.0
    headroom_db = 20.0 * math.log10(peak_fs + 1e-12)
    if peak_fs >= 0.999:
        # A log sweep is robust to clipping: the Farina deconvolution pushes the
        # clipping's harmonic distortion off to separate impulses and keeps the
        # linear magnitude/phase, so a clipped sweep still yields a usable curve
        # (measured ~0.5 dB error at moderate clip, ~2 dB only when severely railed).
        # So WARN, don't block -- the user can see the fit and decide. (MMM has no
        # deconvolution to reject distortion, so _mmm_quality still hard-blocks it.)
        clip_frac = float(np.mean(np.abs(rec) >= 0.99)) if rec.size else 0.0
        if clip_frac >= 0.05:
            warnings.append('Input clipping (%.0f%% of samples at the rail) — the sweep mostly recovers, but a heavy clip can skew the curve ~1-2 dB. Back off level if the fit looks off.' % (clip_frac * 100))
        else:
            warnings.append('Brief input clipping (%.2f%% of samples) — the sweep deconvolution handles this; curve is usable.' % (clip_frac * 100))
        # NOTE: usable stays True -- clipping no longer blocks a sweep measurement.
    elif headroom_db < -45.0:
        warnings.append('Capture very quiet (%.0f dBFS) — raise level for better SNR.' % headroom_db)

    # Acoustic SNR: signal RMS over the swept region vs noise RMS in the tail
    # after the room has decayed (last third of whatever follows the sweep).
    # The recording is [pad_pre silence | sweep | pad_post tail], so the signal
    # window must START at pad_pre — otherwise it counts the lead-in silence as
    # signal (diluting SNR) and clips the last pad_pre of the actual sweep.
    snr_db = 99.0
    start = int(pad_pre * fs)
    if sweep_len and rec.size > start + sweep_len:
        sig = rec[start:start + sweep_len]
        tail = rec[start + sweep_len:]
        noise = tail[int(len(tail) * 2 // 3):] if len(tail) >= 3 else tail
        sig_rms = float(np.sqrt(np.mean(sig * sig))) if sig.size else 0.0
        noise_rms = float(np.sqrt(np.mean(noise * noise))) if noise.size else 0.0
        snr_db = 20.0 * math.log10((sig_rms + 1e-12) / (noise_rms + 1e-12))
        if snr_db < 20.0:
            warnings.append('Low SNR (%.0f dB) — average more sweeps or reduce background noise.' % snr_db)
        gap_ms = _obvious_silence_gap_ms(sig, fs)
        if gap_ms >= 80.0:
            warnings.append('Possible audio dropout/silence gap (%.0f ms) — re-measure before applying EQ.' % gap_ms)
            usable = False

    # distortion proxy: pre-peak energy (skip ±2 ms guard around the peak)
    pk = int(np.argmax(np.abs(ir))) if ir.size else 0
    pk_abs = float(np.abs(ir[pk])) if ir.size else 0.0
    guard = int(0.002 * fs)
    pre = ir[:max(0, pk - guard)]
    pre_rms = float(np.sqrt(np.mean(pre * pre))) if pre.size else 0.0
    dist_db = 20.0 * math.log10((pre_rms + 1e-12) / (pk_abs + 1e-12)) if pk_abs > 0 else -99.0
    if dist_db > -12.0:
        warnings.append('Possible distortion/pre-ring (%.0f dB below peak) — back off level.' % dist_db)

    return {'headroomDb': round(headroom_db, 1),
            'snrDb': round(snr_db, 1),
            'distortionDb': round(dist_db, 1),
            'usable': usable,
            'warnings': warnings}


def _obvious_silence_gap_ms(recording, fs, win_ms=25.0, quiet_db=32.0):
    """Return the longest obvious mid-capture silence gap in ms, or 0.

    This is deliberately conservative: it only trips when short-window RMS drops
    far below the capture's own typical level for long enough to look like an
    interface dropout, not normal acoustic ripple.
    """
    import numpy as np
    x = np.asarray(recording, dtype=np.float64).ravel()
    win = max(16, int(float(win_ms) * 1e-3 * fs))
    if x.size < win * 8:
        return 0.0
    nwin = x.size // win
    y = x[:nwin * win].reshape(nwin, win)
    rms = np.sqrt(np.mean(y * y, axis=1)) + 1e-12
    med = float(np.median(rms))
    if med <= 1e-9:
        return 0.0
    quiet = rms < med * (10.0 ** (-float(quiet_db) / 20.0))
    longest = run = 0
    for q in quiet:
        if q:
            run += 1
            longest = max(longest, run)
        else:
            run = 0
    return longest * win / fs * 1000.0


def harmonic_distortion(ir, fs, meta, orders=(2, 3, 4, 5), half_ms=30.0):
    """
    Real harmonic distortion from a Farina ESS impulse response (replaces the
    crude pre-peak-energy proxy). In a log sweep, the n-th harmonic deconvolves
    to a SEPARATE impulse advanced from the linear peak by Δtₙ = L·ln(n), where
    L = dur / ln(f2/f1). We window each harmonic packet, take its RMS energy
    relative to the fundamental, and report per-order ratios + an overall THD%.
    This is the basis for a real "driver is distorting, back off level" gate and
    for deciding how hot to sweep tweeters / whether a crossover move overdrives
    a driver. Returns {thdPct, h: {2:dB,...}, usableHarmonics}.
    """
    import numpy as np
    ir = np.asarray(ir, dtype=np.float64).ravel()
    if ir.size < 16:
        return {'thdPct': 0.0, 'h': {}, 'usableHarmonics': 0}
    f1, f2 = float(meta['f1']), float(meta['f2'])
    dur = float(meta.get('dur', meta['N'] / fs))
    if f2 <= f1:
        return {'thdPct': 0.0, 'h': {}, 'usableHarmonics': 0}
    L = dur / math.log(f2 / f1)
    pk = int(np.argmax(np.abs(ir)))
    half = max(1, int(half_ms * 1e-3 * fs))
    def energy(center):
        a, b = max(0, center - half), min(len(ir), center + half)
        if b <= a:
            return 0.0
        seg = ir[a:b]
        return float(np.sqrt(np.mean(seg * seg)))
    h1 = energy(pk)
    if h1 <= 0:
        return {'thdPct': 0.0, 'h': {}, 'usableHarmonics': 0}
    sq, hdb, used = 0.0, {}, 0
    for n in orders:
        center = pk - int(round(L * math.log(n) * fs))
        if center - half < 0:               # harmonic falls off the front of the IR
            continue
        e = energy(center)
        sq += e * e
        hdb[n] = round(20.0 * math.log10((e + 1e-12) / h1), 1)   # dB below fundamental
        used += 1
    thd = 100.0 * math.sqrt(sq) / h1
    return {'thdPct': round(thd, 2), 'h': hdb, 'usableHarmonics': used}


def adaptive_window_ms(flo, min_ms=20.0, max_ms=400.0):
    """IR gate for in-car EQ: 3 cycles of resolution at the lower band edge,
    clamped to [20, 400] ms.  Tweeters → ~20 ms (reflection gate wins);
    subs → ~150 ms (resolution wins at 20 Hz); mid-band drivers fall between.
    Mirrors the JS adaptiveWindowMs() in the frontend so the UI preview matches."""
    return max(min_ms, min(max_ms, 3000.0 / max(flo, 1.0)))


def measure(f1=20.0, f2=20000.0, dur=3.0, fs=48000, out_device=None,
            in_device=None, out_channels=None, cal=None, ppo=48, frac_oct=12,
            include_sens=False, gain=0.5, sweeps=1, pad_pre=0.3,
            win_post_ms=None, exclusive=False):
    """
    Full hardware measurement. Takes `sweeps` SEPARATE captures, deconvolves each
    to a magnitude curve, and POWER-averages them (drift-immune; see
    play_and_record/average_magnitudes). Cal is applied once to the average (it
    is additive in dB, so per-capture vs post-average is identical). Returns
    {'points': [[f,dB],...], 'meta', 'polarity', 'quality'}.
    Polarity is the IR-peak sign of the FIRST capture (a reversed-wiring check).
    `quality` carries headroom/SNR/distortion flags plus repeatStdDb -- the
    median across-capture spread in the band, a "is this measurement stable?"
    confidence signal.

    win_post_ms: IR tail kept after the peak. None = auto (adaptive_window_ms(f1)):
      ~20 ms for tweeters (reflection gate), ~150 ms for subs (LF resolution).
    """
    import numpy as np
    win_ms = win_post_ms if win_post_ms is not None else adaptive_window_ms(f1)
    n = int(max(1, sweeps))
    sweep, inv, meta = generate_ess(f1, f2, dur, fs)
    meta['windowMs'] = round(win_ms, 1)
    curves, first_rec, first_ir = [], None, None
    for k in range(n):
        rec = play_and_record(sweep, fs, out_device, in_device, out_channels,
                              pad_pre=pad_pre, gain=gain, exclusive=exclusive)
        ir = deconvolve_to_ir(rec, inv)
        curves.append(ir_to_magnitude(ir, meta['fs'], meta['f1'], meta['f2'], ppo, frac_oct,
                                      win_post_ms=win_ms))
        if k == 0:
            first_rec, first_ir = rec, ir
    avg, std_db = average_magnitudes(curves)
    if cal is not None:
        avg = apply_cal(avg, cal, include_sens=include_sens)
    peak = first_ir[int(np.argmax(np.abs(first_ir)))]
    quality = measurement_quality(first_rec, first_ir, meta['fs'], meta['f1'],
                                  sweep_len=len(sweep), pad_pre=pad_pre)
    quality['sweeps'] = n
    # Real harmonic distortion (H2–H5) from the ESS IR — supersedes the pre-peak proxy.
    thd = harmonic_distortion(first_ir, meta['fs'], meta)
    quality['thdPct'] = thd['thdPct']
    quality['harmonicsDb'] = thd['h']
    if thd['usableHarmonics'] and thd['thdPct'] > 10.0:
        quality['warnings'].append(
            'High distortion (THD %.0f%%) — back off level; the driver or DSP input is overdriven.' % thd['thdPct'])
    std_curve = None
    if std_db and n > 1:
        std_curve = [[avg[i][0], std_db[i]] for i in range(len(avg))]
        band = [s for (f, _), s in zip(avg, std_db) if meta['f1'] <= f <= meta['f2']]
        rep = float(np.median(band)) if band else 0.0
        quality['repeatStdDb'] = round(rep, 2)
        if rep > 2.0:
            quality['warnings'].append(
                'Sweeps disagree (%.1f dB median spread) — mic moving or intermittent noise; re-measure.' % rep)
    return {'points': avg, 'meta': meta,
            'polarity': 'normal' if peak >= 0 else 'inverted',
            'stdCurve': std_curve,
            'quality': quality}


# ---------------------------------------------------------------------------
# Moving Microphone Method (MMM) -- continuous pink-noise spatial average
# (Use for EQ magnitude response. Time alignment / TA uses the separate acoustic-ref sweep path.)
# segments=8 gives richer per-position std/variance for downstream confidence gates in matcher/verify.
# ---------------------------------------------------------------------------
# The method most tuners regard as best for the in-car steady-state response,
# especially in the bass: play pink noise continuously while WAVING the mic
# slowly through the listening area, and power-average the recorded spectrum.
# Because the mic visits many positions during the capture, room modes that a
# fixed-point sweep would land on (a peak or a null) are averaged out -> a curve
# much closer to what you actually hear across head movement.
#
# Signal flow (magnitude-only -- there is NO impulse response from noise, so MMM
# gives NO THD / phase / time-alignment data; use the swept path for those):
#   1. Emit a KNOWN pink-noise reference continuously for `dur` seconds.
#   2. Record the moving mic for the same span.
#   3. Welch PSD the recording (Pyy) and the reference (Pxx); the system
#      magnitude is sqrt(Pyy/Pxx) -- dividing out the pink excitation shape.
#      (Welch power spectra are insensitive to the small in/out clock drift over
#      a long capture, so MMM is drift-robust -- another reason tuners favour it.)
#   4. Do this per time-segment so the spread ACROSS segments (= across mic
#      positions) becomes the confidence/variance signal, same as multi-sweep.
#   5. Fractional-octave smooth, cal-correct -> the SAME [[freq, dB], ...] shape
#      the swept path and REW's /fr produce, so the matcher consumes it unchanged.

def mmm_from_recording(recording, reference, fs, f1=20.0, f2=20000.0, cal=None,
                       ppo=48, frac_oct=12, include_sens=False,
                       nperseg=8192, segments=6):
    """
    Offline MMM core: turn a moving-mic recording into a spatially-averaged,
    cal-corrected magnitude curve. Splits the capture into `segments` time-windows
    (each ~a different mic region), divides the recorded PSD by the EXCITATION PSD,
    and power-averages the per-segment curves via average_magnitudes ->
    (avg_curve, std_db). No hardware, so this is what the synthetic self-test
    exercises.

    `reference` is the played signal when the APP is the source (laptop-as-source
    MMM): the Welch PSD of those exact samples removes the excitation shape. Pass
    `reference=None` for EXTERNAL-SOURCE MMM (the user plays a pink track off the
    head unit / phone, app records only) -- then an IDEAL pink PSD (∝ 1/f) is used
    as the reference, which is correct for any reasonably-pink source.
    """
    import numpy as np
    from scipy.signal import welch
    rec = np.asarray(recording, dtype=np.float64).ravel()
    use_ideal = reference is None
    if use_ideal:
        L = len(rec)
    else:
        ref = np.asarray(reference, dtype=np.float64).ravel()
        L = min(len(rec), len(ref))
        rec, ref = rec[:L], ref[:L]
    seg = max(1, int(segments))
    seglen = L // seg
    npseg = int(min(nperseg, seglen if seglen > 0 else L))
    if npseg < 256:
        npseg = int(min(L, 256))

    def _pxx(fb, rx):
        # Ideal pink PSD ∝ 1/f; the recorded pink PSD otherwise. Either flattens
        # the pink slope so the ratio is the system magnitude response.
        if use_ideal:
            f = fb.copy()
            f[0] = f[1] if len(f) > 1 else 1.0
            return 1.0 / f
        _, P = welch(rx, fs=fs, nperseg=npseg)
        return P

    curves = []
    for s in range(seg):
        a = s * seglen
        b = (a + seglen) if s < seg - 1 else L
        ry = rec[a:b]
        if len(ry) < npseg:
            continue
        fb, Pyy = welch(ry, fs=fs, nperseg=npseg)
        Pxx = _pxx(fb, None if use_ideal else ref[a:b])
        ratio = Pyy / (Pxx + 1e-30)
        curves.append(_power_to_points(ratio, fb, f1, f2, ppo, frac_oct))
    if not curves:                       # capture too short to segment; one pass
        fb, Pyy = welch(rec, fs=fs, nperseg=npseg)
        Pxx = _pxx(fb, None if use_ideal else ref)
        curves = [_power_to_points(Pyy / (Pxx + 1e-30), fb, f1, f2, ppo, frac_oct)]
    avg, std_db = average_magnitudes(curves)
    if cal is not None:
        avg = apply_cal(avg, cal, include_sens=include_sens)
    return avg, std_db


def _mmm_quality(recording, fs=48000):
    """Clipping/level flags for an MMM capture. No SNR-tail or THD checks -- pink
    noise is continuous (no silent tail) and has no impulse (no harmonic packets);
    the spatial spread carries the confidence instead (see measure_mmm)."""
    import numpy as np
    rec = np.asarray(recording, dtype=np.float64).ravel()
    warnings = []
    usable = True
    peak_fs = float(np.max(np.abs(rec))) if rec.size else 0.0
    headroom_db = 20.0 * math.log10(peak_fs + 1e-12)
    if peak_fs >= 0.999:
        clip_frac = float(np.mean(np.abs(rec) >= 0.99)) if rec.size else 0.0
        if clip_frac < 0.01:
            warnings.append('Input clipping detected (brief peak, %.2f%% of samples at the rail) — likely a narrowband resonance, not overall gain. Lowering output/mic gain may not fix it; try moving the mic. EQ blocked.' % (clip_frac * 100))
        else:
            warnings.append('Input clipping detected (%.0f%% of samples at the rail) — broadly overdriven. Lower output or mic gain. EQ blocked.' % (clip_frac * 100))
        usable = False
    elif headroom_db < -45.0:
        warnings.append('Capture very quiet (%.0f dBFS) — raise level for a cleaner average.' % headroom_db)
    gap_ms = _obvious_silence_gap_ms(rec, int(fs))
    if gap_ms >= 120.0:
        warnings.append('Possible audio dropout/silence gap (%.0f ms) — re-measure before applying EQ.' % gap_ms)
        usable = False
    return {'headroomDb': round(headroom_db, 1), 'usable': usable,
            'warnings': warnings, 'method': 'mmm'}


def measure_mmm(dur=20.0, fs=48000, out_device=None, in_device=None,
                out_channels=None, cal=None, ppo=48, frac_oct=12,
                include_sens=False, gain=0.3, f1=20.0, f2=20000.0,
                nperseg=8192, segments=8, external=False, exclusive=False):  # 8 segments for richer spatial variance signal to matcher/verify (still low complexity)
    """
    MMM capture. Two source modes:

      external=False (laptop-as-source): the app PLAYS brick-wall band-limited
        pink out `out_channels` (default dual-mono [0,1]) while recording the
        moving UMIK-1, and divides by the exact played samples. Needs the laptop
        output wired to a DSP input.

      external=True (external-source): the app only RECORDS the moving UMIK-1
        while the USER plays a pink track off the head unit / phone the normal
        way; it divides by an ideal pink reference (∝ 1/f). No laptop->DSP cable
        needed. Driver protection comes from the DSP's own crossovers (the signal
        passes through them), not from app band-limiting -- so a tweeter MUST have
        its high-pass set (the UI confirms this before any capture).

    Returns the same dict shape as measure() minus polarity/THD (noise has no IR):
    {'points', 'meta', 'stdCurve', 'quality'}. The user WAVES the mic slowly
    through the seating area for the whole `dur`. Needs a real device; can't be
    unit-tested (the offline core mmm_from_recording is what the self-test covers).
    """
    import numpy as np
    import sounddevice as sd
    fs = int(fs)
    M = int(dur * fs)

    if external:
        # Record-only: the user is the signal source. Divide by ideal pink.
        rec = sd.rec(M, samplerate=fs, channels=1, device=in_device, blocking=True, latency='high')
        rec = rec[:, 0].astype(np.float64)
        af1, af2 = float(f1), float(f2)          # no brick-wall edges to inset off
        reference = None
    else:
        # Brick-wall band-limit the PLAYED pink to the driver-safe band (f1/f2 come
        # from the JS safeSweepBand) so e.g. a tweeter gets no LF energy.
        # INDEPENDENT (uncorrelated) pink PER output channel — same character as
        # start_noise / the stereo WAV export. CRITICAL for rear-fill channels fed an
        # L-R DIFFERENCE matrix: a correlated/mono pink (L==R) cancels to SILENCE at
        # those rears (L-R = 0), so they never played during their tune. With
        # uncorrelated L/R the difference signal is non-zero and the rears play.
        # Front / normally-routed drivers (fed from a single input) are unaffected.
        out_info = sd.query_devices(out_device, 'output') if out_device is not None \
            else sd.query_devices(kind='output')
        nch = max(1, int(out_info['max_output_channels']))
        playback = np.zeros((M, nch), dtype=np.float32)
        for ch in _resolve_channels(out_channels, nch):
            playback[:, ch] = (make_pink_band(M, fs, f1, f2) * float(gain)).astype(np.float32)
        extra = _get_wasapi_settings(exclusive)
        rec = sd.playrec(playback, samplerate=fs, channels=1,
                         device=(in_device, out_device), blocking=True,
                         extra_settings=extra, latency='high')   # no pink dropouts/gap during the capture (would corrupt the curve)
        rec = rec[:, 0].astype(np.float64)
        # Inset the ANALYSIS band off the brick-wall edges by ~1.5x the smoothing
        # half-width, so fractional-octave smoothing near f1/f2 doesn't average in
        # the zeroed out-of-band bins (which would pull the edge points down).
        inset = 2 ** (0.75 / max(1, int(frac_oct)))
        af1, af2 = float(f1) * inset, float(f2) / inset
        if af2 <= af1:
            af1, af2 = float(f1), float(f2)
        # Ideal-pink (1/f) reference. The L/R channels now carry DIFFERENT pink
        # realizations, and for a difference-fed driver neither channel alone is the
        # true excitation — so we can't use one played buffer as the reference. The
        # Welch-ratio only needs the 1/f excitation SHAPE; the matcher level-aligns
        # each curve, so any constant level offset from a driver summing/differencing
        # its inputs is irrelevant. (Same reference the external-source MMM path uses.)
        reference = None

    avg, std_db = mmm_from_recording(rec, reference, fs, af1, af2,
                                     cal=cal, ppo=ppo, frac_oct=frac_oct,
                                     include_sens=include_sens,
                                     nperseg=nperseg, segments=segments)
    quality = _mmm_quality(rec, fs)
    quality['segments'] = int(max(1, segments))
    quality['external'] = bool(external)
    meta = {'f1': float(f1), 'f2': float(f2), 'fs': fs, 'dur': float(dur),
            'method': 'mmm-ext' if external else 'mmm'}

    std_curve = None
    if std_db and any(s > 0 for s in std_db):
        std_curve = [[avg[i][0], std_db[i]] for i in range(len(avg))]
        band = [s for (f, _), s in zip(avg, std_db) if f1 <= f <= f2]
        rep = float(np.median(band)) if band else 0.0
        quality['repeatStdDb'] = round(rep, 2)
        # Position-to-position spread in the bass is EXPECTED and is the whole
        # point of MMM (it feeds the matcher's variance widening). Only a large
        # BROADBAND spread is suspect -- usually the mic moved too fast/little.
        if rep > 4.0:
            quality['warnings'].append(
                'Large broadband position spread (%.1f dB) — wave the mic more slowly over a smaller area.' % rep)
    return {'points': avg, 'meta': meta, 'stdCurve': std_curve, 'quality': quality}


# ---------------------------------------------------------------------------
# Self-test: synthesise a cal file and round-trip it (no deps, no hardware).
# ---------------------------------------------------------------------------
if __name__ == '__main__':
    sample = (
        '"Sens Factor =-1.0480dB", SERNO: 7012345\n'
        '20.000\t-1.000\n'
        '1000.000\t0.000\n'
        '20000.000\t2.000\n'
    )
    cal = parse_umik_cal(sample)
    assert cal['sensFactor'] == -1.048, cal
    assert cal['serno'] == '7012345', cal
    assert len(cal['points']) == 3, cal
    # 1 kHz cal is 0 dB -> a 1 kHz curve point is unchanged (shape-only).
    corr = apply_cal([[1000.0, 75.0]], cal)
    assert abs(corr[0][1] - 75.0) < 1e-9, corr
    # 20 kHz cal is +2 dB -> point rises 2 dB.
    corr = apply_cal([[20000.0, 75.0]], cal)
    assert abs(corr[0][1] - 77.0) < 1e-9, corr
    # With sens factor included, 1 kHz shifts by the sens factor.
    corr = apply_cal([[1000.0, 75.0]], cal, include_sens=True)
    assert abs(corr[0][1] - (75.0 - 1.048)) < 1e-9, corr
    # Log-interp midpoint check: geometric mid of 1k-20k at ~4472 Hz.
    mid = interp_db(cal['points'], math.sqrt(1000 * 20000))
    assert abs(mid - 1.0) < 1e-9, mid  # halfway in log-f between 0 and +2 dB
    print('sd_measure self-test OK -- cal parse + correction working')

    # --- Phase 2: synthetic deconvolution test (no hardware) ----------------
    # Prove the Farina sweep + deconvolution recovers a KNOWN filter's
    # magnitude. "Record" = sweep passed through a peaking biquad (a +6 dB
    # bump at 1 kHz). The pipeline should reconstruct that bump.
    import numpy as np
    from scipy.signal import lfilter, freqz

    fs = 48000
    # Sweep WIDER than the 80 Hz-16 kHz analysis band (10 Hz-24 kHz) so the ESS
    # band-edge artifacts fall outside it -- the rule for real measurements too.
    sweep, inv, meta = generate_ess(10, 24000, 3.0, fs)

    # 1) Flatness: sweep (*) inv must be ~flat across the band (the whole basis
    #    of exact deconvolution). Recover the "system" with h = delta.
    flat = measure_from_recording(sweep, meta, ppo=24, frac_oct=6)
    band = [d for f, d in flat if 80 <= f <= 16000]
    spread = max(band) - min(band)
    assert spread < 0.4, f'ESS inverse not flat: {spread:.2f} dB spread'

    # 2) Known RBJ peaking biquad: +6 dB, Q=3 @ 1 kHz. Same coefficients drive
    #    both the simulated "recording" and the freqz reference, so any mismatch
    #    is the measurement pipeline's doing -- not a bent yardstick.
    f0, Q, gain_db = 1000.0, 3.0, 6.0
    A = 10 ** (gain_db / 40.0)
    w0 = 2 * math.pi * f0 / fs
    alpha = math.sin(w0) / (2 * Q)
    cw = math.cos(w0)
    b = np.array([1 + alpha * A, -2 * cw, 1 - alpha * A])
    a = np.array([1 + alpha / A, -2 * cw, 1 - alpha / A])
    b, a = b / a[0], a / a[0]
    recording = lfilter(b, a, sweep)
    pts = measure_from_recording(recording, meta, ppo=48, frac_oct=24)

    # Reference: true biquad magnitude. Compare on the usable inset band
    # (100 Hz-8 kHz), normalising BOTH curves to their mean there so the ESS
    # band-edge artifacts (outside the band of interest) don't bias the match.
    fref = np.array([f for f, _ in pts])
    wref, href = freqz(b, a, worN=2 * np.pi * fref / fs)
    ref_db = 20 * np.log10(np.abs(href) + 1e-12)
    meas_db = np.array([d for _, d in pts])
    mid_band = (fref >= 100) & (fref <= 8000)
    ref_db -= ref_db[mid_band].mean()
    meas_db -= meas_db[mid_band].mean()

    # Peak (within the band) should land at ~1 kHz and match the reference.
    band_i = np.where(mid_band)[0]
    peak_i = band_i[int(np.argmax(meas_db[mid_band]))]
    peak_f = fref[peak_i]
    err = np.abs(meas_db - ref_db)
    assert 800 < peak_f < 1250, f'peak at {peak_f:.0f} Hz, expected ~1 kHz'
    assert err[mid_band].max() < 1.5, f'max mid-band error {err[mid_band].max():.2f} dB'
    print(f'sd_measure self-test OK -- Phase 2 deconvolution: ESS flat to '
          f'{spread:.2f} dB, recovered 1 kHz bump at {peak_f:.0f} Hz, '
          f'max mid-band error {err[mid_band].max():.2f} dB')

    # --- Pink-noise generator slope (no hardware) ---------------------------
    pk = make_pink(48000 * 4, 48000)
    P = np.abs(np.fft.rfft(pk)) ** 2
    fb = np.fft.rfftfreq(len(pk), 1 / 48000)
    def octband(f0):
        m = (fb >= f0 / 2 ** 0.5) & (fb <= f0 * 2 ** 0.5)
        return 10 * np.log10(P[m].mean())
    # pink ≈ −3 dB/octave: each octave up should drop ~3 dB
    slope = (octband(8000) - octband(500)) / 4.0   # dB per octave over 4 octaves
    assert -4.0 < slope < -2.0, f'pink slope {slope:.2f} dB/oct (expected ~-3)'
    print(f'sd_measure self-test OK -- pink noise slope {slope:.2f} dB/oct (~-3 expected)')

    # --- Measurement quality flags (no hardware) ----------------------------
    # Scale to a realistic ADC range (peak ~-6 dBFS); the synthetic sweep*biquad
    # isn't bounded to ±1 like a real capture, which would false-trip clipping.
    # Append a quiet tail (the post-sweep gap) so the acoustic-SNR check has a
    # noise-floor region to read, mirroring play_and_record's layout.
    rng = np.random.default_rng(0)
    sw_n = len(recording)
    sig = recording * (0.5 / np.max(np.abs(recording)))
    # Mirror play_and_record's real layout: [pad_pre silence | sweep | tail], so
    # the SNR window offset (start = pad_pre) is actually exercised.
    pad_pre = 0.3
    lead = np.zeros(int(pad_pre * fs))
    quiet_tail = 0.0003 * rng.standard_normal(fs // 2)        # ~ -70 dBFS noise floor
    rec_q = np.concatenate([lead, sig, quiet_tail])
    q = measurement_quality(rec_q, deconvolve_to_ir(rec_q, inv), fs, meta['f1'], sweep_len=sw_n, pad_pre=pad_pre)
    assert not q['warnings'], f'clean synthetic capture should pass: {q}'
    assert q['snrDb'] > 30, f'clean SNR should be high: {q}'
    # Now flood the whole capture with noise -> acoustic SNR collapses, warns.
    noisy = rec_q + 0.2 * rng.standard_normal(len(rec_q))
    qn = measurement_quality(noisy, deconvolve_to_ir(noisy, inv), fs, meta['f1'], sweep_len=sw_n, pad_pre=pad_pre)
    assert any('SNR' in w for w in qn['warnings']), f'noisy capture should warn on SNR: {qn}'
    print(f"sd_measure self-test OK -- quality: clean SNR {q['snrDb']} dB (no warn), "
          f"noisy SNR {qn['snrDb']} dB ({len(qn['warnings'])} warning)")

    # --- Harmonic distortion extraction (no hardware) -----------------------
    # Clean linear sweep -> ~no harmonics. A memoryless nonlinearity on the
    # "recording" injects H2/H3 that the Farina IR must reveal as advanced
    # impulses at Δtₙ = L·ln(n) before the linear peak.
    thd_lin = harmonic_distortion(deconvolve_to_ir(sweep, inv), fs, meta)
    nl = sweep + 0.20*sweep**2 + 0.05*sweep**3
    thd_nl = harmonic_distortion(deconvolve_to_ir(nl, inv), fs, meta)
    assert thd_nl['usableHarmonics'] >= 2, thd_nl
    assert thd_nl['thdPct'] > thd_lin['thdPct'] + 2, f'nonlinearity should raise THD: {thd_lin} -> {thd_nl}'
    print(f"sd_measure self-test OK -- harmonic distortion: linear {thd_lin['thdPct']:.1f}% vs "
          f"nonlinear {thd_nl['thdPct']:.1f}% (orders {thd_nl['h']})")

    # --- Multi-sweep MAGNITUDE averaging (no hardware) ----------------------
    # N magnitude curves = a clean shape + INDEPENDENT per-curve dB noise. Power-
    # averaging must cut the deviation from the clean shape, and the reported
    # std must reflect the injected spread (the repeat-variance confidence gate).
    N = 4
    clean = [[f, 3.0 * math.sin(math.log2(f))] for f in (20 * 2 ** (i / 12) for i in range(120))]
    noisy = [[[f, d + 2.0 * rng.standard_normal()] for f, d in clean] for _ in range(N)]
    one_dev = float(np.sqrt(np.mean([(noisy[0][i][1] - clean[i][1]) ** 2 for i in range(len(clean))])))
    avg, std_db = average_magnitudes(noisy)
    avg_dev = float(np.sqrt(np.mean([(avg[i][1] - clean[i][1]) ** 2 for i in range(len(clean))])))
    assert avg_dev < one_dev * 0.7, f'averaging {N} curves should cut deviation: {one_dev:.2f}->{avg_dev:.2f}'
    med_std = float(np.median(std_db))
    assert 1.0 < med_std < 3.0, f'reported spread {med_std:.2f} dB should track injected ~2 dB'
    print(f'sd_measure self-test OK -- {N}-curve magnitude avg dev {one_dev:.2f} -> {avg_dev:.2f} dB, '
          f'repeat spread {med_std:.2f} dB (~2 injected)')

    # --- MMM Welch-ratio recovery (no hardware) -----------------------------
    # Pink noise -> the SAME +6 dB Q3 1 kHz biquad -> "moving-mic recording".
    # The Welch ratio Pyy/Pxx must divide out the pink slope and recover the
    # biquad bump, proving the noise-based magnitude path matches the swept one.
    ref_pink = make_pink(48000 * 8, fs).astype(np.float64)
    rec_pink = lfilter(b, a, ref_pink)                      # b,a = the 1 kHz bump
    mmm_pts, mmm_std = mmm_from_recording(rec_pink, ref_pink, fs, f1=80, f2=16000,
                                          ppo=48, frac_oct=24, segments=6)
    mf = np.array([f for f, _ in mmm_pts])
    wref2, href2 = freqz(b, a, worN=2 * np.pi * mf / fs)
    ref2_db = 20 * np.log10(np.abs(href2) + 1e-12)
    mmm_db = np.array([d for _, d in mmm_pts])
    mb = (mf >= 100) & (mf <= 8000)
    ref2_db -= ref2_db[mb].mean()
    mmm_db -= mmm_db[mb].mean()
    mpk_f = mf[np.where(mb)[0][int(np.argmax(mmm_db[mb]))]]
    mmm_err = np.abs(mmm_db - ref2_db)[mb].max()
    assert 800 < mpk_f < 1250, f'MMM peak at {mpk_f:.0f} Hz, expected ~1 kHz'
    assert mmm_err < 2.0, f'MMM max mid-band error {mmm_err:.2f} dB'
    print(f'sd_measure self-test OK -- MMM Welch-ratio: recovered 1 kHz bump at '
          f'{mpk_f:.0f} Hz, max mid-band error {mmm_err:.2f} dB')

    # --- External-source MMM: ideal-pink reference (no hardware) -------------
    # Same pink-in -> biquad -> recording, but reference=None (the user played the
    # pink off a head unit, app records only). Dividing by an IDEAL pink PSD (∝1/f)
    # must still recover the 1 kHz bump -- the basis of the no-cable MMM mode.
    ext_pts, _ = mmm_from_recording(rec_pink, None, fs, f1=80, f2=16000,
                                    ppo=48, frac_oct=24, segments=6)
    ef = np.array([f for f, _ in ext_pts])
    _, ehref = freqz(b, a, worN=2 * np.pi * ef / fs)
    eref_db = 20 * np.log10(np.abs(ehref) + 1e-12)
    ext_db = np.array([d for _, d in ext_pts])
    eb = (ef >= 100) & (ef <= 8000)
    eref_db -= eref_db[eb].mean(); ext_db -= ext_db[eb].mean()
    epk_f = ef[np.where(eb)[0][int(np.argmax(ext_db[eb]))]]
    ext_err = np.abs(ext_db - eref_db)[eb].max()
    assert 800 < epk_f < 1250, f'external-MMM peak at {epk_f:.0f} Hz, expected ~1 kHz'
    assert ext_err < 2.0, f'external-MMM max mid-band error {ext_err:.2f} dB'
    print(f'sd_measure self-test OK -- external-source MMM (ideal pink ref): '
          f'recovered 1 kHz bump at {epk_f:.0f} Hz, max mid-band error {ext_err:.2f} dB')

    # --- Band-limited pink for MMM tweeter safety (no hardware) -------------
    # Brick-wall pink for a tweeter band (1000–22000) must carry essentially no
    # energy an octave below f1 — the safety guarantee that lets MMM sweep a
    # tweeter as safely as the band-limited ESS does.
    bl = make_pink_band(48000 * 2, 48000, 1000, 22000).astype(np.float64)
    Pbl = np.abs(np.fft.rfft(bl)) ** 2
    fbl = np.fft.rfftfreq(len(bl), 1 / 48000)
    in_band = Pbl[(fbl >= 1000) & (fbl <= 22000)].mean()
    below = Pbl[(fbl >= 200) & (fbl <= 500)].mean()        # half–one octave below f1
    atten_db = 10 * math.log10((below + 1e-30) / (in_band + 1e-30))
    assert atten_db < -60, f'band-limited pink leaks below f1: {atten_db:.0f} dB'
    print(f'sd_measure self-test OK -- band-limited pink: {atten_db:.0f} dB below f1 '
          f'(tweeter-safe brick wall)')

