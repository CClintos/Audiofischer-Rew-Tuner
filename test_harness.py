#!/usr/bin/env python3
"""
test_harness.py -- Self-contained DSP validation / regression harness
for sd_measure pipeline + JS-port matchTargetPeq logic.

Usage:
    cd to the folder containing this + sd_measure.py
    python test_harness.py

- Loads the REAL UMIK cal (7065357_90deg.txt) and uses its numbers.
- Generates synthetic "measured" curves via the full offline pipeline:
    generate_ess -> apply known biquad(s) to sweep (simulated acoustic) ->
    measure_from_recording (deconvolve + smooth + apply_cal).
- Runs Python port of matchTargetPeq (exact logic from _check.js).
- Computes pre/post-EQ residuals vs target (RMS, worst-dev, etc.).
- Exercises power-averaging + std reporting from average_magnitudes.
- Reports quality / THD-proxy metrics from measurement_quality + harmonic_distortion.
- Easy to extend: add entries to SYNTHETIC_CASES list.
- Bonus: runs each case with CURRENT vs PROPOSED matcher param sets and compares.
"""

import math
import os
import sys

import numpy as np
from scipy.signal import lfilter

# --- Load from sibling sd_measure.py (Phase-1 + offline Phase-2) -------------
try:
    # When run as `python test_harness.py` from the tuner dir
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from sd_measure import (
        parse_umik_cal_file,
        apply_cal,
        measure_from_recording,
        generate_ess,
        deconvolve_to_ir,
        average_magnitudes,
        measurement_quality,
        harmonic_distortion,
        interp_db,
    )
except Exception as e:
    print("FATAL: cannot import sd_measure:", e)
    sys.exit(1)

# ---------------------------------------------------------------------------
# Real cal (use the exact file mentioned)
# ---------------------------------------------------------------------------
CAL_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "7065357_90deg.txt")

# ---------------------------------------------------------------------------
# Python port of the JS matchTargetPeq + supporting DSP (from _check.js)
# SR=96000 is intentional (matches the JS, REW Generic, Helix PEQ).
# ---------------------------------------------------------------------------
SR = 96000.0
MAX_BOOST_DB = 3.0

def interp_mag(pts, f):
    """Log-linear interp. Delegates to sd_measure.interp_db for bit-exact parity."""
    return interp_db(pts, f)

def band_avg_db(pts, flo, fhi):
    """1/12-octave sampled band average (matches JS exactly)."""
    if not pts or len(pts) < 2:
        return None
    lo = max(flo, pts[0][0])
    hi = min(fhi, pts[-1][0])
    if hi <= lo:
        return None
    total = 0.0
    n = 0
    f = lo
    step = 2.0 ** (1.0 / 12)
    while f <= hi + 1e-9:
        v = interp_mag(pts, f)
        if v is not None:
            total += v
            n += 1
        f *= step
    return total / n if n else None

def peq_gain_db(f, filt, sr=SR):
    """Exact RBJ peaking biquad magnitude (dB) at frequency f. Matches JS."""
    gain = float(filt.get("gain", filt.get("g", 0.0)))
    freq = float(filt.get("freq", filt.get("f", 1000.0)))
    q = float(filt.get("q", filt.get("Q", 1.0)))
    A = 10.0 ** (gain / 40.0)
    w0 = 2.0 * math.pi * freq / sr
    alpha = math.sin(w0) / (2.0 * max(0.1, q))
    cw = math.cos(w0)
    b0 = 1 + alpha * A
    b1 = -2 * cw
    b2 = 1 - alpha * A
    a0 = 1 + alpha / A
    a1 = -2 * cw
    a2 = 1 - alpha / A
    w = 2.0 * math.pi * f / sr
    c1 = math.cos(w)
    s1 = math.sin(w)
    c2 = math.cos(2 * w)
    s2 = math.sin(2 * w)
    nr = b0 + b1 * c1 + b2 * c2
    ni = b1 * s1 + b2 * s2
    dr = a0 + a1 * c1 + a2 * c2
    di = a1 * s1 + a2 * s2
    return 10.0 * math.log10((nr * nr + ni * ni) / (dr * dr + di * di) + 1e-30)

