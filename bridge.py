#!/usr/bin/env python3
"""
SQ Tuning Bridge  v2.0 (REW-less primary)
In-app measurement via sd_measure + AFPX I/O. Legacy /rew/* routes kept for
optional REW fallback only — rewless mode uses /sd/* and /cal/* exclusively.
"""
import argparse, base64, os, struct, subprocess, sys, zlib, time
import requests
from flask import Flask, jsonify, request
try:
    import sd_measure  # REW-less cal loader (Phase 1) + sweep engine (Phase 2)
except Exception as _e:
    sd_measure = None
    _SD_IMPORT_ERR = str(_e)
try:
    from flask_cors import CORS
except ImportError:
    os.system(f'{sys.executable} -m pip install flask-cors --break-system-packages -q')
    from flask_cors import CORS

parser = argparse.ArgumentParser()
parser.add_argument('--rew-port', type=int, default=4735)
parser.add_argument('--port',     type=int, default=8765)
parser.add_argument('--pctool',   type=str, default='')
args = parser.parse_args()

REW_BASE    = f'http://127.0.0.1:{args.rew_port}'
BRIDGE_PORT = args.port

def _find_pctool():
    for c in [
        r'C:\Program Files\Audiotec Fischer\DSP PC-Tool 4.80b\DSP PC-Tool.exe',
        r'C:\Program Files (x86)\Audiotec Fischer\DSP PC-Tool 4.80b\DSP PC-Tool.exe',
        r'C:\Program Files\DSP PC-Tool\DSP PC-Tool.exe',
    ]:
        if os.path.exists(c): return c
    return ''

PCTOOL_PATH = args.pctool or _find_pctool()

app = Flask(__name__)
CORS(app, origins='*')

# -- REW HTTP HELPERS ---------------------------------------------------------
def rget(path, params=None):
    try:
        r = requests.get(f'{REW_BASE}{path}', params=params, timeout=10)
        try: return r.json(), r.status_code
        except: return r.text, r.status_code
    except requests.ConnectionError:
        return {'error': 'REW not reachable -- start API in REW Preferences'}, 503

def rpost(path, body=None, params=None):
    try:
        r = requests.post(f'{REW_BASE}{path}', json=body, params=params, timeout=30)
        try: return r.json(), r.status_code
        except: return r.text, r.status_code
    except requests.ConnectionError:
        return {'error': 'REW not reachable'}, 503

def rput(path, body=None):
    try:
        r = requests.put(f'{REW_BASE}{path}', json=body, timeout=10)
        try: return r.json(), r.status_code
        except: return r.text, r.status_code
    except requests.ConnectionError:
        return {'error': 'REW not reachable'}, 503

def b64floats(s):
    raw = base64.b64decode(s)
    n   = len(raw) // 4
    return list(struct.unpack(f'>{n}f', raw))

def fr_points(obj):
    mags  = b64floats(obj.get('magnitude', obj.get('magnitudes')))
    start = obj.get('startFreq', 20.0)
    ppo   = obj.get('ppo', obj.get('pointsPerOctave'))
    step  = obj.get('freqStep')
    pts   = []
    if ppo:
        import math
        f = start
        for m in mags:
            pts.append([round(f,4), round(m,4)])
            f *= math.pow(2.0, 1.0/ppo)
    elif step:
        f = start
        for m in mags:
            pts.append([round(f,4), round(m,4)])
            f += step
    return pts

# -- STATUS -------------------------------------------------------------------
@app.route('/')
def root():
    return jsonify({'service':'SQ Tuning Bridge','version':'2.0-rewless','bridgePort':BRIDGE_PORT,'pcTool':PCTOOL_PATH})

@app.route('/rew/status')
def status():
    # Try /version first (works in all REW API builds including 0.9.5)
    d, c = rget('/version')
    if c == 200:
        ver = d.get('message', '') if isinstance(d, dict) else str(d)
        return jsonify({'connected': True, 'rew': {'version': ver}, 'rewPort': args.rew_port}), 200
    # Fallback: try /application (newer builds)
    d2, c2 = rget('/application')
    if c2 == 200:
        return jsonify({'connected': True, 'rew': d2, 'rewPort': args.rew_port}), 200
    # Bridge is running but REW isn't responding on either endpoint
    return jsonify({'connected': False, 'error': str(d), 'rewHttpStatus': c}), 200

# -- MEASUREMENTS -------------------------------------------------------------
@app.route('/rew/measurements')
def measurements():
    d, c = rget('/measurements')
    if c != 200: return jsonify({'error':d}), c
    slim = []
    # REW returns either a list of measurements or an object keyed by index ("1", "2", ...)
    items = d.values() if isinstance(d, dict) else (d if isinstance(d, list) else [])
    for m in items:
        if not isinstance(m, dict): continue
        slim.append({'title':m.get('title',''),'uuid':m.get('uuid',''),
                     'date':m.get('date',''),'startFreq':m.get('startFreq',0),
                     'endFreq':m.get('endFreq',0),'sampleRate':m.get('sampleRate',48000)})
    return jsonify(slim)

@app.route('/rew/measurements/<uuid>/select', methods=['POST'])
def select_meas(uuid):
    d, c = rpost('/measurements/selected-uuid', body=uuid)
    return jsonify({'ok': c<300, 'result':d}), c

@app.route('/rew/measurements/<uuid>/fr')
def get_fr(uuid):
    sm  = request.args.get('smoothing','1/12')
    ppo = request.args.get('ppo','96')
    d, c = rget(f'/measurements/{uuid}/frequency-response', params={'smoothing':sm,'ppo':ppo})
    if c != 200: return jsonify({'error':d}), c
    try:
        return jsonify({'points': fr_points(d), 'smoothing': d.get('smoothing'), 'ppo': ppo})
    except Exception as e:
        return jsonify({'error': str(e), 'raw': str(d)}), 500

@app.route('/rew/measurements/<uuid>/eq-fr')
def get_eq_fr(uuid):
    sm  = request.args.get('smoothing','1/12')
    ppo = request.args.get('ppo','96')
    d, c = rget(f'/measurements/{uuid}/eq/frequency-response', params={'smoothing':sm,'ppo':ppo})
    if c != 200: return jsonify({'error':d}), c
    try: return jsonify({'points': fr_points(d)})
    except Exception as e: return jsonify({'error':str(e)}), 500

