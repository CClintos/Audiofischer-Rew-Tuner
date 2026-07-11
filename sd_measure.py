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
# ACOUSTIC TIME ALIGNMENT (chirp-reference method)
#
# Beats a factory ATM/distance-tape method because it measures REAL relative
# arrival times AND aligns phase at each crossover, not just gross time-of-
# flight. A fixed reference driver plays a short high/wide chirp on EVERY
# capture (always the same output channel); the driver under test plays a
# sweep on a different output channel. Both are emitted from ONE device
# (sample-locked) and captured together in ONE recording, so play/record
# latency and the output/input clock OFFSET cancel out of the relative timing
# — exactly REW's "acoustic timing reference" trick. A second reference chirp
# after the sweep additionally measures clock DRIFT across the capture and
# resamples the recording onto the output clock before deconvolving, which
# matters at HF (a UMIK's own clock can drift tens of ppm — enough to matter
# at a 2.4 kHz crossover over a 1.5s sweep).
#
# Because the full linear impulse response is recovered on a common,
# chirp-anchored time axis per driver, phase_align_irs() can additionally find
# the delay + polarity that maximises coherent acoustic summation AT a
# crossover frequency — something a distance/tape-measure method cannot do at
# all, since it only ever produces one number (time-of-flight) per driver.
# ---------------------------------------------------------------------------

def make_chirp(fs=48000, f1=4000.0, f2=20000.0, dur=0.06, fade=0.005):
    """Hann-faded exponential chirp (~4-20 kHz, ~60 ms) used as the acoustic timing
    reference. A high, wide band gives a sharp matched-filter peak for sub-sample
    timing; the extra length adds processing gain so detection survives the
    strong early reflections that make in-car timing references unreliable.
    Must go to a tweeter/wideband driver -- never a sub. Returns float64 in +-1."""
    import numpy as np
    fs = int(fs)
    N = int(round(dur * fs))
    t = np.arange(N) / fs
    T = N / fs
    L = T / math.log(f2 / f1)
    K = T * 2 * np.pi * f1 / math.log(f2 / f1)
    c = np.sin(K * (np.exp(t / L) - 1.0))
    nf = max(1, int(fade * fs))
    if 2 * nf < N:
        w = 0.5 * (1 - np.cos(np.pi * np.arange(nf) / nf))
        c[:nf] *= w
        c[-nf:] *= w[::-1]
    return c.astype(np.float64)


def _matched_filter_start(rec, ref, lo_start=None, hi_start=None):
    """Sample index in `rec` where `ref` best aligns (its START), via matched
    filter + parabolic sub-sample refinement. Optional [lo_start, hi_start] limits
    the search to a START-sample window (used to separate the pre-sweep and
    post-sweep timing chirps). Returns (start, sharpness) where sharpness =
    peak / median |corr| is a detectability/SNR signal for the chirp."""
    import numpy as np
    from scipy.signal import fftconvolve
    rec = np.asarray(rec, dtype=np.float64).ravel()
    ref = np.asarray(ref, dtype=np.float64).ravel()
    corr = np.abs(fftconvolve(rec, ref[::-1]))   # peak at start + len(ref) - 1
    off = len(ref) - 1
    if lo_start is not None or hi_start is not None:
        lo = max(0, int((lo_start if lo_start is not None else 0) + off))
        hi = min(len(corr), int((hi_start if hi_start is not None else len(corr) - off) + off))
        if hi <= lo:
            lo, hi = 0, len(corr)
        k = lo + int(np.argmax(corr[lo:hi]))
    else:
        k = int(np.argmax(corr))
    if 0 < k < len(corr) - 1:
        y0, y1, y2 = corr[k - 1], corr[k], corr[k + 1]
        denom = (y0 - 2 * y1 + y2)
        delta = 0.5 * (y0 - y2) / denom if denom != 0 else 0.0
    else:
        delta = 0.0
    start = (k + delta) - off
    med = float(np.median(corr) + 1e-30)
    sharpness = float(corr[k] / med)
    return start, sharpness