def filters_gain_db(filters, f, sr=SR):
    return sum(peq_gain_db(f, ft, sr) for ft in (filters or []))

def apply_eq_to_curve(fr_pts, filters, sr=SR):
    if not fr_pts:
        return None
    return [[float(f), float(v) + filters_gain_db(filters, f, sr)] for f, v in fr_pts]

def find_biggest_peak(curve, target, flo, fhi, skip=None):
    """Exact port of JS findBiggestPeak (24 steps/oct search + -3 dB Q estimator)."""
    if not curve or not target:
        return None
    skip = skip or []
    def near(f):
        for s in skip:
            if s > 0 and abs(math.log2(f / s)) < (1.0 / 3):
                return True
        return False

    def res(f):
        c = interp_mag(curve, f)
        t = interp_mag(target, f)
        return None if (c is None or t is None) else (c - t)

    best = None
    f = float(flo)
    while f <= fhi + 1e-9:
        if not near(f):
            g = res(f)
            if g is not None and (best is None or g > best["gap"]):
                best = {"freq": f, "gap": g}
        f *= 2.0 ** (1.0 / 24)

    if not best:
        return None

    peak = best["gap"]
    half = peak - 3.0

    def edge(dir_sign):
        prev = best["freq"]
        f = best["freq"]
        while flo / 2 <= f <= fhi * 2 + 1e-9:
            g = res(f)
            if g is None:
                break
            if g <= half:
                return f
            prev = f
            f *= 2.0 ** (dir_sign / 48.0)
        return None

    lo_e = edge(-1)
    hi_e = edge(+1)
    q = 2.0
    if lo_e and hi_e:
        bw = math.log2(hi_e / lo_e)
        if bw > 0:
            q = max(0.7, min(6.0, 1.0 / bw))
    best["q"] = q
    return best

def match_target_peq(measured, target, opts=None):
    """Direct Python port of matchTargetPeq from _check.js (the greedy loop)."""
    opts = opts or {}
    hp = float(opts.get("hp", 20.0))
    lp = float(opts.get("lp", 20000.0))
    maxBoost = float(opts.get("maxBoost", MAX_BOOST_DB))
    maxFilters = int(opts.get("maxFilters", 24))
    floor = float(opts.get("minGain", 0.75))

    if not measured or len(measured) < 2 or not target or len(target) < 2:
        return []

    # Level-align target to measurement (shape only) -- matches JS bandAvgDb.
    off = (band_avg_db(measured, hp, lp) or 0.0) - (band_avg_db(target, hp, lp) or 0.0)
    tgt = [[f, d + off] for f, d in target]

    running = [[p[0], p[1]] for p in measured]
    filters = []
    placed = []
    for _ in range(maxFilters):
        cut = find_biggest_peak(running, tgt, hp, lp, placed)   # bump above target -> cut
        dip = find_biggest_peak(tgt, running, hp, lp, placed)   # dip below target -> boost
        cutMag = cut["gap"] if cut else 0.0
        boostMag = min(dip["gap"], maxBoost) if dip else 0.0
        if max(cutMag, boostMag) < floor:
            break
        if cutMag >= boostMag:
            g = -cutMag
            ff = {
                "type": "PK",
                "freq": round(float(cut["freq"]), 1),
                "q": round(float(cut["q"]), 3),
                "gain": round(float(g), 3),
                "enabled": True,
            }
        else:
            q = float(dip["q"])
            if dip["freq"] < 200:
                q = min(q, 2.0)
            g = min(float(dip["gap"]), maxBoost)
            ff = {
                "type": "PK",
                "freq": round(float(dip["freq"]), 1),
                "q": round(float(q), 3),
                "gain": round(float(g), 3),
                "enabled": True,
            }
        filters.append(ff)
        placed.append(ff["freq"])
        running = apply_eq_to_curve(running, [ff])
    return filters