@app.route('/rew/measurements/<uuid>/ir')
def get_ir(uuid):
    d, c = rget(f'/measurements/{uuid}/impulse-response')
    if c != 200: return jsonify({'error':d}), c
    # return timing info only -- IR float data is large, skip it
    ir_raw = d.get('data','')
    peak_time = None
    if ir_raw:
        try:
            floats = b64floats(ir_raw)
            peak_idx = floats.index(max(floats, key=abs))
            si = d.get('sampleInterval', 1/48000)
            start = d.get('startTime', 0)
            peak_time = start + peak_idx * si
        except: pass
    return jsonify({
        'startTime': d.get('startTime',0),
        'sampleInterval': d.get('sampleInterval',0),
        'sampleRate': d.get('sampleRate',48000),
        'timingRef': d.get('timingRef',''),
        'peakTimeSeconds': peak_time,
    })

@app.route('/rew/measurements/<uuid>/polarity')
def get_polarity(uuid):
    """
    Reads the impulse response and reports whether the dominant (peak)
    pulse is positive or negative-going -- a quick check for a driver
    wired with reversed polarity relative to its L/R counterpart.
    """
    d, c = rget(f'/measurements/{uuid}/impulse-response')
    if c != 200: return jsonify({'error':d}), c
    try:
        floats = b64floats(d.get('data',''))
        if not floats:
            return jsonify({'error':'no impulse response data'}), 500
        peak_val = max(floats, key=abs)
        return jsonify({'polarity': 'normal' if peak_val >= 0 else 'inverted', 'peakValue': peak_val})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/rew/measurements/<uuid>/filters')
def get_filters(uuid):
    d, c = rget(f'/measurements/{uuid}/filters')
    if c != 200: return jsonify({'error':d}), c
    out = []
    if isinstance(d, list):
        for f in d:
            out.append({'type':f.get('type','PK'),'freq':f.get('frequency',1000),
                        'gain':f.get('gaindB',0),'q':f.get('q',1.0),
                        'enabled':f.get('enabled',True),'index':f.get('index',0)})
    return jsonify(out)

@app.route('/rew/measurements/<uuid>/filters', methods=['POST'])
def set_filters(uuid):
    body = request.get_json()
    if not body: return jsonify({'error':'No data'}), 400
    fl = {'filters':[{'index':i,'type':f.get('type','PK'),'frequency':f.get('freq',1000),
                      'gaindB':f.get('gain',0),'q':f.get('q',1.0),'enabled':f.get('enabled',True)}
                     for i,f in enumerate(body)]}
    d, c = rpost(f'/measurements/{uuid}/filters', body=fl)
    return jsonify({'ok':c<300,'result':d}), c

# -- EQUALISER & TARGET SETTINGS ----------------------------------------------
@app.route('/rew/measurements/<uuid>/equaliser', methods=['GET','POST'])
def equaliser(uuid):
    if request.method == 'GET':
        d, c = rget(f'/measurements/{uuid}/equaliser')
        return jsonify(d), c
    body = request.get_json()
    d, c = rpost(f'/measurements/{uuid}/equaliser', body=body)
    return jsonify({'ok':c<300,'result':d}), c

@app.route('/rew/measurements/<uuid>/target-settings', methods=['GET','POST','PUT'])
def target_settings(uuid):
    if request.method == 'GET':
        d, c = rget(f'/measurements/{uuid}/target-settings')
        return jsonify(d), c
    body = request.get_json()
    if request.method == 'PUT':
        d, c = rput(f'/measurements/{uuid}/target-settings', body=body)
    else:
        d, c = rpost(f'/measurements/{uuid}/target-settings', body=body)
    return jsonify({'ok':c<300,'result':d}), c