def _onset_index(ir, peak_idx, fs, frac=0.2, look_ms=8.0, noise_floor=0.0):
    """First-arrival (onset) index on the leading edge of an IR: searching back
    from the peak, the last point the |IR| envelope crosses the threshold,
    linearly interpolated for sub-sample resolution. Physically the acoustic
    arrival is this onset, not the peak -- which for band-limited drivers
    (midbass, sub) lags the onset. The threshold is max(frac*peak, noise_floor)
    so a low fraction can't latch onto pre-arrival noise/deconvolution junk in
    a reflective car capture."""
    import numpy as np
    ir = np.abs(np.asarray(ir, dtype=np.float64).ravel())
    pk = int(peak_idx)
    if pk <= 0 or pk >= len(ir):
        return float(pk)
    thr = max(frac * ir[pk], float(noise_floor))
    look = int(look_ms * 1e-3 * fs)
    start = max(0, pk - look)
    i = pk
    while i > start and ir[i] >= thr:
        i -= 1
    if i < pk and ir[i + 1] != ir[i]:
        f = (thr - ir[i]) / (ir[i + 1] - ir[i])
        return float(i + max(0.0, min(1.0, f)))
    return float(i)


def _onset_spread_ms(ir, peak_idx, fs, fracs=(0.1, 0.2, 0.3), look_ms=8.0, noise_floor=0.0):
    """Spread (ms) of the onset estimate across several leading-edge thresholds.
    A sharp impulse (tweeter) gives a tight spread; a slow, noisy or reflection-
    smeared rise (sub/midbass, or a bad capture) spreads out -- feeds confidence."""
    import numpy as np
    onsets = [_onset_index(ir, peak_idx, fs, frac=f, look_ms=look_ms, noise_floor=noise_floor)
              for f in fracs]
    return float((max(onsets) - min(onsets)) / fs * 1000.0)


def time_align_from_recording(rec, fs, sweep, inv, chirp, chirp_emit, sweep_emit,
                              chirp2_emit=None, arrival_mode='onset',
                              win_pre_ms=2.0, win_post_ms=40.0, search_guard_ms=6.0):
    """Offline core of the acoustic-timing measurement (no hardware -- what the
    self-test exercises). Returns relSamples/relMs (arrival vs the reference,
    latency + offset + drift cancelled), polarity, windowed IR for phase work,
    chirpSharpness, driftPpm, directToReflectDb, and a confidence level."""
    import numpy as np
    from scipy.signal import fftconvolve
    rec = np.asarray(rec, dtype=np.float64).ravel()
    N = len(sweep)
    warnings = []

    # Clock-drift correction: the two timing chirps bracket the sweep, so their
    # measured interval vs the emitted interval gives the input/output clock
    # ratio. Resample the whole recording onto the output clock BEFORE
    # deconvolving -- a rate mismatch disperses the deconvolved impulse, so
    # correcting the chirp interval alone would not be enough.
    drift_ppm = 0.0
    if chirp2_emit is not None:
        c1, _ = _matched_filter_start(rec, chirp, hi_start=sweep_emit)
        c2, _ = _matched_filter_start(rec, chirp, lo_start=sweep_emit + N)
        emit_int = chirp2_emit - chirp_emit
        if emit_int > 0:
            r = (c2 - c1) / emit_int
            if 0.99 < r < 1.01:
                drift_ppm = (r - 1.0) * 1e6
                n = int(round(len(rec) / r))
                rec = np.interp(np.arange(n) * r, np.arange(len(rec)), rec)
            else:
                warnings.append('Clock-drift estimate implausible (%.0f ppm) — ignored; '
                                'the second timing chirp may be masked by noise.' % ((r - 1.0) * 1e6))

    c_start, chirp_sharp = _matched_filter_start(rec, chirp, hi_start=sweep_emit)

    ir = fftconvolve(rec, inv)
    expected_peak = c_start + (sweep_emit - chirp_emit) + (N - 1)
    g = int(search_guard_ms * 1e-3 * fs)
    lo_i = max(0, int(expected_peak - g))
    hi_i = min(len(ir), int(expected_peak + g))
    if hi_i <= lo_i:
        lo_i, hi_i = 0, len(ir)
    s_peak = lo_i + int(np.argmax(np.abs(ir[lo_i:hi_i])))

    look = int(8.0e-3 * fs)
    pre1 = max(0, s_peak - look)
    pre0 = max(0, pre1 - int(3.0e-3 * fs))
    noise_floor = float(np.median(np.abs(ir[pre0:pre1]))) * 3.0 if pre1 > pre0 else 0.0
    onset_spread_ms = 0.0
    if arrival_mode == 'onset':
        s_event = _onset_index(ir, s_peak, fs, noise_floor=noise_floor)
        onset_spread_ms = _onset_spread_ms(ir, s_peak, fs, noise_floor=noise_floor)
    else:
        s_event = float(s_peak)
    s_arr = s_event - (N - 1)
    rel_samples = (s_arr - c_start) - (sweep_emit - chirp_emit)
    rel_ms = rel_samples / fs * 1000.0
    polarity = 'normal' if ir[s_peak] >= 0 else 'inverted'

    pk_abs = float(abs(ir[s_peak]))
    r0 = min(len(ir), s_peak + int(0.7e-3 * fs))
    r1 = min(len(ir), s_peak + int(6.0e-3 * fs))
    refl = ir[r0:r1]
    refl_pk = float(np.max(np.abs(refl))) if refl.size else 0.0
    d2r_db = 20.0 * math.log10((pk_abs + 1e-12) / (refl_pk + 1e-12))

    pre = int(win_pre_ms * 1e-3 * fs)
    post = int(win_post_ms * 1e-3 * fs)
    lo = max(0, s_peak - pre)
    hi = min(len(ir), s_peak + post)
    seg = ir[lo:hi].astype(np.float64)

    conf = 'high'
    if chirp_sharp < 12 or d2r_db < 10 or abs(drift_ppm) > 200 or onset_spread_ms > 0.20:
        conf = 'medium'
    if chirp_sharp < 8 or d2r_db < 4 or abs(drift_ppm) > 800 or onset_spread_ms > 0.50:
        conf = 'low'
    if chirp_sharp < 8:
        warnings.append('Weak timing-reference chirp (sharpness %.0f) — raise the reference '
                        'tweeter level or check the R-input→ref-tweeter routing.' % chirp_sharp)
    if d2r_db < 4:
        warnings.append('Reflection-dominated arrival (direct/reflection %.0f dB) — move the mic '
                        'or re-take; the detected time may be an early reflection.' % d2r_db)
    if onset_spread_ms > 0.50:
        warnings.append('Ambiguous arrival (onset moves %.2f ms across thresholds) — slow or '
                        'reflection-smeared leading edge; the timing may be imprecise.' % onset_spread_ms)

    return {
        'relSamples': float(rel_samples),
        'relMs': round(rel_ms, 4),
        'polarity': polarity,
        'ir': seg,
        'irPeak': int(round(s_event)) - lo,
        'irFs': int(fs),
        'sweepPeakVal': float(ir[s_peak]),
        'chirpSharpness': round(chirp_sharp, 2),
        'driftPpm': round(drift_ppm, 1),
        'directToReflectDb': round(d2r_db, 1),
        'onsetSpreadMs': round(onset_spread_ms, 3),
        'confidence': conf,
        'warnings': warnings,
    }