# ---------------------------------------------------------------------------
# Synthetic response helpers (biquad on time signal)
# ---------------------------------------------------------------------------
def rbj_peak_biquad(f0, Q, gain_db, fs):
    """Return (b, a) for RBJ peaking filter (normalized)."""
    A = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * math.pi * f0 / fs
    alpha = math.sin(w0) / (2.0 * Q)
    cw = math.cos(w0)
    b = [1 + alpha * A, -2 * cw, 1 - alpha * A]
    a = [1 + alpha / A, -2 * cw, 1 - alpha / A]
    b = [x / a[0] for x in b]
    a = [x / a[0] for x in a]
    return np.array(b, dtype=np.float64), np.array(a, dtype=np.float64)

def apply_biquads_time(x, fs, biquads):
    """Chain zero or more peaking biquads on a time signal."""
    y = np.asarray(x, dtype=np.float64).ravel().copy()
    for bq in (biquads or []):
        b, a = rbj_peak_biquad(bq["f"], bq["q"], bq["g"], fs)
        y = lfilter(b, a, y)
    return y

def make_synth_target_from_grid(grid_freqs, tilt_db_per_oct=0.0, ref_hz=1000.0):
    """Simple synthetic target on same freq grid as measurement (flat or tilted)."""
    pts = []
    for f in grid_freqs:
        octs = math.log2(max(f, 1.0) / ref_hz)
        pts.append([float(f), octs * tilt_db_per_oct])
    return pts

# ---------------------------------------------------------------------------
# Residual + metric helpers
# ---------------------------------------------------------------------------
def compute_residual_stats(curve, target, hp, lp, dense_steps_per_oct=48):
    """Dense log-sampled residual (curve - target) inside [hp,lp]."""
    if not curve or not target:
        return {"rms": 99.0, "worst": 99.0, "mean": 0.0, "n": 0}
    diffs = []
    f = float(hp)
    step = 2.0 ** (1.0 / dense_steps_per_oct)
    while f <= lp + 1e-9:
        c = interp_mag(curve, f)
        t = interp_mag(target, f)
        if c is not None and t is not None:
            diffs.append(c - t)
        f *= step
    if not diffs:
        return {"rms": 99.0, "worst": 99.0, "mean": 0.0, "n": 0}
    arr = np.asarray(diffs, dtype=np.float64)
    return {
        "rms": round(float(np.sqrt(np.mean(arr * arr))), 4),
        "worst": round(float(np.max(np.abs(arr))), 4),
        "mean": round(float(np.mean(arr)), 4),
        "n": len(diffs),
    }

def power_avg_std_report(curves, hp, lp):
    """Run average_magnitudes and report in-band power-avg + typical std."""
    if not curves:
        return {"avg_pts": 0, "median_std_db": 0.0, "max_std_db": 0.0, "avg_curve": [], "stds": []}
    avg, stds = average_magnitudes(curves)
    band_stds = [s for (f, _), s in zip(avg, stds) if hp <= f <= lp]
    med = float(np.median(band_stds)) if band_stds else 0.0
    mx = float(np.max(band_stds)) if band_stds else 0.0
    return {
        "avg_pts": len(avg),
        "median_std_db": round(med, 3),
        "max_std_db": round(mx, 3),
        "avg_curve": avg,
        "stds": stds,
    }