# -- EQ MATCH (free -- this is the big one) ------------------------------------
@app.route('/rew/measurements/<uuid>/eq-match', methods=['POST'])
def eq_match(uuid):
    """
    Trigger REW's 'Match target' EQ command on a measurement (API 0.9.5).
    Body (optional): {targetFile: 'path/to/target.txt', manufacturer: 'Generic', model: 'Generic',
                       startFreq: <Hz>, endFreq: <Hz>, targetShape: 'Full range'}
    Steps:
      1. Set equaliser to Generic/Generic (parametric PK only, free, no Pro needed)
      2. Set the measurement's target shape (defaults to 'Full range' -- REW's
         default 'Subwoofer' shape only targets ~20-100 Hz, which produces zero
         filters for anything above the bass band)
      3. Set the EQ match frequency range (/eq/match-target-settings) to the
         channel's pass-band -- REW defaults this to 20-100 Hz, again only
         relevant to subs
      4. Optionally point REW's house curve at a target curve file
      5. Select the measurement, then POST 'Match target' to its eq/command
      6. Read back the generated filters
    """
    body = request.get_json() or {}
    manufacturer = body.get('manufacturer', 'Generic')
    model        = body.get('model', 'Generic')
    target_file  = body.get('targetFile', '')
    target_shape = body.get('targetShape', 'Full range')
    start_freq   = body.get('startFreq')
    end_freq     = body.get('endFreq')
    # Cap how much REW is allowed to BOOST any single filter. Cuts are left
    # unlimited -- in a car you can cut a peak as hard as needed, but large
    # boosts ring, sound unnatural and eat amplifier headroom. Default +3 dB.
    max_boost    = body.get('maxBoost', 3)

    # Step 0: select measurement so REW knows which one to operate on
    rpost('/measurements/selected-uuid', body=uuid)
    time.sleep(0.2)

    # Step 1: set equaliser
    rpost(f'/measurements/{uuid}/equaliser', body={'manufacturer': manufacturer, 'model': model})

    # Step 1b: clear any existing filters first. 'Match target' RE-OPTIMISES
    # starting from whatever filters are already present, so on a re-run it
    # splits single corrections into near-duplicate stacked pairs that waste PEQ
    # slots. Starting from a clean slate gives single, slot-efficient bands.
    existing, ec = rget(f'/measurements/{uuid}/filters')
    if ec == 200 and isinstance(existing, list) and existing:
        clear_body = {'filters': [{'index': f.get('index', i + 1), 'type': 'None', 'enabled': True}
                                  for i, f in enumerate(existing)]}
        rpost(f'/measurements/{uuid}/filters', body=clear_body)
        time.sleep(0.2)

    # Step 2: set target shape AND make the target span this channel's pass-band.
    # REW keeps whatever low-pass/high-pass target cutoffs were last used (its
    # default low-pass is 1000 Hz). If the driver plays above that -- e.g. a
    # tweeter at 2.6-20 kHz -- the target is rolled off across the entire
    # measurement, so the match has no sensible target and produces zero filters.
    # Push the target cutoffs to the extremes of REW's valid 10-22000 Hz range so
    # the target is flat across the band; the match range (Step 3) alone decides
    # where filters go. (REW's default shape is also 'Subwoofer', useless above
    # the bass band -- hence forcing the shape too.)
    if target_shape:
        ts, tsc = rget(f'/measurements/{uuid}/target-settings')
        if tsc == 200 and isinstance(ts, dict):
            ts['shape'] = target_shape
            ts['highPassCutoffHz'] = 10
            ts['lowPassCutoffHz']  = 22000
            rpost(f'/measurements/{uuid}/target-settings', body=ts)

    # Step 3: set the EQ match frequency range to this channel's pass-band,
    # the per-filter boost cap, and varyQAbove200Hz (wider, more natural Qs in
    # the midrange/treble instead of narrow surgical moves -> smoother sound).
    mts, mtc = rget('/eq/match-target-settings')
    if mtc == 200 and isinstance(mts, dict):
        if start_freq is not None and end_freq is not None:
            mts['startFrequency'] = int(start_freq)
            mts['endFrequency']   = int(end_freq)
            if end_freq > 200:
                mts['varyQAbove200Hz'] = True
        # Limit boosts only; leave the cut side at REW's default (effectively
        # unlimited) so deep peaks can still be fully cut.
        if max_boost is not None:
            mts['individualMaxBoostdB'] = float(max_boost)
        # Don't chase narrow nulls in the bass. A deep, narrow dip below ~200 Hz
        # is almost always a cabin cancellation -- you can't EQ a null, boosting
        # it just pumps distortion into a hole and eats headroom. Forbidding
        # narrow filters there makes REW correct broad trends only.
        mts['allowNarrowFiltersBelow200Hz'] = False
        rpost('/eq/match-target-settings', body=mts)

    # Step 4: point house curve at the target file if provided -- REW adds this
    # on top of the selected target shape when matching. Track the outcome so the
    # caller can tell the user if the match silently fell back to a FLAT target
    # (e.g. the Resonix .txt path was wrong / not on this machine) -- otherwise a
    # mis-typed path looks identical to a working one but EQs toward flat.
    house_curve = {'requested': bool(target_file), 'applied': False, 'reason': None}
    if target_file:
        if not os.path.exists(target_file):
            house_curve['reason'] = f'file not found on bridge machine: {target_file}'
        else:
            hc_res, hc_c = rpost('/eq/house-curve', body=target_file)
            if hc_c in (200, 202):
                house_curve['applied'] = True
            else:
                house_curve['reason'] = f'REW rejected house curve (HTTP {hc_c}): {hc_res}'

    # Step 4.5: align the target LEVEL to this measurement. REW's target level
    # defaults to 75 dB; an uncalibrated in-car measurement usually sits well
    # below that (often ~50-55 dB). Without aligning, the whole response is under
    # target, REW wants to boost everything up to 75 dB, the boost cap blocks it,
    # and nothing is above target to cut -> zero filters. 'Calculate target level'
    # sets the target to the measurement's own in-band average so the match
    # corrects SHAPE (cut the peaks, gently fill dips), not absolute level.
    rpost(f'/measurements/{uuid}/eq/command', body={'command': 'Calculate target level'})
    time.sleep(0.6)

    # Step 5: trigger match
    match_result, mc = rpost(f'/measurements/{uuid}/eq/command', body={'command': 'Match target'})

    if mc not in (200, 202):
        if isinstance(match_result, dict):
            err_msg = match_result.get('message') or match_result.get('error') or str(match_result)
        else:
            err_msg = str(match_result)
        return jsonify({'ok': False, 'error': err_msg, 'httpStatus': mc, 'raw': match_result}), mc

    # Step 6: read filters once the match has SETTLED. 'Match target' runs
    # asynchronously and REW populates the filters incrementally, so reading on
    # the first non-empty result catches only a partial set (e.g. 2 of 6). Poll
    # until the active-filter signature stops changing for ~1.5 s, or timeout.
    def _sig(lst):
        return tuple(sorted((round(f.get('frequency', 0), 1), round(f.get('gaindB', 0), 2))
                            for f in lst if f.get('enabled', True) and f.get('gaindB', 0) != 0))
    filters_raw = []
    prev_sig = None
    stable = 0
    for attempt in range(24):  # up to ~12 s
        time.sleep(0.5)
        fr, fc = rget(f'/measurements/{uuid}/filters')
        if not isinstance(fr, list):
            continue
        filters_raw = fr
        sig = _sig(fr)
        stable = stable + 1 if sig == prev_sig else 0
        prev_sig = sig
        # settled when the set is unchanged across a few polls; require a couple
        # of polls first so we don't latch an empty set before REW starts filling
        if stable >= 3 and attempt >= 3:
            break

    filters = []
    if isinstance(filters_raw, list):
        for f in filters_raw:
            if f.get('enabled', True) and f.get('gaindB', 0) != 0:
                filters.append({
                    'type':    f.get('type', 'PK'),
                    'freq':    f.get('frequency', 1000),
                    'gain':    f.get('gaindB', 0),
                    'q':       f.get('q', 1.0),
                    'enabled': True,
                })

    return jsonify({'ok': True, 'filters': filters, 'filterCount': len(filters),
                    'matchResult': match_result, 'houseCurve': house_curve})

@app.route('/rew/measurements/<uuid>/inband-spl')
def inband_spl(uuid):
    """Average SPL within fLow-fHigh Hz for level matching."""
    flo  = float(request.args.get('flo', 200))
    fhi  = float(request.args.get('fhi', 2000))
    d, c = rget(f'/measurements/{uuid}/frequency-response', params={'ppo': '96'})
    if c != 200: return jsonify({'error': d}), c
    try:
        pts = fr_points(d)
        band = [v for f, v in pts if flo <= f <= fhi]
        if not band: return jsonify({'error': f'No points in {flo}-{fhi} Hz band'}), 400
        avg = sum(band) / len(band)
        peak = max(band)
        return jsonify({'avgSpl': round(avg, 2), 'peakSpl': round(peak, 2),
                        'points': len(band), 'fLow': flo, 'fHigh': fhi})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/rew/eq/equalisers')