def _place_ir(ir, peak_idx, arrival_samples, base, total):
    """Lay a windowed IR onto a common zero-padded axis of length `total` so that
    its PEAK lands at sample (arrival_samples + base) -- i.e. all drivers share a
    chirp-anchored timeline, preserving their gross relative delay for phase work."""
    import numpy as np
    x = np.zeros(int(total), dtype=np.float64)
    start = int(round(arrival_samples + base - peak_idx))
    s = max(0, start)
    e = min(int(total), start + len(ir))
    if e > s:
        x[s:e] = ir[(s - start):(e - start)]
    return x


def phase_align_irs(ir_a, peak_a, rel_a, ir_b, peak_b, rel_b, fs, fxo,
                    band_oct=1.0, search_ms=3.0, step_ms=0.01):
    """Find the delay (ms) to ADD to driver B and the polarity for B that maximise
    coherent summation with driver A in a band_oct-octave band centred on the
    crossover fxo. Objective is OVERLAP-NORMALISED PHASE COHERENCE (not raw
    summed power) so a loud in-band cabin mode can't hijack the fit, weighted by
    spectral overlap so the fit emphasises the actual crossover handoff and
    de-weights band edges where one driver has rolled off (its phase there is
    noise). Also returns ambiguity metrics (scoreMargin/plateauWidthMs) -- a
    broad plateau or small polarity margin means the result isn't ms-precise."""
    import numpy as np
    half = 2 ** (band_oct / 2.0)
    flo, fhi = fxo / half, fxo * half
    span = int((max(len(ir_a), len(ir_b)) + 2 * int(search_ms * 1e-3 * fs)
                + abs(int(rel_a)) + abs(int(rel_b)) + fs // 25))
    total = 1 << int(np.ceil(np.log2(max(span, 256))))
    base = int(fs // 50)
    xa = _place_ir(ir_a, peak_a, rel_a, base, total)
    xb = _place_ir(ir_b, peak_b, rel_b, base, total)
    fbins = np.fft.rfftfreq(total, 1.0 / fs)
    Ha = np.fft.rfft(xa)
    Hb = np.fft.rfft(xb)
    m = (fbins >= flo) & (fbins <= fhi)
    if not m.any():
        return {'delayMs': 0.0, 'invert': False, 'sumGainDb': 0.0, 'coherence': 0.0,
                'bestScore': 0.0, 'normalPolarityScore': 0.0, 'invertedPolarityScore': 0.0,
                'scoreMargin': 0.0, 'plateauWidthMs': 0.0}
    fb, ha, hb = fbins[m], Ha[m], Hb[m]
    mag_a, mag_b = np.abs(ha), np.abs(hb)
    overlap = 2.0 * mag_a * mag_b / (mag_a ** 2 + mag_b ** 2 + 1e-12)
    w = overlap ** 2
    wsum = float(np.sum(w)) + 1e-12
    unit = (ha * np.conj(hb)) / (mag_a * mag_b + 1e-12)
    taus = np.arange(-search_ms, search_ms + 1e-9, step_ms) * 1e-3
    phasor = np.exp(1j * 2 * np.pi * np.outer(taus, fb))
    sc_pos = (np.real(unit[None, :] * phasor) * w[None, :]).sum(axis=1) / wsum
    j_pos = int(np.argmax(sc_pos)); best_pos = float(sc_pos[j_pos])
    j_neg = int(np.argmin(sc_pos)); best_neg = float(-sc_pos[j_neg])
    if best_pos >= best_neg:
        best_score, best_tau, best_pol, sc = best_pos, float(taus[j_pos]), 1.0, sc_pos
    else:
        best_score, best_tau, best_pol, sc = best_neg, float(taus[j_neg]), -1.0, -sc_pos
    if best_score > 0:
        near = np.where(sc >= best_score - 0.02)[0]
        plateau_ms = float((taus[near.max()] - taus[near.min()]) * 1000.0) if near.size else 0.0
    else:
        plateau_ms = float(2 * search_ms)
    best_ramp = np.exp(-1j * 2 * np.pi * fb * best_tau)
    best_power = float(np.sum(np.abs(ha + best_pol * hb * best_ramp) ** 2))
    base_power = float(np.sum(np.abs(ha + hb) ** 2))
    return {
        'delayMs': round(best_tau * 1000.0, 4),
        'invert': best_pol < 0,
        'sumGainDb': round(10 * math.log10((best_power + 1e-30) / (base_power + 1e-30)), 2),
        'coherence': round(max(0.0, best_score), 4),
        'bestScore': round(best_score, 4),
        'normalPolarityScore': round(best_pos, 4),
        'invertedPolarityScore': round(best_neg, 4),
        'scoreMargin': round(abs(best_pos - best_neg), 4),
        'plateauWidthMs': round(plateau_ms, 4),
    }


def _measure_time_align_once(fs, out_device, in_device, ref_channel, test_channel,
                             f1, f2, sweep_dur, gain, arrival_mode,
                             chirp_f1, chirp_f2, chirp_dur, pad_pre, gap, pad_post, exclusive):
    """A single chirp+sweep capture -- what measure_time_align() repeats and
    combines. Broken out so multiple captures can share the emitted-signal setup."""
    import numpy as np
    import sounddevice as sd
    sweep, inv, meta = generate_ess(f1, f2, sweep_dur, fs)
    chirp = make_chirp(fs, chirp_f1, chirp_f2, chirp_dur)
    chirp_emit = int(pad_pre * fs)
    sweep_emit = int((pad_pre + chirp_dur + gap) * fs)
    chirp2_emit = sweep_emit + len(sweep) + int(gap * fs)
    total = chirp2_emit + len(chirp) + int(pad_post * fs)

    out_info = sd.query_devices(out_device, 'output') if out_device is not None \
        else sd.query_devices(kind='output')
    nch = max(2, int(out_info['max_output_channels']))
    playback = np.zeros((total, nch), dtype=np.float32)
    rc = int(ref_channel) if 0 <= int(ref_channel) < nch else nch - 1
    tc = int(test_channel) if 0 <= int(test_channel) < nch else 0
    cg = (chirp * float(gain)).astype(np.float32)
    playback[chirp_emit:chirp_emit + len(chirp), rc] = cg
    playback[chirp2_emit:chirp2_emit + len(chirp), rc] = cg
    playback[sweep_emit:sweep_emit + len(sweep), tc] = (sweep * float(gain)).astype(np.float32)

    extra = _get_wasapi_settings(exclusive)
    # latency='high' -- avoid WASAPI underrun/dropout mid-capture, which would
    # corrupt the recorded IR (see the equivalent note on play_and_record).
    rec = sd.playrec(playback, samplerate=fs, channels=1,
                     device=(in_device, out_device), blocking=True,
                     extra_settings=extra, latency='high')
    rec = rec[:, 0].astype(np.float64)

    res = time_align_from_recording(rec, fs, sweep, inv, chirp, chirp_emit, sweep_emit,
                                    chirp2_emit=chirp2_emit, arrival_mode=arrival_mode)
    return res, rc, tc


def _combine_ta_repeats(results, fs, spread_warn_ms=0.5):
    """Combine N single-capture time_align_from_recording() results into one:
    MEDIAN relSamples (robust to a single bad capture landing on the wrong
    cycle -- low frequencies in particular have an ambiguous, easily-misread
    onset since one cycle can be 20ms+); the capture closest to the median
    supplies the representative IR/confidence for phase work and the UI;
    polarity is majority-voted. Reports repeatSpreadMs and downgrades
    confidence/warns if the spread across repeats exceeds spread_warn_ms -- a
    real non-repeatability signal a single capture can never surface on its
    own. Pure function (no hardware) so it's directly self-testable."""
    import numpy as np
    reps = len(results)
    rel_samples_all = [r['relSamples'] for r in results]
    median_rel = float(np.median(rel_samples_all))
    spread_ms = float((max(rel_samples_all) - min(rel_samples_all)) / fs * 1000.0)
    rep_idx = int(np.argmin([abs(rs - median_rel) for rs in rel_samples_all]))
    res = dict(results[rep_idx])
    res['relSamples'] = median_rel
    res['relMs'] = round(median_rel / fs * 1000.0, 4)
    normal = sum(1 for r in results if r['polarity'] == 'normal')
    res['polarity'] = 'normal' if normal * 2 >= reps else 'inverted'
    res['repeats'] = reps
    res['repeatSpreadMs'] = round(spread_ms, 3)
    if reps > 1 and spread_ms > spread_warn_ms:
        res.setdefault('warnings', []).append(
            'Repeat captures spread %.2f ms (>%.2f ms threshold) -- non-repeatable arrival; '
            'trust a crossover phase-align over this gross number if one is available.' % (spread_ms, spread_warn_ms))
        if res.get('confidence') == 'high':
            res['confidence'] = 'medium'
    return res


def measure_time_align(fs=48000, out_device=None, in_device=None,
                       ref_channel=1, test_channel=0, f1=200.0, f2=20000.0,
                       sweep_dur=1.5, gain=0.5, cal=None, arrival_mode='onset',
                       chirp_f1=4000.0, chirp_f2=20000.0, chirp_dur=0.06,
                       pad_pre=0.3, gap=0.10, pad_post=0.6, exclusive=False,
                       repeats=1, spread_warn_ms=0.5):
    """HARDWARE capture for time alignment. Emits, from ONE device (sample-
    locked): ref_channel plays a chirp, test_channel plays a sweep, while
    recording the UMIK. Repeats the capture `repeats` times and combines via
    _combine_ta_repeats() (median relSamples -- see its docstring).

    ref_channel/test_channel are the OUTPUT channels of the optical/AUX feed
    (0 = left, 1 = right). Default: chirp on R (1), sweep on L (0)."""
    reps = max(1, int(repeats))
    results = []
    rc = tc = None
    for _ in range(reps):
        res, rc, tc = _measure_time_align_once(
            fs, out_device, in_device, ref_channel, test_channel, f1, f2, sweep_dur,
            gain, arrival_mode, chirp_f1, chirp_f2, chirp_dur, pad_pre, gap, pad_post, exclusive)
        results.append(res)

    res = _combine_ta_repeats(results, fs, spread_warn_ms)

    import base64
    ir32 = res['ir'].astype('>f4').tobytes()
    res['irB64'] = base64.b64encode(ir32).decode('ascii')
    res['irLen'] = len(res['ir'])
    del res['ir']
    res['meta'] = {'f1': f1, 'f2': f2, 'fs': fs, 'refChannel': rc, 'testChannel': tc,
                   'sweepDur': sweep_dur, 'chirp': [chirp_f1, chirp_f2, chirp_dur],
                   'arrivalMode': arrival_mode, 'repeats': reps}
    res['quality'] = {'warnings': list(res.get('warnings', [])),
                      'confidence': res.get('confidence'),
                      'driftPpm': res.get('driftPpm'),
                      'directToReflectDb': res.get('directToReflectDb'),
                      'repeatSpreadMs': res.get('repeatSpreadMs'),
                      'usable': res.get('confidence') != 'low'}
    return res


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


    # --- Time alignment: relative arrival cancels common latency (no hardware) ---
    # Synthesise a capture exactly as the hardware would lay it out: chirp on the
    # ref channel delayed by flight_ref, sweep on the test channel delayed by
    # flight_test, BOTH shifted by a common, unknown play/record latency D. The
    # recovered relMs must equal (flight_test - flight_ref)*1000 REGARDLESS of D
    # -- that cancellation is the whole basis of the acoustic timing reference.
    ta_fs = 48000
    ta_sweep, ta_inv, ta_meta = generate_ess(200, 20000, 1.0, ta_fs)
    ta_chirp = make_chirp(ta_fs, 2000, 6000, 0.012)
    pad_pre, gap = 0.3, 0.10
    chirp_emit = int(pad_pre * ta_fs)
    sweep_emit = int((pad_pre + 0.012 + gap) * ta_fs)
    def _synth_capture(flight_ref_ms, flight_test_ms, latency_ms, test_pol=1.0, noise=0.0):
        D = int(latency_ms * 1e-3 * ta_fs)
        fr = int(flight_ref_ms * 1e-3 * ta_fs)
        ft = int(flight_test_ms * 1e-3 * ta_fs)
        L = sweep_emit + len(ta_sweep) + int(0.6 * ta_fs) + D + max(fr, ft) + 16
        rec = np.zeros(L)
        cs = chirp_emit + D + fr
        rec[cs:cs + len(ta_chirp)] += 0.6 * ta_chirp
        ss = sweep_emit + D + ft
        rec[ss:ss + len(ta_sweep)] += 0.5 * test_pol * ta_sweep
        if noise:
            rec = rec + noise * rng.standard_normal(L)
        return rec
    rels = []
    for lat in (5.0, 12.7, 31.3):
        r = time_align_from_recording(_synth_capture(0.5, 1.5, lat), ta_fs,
                                      ta_sweep, ta_inv, ta_chirp, chirp_emit, sweep_emit)
        rels.append(r['relMs'])
    assert all(abs(x - 1.0) < 0.05 for x in rels), f'relMs should be ~+1.0 ms, got {rels}'
    spread = max(rels) - min(rels)
    assert spread < 0.05, f'latency should cancel: relMs spread {spread:.3f} ms across latencies'
    r_neg = time_align_from_recording(_synth_capture(2.0, 0.5, 9.0), ta_fs,
                                      ta_sweep, ta_inv, ta_chirp, chirp_emit, sweep_emit)
    assert abs(r_neg['relMs'] - (-1.5)) < 0.05, f'expected ~-1.5 ms, got {r_neg["relMs"]}'
    r_pol = time_align_from_recording(_synth_capture(0.5, 0.5, 9.0, test_pol=-1.0), ta_fs,
                                      ta_sweep, ta_inv, ta_chirp, chirp_emit, sweep_emit)
    assert r_pol['polarity'] == 'inverted', f'expected inverted, got {r_pol["polarity"]}'
    r_noisy = time_align_from_recording(_synth_capture(0.5, 1.5, 9.0, noise=0.01), ta_fs,
                                        ta_sweep, ta_inv, ta_chirp, chirp_emit, sweep_emit)
    assert abs(r_noisy['relMs'] - 1.0) < 0.1, f'noisy relMs off: {r_noisy["relMs"]}'
    print(f'sd_measure self-test OK -- time align: relMs {rels} (~+1.0, spread '
          f'{spread*1000:.1f} µs across {3} latencies), sign {r_neg["relMs"]} ms, '
          f'polarity {r_pol["polarity"]}, noisy {r_noisy["relMs"]} ms')

    # --- Phase alignment at crossover recovers a known delay + polarity ---------
    from scipy.signal import butter, sosfilt
    def _band_ir(flo, fhi, fs, n=4096):
        imp = np.zeros(n); imp[0] = 1.0
        sos = butter(4, [flo / (fs / 2), fhi / (fs / 2)], btype='band', output='sos')
        h = sosfilt(sos, imp)
        pk = int(np.argmax(np.abs(h)))
        return h, pk
    fs2 = 48000
    irA, pkA = _band_ir(50, 130, fs2)
    delay_samp = int(round(0.9e-3 * fs2))
    pa = phase_align_irs(irA, pkA, 0, (-1.0) * irA, pkA, delay_samp, fs2, 80.0,
                         band_oct=1.0, search_ms=3.0, step_ms=0.01)
    assert pa['invert'] is True, f'should detect inverted polarity: {pa}'
    assert abs(pa['delayMs'] - (-0.9)) < 0.1, f'expected ~-0.9 ms, got {pa["delayMs"]}'
    assert pa['sumGainDb'] > 6.0, f'aligning an inverted, delayed pair should add summation: {pa}'
    assert pa['coherence'] > 0.98, f'optimal alignment should be near-fully coherent: {pa}'
    pa0 = phase_align_irs(irA, pkA, 0, irA, pkA, 0, fs2, 80.0)
    assert not pa0['invert'] and abs(pa0['delayMs']) < 0.05, f'aligned pair should be a no-op: {pa0}'
    assert pa0['coherence'] > 0.98, f'identical aligned pair should be fully coherent: {pa0}'
    pa1 = phase_align_irs(irA, pkA, 0, irA, pkA, delay_samp, fs2, 80.0)
    assert not pa1['invert'] and abs(pa1['delayMs'] - (-0.9)) < 0.1, f'pure-delay recovery: {pa1}'
    print(f'sd_measure self-test OK -- phase align: recovered delay {pa["delayMs"]} ms, '
          f'invert {pa["invert"]}, +{pa["sumGainDb"]} dB summation, coherence {pa["coherence"]}; '
          f'aligned no-op delay {pa0["delayMs"]} ms; pure-delay {pa1["delayMs"]} ms')

    # --- Clock-drift correction via the second chirp (no hardware) --------------
    chirp2_emit = sweep_emit + len(ta_sweep) + int(0.10 * ta_fs)
    def _synth_capture2(flight_ref_ms, flight_test_ms, latency_ms):
        D=int(latency_ms*1e-3*ta_fs); fr=int(flight_ref_ms*1e-3*ta_fs); ft=int(flight_test_ms*1e-3*ta_fs)
        L=chirp2_emit+len(ta_chirp)+int(0.6*ta_fs)+D+max(fr,ft)+16
        rec=np.zeros(L)
        rec[chirp_emit+D+fr:chirp_emit+D+fr+len(ta_chirp)] += 0.6*ta_chirp
        rec[chirp2_emit+D+fr:chirp2_emit+D+fr+len(ta_chirp)] += 0.6*ta_chirp
        rec[sweep_emit+D+ft:sweep_emit+D+ft+len(ta_sweep)] += 0.5*ta_sweep
        return rec
    def _resample_to_input_clock(rec_out, rho):
        n=int(len(rec_out)*rho); return np.interp(np.arange(n)/rho, np.arange(len(rec_out)), rec_out)
    rho_true=1.0+300e-6
    base_rec=_synth_capture2(0.5,1.5,9.0)
    drift_rec=_resample_to_input_clock(base_rec, rho_true)
    r_uncorr=time_align_from_recording(drift_rec, ta_fs, ta_sweep, ta_inv, ta_chirp, chirp_emit, sweep_emit)
    r_corr=time_align_from_recording(drift_rec, ta_fs, ta_sweep, ta_inv, ta_chirp, chirp_emit, sweep_emit, chirp2_emit=chirp2_emit)
    r_ref=time_align_from_recording(base_rec, ta_fs, ta_sweep, ta_inv, ta_chirp, chirp_emit, sweep_emit, chirp2_emit=chirp2_emit)
    assert abs(r_corr['driftPpm']-300)<60, f'drift should read ~+300 ppm: {r_corr["driftPpm"]}'
    assert abs(r_corr['relMs']-r_ref['relMs'])<0.01, f'corrected relMs should match no-drift: {r_corr["relMs"]} vs {r_ref["relMs"]}'
    assert abs(r_corr['relMs']-r_uncorr['relMs'])>abs(r_corr['relMs']-r_ref['relMs']), 'correction should reduce drift error'
    print(f"sd_measure self-test OK -- clock drift: detected {r_corr['driftPpm']} ppm (300 true), "
          f"relMs corrected {r_uncorr['relMs']} -> {r_corr['relMs']} (no-drift {r_ref['relMs']})")

    # --- Onset (first-rise) vs peak arrival (no hardware) -----------------------
    from scipy.signal import butter as _butter, sosfilt as _sosfilt
    dimp=np.zeros(2048); dimp[200]=1.0
    band_h=_sosfilt(_butter(4,[60/(ta_fs/2),400/(ta_fs/2)],btype='band',output='sos'), dimp)
    bpk=int(np.argmax(np.abs(band_h)))
    onset=_onset_index(band_h, bpk, ta_fs)
    assert onset < bpk-1, f'onset {onset} should precede peak {bpk}'
    assert onset >= 150, f'onset {onset} should be near the true arrival (200), not far before'
    print(f'sd_measure self-test OK -- onset detection: band-limited peak at {bpk}, onset at {onset:.1f} '
          f'({(bpk-onset)/ta_fs*1000:.2f} ms earlier -- the arrival a peak-picker would miss)')

    # --- Confidence scoring (no hardware) ---------------------------------------
    clean=time_align_from_recording(_synth_capture2(0.5,1.5,9.0), ta_fs, ta_sweep, ta_inv, ta_chirp, chirp_emit, sweep_emit, chirp2_emit=chirp2_emit)
    assert clean['confidence']=='high', f'clean capture should be high confidence: {clean}'
    refl=_synth_capture2(0.5,1.5,9.0)
    direct0=sweep_emit+int(9.0e-3*ta_fs)+int(1.5e-3*ta_fs)
    s0=direct0+int(2.0e-3*ta_fs)
    refl[s0:s0+len(ta_sweep)] += 0.45*ta_sweep
    rr=time_align_from_recording(refl, ta_fs, ta_sweep, ta_inv, ta_chirp, chirp_emit, sweep_emit, chirp2_emit=chirp2_emit)
    assert rr['directToReflectDb'] < clean['directToReflectDb'], 'reflection should lower the direct/reflection ratio'
    assert rr['confidence'] in ('medium','low'), f'reflection-heavy capture should not be high: {rr}'
    print(f"sd_measure self-test OK -- confidence: clean {clean['confidence']} "
          f"(D/R {clean['directToReflectDb']} dB) vs reflective {rr['confidence']} "
          f"(D/R {rr['directToReflectDb']} dB, {len(rr['warnings'])} warning)")

    # --- Repeat-capture median combining (no hardware) --------------------------
    # 5 synthetic single-capture results where one is a wild outlier (wrong-cycle
    # onset lock) -- the median must land near the good captures, not be dragged
    # toward the outlier the way a mean would be, and the spread must be reported.
    good = dict(relSamples=100.0, relMs=2.0833, polarity='normal', confidence='high', warnings=[])
    reps5 = [dict(good, relSamples=100.0+d) for d in (-1, 0, 1, 2, 60)]  # last is a bad-cycle outlier
    combined = _combine_ta_repeats(reps5, ta_fs, spread_warn_ms=0.5)
    assert abs(combined['relSamples'] - 101.0) < 0.5, f'median should sit near the good cluster: {combined}'
    assert combined['repeats'] == 5
    assert combined['repeatSpreadMs'] > 1.0, 'spread should reflect the outlier'
    assert combined['confidence'] == 'medium', f'high spread should downgrade confidence: {combined}'
    assert any('spread' in w for w in combined['warnings']), 'should warn about the spread'
    mixed = [dict(good, relSamples=100.0, polarity=p) for p in ('normal','normal','normal','inverted','inverted')]
    combined2 = _combine_ta_repeats(mixed, ta_fs, spread_warn_ms=0.5)
    assert combined2['polarity'] == 'normal', f'majority polarity should be normal: {combined2}'
    print(f"sd_measure self-test OK -- repeat-capture combining: median {combined['relSamples']:.1f} "
          f"samples (outlier at +60 rejected by median, not averaged in), spread "
          f"{combined['repeatSpreadMs']} ms -> {combined['confidence']}, majority polarity {combined2['polarity']}")