# ---------------------------------------------------------------------------
# Core test runner for one synthetic case
# ---------------------------------------------------------------------------
def run_synthetic_case(name, biquads, noise_rms, hp, lp, target_tilt, sweeps=3,
                       ppo=48, frac_oct=12, seed=42, matcher_opts=None, cal=None):
    """Full pipeline + match + metrics for one case. Returns dict of results.
    cal must be the parsed UMIK dict (real numbers from 7065357_90deg.txt).
    """
    if cal is None:
        raise ValueError("run_synthetic_case requires cal= (parsed UMIK cal)")
    rng = np.random.default_rng(seed)
    fs = 48000
    sweep_dur = 3.0
    pad_pre = 0.3
    pad_post = 0.6

    sweep, inv, meta = generate_ess(10.0, 24000.0, sweep_dur, fs)  # wider than analysis
    meta = dict(meta)  # copy
    meta["f1"] = 20.0
    meta["f2"] = 20000.0

    # Generate N independent "captures" (different noise realizations)
    raw_curves = []
    recs = []
    irs = []
    for k in range(max(1, int(sweeps))):
        rec = apply_biquads_time(sweep, fs, biquads)
        if noise_rms > 0:
            rec = rec + noise_rms * rng.standard_normal(len(rec))
        # Mirror real play_and_record layout for quality metrics
        lead = np.zeros(int(pad_pre * fs))
        tail = 0.0002 * rng.standard_normal(int(pad_post * fs))
        full_rec = np.concatenate([lead, rec, tail])
        recs.append(full_rec)
        ir = deconvolve_to_ir(full_rec, inv)
        irs.append(ir)
        # Full pipeline: measure_from_recording (deconv + smooth) + apply_cal inside
        pts = measure_from_recording(full_rec, meta, cal=cal, ppo=ppo, frac_oct=frac_oct)
        raw_curves.append(pts)

    # Power-average (the "real" measured curve fed to matcher)
    avg_curve, std_db = average_magnitudes(raw_curves)
    avg_report = power_avg_std_report(raw_curves, hp, lp)

    # Target: on the same grid as avg_curve, optionally with tilt
    target = make_synth_target_from_grid([f for f, _ in avg_curve], tilt_db_per_oct=target_tilt)

    # Level-align copy exactly as the matcher does internally (for fair pre-residual "shape" view)
    off = (band_avg_db(avg_curve, hp, lp) or 0.0) - (band_avg_db(target, hp, lp) or 0.0)
    target_aligned = [[f, d + off] for f, d in target]

    # --- CURRENT matcher params (from _check.js) ---
    current_opts = {"hp": hp, "lp": lp, "maxBoost": 3.0, "minGain": 0.75, "maxFilters": 24}
    if matcher_opts:
        current_opts.update(matcher_opts.get("current", {}))
    filters_current = match_target_peq(avg_curve, target, current_opts)

    # --- PROPOSED (more conservative example for bonus comparison) ---
    proposed_opts = {"hp": hp, "lp": lp, "maxBoost": 2.5, "minGain": 1.0, "maxFilters": 16}
    if matcher_opts:
        proposed_opts.update(matcher_opts.get("proposed", {}))
    filters_proposed = match_target_peq(avg_curve, target, proposed_opts)

    # Post-EQ curves
    post_current = apply_eq_to_curve(avg_curve, filters_current)
    post_proposed = apply_eq_to_curve(avg_curve, filters_proposed)

    # Residuals vs the *level-aligned* target (so pre shows pure shape mismatch)
    pre_stats = compute_residual_stats(avg_curve, target_aligned, hp, lp)
    post_cur_stats = compute_residual_stats(post_current, target_aligned, hp, lp)
    post_prop_stats = compute_residual_stats(post_proposed, target_aligned, hp, lp)

    # Quality / THD from first capture
    q = measurement_quality(recs[0], irs[0], fs, meta["f1"], sweep_len=len(sweep), pad_pre=pad_pre)
    thd = harmonic_distortion(irs[0], fs, meta)

    # Cal numbers actually used (real values from the loaded 7065357_90deg.txt)
    cal_examples = {
        20: interp_db(cal["points"], 20),
        100: interp_db(cal["points"], 100),
        1000: interp_db(cal["points"], 1000),
        10000: interp_db(cal["points"], 10000),
        20000: interp_db(cal["points"], 20000),
    }

    return {
        "name": name,
        "biquads": biquads,
        "noise_rms": noise_rms,
        "hp": hp, "lp": lp,
        "sweeps": sweeps,
        "avg_curve_len": len(avg_curve),
        "power_avg": avg_report,
        "filters_current": filters_current,
        "filters_proposed": filters_proposed,
        "pre_residual": pre_stats,
        "post_current_residual": post_cur_stats,
        "post_proposed_residual": post_prop_stats,
        "quality": q,
        "thd": thd,
        "cal_examples": cal_examples,
        "sens": cal.get("sensFactor"),
        "serno": cal.get("serno"),
    }