def eq_equalisers():
    d, c = rget('/eq/equalisers')
    return jsonify(d), c

# -- GENERATOR & SPL ----------------------------------------------------------
@app.route('/rew/generator/command', methods=['POST'])
def gen_cmd():
    body = request.get_json()
    d, c = rpost('/generator/command', body=body)
    return jsonify({'ok':c<300,'result':d}), c

@app.route('/rew/generator')
def gen_status():
    d, c = rget('/generator')
    return jsonify(d), c

@app.route('/rew/input-levels')
def input_levels():
    d, c = rget('/input-levels/last-levels')
    return jsonify(d), c

@app.route('/rew/input-levels/start', methods=['POST'])
def input_levels_start():
    d, c = rpost('/input-levels/command', body={'command': 'Start'})
    return jsonify({'ok': c<300, 'result': d}), c

@app.route('/rew/input-levels/stop', methods=['POST'])
def input_levels_stop():
    d, c = rpost('/input-levels/command', body={'command': 'Stop'})
    return jsonify({'ok': c<300, 'result': d}), c

@app.route('/rew/input-levels/average')
def input_levels_average():
    """Read RMS over N samples, return average + peak."""
    n = int(request.args.get('n', 10))
    samples = []
    peaks = []
    for _ in range(n):
        d, c = rget('/input-levels/last-levels')
        if c == 200 and isinstance(d, dict):
            rms = d.get('rms', [])
            pk  = d.get('peak', [])
            if rms: samples.append(rms[0])
            if pk:  peaks.append(pk[0])
        time.sleep(0.15)
    if not samples:
        return jsonify({'error': 'No level data -- start monitoring first'}), 400
    avg = sum(samples) / len(samples)
    peak = max(peaks) if peaks else avg
    return jsonify({'avgRms': round(avg,2), 'peakRms': round(peak,2),
                    'samples': len(samples), 'clipping': peak > -1.0})

@app.route('/rew/proxy', methods=['GET','POST','PUT'])
def proxy():
    path   = request.args.get('path','')
    params = {k:v for k,v in request.args.items() if k!='path'}
    if not path.startswith('/'): path='/'+path
    if request.method=='GET': d,c = rget(path, params=params)
    elif request.method=='POST': d,c = rpost(path, body=request.get_json(), params=params)
    else: d,c = rput(path, body=request.get_json())
    return jsonify(d), c

# -- REW-LESS: UMIK-1 CALIBRATION (Phase 1) -----------------------------------
@app.route('/cal/load', methods=['POST'])
def cal_load():
    """
    Parse a UMIK-1 calibration .txt (freq/dB table + 'Sens Factor' header) and
    return {sensFactor, serno, count, points:[[f,dB],...]}. The app holds this
    and the sweep path (Phase 2) applies it via sd_measure.apply_cal so measured
    curves are mic-corrected -- the cal half of going REW-less.
    """
    if sd_measure is None:
        return jsonify({'error': f'sd_measure not importable: {_SD_IMPORT_ERR}'}), 500
    body = request.get_json() or {}
    path = body.get('path', '')
    if not path or not os.path.exists(path):
        return jsonify({'error': f'File not found: {path}'}), 404
    try:
        cal = sd_measure.parse_umik_cal_file(path)
        return jsonify({'sensFactor': cal['sensFactor'], 'serno': cal['serno'],
                        'count': len(cal['points']), 'points': cal['points'],
                        'path': path})
    except Exception as e:
        return jsonify({'error': str(e)}), 400

@app.route('/cal/browse', methods=['POST'])
def cal_browse():
    """Native Open-File dialog on the bridge machine for picking the cal .txt."""
    try:
        import tkinter as tk
        from tkinter import filedialog
    except ImportError as e:
        return jsonify({'error': f'tkinter not available: {e}'}), 500
    try:
        root = tk.Tk(); root.withdraw(); root.attributes('-topmost', True)
        path = filedialog.askopenfilename(
            title='Select UMIK-1 calibration file (.txt)',
            filetypes=[('Calibration', '*.txt'), ('All files', '*.*')])
        root.destroy()
        return jsonify({'path': path or '', 'cancelled': not path})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

# -- REW-LESS: sounddevice MAGNITUDE SWEEP (Phase 2) --------------------------
@app.route('/sd/devices')
def sd_devices():
    """List audio I/O devices so the app can pick the UMIK-1 input + DSP output."""
    if sd_measure is None:
        return jsonify({'error': f'sd_measure not importable: {_SD_IMPORT_ERR}'}), 500
    try:
        return jsonify({'devices': sd_measure.list_devices()})
    except Exception as e:
        return jsonify({'error': f'audio device query failed: {e}'}), 500

@app.route('/sd/measure', methods=['POST'])
def sd_sweep():
    """
    Play a log sweep, record from the UMIK-1, deconvolve to a cal-corrected
    magnitude FR. Returns {'points': [[f,dB],...], 'meta': {...}} -- the SAME
    shape the app already consumes from /rew/measurements/<uuid>/fr, so the
    measurement step can swap REW for this with minimal UI change.

    Body: {f1, f2, dur, fs, outDevice, inDevice, outChannel,
           cal: {points:[[f,dB]...], sensFactor}, ppo, fracOct, includeSens}
    """
    if sd_measure is None:
        return jsonify({'error': f'sd_measure not importable: {_SD_IMPORT_ERR}'}), 500
    b = request.get_json() or {}
    cal = b.get('cal')  # {points, sensFactor} from /cal/load, or None
    try:
        res = sd_measure.measure(
            f1=b.get('f1', 20), f2=b.get('f2', 20000),
            dur=b.get('dur', 3.0), fs=b.get('fs', 48000),
            out_device=b.get('outDevice'), in_device=b.get('inDevice'),
            out_channels=b.get('outChannels', [0, 1]), cal=cal,
            ppo=b.get('ppo', 48), frac_oct=b.get('fracOct', 12),
            include_sens=b.get('includeSens', False), gain=b.get('gain', 0.5),
            sweeps=b.get('sweeps', 1), exclusive=bool(b.get('exclusive', False)))
        return jsonify(res)
    except Exception as e:
        return jsonify({'error': f'measurement failed: {e}'}), 500

@app.route('/sd/measure-mmm', methods=['POST'])
def sd_measure_mmm():
    """
    Moving Microphone Method: play pink noise for `dur` seconds while the user
    waves the UMIK-1 slowly through the listening area, Welch-ratio the recorded
    spectrum against the known pink reference, and spatial-average it. Returns the
    SAME shape as /sd/measure ({points, meta, stdCurve, quality}) so the matcher
    consumes it unchanged -- minus polarity/THD, which noise can't provide.

    Body: {dur, fs, outDevice, inDevice, outChannels, cal, ppo, fracOct,
           includeSens, gain, f1, f2, segments}
    """
    if sd_measure is None:
        return jsonify({'error': f'sd_measure not importable: {_SD_IMPORT_ERR}'}), 500
    b = request.get_json() or {}
    cal = b.get('cal')
    try:
        res = sd_measure.measure_mmm(
            dur=b.get('dur', 20.0), fs=b.get('fs', 48000),
            out_device=b.get('outDevice'), in_device=b.get('inDevice'),
            out_channels=b.get('outChannels', [0, 1]), cal=cal,
            ppo=b.get('ppo', 48), frac_oct=b.get('fracOct', 12),
            include_sens=b.get('includeSens', False), gain=b.get('gain', 0.3),
            f1=b.get('f1', 20), f2=b.get('f2', 20000),
            segments=b.get('segments', 6), external=b.get('external', False),
            exclusive=bool(b.get('exclusive', False)))
        return jsonify(res)
    except Exception as e:
        return jsonify({'error': f'MMM measurement failed: {e}'}), 500

@app.route('/sd/measure-timealign', methods=['POST'])
def sd_measure_timealign():
    """
    Acoustic-timing-reference capture for TIME ALIGNMENT (USB mic, no loopback).
    Emits a fixed reference chirp on one output channel + a band-limited sweep on
    the other (sample-locked, same device), records the UMIK, and returns the
    driver-under-test's arrival RELATIVE to the reference driver (common latency +
    clock offset cancelled), its polarity, and a windowed IR (base64 float32) for
    later phase alignment. See sd_measure.measure_time_align.

    Body: {fs, outDevice, inDevice, refChannel, testChannel, f1, f2, sweepDur,
           gain, cal, gap, exclusive, repeats, spreadWarnMs}
    """
    if sd_measure is None:
        return jsonify({'error': f'sd_measure not importable: {_SD_IMPORT_ERR}'}), 500
    b = request.get_json() or {}
    cal = b.get('cal')
    try:
        res = sd_measure.measure_time_align(
            fs=b.get('fs', 48000),
            out_device=b.get('outDevice'), in_device=b.get('inDevice'),
            ref_channel=b.get('refChannel', 1), test_channel=b.get('testChannel', 0),
            f1=b.get('f1', 200), f2=b.get('f2', 20000),
            sweep_dur=b.get('sweepDur', 1.5), gain=b.get('gain', 0.5), cal=cal,
            gap=b.get('gap', 0.10), exclusive=bool(b.get('exclusive', False)),
            repeats=int(b.get('repeats', 1)), spread_warn_ms=float(b.get('spreadWarnMs', 0.5)))
        return jsonify(res)
    except Exception as e:
        return jsonify({'error': f'time-align measurement failed: {e}'}), 500


@app.route('/sd/phase-align', methods=['POST'])
def sd_phase_align():
    """
    Given two windowed IRs (base64 float32) captured against the SAME timing
    reference, find the delay (ms) to add to B and the polarity for B that best
    align their phase at a crossover frequency — the integration ATM can't do.

    Body: {fs, fxo, bandOct, searchMs,
           a: {irB64, irLen, irPeak, relSamples},
           b: {irB64, irLen, irPeak, relSamples}}
    """
    if sd_measure is None:
        return jsonify({'error': f'sd_measure not importable: {_SD_IMPORT_ERR}'}), 500
    import numpy as np
    b = request.get_json() or {}
    try:
        def _ir(side):
            raw = base64.b64decode(side['irB64'])
            return np.frombuffer(raw, dtype='>f4').astype(np.float64)
        A, B = b.get('a', {}), b.get('b', {})
        res = sd_measure.phase_align_irs(
            _ir(A), int(A.get('irPeak', 0)), float(A.get('relSamples', 0)),
            _ir(B), int(B.get('irPeak', 0)), float(B.get('relSamples', 0)),
            fs=int(b.get('fs', 48000)), fxo=float(b.get('fxo', 80)),
            band_oct=float(b.get('bandOct', 1.0)), search_ms=float(b.get('searchMs', 3.0)))
        return jsonify(res)
    except Exception as e:
        return jsonify({'error': f'phase-align failed: {e}'}), 500


@app.route('/sd/export-pink', methods=['POST'])
def sd_export_pink():
    """
    Write a pink-noise WAV the user can play off a head unit / phone for
    external-source MMM. Pops a Save-As dialog. Body: {dur, fs, level}.
    Full-range 20 Hz–20 kHz — driver protection comes from the DSP's own
    crossovers (the signal passes through them), so set crossovers first.
    """
    if sd_measure is None:
        return jsonify({'error': f'sd_measure not importable: {_SD_IMPORT_ERR}'}), 500
    try:
        import soundfile as sf
    except ImportError as e:
        return jsonify({'error': f'soundfile not available: {e}'}), 500
    try:
        import tkinter as tk
        from tkinter import filedialog
    except ImportError as e:
        return jsonify({'error': f'tkinter not available: {e}'}), 500
    b = request.get_json() or {}
    dur = float(b.get('dur', 240))
    fs = int(b.get('fs', 48000))
    level = float(b.get('level', 0.5))
    try:
        root = tk.Tk(); root.withdraw(); root.attributes('-topmost', True)
        path = filedialog.asksaveasfilename(
            title='Save pink-noise WAV (play this off your head unit for MMM)',
            initialfile='pink_noise_mmm.wav', defaultextension='.wav',
            filetypes=[('WAV', '*.wav'), ('All files', '*.*')])
        root.destroy()
    except Exception as e:
        return jsonify({'error': str(e)}), 500
    if not path:
        return jsonify({'cancelled': True, 'path': ''})
    try:
        import numpy as np
        n = int(dur * fs)
        # Two independent pink channels so L-R matrix rears get signal (correlated
        # mono gives L-R=0 and the rears stay silent in a matrix-decode rig).
        L = sd_measure.make_pink_band(n, fs, 20, 20000) * level
        R = sd_measure.make_pink_band(n, fs, 20, 20000) * level
        stereo = np.column_stack([L, R])
        sf.write(path, stereo, fs)
        return jsonify({'ok': True, 'path': path, 'seconds': dur})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/sd/noise/start', methods=['POST'])