# ---------------------------------------------------------------------------
# Test cases -- easy to add more for brute-force validation of math changes
# Each case exercises real cal + full measure_from_recording + matcher + metrics.
# ---------------------------------------------------------------------------
SYNTHETIC_CASES = [
    {
        "name": "flat_system_low_noise",
        "biquads": [],                 # perfectly flat acoustic
        "noise_rms": 0.0005,
        "hp": 20.0, "lp": 20000.0,
        "target_tilt": 0.0,            # flat target (0 dB after level align)
        "sweeps": 3,
    },
    {
        "name": "single_1k_bump_Q3",
        "biquads": [{"f": 1000.0, "q": 3.0, "g": 6.0}],
        "noise_rms": 0.001,
        "hp": 80.0, "lp": 16000.0,
        "target_tilt": 0.0,
        "sweeps": 3,
    },
    {
        "name": "midbass_dip_plus_treble_bump",
        "biquads": [
            {"f": 250.0, "q": 1.8, "g": -5.5},   # dip (will need boost, capped)
            {"f": 4500.0, "q": 2.5, "g": 4.2},
        ],
        "noise_rms": 0.0008,
        "hp": 60.0, "lp": 18000.0,
        "target_tilt": -1.2,           # gentle house tilt
        "sweeps": 4,
    },
    {
        "name": "sub_bass_lift_broad",
        "biquads": [{"f": 45.0, "q": 0.8, "g": 4.0}],
        "noise_rms": 0.0015,
        "hp": 20.0, "lp": 120.0,
        "target_tilt": 0.0,
        "sweeps": 3,
    },
    {
        "name": "tweeter_resonance_narrow",
        "biquads": [{"f": 12500.0, "q": 5.0, "g": 8.0}],
        "noise_rms": 0.0003,
        "hp": 2000.0, "lp": 20000.0,
        "target_tilt": -2.0,
        "sweeps": 2,
    },
]

# Bonus parameter sets for comparison (current = JS defaults, proposed = example tweak)
MATCHER_PARAM_SETS = {
    "current": {"maxBoost": 3.0, "minGain": 0.75, "maxFilters": 24},
    "proposed": {"maxBoost": 2.0, "minGain": 1.2, "maxFilters": 12},  # stricter for validation
}

def print_case_result(res):
    print(f"\n=== CASE: {res['name']} ===")
    print(f"  Biquads injected: {res['biquads']}")
    print(f"  Noise RMS: {res['noise_rms']}, sweeps: {res['sweeps']}, band: {res['hp']}-{res['lp']} Hz")
    print(f"  Cal used (real 7065357): sens={res['sens']}, serno={res['serno']}")
    print(f"    cal@20Hz={res['cal_examples'][20]:.3f}  cal@1k={res['cal_examples'][1000]:.3f}  "
          f"cal@10k={res['cal_examples'][10000]:.3f} dB")

    pa = res["power_avg"]
    print(f"  Power-avg: {pa['avg_pts']} pts, median std={pa['median_std_db']} dB, max std={pa['max_std_db']} dB")

    print(f"  Pre-EQ residual (to aligned target): rms={res['pre_residual']['rms']} dB, "
          f"worst={res['pre_residual']['worst']} dB, mean={res['pre_residual']['mean']} dB")

    print(f"  CURRENT params (maxBoost=3,minGain=0.75): {len(res['filters_current'])} filters")
    print(f"    Post-EQ residual: rms={res['post_current_residual']['rms']} dB, "
          f"worst={res['post_current_residual']['worst']} dB")
    if res['filters_current']:
        print(f"    First few: {res['filters_current'][:3]}")

    print(f"  PROPOSED params (maxBoost=2,minGain=1.2): {len(res['filters_proposed'])} filters")
    print(f"    Post-EQ residual: rms={res['post_proposed_residual']['rms']} dB, "
          f"worst={res['post_proposed_residual']['worst']} dB")
    if res['filters_proposed']:
        print(f"    First few: {res['filters_proposed'][:3]}")

    q = res["quality"]
    th = res["thd"]
    print(f"  Quality: headroom={q['headroomDb']} dBFS, SNR={q['snrDb']} dB, "
          f"distProxy={q['distortionDb']} dB, usable={q['usable']}")
    print(f"  THD proxy: {th['thdPct']}% (harmonics: {th['h']})")

    # Improvement
    imp = res['pre_residual']['rms'] - res['post_current_residual']['rms']
    print(f"  RMS improvement (current): {imp:+.3f} dB")