def sd_noise_start():
    """Loop pink noise out the chosen output (level-matching by ear / metering)."""
    if sd_measure is None:
        return jsonify({'error': f'sd_measure not importable: {_SD_IMPORT_ERR}'}), 500
    b = request.get_json() or {}
    try:
        return jsonify(sd_measure.start_noise(out_device=b.get('outDevice'), fs=b.get('fs', 48000),
                                              level=b.get('level', 0.2), out_channels=b.get('outChannels', [0, 1]),
                                              exclusive=b.get('exclusive', False)))
    except Exception as e:
        return jsonify({'error': f'noise start failed: {e}'}), 500

@app.route('/sd/noise/stop', methods=['POST'])
def sd_noise_stop():
    if sd_measure is None: return jsonify({'ok': True})
    try: return jsonify(sd_measure.stop_noise())
    except Exception as e: return jsonify({'error': str(e)}), 500

@app.route('/sd/stop', methods=['POST'])
def sd_stop():
    """Abort an in-progress sweep/MMM capture (frees the device for a retry)."""
    if sd_measure is None: return jsonify({'ok': True})
    try: return jsonify(sd_measure.abort_capture())
    except Exception as e: return jsonify({'ok': False, 'error': str(e)}), 500

@app.route('/sd/levels/start', methods=['POST'])
def sd_levels_start():
    """Open the UMIK input and track band-limited RMS/peak (dBFS) for [flo,fhi]."""
    if sd_measure is None:
        return jsonify({'error': f'sd_measure not importable: {_SD_IMPORT_ERR}'}), 500
    b = request.get_json() or {}
    try:
        return jsonify(sd_measure.start_levels(in_device=b.get('inDevice'), fs=b.get('fs', 48000),
                                               flo=b.get('flo', 20), fhi=b.get('fhi', 20000),
                                               exclusive=b.get('exclusive', False)))
    except Exception as e:
        return jsonify({'error': f'level meter failed: {e}'}), 500

@app.route('/sd/levels/last')
def sd_levels_last():
    if sd_measure is None: return jsonify({'error': 'sd_measure not importable'}), 500
    return jsonify(sd_measure.last_levels())

@app.route('/sd/levels/stop', methods=['POST'])
def sd_levels_stop():
    if sd_measure is None: return jsonify({'ok': True})
    try: return jsonify(sd_measure.stop_levels())
    except Exception as e: return jsonify({'error': str(e)}), 500

# -- AFPX FILE I/O -------------------------------------------------------------
@app.route('/target/browse', methods=['POST'])
def target_browse():
    """
    Pop a native 'Open File' dialog on the bridge machine (same PC as REW) and
    return the chosen absolute path. The browser can't expose real filesystem
    paths for security, but REW's /eq/house-curve needs one -- so the dialog
    has to run here, not in JS.
    """
    try:
        import tkinter as tk
        from tkinter import filedialog
    except ImportError as e:
        return jsonify({'error': f'tkinter not available: {e}'}), 500
    try:
        root = tk.Tk()
        root.withdraw()
        root.attributes('-topmost', True)
        path = filedialog.askopenfilename(
            title='Select target curve (.txt)',
            filetypes=[('Target curve', '*.txt'), ('All files', '*.*')]
        )
        root.destroy()
        if not path:
            return jsonify({'path': '', 'cancelled': True})
        return jsonify({'path': path})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/target/load-driver-set', methods=['POST'])
def load_driver_set():
    """
    Given any one file from a Nono Tuning Tool export (or the folder), discover
    the per-driver '..._<Driver>_SUM_..._REW.txt' target slices in that folder,
    parse each (freq + magnitude columns), and ALSO write a clean 2-column copy
    of each to the temp dir so REW's house curve can use it as that driver's exact
    EQ target (the originals are 3-column freq/mag/phase, which REW won't load).

    Returns {roles:{sub:[[f,db]...], midbass:..., tweeter:..., rear:...},
             paths:{sub:'<2col tmp>', ...}, found:{role:'filename'}}.
    """
    import glob as _glob, tempfile
    body = request.get_json() or {}
    path = body.get('path', '')
    if not path:
        return jsonify({'error': 'no path provided'}), 400
    folder = os.path.dirname(path) if os.path.isfile(path) else path
    if not os.path.isdir(folder):
        return jsonify({'error': f'folder not found: {folder}'}), 404

    def parse2col(fp):
        pts = []
        with open(fp, 'r', errors='replace') as f:
            for line in f:
                l = line.strip()
                if not l or l.startswith('#') or l.startswith('*'):
                    continue
                parts = l.split()
                if len(parts) >= 2:
                    try:
                        pts.append((float(parts[0]), float(parts[1])))
                    except ValueError:
                        continue
        return pts

    roles, paths, found = {}, {}, {}
    tmpdir = tempfile.gettempdir()
    for fp in _glob.glob(os.path.join(folder, '*.txt')):
        n = os.path.basename(fp).lower()
        if 'sum' not in n:          # only per-driver SUM slices, not the total curve
            continue
        if 'tweeter' in n:   role = 'tweeter'
        elif 'midbass' in n: role = 'midbass'
        elif 'fill' in n:    role = 'rear'      # "Rear_Fill"
        elif 'sub' in n:     role = 'sub'       # "Rear_sub"
        else:                continue
        pts = parse2col(fp)
        if len(pts) < 2:
            continue
        roles[role] = pts
        found[role] = os.path.basename(fp)
        # clean 2-column copy for REW
        clean = os.path.join(tmpdir, f'tuningapp_target_{role}.txt')
        try:
            with open(clean, 'w') as out:
                out.write('* Cleaned per-driver target (freq SPL) for REW house curve\n')
                for f0, m0 in pts:
                    out.write(f'{f0:.3f} {m0:.4f}\n')
            paths[role] = clean
        except Exception:
            pass

    if not roles:
        return jsonify({'error': f'no *_SUM_*.txt per-driver files found in {folder}'}), 404
    return jsonify({'roles': roles, 'paths': paths, 'found': found, 'folder': folder})

@app.route('/target/load', methods=['POST'])
def target_load():
    body = request.get_json()
    path = body.get('path','')
    if not path or not os.path.exists(path):
        return jsonify({'error': f'File not found: {path}'}), 404
    try:
        pts = []
        with open(path, 'r', errors='replace') as f:
            for line in f:
                l = line.strip()
                if not l or l.startswith('*'):
                    continue
                parts = l.split()
                if len(parts) >= 2:
                    try:
                        pts.append([float(parts[0]), float(parts[1])])
                    except ValueError:
                        continue
        if len(pts) < 2:
            return jsonify({'error':'No valid frequency/level pairs found in file'}), 400
        return jsonify({'points': pts, 'path': path})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/afpx/load', methods=['POST'])
def afpx_load():
    body = request.get_json()
    path = body.get('path','')
    if not path or not os.path.exists(path):
        return jsonify({'error':f'File not found: {path}'}), 404
    try:
        data = open(path,'rb').read()
        xml  = zlib.decompress(data[4:]).decode('utf-8', errors='replace')
        return jsonify({'xml':xml,'header':list(data[:4]),'path':path})
    except Exception as e:
        return jsonify({'error':str(e)}), 500

@app.route('/afpx/save', methods=['POST'])
def afpx_save():
    body   = request.get_json()
    path   = body.get('path','')
    xml    = body.get('xml','')
    header = bytes(body.get('header',[0,0,98,18]))
    if not path: return jsonify({'error':'No path'}), 400
    try:
        comp = zlib.compress(xml.encode('utf-8'), level=6)
        open(path,'wb').write(header+comp)
        return jsonify({'ok':True,'path':path,'bytes':4+len(comp)})
    except Exception as e:
        return jsonify({'error':str(e)}), 500

@app.route('/afpx/open-pctool')
def open_pctool():
    path = request.args.get('path','')
    exe  = request.args.get('exe', PCTOOL_PATH)
    if not exe: return jsonify({'error':'PC-Tool path not set'}), 400
    if not os.path.exists(exe): return jsonify({'error':f'Not found: {exe}'}), 404
    try:
        subprocess.Popen([exe, path] if path else [exe])
        return jsonify({'ok':True,'launched':exe,'file':path})
    except Exception as e:
        return jsonify({'error':str(e)}), 500

@app.route('/afpx/recent')
def afpx_recent():
    found = []
    for loc in [os.path.expanduser('~/Documents'), os.path.expanduser('~/Desktop')]:
        if not os.path.isdir(loc): continue
        for root, _, files in os.walk(loc):
            for f in files:
                if f.lower().endswith('.afpx'):
                    full = os.path.join(root,f)
                    found.append({'name':f,'path':full,'modified':os.path.getmtime(full)})
            if len(found)>30: break
    found.sort(key=lambda x:x['modified'],reverse=True)
    return jsonify(found[:20])

# -- REW-LESS: EXPORT MEASUREMENT AS TEXT -------------------------------------
@app.route('/sd/export-txt', methods=['POST'])
def sd_export_txt():
    """
    Save a raw measurement curve as a REW-compatible 3-column text file.
    Body: {points: [[f, dB], ...], name: 'Front L High'}
    Pops a native Save-As dialog on the bridge machine.
    Returns {path} on success.
    """
    body = request.get_json() or {}
    points = body.get('points', [])
    name = body.get('name', 'measurement')
    if not points:
        return jsonify({'error': 'no points provided'}), 400

    try:
        import tkinter as tk
        from tkinter import filedialog
    except ImportError as e:
        return jsonify({'error': f'tkinter not available: {e}'}), 500

    try:
        root = tk.Tk(); root.withdraw(); root.attributes('-topmost', True)
        safe = name.replace('/', '-').replace('\\', '-')
        path = filedialog.asksaveasfilename(
            title=f'Save measurement — {name}',
            initialfile=f'{safe}.txt',
            defaultextension='.txt',
            filetypes=[('Text file', '*.txt'), ('All files', '*.*')])
        root.destroy()
    except Exception as e:
        return jsonify({'error': str(e)}), 500

    if not path:
        return jsonify({'cancelled': True, 'path': ''})

    try:
        with open(path, 'w') as f:
            f.write(f'* {name}\n')
            f.write('* Exported from SQ Tuning App\n')
            f.write('* Freq(Hz)       SPL(dB)       Phase(deg)\n')
            for pt in points:
                f.write(f'{float(pt[0]):.4f}\t{float(pt[1]):.4f}\t0.0000\n')
        return jsonify({'ok': True, 'path': path, 'points': len(points)})
    except Exception as e:
        return jsonify({'error': str(e)}), 500


# -- DIRECT DSP PROBE / INVESTIGATION (experimental - no public protocol) ------
# Goal: help discover the device, read descriptors, and prepare for traffic analysis.
# There is no public API. Writing full config (PEQ, delays etc.) requires
# reverse-engineering the proprietary protocol used by PC-Tool.
# Do NOT replace the Windows driver with WinUSB/Zadig -- that breaks DSP PC-Tool.
# PC-Tool needs the Audiotec Fischer ACO USB driver (VID 2E4F). Reinstall from
# ATF DSP PC-Tool's USB Driver\Install_ACO_Driver_64Bit.exe if detection fails.

def _get_usb_backend():
    """Try hard to get a working libusb backend on Windows."""
    try:
        from usb.backend import libusb1
        # Try default
        be = libusb1.get_backend()
        if be:
            return be
        # Common locations for libusb-1.0.dll
        import os
        candidates = [
            'libusb-1.0.dll',
            r'C:\Windows\System32\libusb-1.0.dll',
            os.path.join(os.path.dirname(__file__), 'libusb-1.0.dll'),
        ]
        for cand in candidates:
            if os.path.exists(cand) or (not os.path.isabs(cand) and os.path.exists(cand)):
                try:
                    be = libusb1.get_backend(find_library=lambda x: cand)
                    if be:
                        return be
                except:
                    pass
        return None
    except Exception:
        return None