def main():
    global CAL
    print("=== sd_measure + matchTargetPeq test harness ===")
    print(f"Loading real cal: {CAL_PATH}")
    CAL = parse_umik_cal_file(CAL_PATH)
    print(f"  sensFactor={CAL['sensFactor']}, serno={CAL['serno']}, points={len(CAL['points'])}")
    print(f"  first point: {CAL['points'][0]}, last: {CAL['points'][-1]}")
    print(f"  using real interp values from this cal for apply_cal step.\n")

    all_results = []
    for case in SYNTHETIC_CASES:
        res = run_synthetic_case(
            case["name"],
            case["biquads"],
            case["noise_rms"],
            case["hp"], case["lp"],
            case.get("target_tilt", 0.0),
            sweeps=case.get("sweeps", 3),
            matcher_opts=MATCHER_PARAM_SETS,
            cal=CAL,
        )
        print_case_result(res)
        all_results.append(res)

    # Summary across cases (for brute-force regression)
    print("\n=== SUMMARY (CURRENT matcher) ===")
    for r in all_results:
        print(f"  {r['name']:30s}  pre_rms={r['pre_residual']['rms']:.3f}  "
              f"post_rms={r['post_current_residual']['rms']:.3f}  "
              f"filters={len(r['filters_current']):2d}  "
              f"worst_dev_post={r['post_current_residual']['worst']:.2f} dB")

    print("\n=== BONUS COMPARISON: CURRENT vs PROPOSED (RMS residual) ===")
    print("case".ljust(30), "current_post_rms", "proposed_post_rms", "delta (prop-cur)")
    for r in all_results:
        d = r['post_proposed_residual']['rms'] - r['post_current_residual']['rms']
        print(f"{r['name'].ljust(30)} {r['post_current_residual']['rms']:.4f}          "
              f"{r['post_proposed_residual']['rms']:.4f}            {d:+.4f}")

    # Quick sanity checks for the ports (these would catch math breakage)
    print("\n=== PORT SANITY (no external data) ===")
    flat = [[f, 0.0] for f in [20,50,100,200,500,1000,2000,5000,10000,20000]]
    bump_meas = [[f, (6.0 if 900 < f < 1100 else 0.0)] for f,_ in flat]
    filts = match_target_peq(bump_meas, flat, {"hp":20,"lp":20000,"maxBoost":3,"minGain":0.5})
    print(f"  single-bump case produced {len(filts)} filter(s): {filts}")
    if filts:
        assert abs(filts[0]["freq"] - 1000.0) < 50, "peak freq off"
        assert filts[0]["gain"] < -4.0, "should have produced a strong cut"
    print("  matcher port sanity: OK")

    # Pipeline identity check: deconvolving the ESS against its own inverse is a
    # perfect impulse -> FLAT magnitude. Test the pipeline itself with NO cal.
    # (Applying the real mic cal here is wrong: a legit UMIK cal has its own shape
    #  -- e.g. 7065357 is ~-1.35 dB at 10 kHz -- so cal-corrected output is
    #  non-flat BY DESIGN. Cal application is validated in sd_measure's self-test.)
    sweep, inv, meta = generate_ess(20, 20000, 2.0, 48000)
    flat_pts = measure_from_recording(sweep, meta, cal=None, ppo=24, frac_oct=6)
    band = [d for f,d in flat_pts if 100 <= f <= 10000]
    spread = max(band) - min(band) if band else 99
    print(f"  pipeline flatness (no cal): {spread:.2f} dB spread in 100-10k (expect <0.6)")
    assert spread < 0.8, "deconvolution identity should be flat on a self-referenced sweep"

    # And confirm the real cal IS imposed when supplied (the corrected curve should
    # carry the cal's ~-1.35 dB dip near 10 kHz, not stay flat).
    cal_pts = measure_from_recording(sweep, meta, cal=CAL, ppo=24, frac_oct=6)
    cal_10k = [d for f,d in cal_pts if 9000 <= f <= 11000]
    assert cal_10k and min(cal_10k) < -0.7, "real cal should be applied (expected dip near 10 kHz)"

    print("\n=== ALL DONE. Add more dicts to SYNTHETIC_CASES for brute-force coverage. ===")

if __name__ == "__main__":
    main()