@app.route('/dsp/probe')
def dsp_probe():
    """List all USB devices + highlight likely Audiotec/Hexlix DSPs."""
    try:
        import usb.core
        import usb.util
    except ImportError:
        return jsonify({
            'error': 'pyusb not installed. Run: pip install pyusb',
            'setup': 'pyusb probe is research-only. Do not change the device driver — use the ATF ACO USB driver for PC-Tool.'
        }), 500

    backend = _get_usb_backend()
    results = []
    likely_dsp = []

    try:
        finder = (lambda **kw: usb.core.find(backend=backend, **kw)) if backend else usb.core.find
        for dev in finder(find_all=True):
            try:
                vid = dev.idVendor
                pid = dev.idProduct
                mfg = ''
                prod = ''
                try:
                    mfg = usb.util.get_string(dev, dev.iManufacturer) or '' if dev.iManufacturer else ''
                except: pass
                try:
                    prod = usb.util.get_string(dev, dev.iProduct) or '' if dev.iProduct else ''
                except: pass

                is_likely = (
                    vid == 0x2e4f or  # Known from driver for HELIX DSP.3 (likely similar for P6)
                    'helix' in (mfg + prod).lower() or
                    'audiotec' in (mfg + prod).lower() or
                    (vid in (0x04b4, 0x0483, 0x10c4) and 'dsp' in (mfg + prod).lower())
                )

                info = {
                    'vid': hex(vid),
                    'pid': hex(pid),
                    'manufacturer': mfg,
                    'product': prod,
                    'bus': getattr(dev, 'bus', None),
                    'address': getattr(dev, 'address', None),
                    'likely_dsp': is_likely
                }
                results.append(info)
                if is_likely:
                    likely_dsp.append(info)
            except Exception as e:
                results.append({'vid': '?', 'pid': '?', 'error': str(e)})

        return jsonify({
            'all_devices': results,
            'likely_dsp_candidates': likely_dsp,
            'note': 'P Six MK2 / ACO devices should appear as Audiotec Fischer (VID 0x2e4f). If PC-Tool cannot see the amp, reinstall the ACO USB driver — do NOT use Zadig/WinUSB.',
            'next': 'Use /dsp/device/<index>/info for details on a specific device (0-based from this list).'
        })
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/dsp/device/<int:index>/info')
def dsp_device_info(index):
    """Detailed info + attempt to read descriptors for a device found by /dsp/probe."""
    try:
        import usb.core
        import usb.util
    except ImportError:
        return jsonify({'error': 'pyusb not installed'}), 500

    backend = _get_usb_backend()
    finder = (lambda **kw: usb.core.find(backend=backend, **kw)) if backend else usb.core.find

    devs = list(finder(find_all=True))
    if index < 0 or index >= len(devs):
        return jsonify({'error': 'invalid index'}), 404

    dev = devs[index]
    info = {
        'vid': hex(dev.idVendor),
        'pid': hex(dev.idProduct),
        'speed': str(getattr(dev, 'speed', 'unknown')),
        'manufacturer': '',
        'product': '',
        'serial': '',
        'configurations': []
    }

    try:
        if dev.iManufacturer:
            info['manufacturer'] = usb.util.get_string(dev, dev.iManufacturer) or ''
        if dev.iProduct:
            info['product'] = usb.util.get_string(dev, dev.iProduct) or ''
        if dev.iSerialNumber:
            info['serial'] = usb.util.get_string(dev, dev.iSerialNumber) or ''
    except:
        pass

    try:
        for cfg in dev:
            cfg_info = {
                'bConfigurationValue': cfg.bConfigurationValue,
                'interfaces': []
            }
            for intf in cfg:
                intf_info = {
                    'bInterfaceNumber': intf.bInterfaceNumber,
                    'bAlternateSetting': intf.bAlternateSetting,
                    'bInterfaceClass': intf.bInterfaceClass,
                    'endpoints': []
                }
                for ep in intf:
                    intf_info['endpoints'].append({
                        'address': hex(ep.bEndpointAddress),
                        'type': ep.bmAttributes & 3,  # 0=control,1=iso,2=bulk,3=interrupt
                        'maxPacketSize': ep.wMaxPacketSize
                    })
                cfg_info['interfaces'].append(intf_info)
            info['configurations'].append(cfg_info)
    except Exception as e:
        info['descriptor_error'] = str(e)

    return jsonify(info)


@app.route('/dsp/status')
def dsp_status():
    return jsonify({
        'supported_method': 'Edit .afpx file (zlib-compressed XML) then load it in DSP PC-Tool',
        'direct_control': 'Experimental probing only. No public protocol or open-source implementation exists for full read/write of settings.',
        'current_status': 'Probe endpoints added for device discovery and descriptor reading.',
        'how_to_probe': [
            '1. pip install pyusb',
            '2. Connect DSP via its USB port.',
            '3. Keep the Audiotec Fischer ACO USB driver installed (never swap to WinUSB/Zadig).',
            '4. Visit /dsp/probe from the bridge.',
            '5. Use /dsp/device/0/info etc. for details.'
        ],
        'traffic_capture_recommended': 'For reverse engineering the actual protocol, use Wireshark + USBPcap while PC-Tool applies small changes (e.g. one filter gain). Then we can analyze the packets.',
        'warning': 'Claiming the device or sending unknown control transfers can interfere with PC-Tool or corrupt DSP state. Do not attempt writes yet.'
    })


@app.route('/dsp/help')
def dsp_help():
    return jsonify({
        'message': 'Direct DSP access is research stage. The probe code helps identify the device and read USB descriptors.',
        'realistic_next_steps': [
            'Capture USB traffic with PC-Tool (Wireshark/USBPcap)',
            'Identify control transfers when writing filters/delays',
            'Try to replay minimal packets (very advanced)',
            'Note that newer PC-Tool versions use BT/WiFi too via HEC modules'
        ],
        'current_limit': 'We can detect and describe the USB device, but have no knowledge of the command protocol used for configuration.'
    })


# -- RUN -----------------------------------------------------------------------
if __name__=='__main__':
    import logging
    log = logging.getLogger('werkzeug')
    log.setLevel(logging.WARNING)  # suppress the dev server warning

    pctool_display = (PCTOOL_PATH[:45] + '...') if len(PCTOOL_PATH) > 48 else (PCTOOL_PATH or 'not found, pass --pctool')
    print(f"""
+----------------------------------------------+
|       SQ Tuning Bridge  v2.0 (REW-less)      |
+----------------------------------------------+
|  Bridge:  http://localhost:{BRIDGE_PORT:<5}               |
|  PC-Tool: {pctool_display:<38}  |
+----------------------------------------------+
In-app log-sweep measurement + JS target match.
DSP direct probe (research): /dsp/probe  /dsp/device/0/info
Click Connect in the tuning app to begin.
""")
    app.run(host='127.0.0.1', port=BRIDGE_PORT, debug=False)
