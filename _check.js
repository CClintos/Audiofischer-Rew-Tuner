
'use strict';

// ── SESSION DEFINITION ────────────────────────────────────────────────────────
// Each step has: id, channel (DSP ON number), label, role, instructions, action
const SR = 96000;
const CH_NAMES = {0:'Front L High',1:'Front R High',2:'Front L Low',3:'Front R Low',4:'Rear L Full',5:'Rear R Full',6:'Subwoofer 1',7:'Subwoofer 2'};
const AMP_NAMES = {0:'AMP Out A',1:'AMP Out B',2:'AMP Out C',3:'AMP Out D',4:'AMP Out E',5:'AMP Out F',6:'Line Out G',7:'Line Out H'};
const CH_ROLE = {0:'tweeter',1:'tweeter',2:'midbass',3:'midbass',4:'rear',5:'rear',6:'sub',7:'sub'};
// L/R counterpart for polarity comparison -- same driver type, same crossover, should match
const CH_PAIR = {0:1,1:0,2:3,3:2,4:5,5:4};

// Role → target curve description
const ROLE_TARGET = {
  tweeter: {desc:'Tweeter pass-band (2.4 kHz–20 kHz). Aim for a flat-to-gently-falling target in its band. The low-end roll-in is set by the high-pass crossover, not EQ — don\'t try to EQ below the crossover.', hpHz:2400, lpHz:null},
  midbass: {desc:'Midbass/midrange pass-band (80 Hz–2.4 kHz). Follow your target curve\'s tilt across the band. High-pass ~85 Hz, low-pass 2.4 kHz.', hpHz:85, lpHz:2400},
  rear:    {desc:'Rear-fill pass-band (100 Hz–3 kHz). Simple gentle tilt — EQ lightly, this is ambience only, not a primary source.', hpHz:100, lpHz:3000},
  sub:     {desc:'Sub band (20–80 Hz). Flat-to-rising target in this narrow window. Low-pass at 80 Hz.', hpHz:20, lpHz:80},
};

const STEPS = [
  {id:'setup', label:'Setup & connect', phase:'SETUP', channel:null,
   desc:'Start the bridge and connect, then load your current .afpx file so we can write filters back to it. Set your UMIK-1 cal and audio devices on the EQ step.',
   type:'setup'},

  {id:'levels', label:'Level matching', phase:'LEVELS', channel:null,
   desc:'Balance every driver to the same SPL at the listening position before EQ. Bigger level corrections here mean smaller, cleaner EQ moves later.',
   type:'levels'},

  {id:'timealign', label:'Time alignment', phase:'TIME ALIGN', channel:null,
   desc:'Enter each driver\'s distance to your ear at the listening position. We compute per-channel delays and write them to the .afpx before EQ — trims and alignment first, EQ last.',
   type:'timealign'},

  {id:'eq', label:'EQ all drivers', phase:'EQ', channel:null,
   desc:'Solo each driver in PC-Tool, then Measure & EQ it — the app sweeps, mic-corrects and matches your target in-app. Trims and time-alignment come first; EQ here.',
   type:'eq'},

  {id:'sum', label:'System sum', phase:'VERIFY', channel:null,
   desc:'Unmute all channels in PC-Tool. Take a full-system measurement. Check the hand-off regions — sub/midbass at 80 Hz, midbass/tweeter at 2.4 kHz.',
   type:'verify'},
];

// The per-driver EQ channels -- consolidated onto one screen (the 'eq' step)
// instead of a screen each. Kept as step-shaped objects (same id/channel/phase
// fields the report, level table and crossover advisor already read) but OUTSIDE
// STEPS, so they don't render as separate rail nodes / screens. Their per-channel
// state still lives in ST.stepState['ch0'..'ch6'], so every existing reference to
// those channels keeps working unchanged.
const EQ_CHANNELS = [
  {id:'ch0', channel:0, label:'Front L High', phase:'TWEETER L', type:'measure', hint:"L tweeter — EQ'd separately from R (different A-pillar reflections)."},
  {id:'ch1', channel:1, label:'Front R High', phase:'TWEETER R', type:'measure', hint:'R tweeter.'},
  {id:'ch2', channel:2, label:'Front L Low',  phase:'MIDBASS L', type:'measure', hint:'L midbass — the workhorse, expect the most correction.'},
  {id:'ch3', channel:3, label:'Front R Low',  phase:'MIDBASS R', type:'measure', hint:'R midbass — a cabin is rarely symmetric, so it differs from L.'},
  {id:'ch4', channel:4, label:'Rear L Full',  phase:'REAR L', type:'measure', hint:'Rear fill — light touch, ambience only.'},
  {id:'ch5', channel:5, label:'Rear R Full',  phase:'REAR R', type:'measure', hint:'Rear fill R.'},
  {id:'ch6', channel:6, label:'Subwoofer 1',  phase:'SUB', type:'measure', hint:'Sub — flat target. Play both Line Out G+H (they sum mono).'},
];

// ── STATE ─────────────────────────────────────────────────────────────────────
// Level matching channel definitions — passband for in-band SPL averaging
const LEVEL_CHANNELS = [
  {on:2, name:'Front L Low',  amp:'AMP Out C', flo:200,  fhi:1600, isRef:true,  note:'Reference channel — others balanced to this'},
  {on:3, name:'Front R Low',  amp:'AMP Out D', flo:200,  fhi:1600, isRef:false, note:'Match to L midbass'},
  {on:0, name:'Front L High', amp:'AMP Out A', flo:3000, fhi:10000,isRef:false, note:'Match tweeter to midbass SPL in overlap'},
  {on:1, name:'Front R High', amp:'AMP Out B', flo:3000, fhi:10000,isRef:false, note:'Match to L tweeter'},
  {on:4, name:'Rear L Full',  amp:'AMP Out E', flo:300,  fhi:2000, isRef:false, note:'Rear fill — set 10–15 dB below front'},
  {on:5, name:'Rear R Full',  amp:'AMP Out F', flo:300,  fhi:2000, isRef:false, note:'Match to rear L'},
  {on:6, name:'Subwoofer 1',  amp:'Line Out G', flo:40,  fhi:80,   isRef:false, note:'Sub — matched to midbass as a neutral start, then add bass lift by ear'},
];

// Offset map for level matching. Rear fill sits ~10 dB below the front stage;
// sub and front drivers are matched flat to the midbass reference.
const LEVEL_OFFSET = {0:0, 1:0, 2:0, 3:0, 4:-10, 5:-10, 6:0, 7:0};
function levelOffset(on){ return LEVEL_OFFSET[on]||0; }

// ── L/R BALANCE CAP ───────────────────────────────────────────────────────────
// Matching steady-state SPL at a single (off-centre) seat over-corrects L/R: the
// near-side speakers read louder partly from boundary/early-reflection gain that
// the RMS lumps in with direct sound, so equalising at the mic cuts the near
// side's DIRECT level and collapses the image toward the far side. Real L/R
// DRIVER mismatch is ~1-2 dB; anything past a few dB is geometry, which belongs
// to TIME ALIGNMENT (delay the near speaker), not gain. So we cap how far gain
// alone may spread the two sides of a pair and flag the rest.
const LR_BALANCE_CAP_DB = 3;
// Right-side channels whose level is balanced against their left partner.
const LR_RIGHT_SIDE = new Set([1,3,5]);

// Total Vol change desired for a channel from its as-measured baseline (before
// subtracting whatever's already been applied). Null if not yet read.
function fullLevelTarget(on, refSpl){
  const r = ST.levelReadings[on];
  if(!r || r.spl===undefined || refSpl===null || refSpl===undefined) return null;
  return refSpl - r.spl + levelOffset(on);
}
// The trim to write for a channel, with the L/R spread clamped to the cap.
// Returns {trim, target, capped, residual}: trim is relative to current Vol
// (i.e. minus already-applied); residual is the un-applied geometry portion
// (negative = a cut we declined to make) to hand off to time alignment.
function levelTrimFor(on, refSpl){
  const r = ST.levelReadings[on];
  if(!r) return null;
  let target = fullLevelTarget(on, refSpl);
  if(target===null) return null;
  let capped=false, residual=0;
  if(LR_RIGHT_SIDE.has(on)){
    const partner = CH_PAIR[on];
    const pt = partner!==undefined ? fullLevelTarget(partner, refSpl) : null;
    if(pt!==null){
      const lo=pt-LR_BALANCE_CAP_DB, hi=pt+LR_BALANCE_CAP_DB;
      if(target<lo){ residual=target-lo; target=lo; capped=true; }
      else if(target>hi){ residual=target-hi; target=hi; capped=true; }
    }
  }
  return { trim: target-(r._appliedTrim||0), target, capped, residual };
}

// Max boost REW is allowed per filter. Cuts are left unlimited.
const MAX_BOOST_DB = 3;

function fmtHz(h){ h=Number(h); return h>=1000 ? (h/1000).toFixed(h>=10000?0:1)+' kHz' : Math.round(h)+' Hz'; }

// How many PEQ slots this channel has in the .afpx (free slots + existing PK
// bands we repurpose). HP/LP crossover filters don't count.
function peqSlotCount(on){
  if(!ST.xml) return null;
  try{
    const oc=new DOMParser().parseFromString(ST.xml,'text/xml').querySelector(`OC[ON="${on}"]`);
    if(!oc) return null;
    return [...oc.querySelectorAll('Fil')].filter(f=>['1','17'].includes(f.getAttribute('T'))).length;
  }catch(_){ return null; }
}

// Flag filters that are likely to sound bad or won't fit the channel.
function filterWarnings(filters, slotCount, chOn){
  const w=[];
  // Rear fill needing repeated deep carving above ~800 Hz is a crossover
  // problem, not an EQ problem -- the driver's upper-mids are hot at the seat.
  if(chOn!=null && CH_ROLE[chOn]==='rear'){
    const lp=effectiveBand(chOn).lp;
    const deep=filters.filter(f=>Number(f.gain)<=-8 && Number(f.freq)>800);
    if(deep.length>=2 && lp>1500){
      w.push({lvl:'warn', msg:`Rear fill needs ${deep.length} cuts of 8 dB+ above 800 Hz — rather than carving deep notches, lowering this channel's low-pass crossover (currently ${lp} Hz) to ~1000–1200 Hz in PC-Tool is usually cleaner. Rear fill only adds ambience; it doesn't need upper-mids.`});
    }
  }
  if(slotCount!=null && filters.length>slotCount){
    w.push({lvl:'warn', msg:`The matcher generated ${filters.length} filters but this channel only has ${slotCount} PEQ slots — kept the ${slotCount} largest-gain bands, dropped the ${filters.length-slotCount} smallest (greyed out below).`});
  }
  filters.forEach(f=>{
    const g=Number(f.gain), q=Number(f.q), hz=Number(f.freq);
    if(g>MAX_BOOST_DB+0.05){
      w.push({lvl:'warn', msg:`+${g.toFixed(1)} dB boost at ${fmtHz(hz)} is above the +${MAX_BOOST_DB} dB cap — large boosts ring and eat amp headroom.`});
    } else if(g>0 && q>=4){
      w.push({lvl:'tip', msg:`Narrow boost at ${fmtHz(hz)} (Q ${q.toFixed(1)}, +${g.toFixed(1)} dB) — narrow boosts tend to ring; widening or skipping it usually sounds more natural.`});
    }
    if(g<0 && q>=8){
      w.push({lvl:'tip', msg:`Very sharp cut at ${fmtHz(hz)} (Q ${q.toFixed(1)}, ${g.toFixed(1)} dB) — this may be chasing a cabin null that shifts with mic position, so it might not be audible or stable. Fine to keep if it's a known driver resonance.`});
    }
    if(g<-12){
      w.push({lvl:'tip', msg:`Deep cut at ${fmtHz(hz)} (${g.toFixed(1)} dB) — if this is flattening a whole off-axis passband rather than one narrow resonance, lowering this driver's crossover is usually cleaner than carving a deep notch.`});
    }
  });
  return w;
}

// ── CROSSOVER / EQ-MATCH BANDS ────────────────────────────────────────────────
// The EQ-match band is the frequency range REW generates filters over for a
// channel. We never change the actual crossover -- we just read it so the match
// only covers the band the driver actually plays.
//   HP crossover = filter T='16', LP = T='15'; freq in F, active when slope G<0.
function detectCrossover(on){
  if(!ST.xml) return {hp:null, lp:null};
  try{
    const oc=new DOMParser().parseFromString(ST.xml,'text/xml').querySelector(`OC[ON="${on}"]`);
    if(!oc) return {hp:null, lp:null};
    const fils=[...oc.querySelectorAll('Fil')];
    const hp=fils.find(f=>f.getAttribute('T')==='16');
    const lp=fils.find(f=>f.getAttribute('T')==='15');
    const hpA=hp&&parseFloat(hp.getAttribute('G')||0)<0;
    const lpA=lp&&parseFloat(lp.getAttribute('G')||0)<0;
    return {
      hp: hpA?Math.round(parseFloat(hp.getAttribute('F'))):null,
      lp: lpA?Math.round(parseFloat(lp.getAttribute('F'))):null,
    };
  }catch(_){ return {hp:null, lp:null}; }
}

// Effective EQ-match band for a channel.
// Priority: explicit user override > crossover read from the loaded .afpx > role default.
function effectiveBand(on){
  const role=CH_ROLE[on]||'midbass';
  const def=ROLE_TARGET[role]||ROLE_TARGET.midbass;
  const ov=ST.bandOverride[on]||{};
  const det=detectCrossover(on);
  const hp = ov.hp!=null ? ov.hp : (det.hp!=null ? det.hp : (def.hpHz||20));
  const lp = ov.lp!=null ? ov.lp : (det.lp!=null ? det.lp : (def.lpHz||20000));
  return {hp, lp, src:{
    hp: ov.hp!=null?'override':det.hp!=null?'afpx':'default',
    lp: ov.lp!=null?'override':det.lp!=null?'afpx':'default',
  }};
}

function setBand(on, which, val){
  const n=parseFloat(val);
  ST.bandOverride[on]=ST.bandOverride[on]||{};
  if(val===''||isNaN(n)) delete ST.bandOverride[on][which];
  else ST.bandOverride[on][which]=Math.round(n);
  if(!Object.keys(ST.bandOverride[on]).length) delete ST.bandOverride[on];
  saveSession();
}

function resetBands(){
  ST.bandOverride={};
  saveSession();
  renderSetupStep();
}

const ST = {
  connected: false,
  bridgeBase: 'http://127.0.0.1:8765',
  currentStep: 0,
  stepState: Object.fromEntries([...STEPS,...EQ_CHANNELS].map(s=>[s.id,{status:'pending',uuid:null,filters:[],frPts:null,eqFrPts:null}])),
  xml: null,
  xmlHeader: null,
  afpxName: '',
  targetCurve: null,
  targetPath: '',      // full disk path to the target .txt -- pushed to REW's house curve on every EQ match
  bandOverride: {},    // channel -> {hp, lp} user overrides of the EQ-match band
  measSnapshot: [],
  splPoll: null,
  watchPoll: null,
  // level matching state
  levelReadings: {},   // on -> {spl, peak, uuid, trim}
  levelRef: null,      // reference SPL (midbass L)
  levelPoll: null,
  levelActiveOn: null, // which channel is currently being monitored live
  lrCorrection: false, // opt-in: fold small L/R balance correction bands into each channel's filters
  subMirrored: false,  // Subwoofer 2 (Line Out H) has been mirrored from Subwoofer 1
  // time alignment state -- on -> distance to ear in cm
  taDistances: {},
  // how level measurements were captured: 'sweep' (single-point) or 'mmm' (moving
  // mic / RTA). Controls FR smoothing + trimmed-mean aggressiveness.
  levelMethod: 'sweep',
  // combined-pair cancellation checks (Verify step) -- pairId -> {points, title, capturedAt}
  combinedChecks: {},
  // ── REW-LESS MODE ──────────────────────────────────────────────────────────
  rewless: true,        // capture via in-app log sweep + match in JS, no REW
  calCurve: null,       // {points:[[f,dB]], sensFactor, serno, path} from /cal/load
  inDevice: null,       // UMIK-1 audio input device index
  outDevice: null,      // output device feeding the DSP
  sweepDur: 3.0,        // log-sweep length (s)
  sweepGain: 0.5,       // playback level 0..1 (0.5 = −6 dBFS; full-scale is too loud/clips)
  _devices: null,       // cached /sd/devices list (not persisted)
};

// ── SESSION PERSISTENCE ────────────────────────────────────────────────────────
const SESSION_KEY='sqTuningSession';

function saveSession(){
  try{
    localStorage.setItem(SESSION_KEY, JSON.stringify({
      currentStep: ST.currentStep,
      stepState: ST.stepState,
      xml: ST.xml,
      xmlHeader: ST.xmlHeader,
      afpxName: ST.afpxName,
      targetCurve: ST.targetCurve,
      targetPath: ST.targetPath,
      levelReadings: ST.levelReadings,
      bandOverride: ST.bandOverride,
      lrCorrection: ST.lrCorrection,
      subMirrored: ST.subMirrored,
      taDistances: ST.taDistances,
      levelMethod: ST.levelMethod,
      combinedChecks: ST.combinedChecks,
      rewless: ST.rewless,
      calCurve: ST.calCurve,
      inDevice: ST.inDevice,
      outDevice: ST.outDevice,
      sweepDur: ST.sweepDur,
      sweepGain: ST.sweepGain,
      savedAt: Date.now(),
    }));
  }catch(e){ /* localStorage full/unavailable -- not critical */ }
}

function loadSessionFromStorage(){
  let raw;
  try{ raw=localStorage.getItem(SESSION_KEY); }catch(e){ return; }
  if(!raw) return;
  try{
    const d=JSON.parse(raw);
    if(d.stepState){
      ST.stepState=d.stepState;
      // fill in any steps added since this session was saved
      [...STEPS,...EQ_CHANNELS].forEach(s=>{ if(!ST.stepState[s.id]) ST.stepState[s.id]={status:'pending',uuid:null,filters:[],frPts:null,eqFrPts:null}; });
    }
    if(typeof d.currentStep==='number') ST.currentStep=d.currentStep;
    if(d.xml){
      ST.xml=d.xml; ST.xmlHeader=d.xmlHeader; ST.afpxName=d.afpxName||'';
      const nameEl=document.getElementById('afpxName');
      if(nameEl) nameEl.textContent=(ST.afpxName||'restored .afpx')+' (restored)';
    }
    if(d.targetCurve) ST.targetCurve=d.targetCurve;
    if(typeof d.targetPath==='string') ST.targetPath=d.targetPath;
    if(d.levelReadings) ST.levelReadings=d.levelReadings;
    if(d.bandOverride) ST.bandOverride=d.bandOverride;
    if(typeof d.lrCorrection==='boolean') ST.lrCorrection=d.lrCorrection;
    if(typeof d.subMirrored==='boolean') ST.subMirrored=d.subMirrored;
    if(d.taDistances) ST.taDistances=d.taDistances;
    if(typeof d.levelMethod==='string') ST.levelMethod=d.levelMethod;
    if(d.combinedChecks) ST.combinedChecks=d.combinedChecks;
    if(typeof d.rewless==='boolean') ST.rewless=d.rewless;
    if(d.calCurve) ST.calCurve=d.calCurve;
    if(typeof d.inDevice==='number') ST.inDevice=d.inDevice;
    if(typeof d.outDevice==='number') ST.outDevice=d.outDevice;
    if(typeof d.sweepDur==='number') ST.sweepDur=d.sweepDur;
    if(typeof d.sweepGain==='number') ST.sweepGain=d.sweepGain;
    toast('Restored saved session from '+new Date(d.savedAt||Date.now()).toLocaleString(),'ok');
  }catch(e){ /* corrupted -- ignore and start fresh */ }
}

function clearSession(){
  if(!confirm('Clear saved progress and start over? This cannot be undone.')) return;
  try{ localStorage.removeItem(SESSION_KEY); }catch(e){}
  // Reset in-memory state directly rather than reloading -- if this page was
  // opened from an exported standalone session (embedded data baked into the
  // HTML), a reload would just re-load that embedded session and undo the reset.
  ST.currentStep = 0;
  ST.stepState = Object.fromEntries([...STEPS,...EQ_CHANNELS].map(s=>[s.id,{status:'pending',uuid:null,filters:[],frPts:null,eqFrPts:null}]));
  ST.xml = null;
  ST.xmlHeader = null;
  ST.afpxName = '';
  ST.targetCurve = null;
  ST.targetPath = '';
  ST.bandOverride = {};
  ST.levelReadings = {};
  ST.levelRef = null;
  ST.lrCorrection = false;
  ST.subMirrored = false;
  ST.combinedChecks = {};
  const nameEl=document.getElementById('afpxName');
  if(nameEl) nameEl.textContent='';
  renderRail();
  renderStep(ST.currentStep);
  toast('Session reset — start from scratch','ok');
}

// ── SAVE / LOAD SESSION AS STANDALONE HTML ────────────────────────────────────
// Bakes the current session data (measurements, filters, loaded .afpx, level
// readings, target curve) into a copy of this page. Opening that copy restores
// everything -- charts, filter tables, report -- without needing the bridge or
// REW running, so it can be reviewed or handed off and re-loaded later to
// pick up where you left off.
function exportSessionHtml(){
  const data={
    currentStep: ST.currentStep,
    stepState: ST.stepState,
    xml: ST.xml,
    xmlHeader: ST.xmlHeader,
    afpxName: ST.afpxName,
    targetCurve: ST.targetCurve,
    targetPath: ST.targetPath,
    levelReadings: ST.levelReadings,
    bandOverride: ST.bandOverride,
    lrCorrection: ST.lrCorrection,
    subMirrored: ST.subMirrored,
    taDistances: ST.taDistances,
    combinedChecks: ST.combinedChecks,
    levelMethod: ST.levelMethod,
    savedAt: Date.now(),
  };
  const json=JSON.stringify(data).replace(/</g,'\\u003c');
  // Build via DOM cloning (not string/regex munging) so nothing in this page's
  // own script source can confuse an HTML-level search-and-replace and
  // truncate the output.
  const docClone=document.cloneNode(true);
  const old=docClone.getElementById('embeddedSession');
  if(old) old.remove();
  const scriptEl=docClone.createElement('script');
  scriptEl.id='embeddedSession';
  scriptEl.type='application/json';
  scriptEl.textContent=json;
  docClone.body.appendChild(scriptEl);
  const html='<!DOCTYPE html>\n'+docClone.documentElement.outerHTML;
  const blob=new Blob([html],{type:'text/html'});
  const a=document.createElement('a');
  a.href=URL.createObjectURL(blob);
  const dateStr=new Date().toISOString().slice(0,10);
  a.download=(ST.afpxName||'tuning-session').replace(/\.afpx$/i,'')+`_session_${dateStr}.html`;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(a.href);
  toast('Session saved as HTML — open that file later to view or continue this session','ok');
}

// Returns true if an embedded session was found and loaded.
function loadEmbeddedSession(){
  const el=document.getElementById('embeddedSession');
  if(!el) return false;
  try{
    const d=JSON.parse(el.textContent);
    if(d.stepState){
      ST.stepState=d.stepState;
      [...STEPS,...EQ_CHANNELS].forEach(s=>{ if(!ST.stepState[s.id]) ST.stepState[s.id]={status:'pending',uuid:null,filters:[],frPts:null,eqFrPts:null}; });
    }
    if(typeof d.currentStep==='number') ST.currentStep=d.currentStep;
    if(d.xml){
      ST.xml=d.xml; ST.xmlHeader=d.xmlHeader; ST.afpxName=d.afpxName||'';
      const nameEl=document.getElementById('afpxName');
      if(nameEl) nameEl.textContent=(ST.afpxName||'.afpx')+' (from saved session)';
    }
    if(d.targetCurve) ST.targetCurve=d.targetCurve;
    if(typeof d.targetPath==='string') ST.targetPath=d.targetPath;
    if(d.levelReadings) ST.levelReadings=d.levelReadings;
    if(d.bandOverride) ST.bandOverride=d.bandOverride;
    if(typeof d.lrCorrection==='boolean') ST.lrCorrection=d.lrCorrection;
    if(typeof d.subMirrored==='boolean') ST.subMirrored=d.subMirrored;
    if(d.taDistances) ST.taDistances=d.taDistances;
    if(typeof d.levelMethod==='string') ST.levelMethod=d.levelMethod;
    if(d.combinedChecks) ST.combinedChecks=d.combinedChecks;
    saveSession();
    toast('Loaded saved tuning session from '+new Date(d.savedAt||Date.now()).toLocaleString(),'ok');
    return true;
  }catch(e){ return false; }
}

window.addEventListener('beforeunload', saveSession);
setInterval(saveSession, 5000);

function bridge(path,opts={}){
  const base=`http://127.0.0.1:${document.getElementById('bridgePort').value||8765}`;
  return fetch(base+path,{...opts,headers:{'Content-Type':'application/json',...(opts.headers||{})}});
}

// ── CONNECTION ────────────────────────────────────────────────────────────────
async function connect(){
  if(ST.rewless) return connectBridge();   // no REW in rewless mode — talk to the bridge
  const dot=document.getElementById('connDot');
  const lbl=document.getElementById('connLbl');
  dot.className='conn-dot'; lbl.textContent='Connecting…';

  // Retry up to 3 times — bridge may still be starting
  let lastErr='';
  for(let attempt=0; attempt<3; attempt++){
    if(attempt>0) await new Promise(r=>setTimeout(r,800));
    try{
      const r=await bridge('/rew/status');
      if(!r.ok){
        lastErr=`Bridge returned HTTP ${r.status} — check rew_bridge.py is running`;
        continue;
      }
      const d=await r.json();
      if(d.connected){
        ST.connected=true;
        dot.className='conn-dot live';
        lbl.textContent='REW connected';
        const ver=d.rew?.version||d.rew?.rewVersion||'';
        toast('Connected to REW'+(ver?' v'+ver:''),'ok');
        renderRail();
        renderStep(ST.currentStep);
        return;
      } else {
        // Bridge is running but REW API isn't responding
        const rewStatus = d.rewHttpStatus;
        if(rewStatus===404){
          lastErr='REW API returned 404 -- make sure you are running REW v5.40 beta or later with the API enabled (Preferences -> API -> Start server)';
        } else if(rewStatus===503){
          lastErr='REW is not running or the API server is not started. Open REW -> Preferences -> API -> Start server';
        } else {
          lastErr=d.error||'REW API not responding -- open REW -> Preferences -> API -> Start server';
        }
        break;
      }
    }catch(e){
      if(e.name==='TypeError'&&e.message.includes('fetch')){
        lastErr=`Bridge not reachable on port ${document.getElementById('bridgePort').value||8765} — is rew_bridge.py running?`;
      } else {
        lastErr=e.message;
      }
    }
  }
  ST.connected=false;
  dot.className='conn-dot err';
  lbl.textContent='Disconnected';
  toast(lastErr,'err');
}

// ── AFPX FILE ─────────────────────────────────────────────────────────────────
function loadAfpx(inp){
  const file=inp.files[0]; if(!file) return;
  const reader=new FileReader();
  reader.onload=e=>{
    try{
      const bytes=new Uint8Array(e.target.result);
      if(typeof pako==='undefined'){toast('Load pako first or use the AFPX editor to load','err');return;}
      const raw=pako.inflate(bytes.slice(4));
      ST.xml=new TextDecoder().decode(raw);
      ST.xmlHeader=Array.from(bytes.slice(0,4));
      ST.afpxName=file.name;
      document.getElementById('afpxName').textContent=file.name;
      // Trims/mirroring baked into a previously-loaded file don't carry over to
      // this one, so any "already applied" tracking must reset.
      Object.values(ST.levelReadings).forEach(r=>{ delete r._appliedTrim; });
      ST.subMirrored=false;
      toast('Loaded '+file.name,'ok');
      saveSession();
      // Re-render current step so any status indicators update
      renderStep(ST.currentStep);
    }catch(ex){toast('Parse failed: '+ex.message,'err');}
  };
  reader.readAsArrayBuffer(file);
}

// ── RAIL ──────────────────────────────────────────────────────────────────────
function renderRail(){
  const rail=document.getElementById('srail');
  rail.innerHTML='';
  let lastPhase='';
  STEPS.forEach((step,i)=>{
    if(step.phase!==lastPhase){
      const s=document.createElement('div');
      s.className='s-section';s.textContent=step.phase;
      rail.appendChild(s); lastPhase=step.phase;
    }
    const ss=ST.stepState[step.id];
    const isEq=step.type==='eq';
    const isDone=isEq?EQ_CHANNELS.every(c=>ST.stepState[c.id].status==='done'):ss.status==='done';
    const isActive=i===ST.currentStep;
    const node=document.createElement('div');
    node.className=`snode${isActive?' active':''}${isDone?' done':''}`;
    node.dataset.i=i;
    const chLabel=step.channel!==null?AMP_NAMES[step.channel]||'':'';
    let statusTxt=isDone?'✓ Done':ss.status==='running'?'⟳ Running':'';
    if(isEq){ const d=EQ_CHANNELS.filter(c=>ST.stepState[c.id].status==='done').length; statusTxt=isDone?'✓ Done':d?`${d}/${EQ_CHANNELS.length}`:''; }
    node.innerHTML=`<div class="sn-dot"></div><div class="sn-info"><div class="sn-ch">${chLabel}</div><div class="sn-name">${step.label}</div><div class="sn-status" style="color:${isDone?'var(--grn)':'var(--ink3)'}">${statusTxt}</div></div>`;
    node.addEventListener('click',()=>{ST.currentStep=i;saveSession();renderRail();renderStep(i);});
    rail.appendChild(node);
  });
  // spacer + export
  const sp=document.createElement('div');sp.className='rail-spacer';rail.appendChild(sp);
  const ft=document.createElement('div');ft.className='rail-foot';
  const hasFilters=Object.values(ST.stepState).some(s=>s.filters&&s.filters.length);
  ft.innerHTML=`<button class="export-btn" onclick="exportAfpx()" ${!ST.xml||!hasFilters?'disabled':''}>Export .afpx</button>`;
  rail.appendChild(ft);
}

// ── STEP RENDERER ─────────────────────────────────────────────────────────────
function renderStep(i){
  const step=STEPS[i];
  const ss=ST.stepState[step.id];
  // Progress is counted over the canonical work items: the non-channel steps plus
  // each EQ channel (which live in stepState but not in STEPS).
  const progIds=['setup','levels','timealign',...EQ_CHANNELS.map(c=>c.id),'sum'];
  const total=progIds.length;
  const done=progIds.filter(id=>ST.stepState[id]&&ST.stepState[id].status==='done').length;

  // header
  document.getElementById('stepHdr').innerHTML=`
<div class="step-eyebrow">${step.phase} · Step ${i+1} of ${total}</div>
<div class="step-title">${step.label}</div>
<div class="step-desc">${step.desc}</div>
<div class="step-progress">
  <div class="prog-bar"><div class="prog-fill" style="width:${Math.round(done/total*100)}%"></div></div>
  <div class="prog-lbl">${done}/${total} complete</div>
</div>`;

  if(step.type==='setup') { renderSetupStep(); return; }
  if(step.type==='levels') { renderLevelStep(); return; }
  if(step.type==='timealign') { renderTimeAlignStep(); return; }
  if(step.type==='eq') { renderEqStep(); return; }
  if(step.type==='verify') { renderVerifyStep(); return; }
  renderMeasureStep(step, ss, i);
}

function renderSetupStep(){
  const rewOk=ST.connected;
  const afpxOk=!!ST.xml;
  document.getElementById('stepBody').innerHTML=`
<div class="step-main">
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">01</div><div class="inst-title-txt">${ST.rewless?'Start the bridge and connect':'Start REW with API enabled'}</div></div>
    <div class="inst-body">${ST.rewless
      ? `Run <code>Launch Tuning Tools.bat</code> (it starts <code>bridge.py</code>), then click <em>Connect</em>. No external measurement app needed — this build measures and matches in-app.<br>
      The bridge runs on <code>localhost:${(document.getElementById('bridgePort')?.value)||8765}</code>.
      <div class="indent">Your UMIK-1 cal file and audio devices are set on the <em>EQ all drivers</em> step.</div>`
      : `Open REW → <em>Preferences</em> → <em>API</em> tab → click <em>Start server</em>.<br>
      The API runs on <code>localhost:4735</code> by default. Leave it running throughout the session.
      <div class="indent">UMIK-1 cal file must be loaded in REW → Preferences → Soundcard → Cal files</div>`}
    </div>
    <div class="inst-actions">
      <div style="display:flex;align-items:center;gap:7px">
        <div class="conn-dot ${rewOk?'live':''}"></div>
        <span style="font-family:'IBM Plex Mono';font-size:11px;color:${rewOk?'var(--grn)':'var(--ink3)'}">${rewOk?(ST.rewless?'Bridge connected':'REW connected'):'Not connected yet'}</span>
      </div>
      ${!rewOk?'<button class="btn prim" onclick="connect()">Connect now</button>':''}
    </div>
  </div>
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">02</div><div class="inst-title-txt">Load your current .afpx tune file</div></div>
    <div class="inst-body">Click <em>Load .afpx</em> in the top bar. Your crossovers, delays and levels are preserved — only the PEQ bands for each channel will be updated as we measure.
      <div class="indent">If you don't have one yet, you can skip this and export a new one after tuning.</div>
    </div>
    <div class="inst-actions">
      <div style="display:flex;align-items:center;gap:7px">
        <div class="conn-dot ${ST.xml?'live':''}"></div>
        <span style="font-family:'IBM Plex Mono';font-size:11px;color:${ST.xml?'var(--grn)':'var(--ink3)'}">${ST.xml?ST.afpxName+' loaded':'No file loaded — click Load .afpx above'}</span>
      </div>
    </div>
  </div>
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">03</div><div class="inst-title-txt">Target curve</div></div>
    <div class="inst-body">Enter the full path to your target <code>.txt</code> on disk and click <em>Load &amp; set target</em>. The bridge reads the file so the app overlays it on every chart, suggests touch-up filters, <em>and</em> aims the in-app matcher at it — every channel is EQ'd toward this curve.
      <div class="inst-actions" style="padding:8px 0 0;border:none">
        <input type="text" id="tcPath" value="${(ST.targetPath||'').replace(/"/g,'&quot;')}" placeholder="C:\\Users\\Adroit\\Downloads\\YourTargetCurve.txt" spellcheck="false"
          oninput="ST.targetPath=this.value.trim();saveSession();"
          style="flex:1;min-width:280px;background:var(--bg2);border:1px solid var(--line);color:var(--ink);border-radius:4px;padding:5px 8px;font-family:'IBM Plex Mono';font-size:11px">
        <button class="btn" onclick="browseTargetFile()">Browse…</button>
        <button class="btn prim" onclick="loadAndSetTarget()">Load &amp; set target</button>
      </div>
      <div style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink3);margin-top:6px" id="tcStatus">${ST.targetCurve?`Target loaded (${ST.targetCurve.length} pts)`:'No target loaded'}</div>
      <div class="indent" style="margin-top:8px">A target is required for matching — every channel is EQ'd toward it. Bridge not running yet? You can still load a <code>.txt</code> straight into the browser for the chart overlay: <button class="btn" onclick="document.getElementById('tcIn').click()">Load .txt for charts only</button>
        <input type="file" id="tcIn" style="display:none" accept=".txt" onchange="loadTargetFile(this)">
      </div>
    </div>
  </div>
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">04</div><div class="inst-title-txt">Measurement checklist — check before you start measuring</div></div>
    <div class="inst-body">These matter more than anything in this app. Wrong levels or a moved mic will give every channel a different reference and the EQ won't add up correctly.
      <div class="indent">
        <em>One-time:</em><br>
        • Load your UMIK-1's own cal <code>.txt</code> on the EQ step (with your mic's serial number, 0° or 90° to match how it's mounted)<br>
        • Pick the input (UMIK-1) and output (to DSP) devices on the EQ step and don't change them mid-session
      </div>
      <div class="indent">
        <em>Every measurement:</em><br>
        • Solo only the driver under test in PC-Tool before sweeping it<br>
        • Start the sweep <em>Level</em> low (0.5) and raise only if the captured curve is noisy — never let it clip<br>
        • Tweeters are far more sensitive than midbass/sub at the same DSP gain — watch the live meter, aim around −6 to −3 dBFS, never clipping
      </div>
      <div class="indent">
        <em>Environment — keep these IDENTICAL across all 7 channels:</em><br>
        • Mic position, height and orientation (driver's seat, ear height)<br>
        • Don't touch Windows volume/mixer — let the DSP be the only gain control<br>
        • Decide engine on or off once, and stick with it for the whole session
      </div>
    </div>
  </div>
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">05</div><div class="inst-title-txt">Crossover / EQ-match bands per channel</div></div>
    <div class="inst-body">This is the frequency range the app generates EQ over for each driver — it does <em>not</em> change your crossovers, just where EQ is applied. ${ST.xml?`Auto-filled from the crossovers in <strong>${ST.afpxName}</strong> where set.`:`Load your .afpx and these auto-fill from your crossovers.`} Edit any value to override; leave blank to fall back to the detected/default.
      <table class="band-table" style="width:100%;margin-top:10px;border-collapse:collapse">
        <thead><tr style="text-align:left;font-family:'IBM Plex Mono';font-size:9px;letter-spacing:.1em;text-transform:uppercase;color:var(--ink3)">
          <th style="padding:4px 6px">Channel</th><th style="padding:4px 6px">High-pass (Hz)</th><th style="padding:4px 6px">Low-pass (Hz)</th><th style="padding:4px 6px">Source</th>
        </tr></thead>
        <tbody>
        ${EQ_CHANNELS.map(s=>{
          const b=effectiveBand(s.channel);
          const srcColor=x=>x==='afpx'?'var(--grn)':x==='override'?'var(--amber)':'var(--ink3)';
          const srcLbl = b.src.hp==='override'||b.src.lp==='override'?'override':b.src.hp==='afpx'||b.src.lp==='afpx'?'.afpx':'default';
          return `<tr style="border-top:1px solid var(--line)">
            <td style="padding:5px 6px;font-size:12px">${CH_NAMES[s.channel]}</td>
            <td style="padding:5px 6px"><input type="number" value="${b.hp}" min="10" max="20000" oninput="setBand(${s.channel},'hp',this.value)" style="width:80px;background:var(--bg2);border:1px solid var(--line);color:var(--ink1);border-radius:4px;padding:3px 6px;font-family:'IBM Plex Mono';font-size:12px"></td>
            <td style="padding:5px 6px"><input type="number" value="${b.lp}" min="20" max="25000" oninput="setBand(${s.channel},'lp',this.value)" style="width:80px;background:var(--bg2);border:1px solid var(--line);color:var(--ink1);border-radius:4px;padding:3px 6px;font-family:'IBM Plex Mono';font-size:12px"></td>
            <td style="padding:5px 6px;font-family:'IBM Plex Mono';font-size:10px;color:${srcColor(srcLbl==='override'?'override':srcLbl==='.afpx'?'afpx':'default')}">${srcLbl}</td>
          </tr>`;
        }).join('')}
        </tbody>
      </table>
      <div style="margin-top:8px"><button class="btn sm" onclick="resetBands()">Reset all to detected / default</button></div>
    </div>
  </div>
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">06</div><div class="inst-title-txt">L/R balance correction (optional)</div></div>
    <div class="inst-body">
      <label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer">
        <input type="checkbox" ${ST.lrCorrection?'checked':''} onchange="ST.lrCorrection=this.checked;saveSession();" style="margin-top:3px">
        <span>Once both sides of a pair are measured, fold up to 2 small extra PEQ bands into the second-measured channel that nudge it halfway toward its L/R partner — for a more centred, stable image.
          <div class="indent">Works on the <em>residual</em> mismatch left <em>after</em> each side is target-matched (not the raw difference, which target-matching already handles — so it won't double-correct). Conservative by design: only triggers on residual shape differences &gt;3 dB, half-correction only, and the same +${MAX_BOOST_DB} dB boost cap (cuts unlimited) as everything else. Off by default — a real cabin is asymmetric, and this is a small nudge, not a forced match. Re-measure the second side after enabling to apply it.</div>
        </span>
      </label>
    </div>
  </div>
  <div class="note tip" style="margin-top:4px">
    <b>How this session works:</b> Each step tells you exactly what to solo in PC-Tool. On the EQ step you click <em>Measure &amp; EQ</em> for a driver — the app sweeps it, mic-corrects with your cal, matches your target, and writes the filters to the .afpx. At the end you export the patched file and load it into PC-Tool.<br><br>
    <b>Restraint by design:</b> The raw match can track the target by stacking many bands — most of them sub-1 dB micro-corrections that add phase smear without changing what you hear. The app keeps only the bands doing audible work: drops the tiny ones, merges clusters of overlapping stacked cuts into one wider band (verified to reproduce the same response), ranks survivors by audibility, and holds rear fill to a light touch. More bands isn't more better.
  </div>
  ${ST.connected&&ST.xml?`<button class="btn prim" style="margin-top:10px" onclick="nextStep()">Start tuning →</button>`:
    !ST.connected?`<div class="note warn" style="margin-top:4px">Connect to the ${ST.rewless?'bridge':'REW'} above first, then load your .afpx file.</div>`:
    `<div class="note warn" style="margin-top:4px">Load your .afpx file above to continue, or click Skip to start without one.</div>
    <button class="btn" style="margin-top:8px" onclick="nextStep()">Skip — start without .afpx</button>`}
</div>`;
}

// ── POLARITY CHECK ────────────────────────────────────────────────────────────
function polarityNote(step, ss){
  const pairCh=CH_PAIR[step.channel];
  if(pairCh===undefined){
    return `<div class="note tip">Polarity (this channel): <strong>${ss.polarity}</strong></div>`;
  }
  const pairSs=ST.stepState['ch'+pairCh]||null;
  if(!pairSs||!pairSs.polarity){
    return `<div class="note tip">Polarity (this channel): <strong>${ss.polarity}</strong> — will compare to ${CH_NAMES[pairCh]} once that channel is measured.</div>`;
  }
  if(pairSs.polarity===ss.polarity){
    return `<div class="note tip">Polarity check: <strong>${CH_NAMES[step.channel]}</strong> and <strong>${CH_NAMES[pairCh]}</strong> both <strong>${ss.polarity}</strong> — looks good.</div>`;
  }
  return `<div class="note warn">⚠ Polarity mismatch: <strong>${CH_NAMES[step.channel]}</strong> is <strong>${ss.polarity}</strong> but <strong>${CH_NAMES[pairCh]}</strong> is <strong>${pairSs.polarity}</strong>. Double-check the wiring/phase switch on one of these drivers — a flipped polarity between L/R can hurt imaging and cancel bass.</div>`;
}

// ── L/R MATCH ANALYZER ────────────────────────────────────────────────────────
// log-linear interpolation of a [freq,mag] curve at an arbitrary frequency
function interpMag(pts, f){
  if(!pts||pts.length<2) return null;
  if(f<=pts[0][0]) return pts[0][1];
  if(f>=pts[pts.length-1][0]) return pts[pts.length-1][1];
  for(let i=1;i<pts.length;i++){
    if(pts[i][0]>=f){
      const [f0,m0]=pts[i-1],[f1,m1]=pts[i];
      const t=(Math.log10(f)-Math.log10(f0))/(Math.log10(f1)-Math.log10(f0));
      return m0+(m1-m0)*t;
    }
  }
  return pts[pts.length-1][1];
}

// Average level of a [freq,mag] curve over a band, sampled at 1/12-octave
// steps (log-spaced) so the average isn't skewed by REW's denser low-frequency
// point spacing.
function bandAvgDb(pts, flo, fhi){
  if(!pts||pts.length<2) return null;
  const lo=Math.max(flo, pts[0][0]), hi=Math.min(fhi, pts[pts.length-1][0]);
  if(hi<=lo) return null;
  let sum=0,n=0;
  for(let f=lo; f<=hi; f*=Math.pow(2,1/12)){
    const v=interpMag(pts,f);
    if(v!=null){ sum+=v; n++; }
  }
  return n ? sum/n : null;
}

// Find the frequency in [flo,fhi] where `curve` sits furthest ABOVE `target`
// (log-spaced search, 24 steps/octave). Used to suggest a touch-up cut.
// Find the worst remaining bump of (curve - target) in [flo,fhi] and estimate a
// matching Q from its width, so the suggested cut fits the actual feature rather
// than always using a broad Q=2 (which guts a whole region when the bump is
// narrow). `skip` is a list of frequencies already handled by existing touch-up
// bands -- anything within 1/3 octave of one is excluded so repeated calls walk
// to the NEXT bump instead of re-finding the same one.
function findBiggestPeak(curve, target, flo, fhi, skip){
  if(!curve||!target) return null;
  const near=(f)=> (skip||[]).some(s=> Math.abs(Math.log2(f/s)) < 1/3 );
  // residual at a given freq
  const res=(f)=>{ const c=interpMag(curve,f), t=interpMag(target,f); return (c==null||t==null)?null:c-t; };
  let best=null;
  for(let f=flo; f<=fhi; f*=Math.pow(2,1/24)){
    if(near(f)) continue;
    const g=res(f);
    if(g==null) continue;
    if(!best||g>best.gap) best={freq:f, gap:g};
  }
  if(!best) return null;
  // Estimate the bump width: walk out either side until the residual falls 3 dB
  // below the peak residual. Q = centre / (-3 dB bandwidth), clamped to a sane
  // range; if an edge isn't found within an octave the feature is broad/ragged,
  // so fall back to a moderate Q.
  const peak=best.gap, half=peak-3;
  const edge=(dir)=>{
    let prev=best.freq;
    for(let f=best.freq; f>=flo/2 && f<=fhi*2; f*=Math.pow(2, dir/48)){
      const g=res(f);
      if(g==null) break;
      if(g<=half) return f;
      prev=f;
    }
    return null;
  };
  const lo=edge(-1), hi=edge(1);
  let q=2;
  if(lo&&hi){
    const bw=Math.log2(hi/lo);                 // bandwidth in octaves
    if(bw>0) q=Math.max(0.7, Math.min(6, 1/bw)); // Q ≈ 1/octaves (BW-to-Q approx)
  }
  best.q=q;
  return best;
}

// "Help level match" without a fresh SPL pass: each per-channel EQ measurement
// already captured the in-band level at whatever Vol/trim the .afpx had at the
// time, so reuse those frPts as level readings -- same trim math as a live pass.
function estimateLevelsFromSession(){
  let found=0, usedEq=0;
  LEVEL_CHANNELS.forEach(ch=>{
    const ss=ST.stepState['ch'+ch.on];
    const pts=ss&&ss.frPts;
    if(!pts) return;
    const avgRaw = bandAvgDb(pts, ch.flo, ch.fhi);
    if(avgRaw==null) return;
    // Prefer the PREDICTED POST-EQ curve: a raw sweep's in-band average is
    // skewed by any peak the EQ is about to flatten, so it reads the wrong
    // "level". eqFrPts is the level you'll actually hear once EQ is applied.
    // But if the EQ's net effect across this whole matching band is large
    // (e.g. several stacked cuts taming a resonance), eqFrPts reflects that
    // *local* correction rather than the driver's overall output level --
    // using it would have the level-match trim fight the EQ. Fall back to
    // the raw curve in that case.
    const avgEq = (ss.eqFrPts) ? bandAvgDb(ss.eqFrPts, ch.flo, ch.fhi) : null;
    const useEq = avgEq!=null && Math.abs(avgEq-avgRaw)<=8;
    const avg = useEq ? avgEq : avgRaw;
    if(useEq) usedEq++;
    ST.levelReadings[ch.on]={spl:parseFloat(avg.toFixed(2)), peak:null,
      source:useEq?'session (post-EQ)':(avgEq!=null?'session (pre-EQ — EQ shifts this band too much to use)':'session'),
      method:'sweep'};
    found++;
  });
  if(!found){ toast('No per-channel measurements found in this session yet','err'); return; }
  saveSession();
  renderLevelStep();
  toast(`Estimated levels for ${found} channel${found>1?'s':''} from this session's measurements${usedEq?` — ${usedEq} from post-EQ curves (more accurate)`:''}`,'ok');
}

// A loaded target curve is exported from REW at whatever absolute level REW
// happened to be at; a measurement's absolute level depends on input gain/mic
// sensitivity. The two have no real relationship, so overlaying them raw just
// produces a confusing vertical gap. For DISPLAY ONLY, shift a copy of the
// target curve so its average level matches the reference curve's average
// level over their overlapping range -- lines up for SHAPE comparison.
function alignTargetToCurve(target, ref, band){
  if(!target||!ref||ref.length<2) return target;
  const lo = Math.max(band?band.hp:0, target[0][0], ref[0][0]);
  const hi = Math.min(band?band.lp:Infinity, target[target.length-1][0], ref[ref.length-1][0]);
  if(hi<=lo*1.05) return target;
  let sumT=0,sumR=0,n=0;
  for(let f=lo; f<=hi; f*=Math.pow(2,1/12)){
    const vt=interpMag(target,f), vr=interpMag(ref,f);
    if(vt==null||vr==null) continue;
    sumT+=vt; sumR+=vr; n++;
  }
  if(n<3) return target;
  const offset=(sumR/n)-(sumT/n);
  return target.map(([f,v])=>[f, v+offset]);
}

// Core comparison of two response curves across a band. mean = broadband level
// difference (a level-matching issue); shape = the frequency-dependent mismatch
// that smears imaging. Shared by the analyzer and the balance-correction logic.
function lrAnalyze(a, b, band){
  if(!a||!b||a.length<2||b.length<2) return null;
  const lo=Math.max(band.hp, a[0][0], b[0][0]);
  const hi=Math.min(band.lp, a[a.length-1][0], b[b.length-1][0]);
  if(hi<=lo*1.05) return null;
  const deltas=[];
  for(let f=lo; f<=hi; f*=Math.pow(2,1/12)){
    const ma=interpMag(a,f), mb=interpMag(b,f);
    if(ma==null||mb==null) continue;
    deltas.push([f, ma-mb]);
  }
  if(deltas.length<3) return null;
  const mean=deltas.reduce((s,d)=>s+d[1],0)/deltas.length;
  const shape=deltas.map(d=>[d[0], d[1]-mean]);
  const rms=Math.sqrt(shape.reduce((s,d)=>s+d[1]*d[1],0)/shape.length);
  return {lo, hi, deltas, mean, shape, rms};
}

// Compare a channel's response to its L/R counterpart. Returns null until both
// sides are measured. Prefers the PREDICTED POST-EQ curves (eqFrPts) when both
// sides have them -- that's what the finished tune will actually deliver --
// and falls back to the raw sweeps otherwise. basis records which was used.
function lrMatch(on){
  const pairOn=CH_PAIR[on];
  if(pairOn===undefined) return null;
  const sThis=ST.stepState['ch'+on];
  const sPair=ST.stepState['ch'+pairOn];
  if(!sThis||!sPair) return null;
  const useEq = !!(sThis.eqFrPts && sPair.eqFrPts);
  const a = useEq ? sThis.eqFrPts : sThis.frPts;
  const b = useEq ? sPair.eqFrPts : sPair.frPts;
  const an=lrAnalyze(a, b, effectiveBand(on));
  if(!an) return null;
  const {lo, hi, mean, shape, rms}=an;
  // worst diverging bands (>2.5 dB shape deviation), de-duped to ~half-octave
  const worst=[];
  for(const d of [...shape].filter(d=>Math.abs(d[1])>2.5).sort((x,y)=>Math.abs(y[1])-Math.abs(x[1]))){
    if(worst.some(w=>Math.abs(Math.log2(w.f/d[0]))<0.5)) continue;
    worst.push({f:d[0], d:d[1]});
    if(worst.length>=3) break;
  }
  const score=Math.max(0,Math.min(100,Math.round(100 - rms*12)));
  return {on, pairOn, lo, hi, mean, rms, shape, worst, score, a, b, basis: useEq?'eq':'raw'};
}

// ── L/R BALANCE CORRECTION (opt-in) ───────────────────────────────────────────
// When enabled, fold a small corrective EQ into the SECOND-measured channel of a
// pair that nudges it halfway toward its partner, merged into (same slot budget
// as) the normal target-curve filters.
//   Critically, this is computed from the PREDICTED POST-EQ residual, never the
// raw sweeps: both sides have already been target-matched to the same house
// curve, so most of the raw L/R difference is gone by now. Correcting off the
// raw delta would double-correct what target-matching already fixed. We only
// touch the residual the two target matches couldn't equalise (capped boosts,
// dropped/narrow filters, cabin asymmetry). Needs both sides' eqFrPts.
//   Conservative by design: only acts on >3 dB residual shape deviations, max 2
// bands, half-correction only, and respects the same +3 dB boost cap.
function lrCorrectionFilters(on){
  if(!ST.lrCorrection) return [];
  const pairOn=CH_PAIR[on];
  if(pairOn===undefined) return [];
  const sThis=ST.stepState['ch'+on];
  const sPair=ST.stepState['ch'+pairOn];
  if(!sThis?.eqFrPts || !sPair?.eqFrPts) return []; // residual unknown -> don't risk it
  const an=lrAnalyze(sThis.eqFrPts, sPair.eqFrPts, effectiveBand(on));
  if(!an) return [];
  const candidates=an.shape.filter(d=>Math.abs(d[1])>3).sort((x,y)=>Math.abs(y[1])-Math.abs(x[1]));
  const picked=[];
  for(const [f,d] of candidates){
    if(picked.some(p=>Math.abs(Math.log2(p.f/f))<0.5)) continue;
    picked.push({f,d});
    if(picked.length>=2) break;
  }
  return picked.map(p=>{
    let gain=-p.d/2; // half-correction toward the pair channel
    if(gain>MAX_BOOST_DB) gain=MAX_BOOST_DB;
    return {freq:p.f, q:2.5, gain:+gain.toFixed(3), _lrCorrection:true};
  });
}

// ── FILTER DEDUPLICATION ───────────────────────────────────────────────────────
// REW's eq-match (and repeated L/R-correction passes) can return multiple bands
// that target essentially the same frequency/Q/direction -- cascading them just
// stacks their gain and burns extra PEQ slots without adding a real correction.
// Collapse near-duplicates (within ~2% freq, ~15% Q, same gain sign) down to the
// single strongest band in each cluster.
function dedupeFilters(filters){
  if(!filters||filters.length<2) return filters||[];
  const sorted=[...filters].sort((a,b)=>Number(a.freq)-Number(b.freq));
  const out=[];
  for(const f of sorted){
    const freq=Number(f.freq), q=Number(f.q), gain=Number(f.gain);
    const dup=out.find(g=>{
      const gFreq=Number(g.freq), gQ=Number(g.q), gGain=Number(g.gain);
      return Math.sign(gGain)===Math.sign(gain)
        && Math.abs(freq-gFreq)<=Math.max(2,gFreq*0.02)
        && Math.abs(q-gQ)<=Math.max(0.3,gQ*0.15);
    });
    if(dup){
      // keep whichever band in the cluster has the larger correction
      if(Math.abs(gain)>Math.abs(Number(dup.gain))) Object.assign(dup,f);
    } else {
      out.push({...f});
    }
  }
  return out;
}

// ── ANALYTIC PEQ RESPONSE ─────────────────────────────────────────────────────
// Exact magnitude response of an RBJ peaking biquad (what both REW's Generic
// equaliser and the Helix PEQ implement). Cascaded PEQ responses sum in dB, so
// this lets us predict the post-EQ curve from ANY filter set client-side --
// essential once the refinement pass drops/merges bands, because REW's own
// predicted curve still includes every band of its raw match.
function peqGainDb(f, filt){
  const A=Math.pow(10, Number(filt.gain)/40);
  const w0=2*Math.PI*Number(filt.freq)/SR;
  const alpha=Math.sin(w0)/(2*Math.max(0.1,Number(filt.q)));
  const cw=Math.cos(w0);
  const b0=1+alpha*A, b1=-2*cw, b2=1-alpha*A;
  const a0=1+alpha/A, a1=-2*cw, a2=1-alpha/A;
  const w=2*Math.PI*f/SR;
  const c1=Math.cos(w), s1=Math.sin(w), c2=Math.cos(2*w), s2=Math.sin(2*w);
  const nr=b0+b1*c1+b2*c2, ni=b1*s1+b2*s2;
  const dr=a0+a1*c1+a2*c2, di=a1*s1+a2*s2;
  return 10*Math.log10((nr*nr+ni*ni)/(dr*dr+di*di));
}
function filtersGainDb(filters, f){ return (filters||[]).reduce((s,ft)=>s+peqGainDb(f,ft),0); }
function applyEqToCurve(frPts, filters){
  if(!frPts) return null;
  return frPts.map(([f,v])=>[f, v+filtersGainDb(filters,f)]);
}
// Recompute a channel's predicted post-EQ curve from its ACTUAL (refined) filter
// set, so charts, level estimates and L/R logic reflect what's really written.
function recomputePredicted(ss){
  if(ss&&ss.frPts&&ss.filters&&ss.filters.length) ss.eqFrPts=applyEqToCurve(ss.frPts, ss.filters);
}

// ── CLUSTER MERGE ─────────────────────────────────────────────────────────────
// REW often stacks several narrow same-direction cuts within a fraction of an
// octave (e.g. -2.2/572, -13.4/617, -4.6/649 all at Q5). Acoustically that's one
// wider notch -- but as three cascaded filters it triples the phase rotation and
// burns slots. Merge each cluster into ONE fitted band, and only accept the
// merge when the single band provably reproduces the cluster's combined response
// (RMS error < 1.2 dB, max < 2.5 dB over the cluster region). If one band can't
// represent the shape, the originals are kept untouched.
function fitSinglePeq(cluster){
  const f0=Number(cluster[0].freq)/Math.SQRT2;
  const f1=Number(cluster[cluster.length-1].freq)*Math.SQRT2;
  const grid=[]; for(let f=f0; f<=f1; f*=Math.pow(2,1/48)) grid.push(f);
  if(grid.length<8) return null;
  const comb=grid.map(f=>filtersGainDb(cluster,f));
  let pi=0; comb.forEach((v,idx)=>{ if(Math.abs(v)>Math.abs(comb[pi])) pi=idx; });
  const fp=grid[pi], gp=comb[pi];
  if(Math.abs(gp)<0.5) return null;
  // estimate Q from the half-gain width, then refine with a small grid search
  const half=Math.abs(gp)/2;
  let lo=grid[0], hi=grid[grid.length-1];
  for(let k=pi;k>=0;k--){ if(Math.abs(comb[k])<=half){ lo=grid[k]; break; } }
  for(let k=pi;k<grid.length;k++){ if(Math.abs(comb[k])<=half){ hi=grid[k]; break; } }
  let q0=hi>lo ? fp/(hi-lo) : 5; q0=Math.max(0.4,Math.min(8,q0));
  let best=null;
  for(const qc of [q0*0.7,q0*0.85,q0,q0*1.2,q0*1.5]){
    for(const gc of [gp*0.9,gp,gp*1.05]){
      const cand={freq:fp,q:qc,gain:gc};
      let se=0, me=0;
      grid.forEach((f,idx)=>{ const e=peqGainDb(f,cand)-comb[idx]; se+=e*e; me=Math.max(me,Math.abs(e)); });
      const rms=Math.sqrt(se/grid.length);
      if(!best||rms<best.rms) best={cand,rms,me};
    }
  }
  if(best.rms>1.2||best.me>2.5) return null; // shape needs more than one band — keep originals
  return {freq:+best.cand.freq.toFixed(1), q:+best.cand.q.toFixed(3), gain:+best.cand.gain.toFixed(3), _merged:cluster.length};
}
function mergeFilterClusters(filters){
  if(!filters||filters.length<2) return filters||[];
  const sorted=[...filters].sort((a,b)=>Number(a.freq)-Number(b.freq));
  const out=[]; let i=0;
  while(i<sorted.length){
    const cluster=[sorted[i]];
    while(i+1<sorted.length){
      const nxt=sorted[i+1], lastC=cluster[cluster.length-1];
      const sameSign=Math.sign(Number(nxt.gain))===Math.sign(Number(cluster[0].gain));
      const close=Math.log2(Number(nxt.freq)/Number(lastC.freq))<0.45;
      const span=Math.log2(Number(nxt.freq)/Number(cluster[0].freq))<1.2;
      const protectedBand=nxt._lrCorrection||nxt._touchup||lastC._lrCorrection||lastC._touchup;
      const narrowish=Number(nxt.q)>=2&&Number(lastC.q)>=2;
      if(sameSign&&close&&span&&narrowish&&!protectedBand){ cluster.push(nxt); i++; }
      else break;
    }
    i++;
    if(cluster.length<2){ out.push(cluster[0]); continue; }
    const merged=fitSinglePeq(cluster);
    if(merged) out.push(merged); else out.push(...cluster);
  }
  return out;
}

// ── FILTER REFINEMENT (restraint pass) ─────────────────────────────────────────
// REW's raw eq-match tracks the target perfectly by stacking many bands -- most
// of them sub-1 dB micro-corrections or null-chasers that don't change what you
// hear but DO add phase smear and an "over-processed" character. This trims the
// raw set down to the bands that actually do audible work:
//   1. drop anything below a per-role audibility floor (|gain| < minGain)
//   2. cap the band count per role, keeping the largest-|gain| corrections
// Rear fill is held to a deliberately light touch (the app's stated intent that
// the eq-match call alone never enforced). L/R-correction and touch-up bands are
// intentional and always kept. Plenty of PEQ slots free -> the cap is about
// taste/restraint, not running out of room.
const REFINE = {
  tweeter: {minGain:1.0, maxFilters:7},
  midbass: {minGain:1.0, maxFilters:10},
  rear:    {minGain:2.0, maxFilters:4},   // ambience only — gross peaks, not a flat match
  sub:     {minGain:1.0, maxFilters:4},
};
// How much a band actually matters to the ear: gain × how wide it is (lower Q
// touches more music) × where it sits (the ear is most sensitive ~200 Hz–5 kHz).
// Used to decide which bands to keep when a channel is over its cap — a -4 dB
// Q2 cut at 800 Hz beats a -6 dB Q5 sliver at 14 kHz.
function audibleWeight(f){
  if(f>=200&&f<=5000) return 1.0;
  if(f>=100&&f<10000) return 0.85;
  return 0.7;
}
function filterImportance(x){
  return Math.abs(Number(x.gain)) * audibleWeight(Number(x.freq)) * Math.pow(1/Math.max(0.5,Number(x.q)), 0.25);
}
function refineFilters(filters, role){
  let f = dedupeFilters(filters||[]);
  f = mergeFilterClusters(f);                                 // stacked narrow cuts -> one wider band
  const cfg = REFINE[role] || REFINE.midbass;
  const keep = x => x._lrCorrection || x._touchup;           // never trim intentional bands
  // 1. audibility floor
  f = f.filter(x => keep(x) || Math.abs(Number(x.gain)) >= cfg.minGain);
  // 2. count cap — keep the most AUDIBLE corrections, not just the deepest
  if(f.length > cfg.maxFilters){
    const ranked=[...f].filter(x=>!keep(x)).sort((a,b)=>filterImportance(b)-filterImportance(a));
    const kept=new Set(ranked.slice(0,cfg.maxFilters));
    f = f.filter(x => keep(x) || kept.has(x));
  }
  return f;
}

// ── TARGET MATCHER (REW-less auto-EQ) ──────────────────────────────────────────
// Replaces REW's "Match target" by reusing the app's OWN building blocks rather
// than reinventing them — the greedy loop IS the algorithm:
//   1. level-align the target to the measurement (bandAvgDb), so we correct
//      SHAPE not absolute level (REW's "Calculate target level").
//   2. findBiggestPeak() finds the worst remaining bump (curve above target) and
//      estimates its Q from the −3 dB width; calling it with target/curve SWAPPED
//      finds the worst dip (curve below target) the same way.
//   3. place ONE band on whichever deviation is larger — a CUT (gain = −gap,
//      effectively unlimited) for a bump, a BOOST (gain = +gap, clamped to
//      maxBoost) for a dip.
//   4. applyEqToCurve() subtracts that band from the running curve, then repeat.
// The `placed` list feeds findBiggestPeak's skip arg, so it never re-targets
// within 1/3 oct of an existing band — that alone stops boosts stacking past the
// cap on one null (it's left honestly under-filled). The raw list then goes
// through refineFilters(role): dedupe → merge clusters → audibility floor →
// count cap (ranked by filterImportance) before it's written to the .afpx.
function matchTargetPeq(measured, target, opts={}){
  const hp = opts.hp ?? 20, lp = opts.lp ?? 20000;
  const maxBoost = opts.maxBoost ?? MAX_BOOST_DB;
  const maxFilters = opts.maxFilters ?? 24;   // raw cap; refineFilters trims per role
  const floor = opts.minGain ?? 0.75;          // loop stop; refineFilters enforces role minGain
  if(!measured||measured.length<2||!target||target.length<2) return [];

  // Level-align the target to the measurement (shape match, not absolute level).
  const off = (bandAvgDb(measured,hp,lp) ?? 0) - (bandAvgDb(target,hp,lp) ?? 0);
  const tgt = target.map(([f,d])=>[f, d+off]);

  let running = measured.map(p=>[p[0], p[1]]);   // curve as filters are applied
  const filters=[], placed=[];
  for(let i=0;i<maxFilters;i++){
    const cut  = findBiggestPeak(running, tgt, hp, lp, placed);   // worst bump → cut
    const dip  = findBiggestPeak(tgt, running, hp, lp, placed);   // worst dip  → boost
    const cutMag   = cut ? cut.gap : 0;
    const boostMag = dip ? Math.min(dip.gap, maxBoost) : 0;       // boost is capped
    if(Math.max(cutMag, boostMag) < floor) break;
    let f;
    if(cutMag >= boostMag){
      f = {type:'PK', freq:+cut.freq.toFixed(1), q:+cut.q.toFixed(3), gain:+(-cut.gap).toFixed(3), enabled:true};
    } else {
      // Don't chase narrow nulls in the bass — a deep, narrow dip below ~200 Hz
      // is a cabin cancellation; boosting it narrowly rings and eats headroom.
      let q = dip.q; if(dip.freq < 200) q = Math.min(q, 2);
      f = {type:'PK', freq:+dip.freq.toFixed(1), q:+q.toFixed(3), gain:+Math.min(dip.gap, maxBoost).toFixed(3), enabled:true};
    }
    filters.push(f);
    placed.push(f.freq);                       // skip ±1/3 oct next time → no stacking
    running = applyEqToCurve(running, [f]);
  }
  return filters;
}

function lrMatchNote(step){
  const m=lrMatch(step.channel);
  if(!m) return '';
  const thisName=CH_NAMES[m.on], pairName=CH_NAMES[m.pairOn];
  const lvl = m.score>=72 ? 'tip' : 'warn';
  const head = m.score>=88 ? `L/R match: <strong>${m.score}%</strong> — ${thisName} and ${pairName} track closely. Good for a centred, stable image.`
    : m.score>=72 ? `L/R match: <strong>${m.score}%</strong> — ${thisName} and ${pairName} mostly track, with a few spots to watch.`
    : `⚠ L/R match: <strong>${m.score}%</strong> — ${thisName} and ${pairName} differ enough to smear the centre image. Worth evening out.`;
  const offTxt = Math.abs(m.mean)>=1 ? ` Broadband, <strong>${m.mean>0?thisName:pairName}</strong> is ~${Math.abs(m.mean).toFixed(1)} dB louder across this band — revisit level matching.` : '';
  const worstTxt = m.worst.length ? `<br>Biggest gaps: `+m.worst.map(w=>`${fmtHz(w.f)} (${w.d>0?thisName:pairName} +${Math.abs(w.d).toFixed(1)} dB)`).join(', ')+'.' : '';
  const basisTxt = ` <span style="color:var(--ink3)">(${m.basis==='eq'?'predicted post-EQ':'raw, pre-EQ'})</span>`;
  return `<div class="note ${lvl}">${head}${basisTxt}${offTxt}${worstTxt}
    <canvas id="lrcv-${m.on}" height="120" style="width:100%;margin-top:8px;display:block;background:#070709;border-radius:4px"></canvas></div>`;
}

function drawLRCanvas(on){
  const m=lrMatch(on); if(!m) return;
  const cv=document.getElementById('lrcv-'+on); if(!cv) return;
  const W=cv.parentElement?.clientWidth||600, H=120;
  cv.width=W*devicePixelRatio; cv.height=H*devicePixelRatio;
  cv.style.width=W+'px'; cv.style.height=H+'px';
  const ctx=cv.getContext('2d'); ctx.scale(devicePixelRatio,devicePixelRatio);
  ctx.fillStyle='#070709'; ctx.fillRect(0,0,W,H);
  const PL=30,PR=8,PT=8,PB=16, pw=W-PL-PR, ph=H-PT-PB;
  // y range from both curves within the band
  const samp=[];
  for(let f=m.lo; f<=m.hi; f*=Math.pow(2,1/24)){ const va=interpMag(m.a,f), vb=interpMag(m.b,f); if(va!=null)samp.push(va); if(vb!=null)samp.push(vb); }
  let yMin=Math.floor((Math.min(...samp)-2)/3)*3, yMax=Math.ceil((Math.max(...samp)+2)/3)*3;
  if(yMax-yMin<12){ const c=(yMax+yMin)/2; yMin=c-6; yMax=c+6; }
  const FLO=Math.log10(m.lo), FHI=Math.log10(m.hi);
  const fx=f=>PL+(Math.log10(f)-FLO)/(FHI-FLO)*pw;
  const gy=d=>PT+(yMax-d)/(yMax-yMin)*ph;
  // gridlines at decade-ish freqs inside band
  ctx.strokeStyle='rgba(255,255,255,.06)'; ctx.lineWidth=1; ctx.fillStyle='#444'; ctx.font='8px IBM Plex Mono'; ctx.textAlign='center';
  [20,50,100,200,500,1000,2000,5000,10000,20000].filter(f=>f>m.lo&&f<m.hi).forEach(f=>{
    ctx.beginPath(); ctx.moveTo(fx(f),PT); ctx.lineTo(fx(f),PT+ph); ctx.stroke();
    ctx.fillText(f>=1000?(f/1000)+'k':f, fx(f), H-4);
  });
  const drawCurve=(pts,col)=>{
    ctx.beginPath(); ctx.strokeStyle=col; ctx.lineWidth=1.5; ctx.lineJoin='round';
    let first=true;
    for(let f=m.lo; f<=m.hi; f*=Math.pow(2,1/48)){ const v=interpMag(pts,f); if(v==null)continue; const x=fx(f),y=gy(Math.max(yMin,Math.min(yMax,v))); first?(ctx.moveTo(x,y),first=false):ctx.lineTo(x,y); }
    ctx.stroke();
  };
  drawCurve(m.a,'#30d0d0');                 // this channel — cyan
  drawCurve(m.b,'rgba(230,150,40,.9)');     // pair — amber
  // legend
  ctx.textAlign='left'; ctx.font='9px IBM Plex Mono';
  ctx.fillStyle='#30d0d0'; ctx.fillText(CH_NAMES[m.on], PL+2, PT+10);
  ctx.fillStyle='rgba(230,150,40,.9)'; ctx.fillText(CH_NAMES[m.pairOn], PL+2, PT+22);
  ctx.textAlign='right'; ctx.fillStyle='#555';
  ctx.fillText(m.basis==='eq'?'predicted post-EQ':'raw, pre-EQ', W-PR-2, PT+10);
}

// Compact L/R balance summary for the verify step — one row per L/R pair.
function lrSummaryCard(){
  const rows=[];
  Object.keys(CH_PAIR).map(Number).forEach(on=>{
    const m=lrMatch(on);
    if(!m||m.on>m.pairOn) return; // each pair once
    const col=m.score>=88?'var(--grn)':m.score>=72?'var(--amber)':'var(--red)';
    const off=Math.abs(m.mean)>=1?` · ${Math.abs(m.mean).toFixed(1)} dB level offset`:'';
    rows.push(`<div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;border-top:1px solid var(--line)">
      <span style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)">${CH_NAMES[m.on].replace(/^Front |^Rear /,'')} ↔ ${CH_NAMES[m.pairOn].replace(/^Front |^Rear /,'')}</span>
      <span style="font-family:'IBM Plex Mono';font-size:11px;color:${col}">${m.score}% match${off}</span>
    </div>`);
  });
  if(!rows.length) return '';
  return `<div class="inst-card"><div class="inst-hdr"><div class="inst-num">L/R</div><div class="inst-title-txt">Left/right balance — matched sides = a centred, stable image</div></div>
    <div class="inst-body">How closely each pair's response tracks across its band. Below ~72% is worth evening out before you compete — open that channel's step to see where they diverge.
    <div style="margin-top:8px">${rows.join('')}</div></div></div>`;
}

function renderMeasureStep(step, ss, idx){
  const role=CH_ROLE[step.channel]||'midbass';
  const roleTarget=ROLE_TARGET[role]||ROLE_TARGET.midbass;
  const band=effectiveBand(step.channel);
  const bandSrc=(band.src.hp==='afpx'||band.src.lp==='afpx')?'from your .afpx crossover':band.src.hp==='override'||band.src.lp==='override'?'your override':'default — set crossovers in step 1 to refine';
  const isDone=ss.status==='done';
  const isRunning=ss.status==='running';

  document.getElementById('stepBody').innerHTML=`
<div class="step-main">

  ${isDone?`<div class="wait-box done"><div class="wait-spin"></div><div><div class="wait-text">✓ Done — ${ss.filters.length} filters applied to ${CH_NAMES[step.channel]}</div><div class="wait-sub">Click next to continue, or re-measure to redo</div></div></div>`:''}

  ${isDone&&ss.polarity?polarityNote(step,ss):''}
  ${isDone?lrMatchNote(step):''}
  ${isDone&&step.channel===6&&ST.xml?`<div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">↔</div><div class="inst-title-txt">Mirror to Subwoofer 2 (Line Out H)</div></div>
    <div class="inst-body">If Line Out H drives the same physical sub as Line Out G (e.g. a dual voice-coil sub wired to two amp channels), it needs the same EQ and trim — right now it starts flat/untouched.
      <div class="indent">Copies this channel's PEQ filters and Vol level onto channel 7 (Subwoofer 2). Skip this if Line Out H is unused or feeds something different.</div>
    </div>
    <div class="inst-actions">
      <label style="display:flex;align-items:center;gap:5px;font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)"><input type="checkbox" ${ST.subMirrored?'checked':''} disabled> Mirrored to Subwoofer 2</label>
      <button class="btn prim" onclick="mirrorSubToCh7()" ${ST.subMirrored?'disabled':''}>Mirror EQ + level to Subwoofer 2</button>
      ${ST.subMirrored?`<button class="btn sm" onclick="ST.subMirrored=false;saveSession();renderStep(ST.currentStep);" title="Allow mirroring again, e.g. after re-EQing the sub">Re-mirror</button>`:''}
    </div>
  </div>`:''}

  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">01</div><div class="inst-title-txt">Solo this channel in PC-Tool</div></div>
    <div class="inst-body">In DSP PC-Tool, <em>mute all other output channels</em> so only <em>${AMP_NAMES[step.channel]} (${CH_NAMES[step.channel]})</em> is playing.
      <div class="indent">This ensures you measure only this driver in its crossover band, not the whole system.</div>
    </div>
  </div>

  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">02</div><div class="inst-title-txt">Set up REW measurement</div></div>
    <div class="inst-body">
      In REW: <em>Measure</em> → set level so you get a clean trace (check input levels below).<br>
      Name the measurement: <code>${CH_NAMES[step.channel]}</code><br>
      <div class="indent">
        Target band for EQ: <strong>${band.hp} Hz → ${band.lp} Hz</strong> <span style="color:var(--ink3)">(${bandSrc})</span><br>
        ${roleTarget.desc}
      </div>
    </div>
    <div class="inst-actions">
      <button class="btn prim" onclick="startGen()">▶ Pink noise (REW gen)</button>
      <button class="btn red" onclick="stopGen()">■ Stop</button>
      <span style="font-family:'IBM Plex Mono';font-size:9px;color:var(--ink3)">Play while you level-check</span>
    </div>
  </div>

  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">03</div><div class="inst-title-txt">Run the sweep in REW, then come back</div></div>
    <div class="inst-body">Press <em>Start</em> in REW's measure dialog. Wait for it to complete.<br>
      When done, click below — the app will detect the new measurement, run EQ matching against your target, and write the PEQ filters to this channel.
    </div>
    <div class="inst-actions" id="measureActions">
      ${!isDone?`<button class="btn prim" id="btnDoneMeas" onclick="onMeasDone(${idx})" ${!ST.connected?'disabled':''}>
        I've measured — process this channel
      </button>`:''}
      ${isDone?`<button class="btn" onclick="reDoStep(${idx})">Re-measure</button>`:''}
      <button class="btn" onclick="nextStep()" ${idx>=STEPS.length-1?'disabled':''}>Next →</button>
    </div>
  </div>

  <div id="waitArea"></div>
  <div id="filterArea"></div>
  ${isDone&&ss.frPts?`<div id="plotArea"></div>`:''}
</div>

<div class="step-aside">
  <div class="mw-title" style="font-family:'IBM Plex Mono';font-size:9px;letter-spacing:.12em;text-transform:uppercase;color:var(--ink3);margin-bottom:8px">REW measurements</div>
  <div class="meas-watch"><div class="mw-title">Watching for new measurements</div><div id="measWatchList">Connect to see measurements</div></div>
  ${isDone&&ss.frPts?`
    <div class="fr-plot-wrap" style="margin-top:10px">
      <canvas class="fr-cv" id="frCanvas" height="160"></canvas>
      <div class="fr-legend">
        <div class="fl-item"><div class="fl-swatch" style="background:#cc3333"></div> Raw</div>
        ${ss.eqFrPts?`<div class="fl-item"><div class="fl-swatch" style="background:var(--cyan);opacity:.7"></div> EQ predicted</div>`:''}
        ${ST.targetCurve?`<div class="fl-item"><div class="fl-swatch" style="border-top:2px dashed var(--grn)"></div> Target (shape, level-matched)</div>`:''}
      </div>
    </div>`:''}
</div>`;

  refreshMeasWatch();
  if(isDone&&ss.frPts) setTimeout(()=>drawFrCanvas(ss.frPts,ss.eqFrPts,band),50);
  if(isDone&&lrMatch(step.channel)) setTimeout(()=>drawLRCanvas(step.channel),50);
  if(isDone&&ss.filters.length) renderFilterTable(ss.filters, document.getElementById('filterArea'), step.channel);
}

// Polarity is only meaningful as an L-vs-R comparison within a pair, measured the
// same way. The raw per-channel "normal/inverted" (just the sign of the biggest
// impulse-response lobe) reads "inverted" for band-limited drivers -- subs and
// crossed-over drivers -- with nothing actually wrong, so we don't show it. We
// only surface a relative verdict: match (quiet) or a soft mismatch nudge.
function rowPolarityNote(on){
  const pair=CH_PAIR[on];
  if(pair===undefined) return '';                       // sub / unpaired -- absolute polarity isn't meaningful
  const ss=ST.stepState['ch'+on], ps=ST.stepState['ch'+pair];
  if(!ss||ss.status!=='done'||!ss.polarity) return '';
  if(!ps||ps.status!=='done'||!ps.polarity)
    return ` · <span style="color:var(--ink3)">L/R polarity: measure ${CH_NAMES[pair]} to compare</span>`;
  if(ss.polarity===ps.polarity)
    return ` · <span style="color:var(--ink3)">L/R polarity matches ${CH_NAMES[pair]}</span>`;
  return ` · <span style="color:var(--amber)">⚠ L/R polarity differs from ${CH_NAMES[pair]} — confirm at the crossover in the system sum before re-wiring (often just a band-limited-measurement artifact)</span>`;
}

// ── CONSOLIDATED EQ SCREEN ────────────────────────────────────────────────────
// One screen for all seven drivers instead of a screen each. Measure every driver
// in REW (named as listed), then process them one row at a time or all at once.
function renderEqStep(){
  const connected=ST.connected;
  const doneCh=EQ_CHANNELS.filter(c=>ST.stepState[c.id].status==='done').length;
  const subDone=ST.stepState.ch6.status==='done';
  // rewless gating: everything needed before a per-channel "Measure & EQ" works
  const rewlessReady = ST.connected && ST.calCurve && ST.inDevice!=null && ST.outDevice!=null && ST.targetCurve;

  const rows=EQ_CHANNELS.map(c=>{
    const ss=ST.stepState[c.id];
    const isDone=ss.status==='done';
    const isRunning=ss.status==='running';
    const band=effectiveBand(c.channel);
    const targetWarn = (isDone&&ss.targetMissed)?`<div style="color:var(--amber);margin-top:2px">⚠ EQ'd to FLAT, not your curve — target file not found (${ss.targetReason||'check the path'})</div>`:'';
    // Show REW's raw output vs what survived refine, so "only a couple filters"
    // is explainable: either REW made few (already near target) or refine trimmed.
    const refineTxt = (isDone&&ss._rawCount!=null&&ss._refineDropped>0)
      ? ` <span style="color:var(--ink3)">(matcher made ${ss._rawCount}, kept the ${ss.filters.length} most audible)</span>` : '';
    const statusHtml = isRunning?`<span style="color:var(--amber)">⟳ processing…</span>`
      : isDone?`<span style="color:var(--grn)">✓ ${ss.filters.length} filter${ss.filters.length!==1?'s':''}</span>${refineTxt}${rowPolarityNote(c.channel)}${targetWarn}`
      : `<span style="color:var(--ink3)">not processed yet</span>`;
    return `<div style="padding:8px 0;border-top:1px solid var(--line);display:flex;gap:10px;align-items:flex-start">
      <div style="flex:1;min-width:0">
        <div style="font-family:'IBM Plex Mono';font-size:12px;color:var(--ink)"><b>${c.label}</b> <span style="color:var(--ink3)">${AMP_NAMES[c.channel]} · ${ST.rewless?'solo in PC-Tool, then Measure':`name the sweep “${c.label}”`}</span></div>
        <div style="font-family:'IBM Plex Mono';font-size:10px;color:var(--ink3);margin-top:2px">EQ band ${band.hp}–${band.lp} Hz · ${c.hint}</div>
        <div style="font-family:'IBM Plex Mono';font-size:11px;margin-top:3px">${statusHtml}</div>
      </div>
      <div style="flex:none;display:flex;gap:5px">
        ${ST.rewless
          ? `<button class="btn ${isDone?'':'prim'} sm" onclick="measureAndEqChannel(${c.channel})" ${!connected||isRunning||!rewlessReady?'disabled':''}>${isRunning?'…':isDone?'Re-measure':'Measure & EQ'}</button>`
          : `<button class="btn ${isDone?'':'prim'} sm" onclick="processChannel(${c.channel})" ${!connected||isRunning?'disabled':''}>${isDone?'Re-process':'Process'}</button>`}
      </div>
    </div>`;
  }).join('');

  // REW-less capture panel: cal file + audio device pickers. Gates the per-row
  // "Measure & EQ" buttons until the mic cal, devices and target are all set.
  const devs = ST._devices||[];
  const opts = (kind)=> devs.filter(x=> kind==='in'?x.maxInput>0:x.maxOutput>0)
    .map(x=>`<option value="${x.index}" ${ (kind==='in'?ST.inDevice:ST.outDevice)===x.index?'selected':''}>${x.index}: ${x.name}</option>`).join('');
  const rewlessCard = ST.rewless ? `
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">◎</div><div class="inst-title-txt">REW-less capture — mic &amp; audio devices</div></div>
    <div class="inst-body">No REW: the app plays a log sweep, records the UMIK-1, deconvolves it to a magnitude curve (mic-corrected by your cal), and matches your target in-app.
      <div class="inst-actions" style="padding:8px 0 0;border:none;flex-wrap:wrap;gap:8px">
        <button class="btn ${ST.calCurve?'':'prim'}" onclick="browseCal()">${ST.calCurve?'Change mic cal…':'Load UMIK-1 cal…'}</button>
        <span style="font-family:'IBM Plex Mono';font-size:11px;color:${ST.calCurve?'var(--grn)':'var(--ink3)'}">${ST.calCurve?`cal: serial ${ST.calCurve.serno||'?'}, sens ${ST.calCurve.sensFactor} dB`:'no cal loaded'}</span>
        <button class="btn sm" onclick="loadAudioDevices()">↻ Devices</button>
      </div>
      <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:8px">
        <label style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)">Input (UMIK-1)
          <select onchange="ST.inDevice=+this.value;saveSession();renderStep(ST.currentStep)" ${devs.length?'':'disabled'} style="display:block;margin-top:3px;background:var(--bg2);border:1px solid var(--line);color:var(--ink);border-radius:4px;padding:4px 6px;font-family:'IBM Plex Mono';font-size:11px;max-width:340px">${devs.length?opts('in'):'<option>connect bridge first</option>'}</select></label>
        <label style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)">Output (to DSP)
          <select onchange="ST.outDevice=+this.value;saveSession();renderStep(ST.currentStep)" ${devs.length?'':'disabled'} style="display:block;margin-top:3px;background:var(--bg2);border:1px solid var(--line);color:var(--ink);border-radius:4px;padding:4px 6px;font-family:'IBM Plex Mono';font-size:11px;max-width:340px">${devs.length?opts('out'):'<option>connect bridge first</option>'}</select></label>
        <label style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)">Sweep (s)
          <input type="number" min="1" max="10" step="0.5" value="${ST.sweepDur}" onchange="ST.sweepDur=Math.max(1,Math.min(10,+this.value||3));saveSession()" style="display:block;margin-top:3px;width:70px;background:var(--bg2);border:1px solid var(--line);color:var(--ink);border-radius:4px;padding:4px 6px;font-family:'IBM Plex Mono';font-size:11px"></label>
        <label style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)" title="Playback level 0–1. 0.5 = −6 dBFS. Start low; raise only if the captured curve is noisy/too quiet. Full scale can clip the DSP and is very loud.">Level (0–1)
          <input type="number" min="0.05" max="1" step="0.05" value="${ST.sweepGain}" onchange="ST.sweepGain=Math.max(0.05,Math.min(1,+this.value||0.5));saveSession()" style="display:block;margin-top:3px;width:70px;background:var(--bg2);border:1px solid var(--line);color:var(--ink);border-radius:4px;padding:4px 6px;font-family:'IBM Plex Mono';font-size:11px"></label>
      </div>
      ${!rewlessReady?`<div class="note warn" style="margin-top:8px">Set mic cal, both devices, and a target curve (Setup) to enable measuring.</div>`:`<div class="note tip" style="margin-top:8px">Ready. Solo one driver in PC-Tool, then click its <b>Measure &amp; EQ</b> below.</div>`}
    </div>
  </div>` : '';

  document.getElementById('stepBody').innerHTML=`
<div class="step-main">
  ${rewlessCard}
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">01</div><div class="inst-title-txt">${ST.rewless?'Solo each driver, then Measure &amp; EQ':'Measure every driver, then process here'}</div></div>
    <div class="inst-body">${ST.rewless
      ? `For each driver: in PC-Tool <em>mute everything except that one channel</em>, then click its <b>Measure &amp; EQ</b> below — the app sweeps it, mic-corrects with your cal, matches your target and writes the PEQ bands. One driver at a time (soloing is PC-Tool's job).`
      : `For each driver: in PC-Tool <em>mute everything except that one channel</em>, then run a sweep in REW and <b>name it exactly as listed below</b> (e.g. <code>Front L Low</code>). Take all the sweeps, then process each row — or hit <em>Process all</em> and the app name-matches every sweep at once.`}
      <div class="indent">Levels and time-alignment should already be done — those come before EQ. This step only writes the PEQ bands; your crossovers, levels and delays are untouched. You can re-process any single row later (e.g. after the system-sum check) without redoing the others.</div>
    </div>
    <div class="inst-actions">
      ${ST.rewless?'':`<button class="btn prim" onclick="processAllChannels()" ${!connected?'disabled':''}>Process all measured drivers</button>`}
      <button class="btn" onclick="startGen()">▶ Pink noise</button>
      <button class="btn red" onclick="stopGen()">■ Stop</button>
      <span style="font-family:'IBM Plex Mono';font-size:10px;color:var(--ink3)">${doneCh}/${EQ_CHANNELS.length} processed</span>
    </div>
    <div id="eqProgress" style="font-family:'IBM Plex Mono';font-size:11px;color:var(--amber);margin-top:6px"></div>
    ${!connected?`<div class="note warn" style="margin-top:8px">Connect to the ${ST.rewless?'bridge':'REW'} (Setup step) first.</div>`:''}
  </div>

  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">02</div><div class="inst-title-txt">Drivers</div></div>
    <div class="inst-body" style="padding-top:0">${rows}</div>
  </div>

  ${subDone&&ST.xml?`<div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">↔</div><div class="inst-title-txt">Mirror to Subwoofer 2 (Line Out H)</div></div>
    <div class="inst-body">If Line Out H drives the same physical sub as Line Out G (e.g. a dual voice-coil sub wired to two amp channels), it needs the same EQ and trim — right now it starts flat/untouched.
      <div class="indent">Copies Subwoofer 1's PEQ filters and Vol level onto channel 7 (Subwoofer 2). Skip this if Line Out H is unused or feeds something different.</div>
    </div>
    <div class="inst-actions">
      <label style="display:flex;align-items:center;gap:5px;font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)"><input type="checkbox" ${ST.subMirrored?'checked':''} disabled> Mirrored to Subwoofer 2</label>
      <button class="btn prim" onclick="mirrorSubToCh7()" ${ST.subMirrored?'disabled':''}>Mirror EQ + level to Subwoofer 2</button>
      ${ST.subMirrored?`<button class="btn sm" onclick="ST.subMirrored=false;saveSession();renderStep(ST.currentStep);" title="Allow mirroring again, e.g. after re-EQing the sub">Re-mirror</button>`:''}
    </div>
  </div>`:''}

  <div class="inst-actions" style="border:none;padding-top:2px">
    <button class="btn" onclick="nextStep()">Next: verify the system sum →</button>
  </div>
</div>

${ST.rewless?'':`<div class="step-aside">
  <div class="mw-title" style="font-family:'IBM Plex Mono';font-size:9px;letter-spacing:.12em;text-transform:uppercase;color:var(--ink3);margin-bottom:8px">REW measurements</div>
  <div class="meas-watch"><div class="mw-title">Watching for new measurements</div><div id="measWatchList">Connect to see measurements</div></div>
  <div style="font-family:'IBM Plex Mono';font-size:10px;color:var(--ink3);margin-top:8px">“Use” on a measurement routes it to the channel its name matches.</div>
</div>`}`;

  refreshMeasWatch();
}

function renderLevelStep(){
  const allRead = LEVEL_CHANNELS.every(c => ST.levelReadings[c.on]);
  const refReading = ST.levelReadings[2]; // midbass L is reference
  const refSpl = refReading?.spl ?? null;

  // Build per-channel cards
  const cards = LEVEL_CHANNELS.map(ch => {
    const r = ST.levelReadings[ch.on];
    const isActive = ST.levelActiveOn === ch.on;
    const hasSpl = r && r.spl !== undefined;
    // Reference now participates too: with a global headroom shift the midbass
    // itself takes a (cut) trim, so it can't be special-cased to 0 any more.
    const tf = (hasSpl && refSpl !== null) ? levelTrimFor(ch.on, refSpl) : null;
    const trim = tf ? tf.trim : null;
    const offDb = levelOffset(ch.on);
    const offLine = `target ${offDb>=0?'+':''}${offDb.toFixed(1)} dB vs midbass · ${ch.flo}–${ch.fhi} Hz`;
    // current vol from XML
    let curVolDb = null;
    if(ST.xml){
      try{
        const doc = new DOMParser().parseFromString(ST.xml,'text/xml');
        const oc = doc.querySelector(`OC[ON="${ch.on}"]`);
        const vol = oc?.querySelector('Vol');
        if(vol){ const l=parseFloat(vol.getAttribute('L')); curVolDb=(20*Math.log10(l)).toFixed(1); }
      }catch(_){}
    }
    const meter = hasSpl ? Math.max(0,Math.min(100,(r.spl + 60)/40*100)) : 0;
    const isClip = r?.peak != null && r.peak > -1;
    const trimClass = trim===null?'':Math.abs(trim)<0.5?'ok':trim>0?'pos':'neg';
    const trimText = trim===null ? '—' : (trim>0?'+':'')+trim.toFixed(1)+' dB needed';
    const lrCapped = tf && tf.capped && Math.abs(tf.residual)>=0.5;
    // A real amp-gain mismatch is a few dB; anything past this is almost
    // certainly a bad/mismatched measurement rather than something to fix
    // with a trim this size.
    const implausible = tf && Math.abs(tf.target) > 15;

    return `<div class="level-card${isActive?' ':''}" id="lcard-${ch.on}" style="${isActive?'border-color:var(--amber)':''}">
  <div class="lc-hdr">
    <div><div class="lc-ch">${ch.amp}</div><div class="lc-name">${ch.name}${ch.isRef?' (REF)':''}</div></div>
    ${isActive?`<div style="font-family:'IBM Plex Mono';font-size:9px;color:var(--amber)">● LIVE</div>`:''}
  </div>
  <div class="lc-body">
    <div class="lc-meter">
      <div class="lc-bar${isClip?' clip':''}" style="width:${meter}%"></div>
      ${refSpl!==null&&!ch.isRef?`<div class="lc-ref-mark" style="left:${Math.max(0,Math.min(100,(refSpl+60)/40*100))}%"></div>`:''}
    </div>
    <div class="lc-nums">
      <div class="lc-spl${!hasSpl?' empty':''}${isClip?' clip':''}">${hasSpl?r.spl.toFixed(1)+' dB':'—'}</div>
      <div class="lc-trim ${trimClass}">${(ch.isRef&&(trim===null||Math.abs(trim)<0.05))?'reference':trimText}</div>
    </div>
    <div style="font-family:'IBM Plex Mono';font-size:9px;color:var(--ink3);margin:-2px 0 5px">${offLine}</div>
    ${isClip?`<div style="font-family:'IBM Plex Mono';font-size:10px;color:var(--red);margin-bottom:5px">⚠ CLIPPING — reduce output level</div>`:''}
    ${lrCapped?`<div style="font-family:'IBM Plex Mono';font-size:9px;color:var(--amber);margin-bottom:5px;line-height:1.4">⚠ L/R spread capped at ${LR_BALANCE_CAP_DB} dB — wanted ${tf.residual<0?'a deeper cut':'more'} (${tf.residual>0?'+':''}${tf.residual.toFixed(1)} dB more vs ${CH_NAMES[CH_PAIR[ch.on]].replace(/^Front |^Rear /,'')}). That gap is path-length geometry, not the driver — fix it with <b>time alignment</b> (delay the near speaker in PC-Tool), not gain, or it'll pull the image off-centre.</div>`:''}
    ${implausible?`<div style="font-family:'IBM Plex Mono';font-size:9px;color:var(--red);margin-bottom:5px;line-height:1.4">⚠ ${tf.target>0?'+':''}${tf.target.toFixed(1)} dB needed is way outside what a real amp-gain mismatch looks like — this reading is probably from the wrong measurement, a dead/muted driver, or a curve that's mostly out of this channel's ${ch.flo}–${ch.fhi} Hz band. Don't apply this trim; re-measure with <b>Quick read</b> or <b>Monitor live</b> before trusting it.</div>`:''}
    <div class="lc-actions">
      <button class="btn sm ${isActive?'red':''}" onclick="${isActive?'stopLiveLevel()':'startLiveLevel('+ch.on+')'}">
        ${isActive?'■ Stop':'▶ Monitor live'}
      </button>
      <button class="btn sm" onclick="readFromMeasurement(${ch.on})" title="Play pink noise and capture this channel's band level for ~1.5 s">Quick read</button>
      ${hasSpl&&trim!==null?(Math.abs(trim)>0.05
        ?`<button class="btn sm prim" onclick="applyLevelTrim(${ch.on},${trim.toFixed(3)})">Apply trim</button>`
        :`<label style="display:flex;align-items:center;gap:5px;font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)"><input type="checkbox" checked disabled> Trim applied</label>`)
        :''}
    </div>
    <div class="lc-vol">${curVolDb!==null?`Current: ${curVolDb>=0?'+':''}${curVolDb} dB`:''} ${r?.source?`· via ${r.source}`:''}</div>
    <div style="font-family:'IBM Plex Mono';font-size:9px;color:var(--ink3);margin-top:3px">${ch.note}</div>
  </div>
</div>`;
  }).join('');

  // Compute balance overview
  const readings = LEVEL_CHANNELS.filter(c=>ST.levelReadings[c.on]);
  const balanceHtml = readings.length >= 2 ? buildBalanceViz() : '';

  // Whether every channel with a reading has had its trim applied already. The
  // reference is included now because a headroom shift gives it a real trim too.
  const trimsAllApplied = refSpl!==null && readings.length>0 && readings.every(ch=>{
    const tf = levelTrimFor(ch.on, refSpl);
    return tf && Math.abs(tf.trim) <= 0.05;
  });

  document.getElementById('stepHdr').innerHTML=`
<div class="step-eyebrow">LEVELS · Step ${STEPS.findIndex(s=>s.id==='levels')+1} of ${STEPS.length}</div>
<div class="step-title">Level Matching</div>
<div class="step-desc">Match each driver's output level to the L midbass reference over its own passband — rear fill sits ~10 dB below the front stage. Solo each channel in PC-Tool, read its level, apply trim.</div>
<div class="step-progress">
  <div class="prog-bar"><div class="prog-fill" style="width:${Math.round(Object.keys(ST.levelReadings).length/LEVEL_CHANNELS.length*100)}%"></div></div>
  <div class="prog-lbl">${Object.keys(ST.levelReadings).length}/${LEVEL_CHANNELS.length} channels read</div>
</div>`;

  document.getElementById('stepBody').innerHTML=`
<div class="step-main" style="max-width:900px">

  <div class="ref-banner">
    <strong>How it works:</strong> Solo each channel in PC-Tool → click Monitor live or Quick read → the app reads the UMIK's band level → trim adjusts Vol.L in the .afpx. Each driver is averaged over its own passband (shown on its card) and matched to the L midbass reference (AMP Out C).<br>
    <strong>Rear fill</strong> is deliberately set ~10 dB lower than front — handled automatically.<br>
    <strong>L/R balance:</strong> matching steady-state SPL at one off-centre seat over-corrects left vs right (the near side reads loud from boundary gain, not just direct sound). L/R trim is capped at <strong>±${LR_BALANCE_CAP_DB} dB</strong>; a bigger gap is path-length geometry — fix it with <strong>time alignment</strong> (delay the near speaker), not gain. For the truest L/R level, read these two pairs with the mic at the car's centre.
  </div>

  <div class="inst-card" style="margin-bottom:12px">
    <div class="inst-hdr"><div class="inst-num">📏</div><div class="inst-title-txt">How were these measured?</div></div>
    <div class="inst-body">
      This changes smoothing and how aggressively narrow nulls are trimmed before the level is calculated.
      <div style="display:flex;gap:8px;margin-top:8px">
        <button class="btn sm ${(ST.levelMethod||'sweep')==='sweep'?'prim':''}" onclick="setLevelMethod('sweep')">Single-point sweep</button>
        <button class="btn sm ${ST.levelMethod==='mmm'?'prim':''}" onclick="setLevelMethod('mmm')">Moving mic / RTA</button>
      </div>
      <div style="font-family:'IBM Plex Mono';font-size:9px;color:var(--ink3);margin-top:6px;line-height:1.5">
        <b>Sweep</b> → heavier 1/3-oct smoothing + aggressive low-tail trim (comb nulls). Best for timing/phase/crossover work, but its raw level is noisy. <b>MMM/RTA</b> → lighter 1/6-oct + mild trim; it's already spatially averaged, so it's the better basis for level and tonal matching. Use sweeps for time alignment, never MMM.
      </div>
    </div>
  </div>

  <div class="inst-card" style="margin-bottom:12px">
    <div class="inst-hdr"><div class="inst-num">BEFORE YOU START</div><div class="inst-title-txt">Verify hardware gain structure is set</div></div>
    <div class="inst-body">
      Amp gains must be set at the hardware level before software level trim means anything.<br>
      <div class="indent">
        <em>Sub amp gain:</em> Feed a 40–50 Hz sine at your reference HU volume, raise the gain knob until you hear distortion, then back off.<br>
        <em>DSP input sensitivity:</em> In PC-Tool's DCM tab, set input sensitivity to match your source level. If you feed from a factory high-level (speaker-level) source, use the high-level input setting.<br>
        <em>HU reference:</em> Set head unit to your reference volume (≈75–80%) and lock it there for the whole session.
      </div>
    </div>
  </div>

  <div class="inst-card" style="margin-bottom:12px">
    <div class="inst-hdr"><div class="inst-num">⚡</div><div class="inst-title-txt">Quick estimate from this session's measurements</div></div>
    <div class="inst-body">
      Already measured your channels for EQ? Each of those sweeps captured the in-band level too — at whatever Vol/trim was already in the .afpx when you measured it.
      This re-uses that data to estimate the same trims below, with no SPL meter pass needed.
      <div class="indent">Less accurate than a real mic pass at the listening position (mic was likely closer to each driver while soloing), but a solid starting point — re-check by ear after applying.</div>
    </div>
    <div class="inst-actions"><button class="btn prim" onclick="estimateLevelsFromSession()">Estimate from session measurements</button></div>
  </div>

  <div style="font-family:'IBM Plex Mono';font-size:9px;letter-spacing:.14em;text-transform:uppercase;color:var(--ink3);margin-bottom:8px">Per-channel levels — solo each in PC-Tool before reading</div>
  <div class="level-grid" id="levelGrid">${cards}</div>

  ${gainStructureCard()}

  ${balanceHtml}

  ${allRead ? `
  <div class="note tip" style="margin-top:4px">
    All channels read. Click <strong>Apply all trims</strong> to write every level correction to the .afpx, then <strong>Export .afpx</strong> for a clean, level-matched starting point — or carry straight on to time alignment and EQ.
  </div>
  <div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">
    ${trimsAllApplied
      ?`<label style="display:flex;align-items:center;gap:5px;font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)"><input type="checkbox" checked disabled> All trims applied</label>`
      :`<button class="btn grn" onclick="applyAllTrims()">Apply all trims to .afpx</button>`}
    <button class="btn prim" onclick="exportAfpx()">Export .afpx</button>
    <button class="btn prim" onclick="nextStep()">Proceed to time alignment →</button>
    <button class="btn" onclick="clearLevels()">Clear all readings</button>
  </div>` : `
  <div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">
    ${Object.keys(ST.levelReadings).length>0?(trimsAllApplied
      ?`<label style="display:flex;align-items:center;gap:5px;font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)"><input type="checkbox" checked disabled> Trims applied so far</label>`
      :`<button class="btn prim" onclick="applyAllTrims()">Apply trims so far</button>`):''}
    ${ST.xml?`<button class="btn" onclick="exportAfpx()">Export .afpx</button>`:''}
    <button class="btn" onclick="nextStep()">Skip levels →</button>
  </div>`}
</div>`;
}

// Reads the ACTUAL Vol (digital trim) the .afpx now holds per channel and flags
// large attenuations. A big negative Vol is usually the level-match step
// correctly compensating for that channel reading much louder than the front
// reference at the seat (cabin gain on the sub, proximity + the rear-fill
// offset on the rears) -- the trim is mathematically right, but running that
// much digital attenuation eats into headroom/noise floor. If you want less
// of it, move some of the cut to the amp's analog gain and re-measure/re-level.
const DSP_CUT_WARN = -12;   // beyond this much digital cut -> worth rebalancing toward analog gain
function gainStructureAudit(){
  if(!ST.xml) return null;
  let doc; try{ doc=new DOMParser().parseFromString(ST.xml,'text/xml'); }catch(_){ return null; }
  const rows=[];
  [0,1,2,3,4,5,6,7].forEach(on=>{
    const oc=doc.querySelector(`OC[ON="${on}"]`); if(!oc) return;
    const vol=oc.querySelector('Vol'); if(!vol) return;
    const L=parseFloat(vol.getAttribute('L')); if(!(L>0)) return;
    rows.push({on, db:20*Math.log10(L), name:CH_NAMES[on]||('ch'+on)});
  });
  return rows.length?{rows}:null;
}
function gainStructureCard(){
  const a=gainStructureAudit();
  if(!a) return '';
  const flagged=a.rows.filter(r=>r.db<DSP_CUT_WARN);
  const bars=a.rows.map(r=>{
    const bad=r.db<DSP_CUT_WARN, col=bad?'var(--red)':r.db<-6?'var(--amber)':'var(--grn)';
    return `<div style="display:flex;justify-content:space-between;font-family:'IBM Plex Mono';font-size:11px;padding:2px 0">
      <span style="color:var(--ink2)">${r.name}</span>
      <span style="color:${col}">${r.db>=0?'+':''}${r.db.toFixed(1)} dB${bad?` · move ~${Math.round(Math.abs(r.db)-3)} dB to analog gain &amp; re-measure`:''}</span></div>`;
  }).join('');
  const warn = flagged.length
    ? `<div class="note warn" style="margin-top:8px">${flagged.length} channel${flagged.length>1?'s are':' is'} cut more than ${Math.abs(DSP_CUT_WARN)} dB in the DSP (${flagged.map(f=>f.name.replace(/^Front |^Rear /,'')+' '+f.db.toFixed(0)).join(', ')}). This is the level-match step doing its job: ${flagged.length>1?'these channels':'this channel'} measured well above the front-stage reference at the seat (cabin gain on the sub, proximity/the rear-fill target on the rears), so it cut ${flagged.length>1?'them':'it'} down to match. The trim is correct, but running this much digital attenuation eats into headroom and lifts the noise floor. If you want less of it: <b>turn the amp's analog gain DOWN</b> by roughly the amounts shown on ${flagged.length>1?'those channels':'that channel'}, then re-measure and re-run level matching — the digital trim should shrink toward 0 while the resulting loudness stays the same. EQ is unaffected either way.</div>`
    : `<div class="note tip" style="margin-top:8px">Gain structure is healthy — every channel sits within a sensible range of 0 dB.</div>`;
  return `<div style="margin-top:12px;padding:12px;background:var(--bg2);border:1px solid var(--line);border-radius:7px">
    <div style="font-family:'IBM Plex Mono';font-size:9px;letter-spacing:.14em;text-transform:uppercase;color:var(--ink3);margin-bottom:10px">DSP output trims — digital headroom (from the loaded .afpx)</div>
    ${bars}
    ${warn}
  </div>`;
}

function buildBalanceViz(){
  const refSpl = ST.levelReadings[2]?.spl;
  if(refSpl === undefined) return '';
  const bars = LEVEL_CHANNELS.filter(c=>ST.levelReadings[c.on]).map(ch=>{
    const spl = ST.levelReadings[ch.on].spl;
    const diff = spl - refSpl;
    const pct = 50 + Math.max(-50,Math.min(50,diff/20*50));
    return `<div style="margin-bottom:5px">
      <div style="display:flex;justify-content:space-between;margin-bottom:2px">
        <span style="font-family:'IBM Plex Mono';font-size:10px;color:var(--ink2)">${ch.name}</span>
        <span style="font-family:'IBM Plex Mono';font-size:10px;color:${Math.abs(diff)<1?'var(--grn)':Math.abs(diff)<3?'var(--amber)':'var(--red)'}">${diff>=0?'+':''}${diff.toFixed(1)} dB</span>
      </div>
      <div class="balance-bar">
        <div class="bb-zero"></div>
        <div class="bb-fill" style="left:${Math.min(50,pct)}%;width:${Math.abs(pct-50)}%;${diff<0?'background:var(--blue)':''}"></div>
      </div>
    </div>`;
  }).join('');
  return `<div style="margin-top:12px;padding:12px;background:var(--bg2);border:1px solid var(--line);border-radius:7px">
    <div style="font-family:'IBM Plex Mono';font-size:9px;letter-spacing:.14em;text-transform:uppercase;color:var(--ink3);margin-bottom:10px">Balance overview (offset from L midbass reference)</div>
    ${bars}
    <div style="font-family:'IBM Plex Mono';font-size:9px;color:var(--ink3);margin-top:6px">Green = within ±1 dB · Amber = ±1–3 dB · Red = >3 dB off target</div>
  </div>`;
}

// ── GENERATOR HELPERS ─────────────────────────────────────────────────────────
// Pink noise is generated and played in the bridge via sounddevice (no REW).
// levelDb is dBFS peak; convert to the 0..1 linear level the engine wants.
async function genPlayPinkNoise(levelDb){
  if(ST.outDevice==null){ toast('Pick an output device first (EQ step panel)','err'); return; }
  const level=Math.min(1,Math.pow(10,(levelDb||-12)/20));
  await bridge('/sd/noise/start',{method:'POST',body:JSON.stringify({outDevice:ST.outDevice, level, fs:48000})});
}
function genStopAll(){
  return bridge('/sd/noise/stop',{method:'POST'});
}

// ── LIVE LEVEL MONITORING ─────────────────────────────────────────────────────
// Plays pink noise out the DSP and reads the UMIK-1's band-limited RMS live from
// the bridge (sounddevice) — the REW-less replacement for REW's input meter.
// Values are dBFS (relative); level matching only needs the deltas between
// channels at the same mic position, which dBFS preserves.
async function startLiveLevel(on){
  stopLiveLevel();
  if(ST.outDevice==null||ST.inDevice==null){ toast('Pick input (UMIK-1) and output devices first (EQ step panel)','err'); return; }
  ST.levelActiveOn = on;
  const ch = LEVEL_CHANNELS.find(c=>c.on===on) || {flo:20, fhi:20000};

  // Start the band-limited input meter, then pink noise through the soloed driver
  try{ await bridge('/sd/levels/start',{method:'POST',body:JSON.stringify({inDevice:ST.inDevice, fs:48000, flo:ch.flo, fhi:ch.fhi})}); }
  catch(e){ toast('Level meter error: '+e.message,'err'); ST.levelActiveOn=null; return; }
  try{ await genPlayPinkNoise(-12); }catch(e){ toast('Pink noise error: '+e.message,'err'); }

  renderLevelStep(); // update UI to show active state

  ST.levelPoll = setInterval(async()=>{
    try{
      const r = await bridge('/sd/levels/last');
      const d = await r.json();
      if(typeof d?.rmsDb==='number'){
        ST.levelReadings[on] = {spl: parseFloat(d.rmsDb.toFixed(2)), peak: d.peakDb, source:'live'};
        updateLevelCard(on);
      }
    }catch(_){}
  }, 150);

  toast(`Live monitoring: ${LEVEL_CHANNELS.find(c=>c.on===on)?.name}`,'ok');
}

function stopLiveLevel(){
  if(ST.levelPoll){ clearInterval(ST.levelPoll); ST.levelPoll=null; }
  const wasActive = ST.levelActiveOn !== null;
  ST.levelActiveOn = null;
  genStopAll().catch(_=>{});
  bridge('/sd/levels/stop',{method:'POST'}).catch(_=>{});
  if(wasActive) renderLevelStep(); // refresh UI so Stop button / LIVE badge clear
}

function updateLevelCard(on){
  // Lightweight update of just the SPL number and meter bar, no full re-render
  const r = ST.levelReadings[on];
  const ch = LEVEL_CHANNELS.find(c=>c.on===on);
  if(!r||!ch) return;
  const refSpl = ST.levelReadings[2]?.spl ?? null;
  const tf = (refSpl!==null&&!ch.isRef) ? levelTrimFor(ch.on, refSpl) : null;
  const trim = tf ? tf.trim : null;
  const meter = Math.max(0,Math.min(100,(r.spl+60)/40*100));
  const isClip = r.peak > -1;
  const card = document.getElementById(`lcard-${on}`);
  if(!card) { renderLevelStep(); return; } // full re-render if card gone
  const spl = card.querySelector('.lc-spl');
  const bar = card.querySelector('.lc-bar');
  const trimEl = card.querySelector('.lc-trim');
  if(spl){ spl.textContent=r.spl.toFixed(1)+' dB'; spl.className=`lc-spl${isClip?' clip':''}`; }
  if(bar){ bar.style.width=meter+'%'; bar.className=`lc-bar${isClip?' clip':''}`; }
  if(trimEl&&trim!==null){
    const tc=Math.abs(trim)<0.5?'ok':trim>0?'pos':'neg';
    trimEl.className=`lc-trim ${tc}`;
    trimEl.textContent=(trim>0?'+':'')+trim.toFixed(1)+' dB needed';
  }
}

// ── QUICK LEVEL READ ──────────────────────────────────────────────────────────
// One-shot version of the live meter: play pink noise, capture the UMIK's
// band-limited RMS for ~1.5 s, average it, and store as this channel's level.
// (REW-less — same sounddevice meter as Monitor live, just auto-stopped.)
async function readFromMeasurement(on){
  stopLiveLevel();
  if(ST.outDevice==null||ST.inDevice==null){ toast('Pick input (UMIK-1) and output devices first (EQ step panel)','err'); return; }
  const ch = LEVEL_CHANNELS.find(c=>c.on===on) || {flo:20, fhi:20000};
  try{
    await bridge('/sd/levels/start',{method:'POST',body:JSON.stringify({inDevice:ST.inDevice, fs:48000, flo:ch.flo, fhi:ch.fhi})});
    await genPlayPinkNoise(-12);
    toast(`Reading ${CH_NAMES[on]}…`,'ok');
    await new Promise(r=>setTimeout(r,700));               // let the meter settle
    const samples=[]; let peak=-120;
    for(let i=0;i<10;i++){
      await new Promise(r=>setTimeout(r,120));
      try{ const d=await (await bridge('/sd/levels/last')).json(); if(typeof d?.rmsDb==='number'){ samples.push(d.rmsDb); if(d.peakDb>peak) peak=d.peakDb; } }catch(_){}
    }
    await bridge('/sd/levels/stop',{method:'POST'}).catch(_=>{});
    await genStopAll().catch(_=>{});
    if(!samples.length){ toast('No level captured — check the UMIK input device','err'); return; }
    const avg = samples.reduce((a,b)=>a+b,0)/samples.length;
    ST.levelReadings[on] = { spl: parseFloat(avg.toFixed(2)), peak, uuid: null, source: 'quick read' };
    toast(`${CH_NAMES[on]}: ${avg.toFixed(1)} dB`,'ok');
    saveSession();
    renderLevelStep();
  }catch(e){ toast('Error: '+e.message,'err'); }
}

function setLevelMethod(m){
  ST.levelMethod = m;
  saveSession();
  renderLevelStep();
}

// ── APPLY LEVEL TRIM ──────────────────────────────────────────────────────────
function applyLevelTrim(on, trimDb){
  if(!ST.xml){toast('Load .afpx first','err');return;}
  try{
    const doc = new DOMParser().parseFromString(ST.xml,'text/xml');
    const oc  = doc.querySelector(`OC[ON="${on}"]`);
    if(!oc){toast(`Channel ON=${on} not found in .afpx`,'err');return;}
    const vol = oc.querySelector('Vol');
    if(!vol){toast('No Vol element found','err');return;}
    const curLin = parseFloat(vol.getAttribute('L'));
    const curDb  = 20*Math.log10(curLin);
    const newDb  = Math.max(-60, Math.min(6, curDb + trimDb));
    const newLin = Math.pow(10, newDb/20);
    vol.setAttribute('L', newLin.toString());
    ST.xml = new XMLSerializer().serializeToString(doc);
    const r = ST.levelReadings[on];
    if(r) r._appliedTrim = (r._appliedTrim||0) + trimDb;
    const ch = LEVEL_CHANNELS.find(c=>c.on===on);
    toast(`${ch?.name}: ${curDb.toFixed(1)} → ${newDb.toFixed(1)} dB (${trimDb>=0?'+':''}${trimDb.toFixed(1)} dB trim)`,'ok');
    saveSession();
    renderLevelStep();
  }catch(e){ toast('Trim failed: '+e.message,'err'); }
}

function applyAllTrims(){
  if(!ST.xml){toast('Load .afpx first','err');return;}
  const refSpl = ST.levelReadings[2]?.spl;
  if(refSpl===undefined){toast('No reference reading — measure L midbass first','err');return;}
  let applied = 0, capped = 0;
  LEVEL_CHANNELS.forEach(ch=>{
    const r = ST.levelReadings[ch.on];
    if(!r) return;   // reference included: a headroom shift trims it too
    const tf = levelTrimFor(ch.on, refSpl);
    if(!tf) return;
    if(tf.capped && Math.abs(tf.residual)>=0.5) capped++;
    if(Math.abs(tf.trim)>0.05){
      applyLevelTrim(ch.on, tf.trim);
      applied++;
    }
  });
  if(!applied){toast('Trims already applied — no change needed','ok');return;}
  toast(`Applied trims to ${applied} channels${capped?` — ${capped} L/R-capped at ${LR_BALANCE_CAP_DB} dB, finish those with time alignment`:''}`,'ok');
  saveSession();
}

// ── TIME ALIGNMENT ────────────────────────────────────────────────────────────
// Each <OC> in the .afpx carries a sibling <T P="0" PM="…" T="…"/> element next
// to <Vol>. Across a real tune, the "T" attribute on that element tracks the
// expected delay direction (right-side/near-seat channels read consistently
// higher than their left partners) in steps that line up with 0.01 ms — so we
// treat it as the per-channel delay in centiseconds-of-a-ms (T = delay_ms*100).
// This mapping is inferred from file analysis, not from Helix documentation —
// after exporting, open the file in PC-Tool's Time/Distance tab and confirm the
// displayed ms values look right before relying on it.
const SPEED_OF_SOUND_CM_PER_MS = 34.3; // 343 m/s

function readCurrentDelayMs(on){
  if(!ST.xml) return null;
  try{
    const doc = new DOMParser().parseFromString(ST.xml,'text/xml');
    const oc = doc.querySelector(`OC[ON="${on}"]`);
    const t = oc?.querySelector('T');
    const v = t?.getAttribute('T');
    if(v===null||v===undefined||v==='') return null;
    return parseFloat(v)/100;
  }catch(_){ return null; }
}

function applyTimeAlignment(){
  if(!ST.xml){toast('Load .afpx first','err');return;}
  const dists = ST.taDistances||{};
  const chans = [0,1,2,3,4,5,6,7];
  if(chans.some(on=>dists[on]==null||isNaN(dists[on]))){toast('Enter a distance for every channel first','err');return;}
  const maxDist = Math.max(...chans.map(on=>dists[on]));
  try{
    const doc = new DOMParser().parseFromString(ST.xml,'text/xml');
    let applied=0;
    chans.forEach(on=>{
      const oc = doc.querySelector(`OC[ON="${on}"]`);
      const t = oc?.querySelector('T');
      if(!t) return;
      const delayMs = (maxDist - dists[on]) / SPEED_OF_SOUND_CM_PER_MS;
      t.setAttribute('T', String(Math.round(delayMs*100)));
      applied++;
    });
    ST.xml = new XMLSerializer().serializeToString(doc);
    ST.taApplied = true;
    saveSession();
    renderStep(ST.currentStep);
    toast(`Wrote delays to ${applied} channels — verify against PC-Tool's Time/Distance tab before listening`,'ok');
  }catch(e){ toast('Time alignment failed: '+e.message,'err'); }
}

function setTaDistance(on, val){
  const n = parseFloat(val);
  if(val===''||isNaN(n)) delete ST.taDistances[on];
  else ST.taDistances[on]=n;
  saveSession();
  renderTimeAlignStep();
}

function clearTimeAlignment(){
  ST.taDistances={};
  ST.taApplied=false;
  saveSession();
  renderTimeAlignStep();
}

function renderTimeAlignStep(){
  const dists = ST.taDistances||{};
  const chans = [0,1,2,3,4,5,6,7];
  const allEntered = chans.every(on=>dists[on]!=null && !isNaN(dists[on]));
  const maxDist = allEntered ? Math.max(...chans.map(on=>dists[on])) : null;

  const groups = [
    {label:'Front tweeters', ons:[0,1]},
    {label:'Front midbass',  ons:[2,3]},
    {label:'Rear fill',      ons:[4,5]},
    {label:'Subwoofer',      ons:[6,7]},
  ];

  const rows = groups.map(g=>`
  <div style="margin-bottom:6px">
    <div style="font-family:'IBM Plex Mono';font-size:9px;letter-spacing:.14em;text-transform:uppercase;color:var(--ink3);margin:10px 0 4px">${g.label}</div>
    ${g.ons.map(on=>{
      const d = dists[on];
      const curMs = readCurrentDelayMs(on);
      const newMs = (allEntered && d!=null) ? (maxDist-d)/SPEED_OF_SOUND_CM_PER_MS : null;
      return `<div style="display:grid;grid-template-columns:140px 1fr 100px 100px;gap:10px;align-items:center;padding:5px 0;border-bottom:1px solid var(--line)">
      <div style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)">${CH_NAMES[on]}<br><span style="color:var(--ink3);font-size:9px">${AMP_NAMES[on]}</span></div>
      <input type="number" step="0.5" min="0" placeholder="distance (cm)" value="${d!=null?d:''}"
        oninput="setTaDistance(${on},this.value)"
        style="width:100%;font-family:'IBM Plex Mono';font-size:11px;background:var(--bg2);border:1px solid var(--line);border-radius:5px;padding:6px 8px;color:var(--ink1)">
      <div style="font-family:'IBM Plex Mono';font-size:10px;color:var(--ink3)">now: ${curMs!=null?curMs.toFixed(2)+' ms':'—'}</div>
      <div style="font-family:'IBM Plex Mono';font-size:10px;color:${newMs!=null?'var(--grn)':'var(--ink3)'}">${newMs!=null?'→ '+newMs.toFixed(2)+' ms':'—'}</div>
    </div>`;
    }).join('')}
  </div>`).join('');

  document.getElementById('stepBody').innerHTML=`
<div class="step-main" style="max-width:900px">

  <div class="ref-banner">
    <strong>How it works:</strong> Measure (or estimate) the distance from each driver to the centre of your head at the listening position, in cm — a tape measure or string works fine. The farthest driver becomes the 0 ms reference; every other channel gets delayed by its distance shortfall ÷ speed of sound (${SPEED_OF_SOUND_CM_PER_MS} cm/ms), so all six (or eight) arrive together.<br>
    <strong>Order matters:</strong> this writes delay values into the .afpx now, before any EQ filters are generated — so EQ in later steps is measured against an already time-aligned system, not layered on top of a skewed one.<br>
    <strong>⚠ Field mapping confidence:</strong> the delay value is written to the <code>&lt;T P PM T&gt;</code> element next to each channel's <code>&lt;Vol&gt;</code>, inferred from file analysis (units ≈ 0.01 ms). After exporting, open the file in PC-Tool's Time/Distance tab and confirm the displayed values look right before trusting it at volume — if they're off by a constant factor, tell me the displayed numbers and I'll recalibrate the conversion.
  </div>

  <div class="inst-card" style="margin-bottom:12px">
    <div class="inst-hdr"><div class="inst-num">📐</div><div class="inst-title-txt">Distance to ear, per driver (cm)</div></div>
    <div class="inst-body">
      ${rows}
    </div>
  </div>

  ${allEntered ? `
  <div class="note tip" style="margin-top:4px">
    All 8 distances entered. <strong>Apply</strong> writes the computed delays into the .afpx, then you can export and continue to EQ.
  </div>
  <div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">
    <button class="btn grn" onclick="applyTimeAlignment()">Apply time alignment to .afpx</button>
    <button class="btn prim" onclick="exportAfpx()">Export .afpx</button>
    <button class="btn" onclick="nextStep()">Proceed to EQ →</button>
    <button class="btn" onclick="clearTimeAlignment()">Clear distances</button>
  </div>` : `
  <div style="display:flex;gap:8px;align-items:center;margin-top:10px">
    <button class="btn" onclick="nextStep()">Skip time alignment →</button>
  </div>`}
</div>`;
}

// ── DUAL SUB OUTPUT MIRROR ─────────────────────────────────────────────────────
// Some installs route the same physical sub to two DSP outputs (e.g. dual
// voice-coil via Line Out G + H). Channel 7 starts flat, so without this it
// never gets the EQ/trim worked out for channel 6.
function mirrorSubToCh7(){
  if(!ST.xml){toast('Load .afpx first','err');return;}
  const ss=ST.stepState['ch6'];
  if(!ss.filters||!ss.filters.length){toast('No EQ filters on Subwoofer 1 (Line Out G) yet','err');return;}
  try{
    const doc=new DOMParser().parseFromString(ST.xml,'text/xml');
    const oc6=doc.querySelector('OC[ON="6"]'), oc7=doc.querySelector('OC[ON="7"]');
    if(!oc6||!oc7){toast('Channel 6/7 not found in .afpx','err');return;}
    const fils7=[...oc7.querySelectorAll('Fil')];
    fils7.filter(f=>f.getAttribute('T')==='17').forEach(f=>{f.setAttribute('T','1');f.setAttribute('G','0');});
    const slots7=fils7.filter(f=>f.getAttribute('T')==='1');
    const active6=[...oc6.querySelectorAll('Fil[T="17"]')];
    const count=Math.min(slots7.length, active6.length);
    for(let i=0;i<count;i++){
      slots7[i].setAttribute('T','17');
      slots7[i].setAttribute('F', active6[i].getAttribute('F'));
      slots7[i].setAttribute('Q', active6[i].getAttribute('Q'));
      slots7[i].setAttribute('G', active6[i].getAttribute('G'));
    }
    const vol6=oc6.querySelector('Vol'), vol7=oc7.querySelector('Vol');
    if(vol6&&vol7) vol7.setAttribute('L', vol6.getAttribute('L'));
    ST.xml=new XMLSerializer().serializeToString(doc);
    ST.subMirrored=true;
    saveSession();
    renderStep(ST.currentStep);
    toast(`Mirrored ${count} EQ filter${count!==1?'s':''} + level to Subwoofer 2 (Line Out H)`,'ok');
  }catch(e){toast('Mirror failed: '+e.message,'err');}
}

function clearLevels(){
  stopLiveLevel();
  ST.levelReadings={};
  renderLevelStep();
}

// ── VERIFY STEP ───────────────────────────────────────────────────────────────
// ── CROSSOVER HAND-OFF CHECK ──────────────────────────────────────────────────
// Scan the system sum around each crossover point. A deep narrow dip right at
// the hand-off is the signature of two drivers cancelling (phase), which no EQ
// can fix -- a polarity flip or delay tweak can. A hump means too much overlap.
function handoffCheck(sumPts){
  if(!sumPts||sumPts.length<8) return [];
  const subLp=effectiveBand(6).lp||80;
  const twHp=effectiveBand(0).hp||2400;
  const points=[
    {f:subLp, label:'Sub ↔ midbass', flip:'the subwoofer'},
    {f:twHp,  label:'Midbass ↔ tweeter', flip:'one tweeter (or midbass)'},
  ];
  const out=[];
  points.forEach(p=>{
    // shoulders half an octave either side = the "should be" level at the hand-off
    const refLo=bandAvgDb(sumPts, p.f/2.0, p.f/1.45);
    const refHi=bandAvgDb(sumPts, p.f*1.45, p.f*2.0);
    if(refLo==null||refHi==null) return;
    const ref=(refLo+refHi)/2;
    let minV=Infinity, maxV=-Infinity, minF=p.f, maxF=p.f;
    for(let f=p.f/1.33; f<=p.f*1.33; f*=Math.pow(2,1/48)){
      const v=interpMag(sumPts,f); if(v==null) continue;
      if(v<minV){minV=v;minF=f;}
      if(v>maxV){maxV=v;maxF=f;}
    }
    if(!isFinite(minV)) return;
    out.push({...p, dip:ref-minV, dipF:minF, hump:maxV-ref, humpF:maxF});
  });
  return out;
}
function handoffCard(ss){
  const checks=handoffCheck(ss.frPts);
  if(!checks.length) return '';
  const rows=checks.map(c=>{
    let txt, col;
    if(c.dip>=5){
      txt=`✗ ${c.dip.toFixed(1)} dB dip at ${fmtHz(c.dipF)} — likely phase cancellation between the two drivers. Try flipping the polarity of ${c.flip} in PC-Tool, re-measure ONLY this system sum, and keep whichever is flatter. EQ can't fix this.`;
      col='var(--red)';
    } else if(c.hump>=5){
      txt=`△ ${c.hump.toFixed(1)} dB hump at ${fmtHz(c.humpF)} — the drivers overlap too much here; check the crossover frequencies/slopes on both sides of the hand-off.`;
      col='var(--amber)';
    } else {
      txt=`✓ smooth (worst deviation ${Math.max(c.dip,c.hump).toFixed(1)} dB vs shoulders)`;
      col='var(--grn)';
    }
    return `<div style="padding:6px 0;border-top:1px solid var(--line)">
      <span style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)">${c.label} @ ${fmtHz(c.f)}:</span>
      <span style="font-family:'IBM Plex Mono';font-size:11px;color:${col}"> ${txt}</span>
    </div>`;
  }).join('');
  return `<div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">⇄</div><div class="inst-title-txt">Crossover hand-offs — checked automatically from the sum</div></div>
    <div class="inst-body">The level right at each crossover compared to its shoulders half an octave away. A deep dip here is drivers cancelling — fix with polarity/delay, never EQ.
      <div style="margin-top:6px">${rows}</div>
    </div>
  </div>`;
}

// ── COMBINED PAIR CHECKS (cancellation, not level) ────────────────────────────
// Per-channel curves (eqFrPts/frPts) already in memory from the EQ steps tell us
// what each driver does alone. A short extra sweep with just that pair unmuted
// tells us what they do together. If the pair sums to LESS than the louder of
// the two individuals across the band, that's destructive interference -- fix
// with polarity/delay, not EQ. No extra export/EQ pass needed, just one more
// sweep per pair with a different mute pattern in PC-Tool.
// nameTag: lowercase substring the user's REW measurement title must contain
// for captureCombinedCheck to prefer it over "most recent" -- keeps the four
// combined sweeps (taken close together, all full-range-ish) from getting
// mixed up with each other. nameHint is the human-readable suggestion shown
// in the instructions.
const COMBINED_PAIRS = [
  {id:'frontL', channels:[0,2], label:'Front L: tweeter + midbass', mute:'Front L High + Front L Low', nameHint:'Combo FL', nameTag:'combo fl'},
  {id:'frontR', channels:[1,3], label:'Front R: tweeter + midbass', mute:'Front R High + Front R Low', nameHint:'Combo FR', nameTag:'combo fr'},
  {id:'frontLR', channels:[2,3], label:'Front L + R midbass (imaging)', mute:'Front L Low + Front R Low', band:[300,3000], nameHint:'Combo LR', nameTag:'combo lr'},
  {id:'subMb', channels:[6,2], label:'Sub + Front L midbass (bass integration)', mute:'Subwoofer 1 + Front L Low', band:[40,160], nameHint:'Combo Sub', nameTag:'combo sub',
   phaseHint:' For sub/midbass this is most often a phase/timing issue: try the sub polarity switch, nudge the sub delay, or the HELIX sub phase slider — re-take this sweep after each and keep whichever sums highest at the crossover. Do not EQ a sub/midbass null; you would just burn headroom into a cancellation.'},
];

function combinedPairBand(pair){
  if(pair.band) return pair.band;
  const hp=effectiveBand(pair.channels[0]).hp||2400;
  return [hp/2, Math.min(hp*2, 16000)];
}

// For each band step, compare the combined measurement against the louder of
// the two individual curves at that frequency. A negative diff means the pair
// sums to LESS than either driver could do alone -- cancellation.
function combinedPairDiagnostic(pair, curveA, curveB, combinedPts){
  const [flo,fhi]=combinedPairBand(pair);
  let sum=0,n=0, worst=Infinity, worstF=null;
  for(let f=flo; f<=fhi; f*=Math.pow(2,1/24)){
    const a=interpMag(curveA,f), b=interpMag(curveB,f), c=interpMag(combinedPts,f);
    if(a==null||b==null||c==null) continue;
    const diff=c-Math.max(a,b);
    sum+=diff; n++;
    if(diff<worst){worst=diff; worstF=f;}
  }
  if(!n) return null;
  return {meanDiff:sum/n, worst, worstF, band:[flo,fhi]};
}

function combinedPairsCard(){
  const rows=COMBINED_PAIRS.map(pair=>{
    const ssA=ST.stepState['ch'+pair.channels[0]], ssB=ST.stepState['ch'+pair.channels[1]];
    const curveA=ssA&&(ssA.eqFrPts||ssA.frPts), curveB=ssB&&(ssB.eqFrPts||ssB.frPts);
    const haveIndividuals=!!(curveA&&curveB);
    const check=(ST.combinedChecks||{})[pair.id];
    const diag=(check&&haveIndividuals)?combinedPairDiagnostic(pair,curveA,curveB,check.points):null;
    const band=combinedPairBand(pair);
    let resultHtml;
    if(!haveIndividuals){
      resultHtml=`<div style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink3)">Measure both ${CH_NAMES[pair.channels[0]]} and ${CH_NAMES[pair.channels[1]]} in their EQ steps first.</div>`;
    } else if(!check){
      resultHtml=`<div style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink3)">Not measured yet — optional.</div>`;
    } else if(!diag){
      resultHtml=`<div style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink3)">Could not compute — check the curves overlap in ${fmtHz(band[0])}–${fmtHz(band[1])}.</div>`;
    } else {
      let txt,col;
      if(diag.worst<=-3){
        txt=`✗ ${Math.abs(diag.worst).toFixed(1)} dB below the louder driver alone at ${fmtHz(diag.worstF)} — likely cancellation. Try flipping polarity (or nudging delay) on one of these two channels, then re-take this combined measurement. EQ can't fix this.${pair.phaseHint||''}`;
        col='var(--red)';
      } else if(diag.worst<=-1.5){
        txt=`△ ${Math.abs(diag.worst).toFixed(1)} dB dip vs the louder driver alone at ${fmtHz(diag.worstF)} — borderline. Worth a polarity check if it sounds thin here.`;
        col='var(--amber)';
      } else {
        txt=`✓ combines cleanly (worst ${diag.worst>=0?'+':''}${diag.worst.toFixed(1)} dB vs the louder driver alone)`;
        col='var(--grn)';
      }
      resultHtml=`<div style="font-family:'IBM Plex Mono';font-size:11px;color:${col}">${txt}</div>
        <div style="font-family:'IBM Plex Mono';font-size:10px;color:var(--ink3);margin-top:2px">From: ${check.title}</div>`;
    }
    return `<div style="padding:8px 0;border-top:1px solid var(--line)">
      <div style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2);margin-bottom:3px"><b>${pair.label}</b> — checking ${fmtHz(band[0])}–${fmtHz(band[1])}</div>
      <div style="font-family:'IBM Plex Mono';font-size:10px;color:var(--ink3);margin-bottom:4px">In PC-Tool, mute everything except ${pair.mute}, Save &amp; Store, then click <em>Measure pair</em> — the app sweeps the two together and compares against the louder one alone.</div>
      ${resultHtml}
      <div style="margin-top:4px"><button class="btn" onclick="captureCombinedCheck('${pair.id}')" ${(!ST.connected||!haveIndividuals)?'disabled':''}>${check?'Re-measure':'Measure pair'}</button></div>
    </div>`;
  }).join('');
  return `<div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">⊕</div><div class="inst-title-txt">Combined pair checks (optional) — catch cancellation EQ can't fix</div></div>
    <div class="inst-body">Each pair's individual curves are already in memory from the EQ steps. Mute everything except that pair, take one sweep, and the app compares the combined measurement against the louder of the two individual curves. A dip below both individuals means the pair is partially cancelling — fix with polarity or delay, not EQ.
      <div class="indent">Uses the .afpx you already exported — no extra EQ pass, just an extra sweep per pair with a different mute pattern. Skip any pair you don't care about.</div>
    </div>
    <div class="inst-body">${rows}</div>
  </div>`;
}

async function captureCombinedCheck(pairId){
  if(!ST.connected){toast('Connect to the bridge first','err');return;}
  if(ST.calCurve==null||ST.inDevice==null||ST.outDevice==null){ toast('Set mic cal + devices on the EQ step first','err'); return; }
  const pair=COMBINED_PAIRS.find(p=>p.id===pairId);
  const label=pair?.label||'pair';
  try{
    toast(`Sweeping ${label}… (both drivers un-muted in PC-Tool)`,'ok');
    const body={f1:20,f2:20000,dur:ST.sweepDur||3.0,fs:48000,outDevice:ST.outDevice,inDevice:ST.inDevice,outChannel:0,
                cal:ST.calCurve?{points:ST.calCurve.points,sensFactor:ST.calCurve.sensFactor}:null,ppo:96,fracOct:12,includeSens:false,gain:ST.sweepGain??0.5};
    const r=await bridge('/sd/measure',{method:'POST',body:JSON.stringify(body)});
    const d=await r.json().catch(()=>null);
    if(!r.ok||!d?.points){toast('Pair sweep failed — '+errStr(d?.error||('HTTP '+r.status)),'err');return;}
    ST.combinedChecks=ST.combinedChecks||{};
    ST.combinedChecks[pairId]={points:d.points, title:label, capturedAt:Date.now()};
    saveSession();
    renderStep(ST.currentStep);
    toast(`Captured: ${label}`,'ok');
  }catch(e){toast('Error: '+e.message,'err');}
}

// ── PER-SIDE BALANCE CLASSIFIER ───────────────────────────────────────────────
// When BOTH front-side combined sweeps exist (frontL = L tweeter+midbass,
// frontR = R tweeter+midbass), classify how the two sides differ and route the
// fix to the correct processing layer instead of blindly EQ'ing the sum:
//   • broadband level offset  -> output GAIN trim on the louder side (or revisit
//     level matching) -- never EQ a simple level imbalance.
//   • same shape on both sides, both off target the same way -> symmetric INPUT
//     EQ (identical L+R filters) -- preserves phase/headroom, doesn't double up
//     Output EQ on two channels.
//   • different shape between the sides -> driver/position-specific; remeasure
//     the individual driver on the deviating side rather than EQ'ing the sum.
// Built entirely from data already captured -- no new measurement type.
const SIDE_BAND = {hp:200, lp:8000};        // imaging-critical front range
function sideBalanceAnalysis(){
  const L=(ST.combinedChecks||{}).frontL, R=(ST.combinedChecks||{}).frontR;
  if(!L||!R||!L.points||!R.points) return null;
  const an=lrAnalyze(L.points, R.points, SIDE_BAND);   // mean = L−R broadband; shape = tonal asymmetry
  if(!an) return null;
  const score=Math.max(0,Math.min(100,Math.round(100 - an.rms*12)));
  // Excess over target present on BOTH sides at once = a symmetric Input-EQ candidate.
  const shared=[];
  if(ST.targetCurve){
    const tL=alignTargetToCurve(ST.targetCurve, L.points, SIDE_BAND);
    const tR=alignTargetToCurve(ST.targetCurve, R.points, SIDE_BAND);
    const raw=[];
    for(let f=SIDE_BAND.hp; f<=SIDE_BAND.lp; f*=Math.pow(2,1/12)){
      const l=interpMag(L.points,f), r=interpMag(R.points,f), vl=interpMag(tL,f), vr=interpMag(tR,f);
      if(l==null||r==null||vl==null||vr==null) continue;
      const both=Math.min(l-vl, r-vr);          // excess shared by both sides
      if(both>=2) raw.push([f,both]);
    }
    // condense to peaks, half-octave dedupe, top 3 by size
    for(const [f,d] of raw.sort((a,b)=>b[1]-a[1])){
      if(shared.some(s=>Math.abs(Math.log2(s.f/f))<0.5)) continue;
      shared.push({f,d}); if(shared.length>=3) break;
    }
    shared.sort((a,b)=>a.f-b.f);
  }
  return {mean:an.mean, rms:an.rms, score, shared, haveTarget:!!ST.targetCurve};
}

function sideBalanceCard(){
  const a=sideBalanceAnalysis();
  const L=(ST.combinedChecks||{}).frontL, R=(ST.combinedChecks||{}).frontR;
  let body;
  if(!a){
    const missing=[!L?'Front L':null,!R?'Front R':null].filter(Boolean).join(' and ');
    body=`<div style="font-family:'IBM Plex Mono';font-size:11px;color:var(--ink3)">Capture the ${missing||'Front L and Front R'} combined sweep${missing.includes('and')?'s':''} above to classify how the two sides differ and route the fix to the right layer.</div>`;
  } else {
    const rows=[];
    // 1. broadband level → gain
    if(Math.abs(a.mean)>=1){
      const loud=a.mean>0?'Left':'Right';
      rows.push({col:'var(--amber)', t:`Level: <b>${loud}</b> side is ~${Math.abs(a.mean).toFixed(1)} dB louder broadband across 200 Hz–8 kHz. Trim the louder side with <b>output gain</b> (or revisit level matching) — don't EQ a level imbalance. A path-length gap this size is usually <b>time alignment</b>, not gain.`});
    } else {
      rows.push({col:'var(--grn)', t:`Level: sides within ${Math.abs(a.mean).toFixed(1)} dB broadband — balanced.`});
    }
    // 2. shape match → symmetric vs asymmetric
    if(a.score>=82){
      rows.push({col:'var(--grn)', t:`Shape: sides track closely (${a.score}% match) — any remaining tonal deviation is shared by both, so it's a <b>symmetric</b> problem.`});
    } else {
      rows.push({col:'var(--red)', t:`Shape: sides differ (${a.score}% match) — the mismatch is on one side only. This is <b>driver/position-specific</b>: re-measure the individual drivers on the off side and correct there, rather than EQ'ing the combined sum.`});
    }
    // 3. shared excess → input EQ candidates
    if(a.haveTarget){
      if(a.shared.length){
        const list=a.shared.map(s=>`${fmtHz(s.f)} (+${s.d.toFixed(1)} dB)`).join(', ');
        rows.push({col:'var(--ink2)', t:`Shared excess over target on <b>both</b> sides at ${list}. The phase-safe fix is a <b>symmetric Input EQ</b> cut (identical filters on the L and R input paths in PC-Tool) — that corrects both sides with one filter set and doesn't rotate L/R phase differently. Cutting both tweeters' Output EQ instead works but uses two filters and two phase rotations.`});
      } else {
        rows.push({col:'var(--grn)', t:`No excess shared by both sides over target — nothing calling for symmetric Input EQ.`});
      }
    }
    body=rows.map(r=>`<div style="font-family:'IBM Plex Mono';font-size:11px;color:${r.col};padding:5px 0;border-top:1px solid var(--line)">${r.t}</div>`).join('');
  }
  return `<div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">L⇋R</div><div class="inst-title-txt">Per-side balance — which layer fixes the L/R difference</div></div>
    <div class="inst-body">Reads the two front-side combined sweeps (from the checks above) and decides whether the left/right difference is a <em>level</em> problem (gain trim), a <em>symmetric tonal</em> problem (Input EQ, identical L+R), or a <em>one-side</em> problem (remeasure that driver). Keeps you from EQ'ing a sum when the real fix is a different layer.
      ${body}
    </div>
  </div>`;
}

// ── ASYMMETRIC-EQ GUARDRAIL ───────────────────────────────────────────────────
// IIR EQ rotates phase. Heavy DIFFERENT EQ on a matched L/R pair in the imaging
// band rotates the two sides' phase differently and smears the centre image. Scan
// each pair's Output PEQ in 500 Hz–4 kHz and warn when one side carries much more
// correction than the other, or has a strong narrow band the other side lacks.
const EQ_SYM_BAND=[500,4000];
const EQ_SYM_LOAD_DIFF=4;   // dB total |gain| difference between sides -> warn
const EQ_SYM_LONE_GAIN=3;   // dB; a band this strong with no counterpart -> warn
function bandFilters(on){
  const [lo,hi]=EQ_SYM_BAND;
  return ((ST.stepState['ch'+on]||{}).filters||[])
    .filter(f=>f&&f.freq>=lo&&f.freq<=hi&&Number(f.gain)&&!f._lrCorrection);
}
function asymmetricEqWarnings(){
  const out=[];
  [[0,1],[2,3]].forEach(([la,lb])=>{
    const fa=bandFilters(la), fb=bandFilters(lb);
    if(!fa.length&&!fb.length) return;
    const sum=arr=>arr.reduce((s,f)=>s+Math.abs(Number(f.gain)),0);
    const ta=sum(fa), tb=sum(fb);
    if(Math.abs(ta-tb)>=EQ_SYM_LOAD_DIFF){
      const more=ta>tb?la:lb;
      out.push(`${CH_NAMES[more]} carries ${Math.abs(ta-tb).toFixed(1)} dB more EQ than ${CH_NAMES[more===la?lb:la]} in ${EQ_SYM_BAND[0]/1000}–${EQ_SYM_BAND[1]/1000} kHz. If this is fixing a level difference, use output gain instead; if a one-sided resonance, confirm it on that driver's solo measurement.`);
    }
    // lone strong bands (no counterpart within half an octave on the other side)
    const lone=(side,other,name)=>side.filter(f=>Math.abs(Number(f.gain))>=EQ_SYM_LONE_GAIN &&
      !other.some(g=>Math.abs(Math.log2(g.freq/f.freq))<0.5))
      .forEach(f=>out.push(`${name}: ${Number(f.gain).toFixed(1)} dB at ${fmtHz(f.freq)} has no matching band on the other side. A strong one-sided correction here rotates that side's phase alone — make sure it's a real individual-driver resonance, not a level/position artefact.`));
    lone(fa,fb,CH_NAMES[la]); lone(fb,fa,CH_NAMES[lb]);
  });
  return out;
}
function eqSymmetryCard(){
  // only meaningful once at least the front channels have filters
  const any=[0,1,2,3].some(on=>((ST.stepState['ch'+on]||{}).filters||[]).length);
  if(!any) return '';
  const warns=asymmetricEqWarnings();
  const body=warns.length
    ? warns.map(w=>`<div style="font-family:'IBM Plex Mono';font-size:11px;color:var(--amber);padding:5px 0;border-top:1px solid var(--line)">⚠ ${w}</div>`).join('')
    : `<div style="font-family:'IBM Plex Mono';font-size:11px;color:var(--grn)">✓ L/R EQ is well matched in the imaging band — no phase-smear risk from asymmetric correction.</div>`;
  return `<div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">φ</div><div class="inst-title-txt">EQ symmetry — guard the centre image</div></div>
    <div class="inst-body">Heavy <em>different</em> EQ on the left vs right of a matched pair (500 Hz–4 kHz) rotates each side's phase differently and blurs the centre image. This flags where a one-sided correction might be better handled as gain or re-diagnosed on the individual driver.
      ${body}
    </div>
  </div>`;
}

// ── TOUCH-UP FILTER (post-sum fix-up) ─────────────────────────────────────────
// The system sum is a real measurement with all per-channel EQ already applied.
// If it shows a peak/dip the per-channel EQ couldn't see (e.g. L+R combing at
// the seat), this lets the user append one more PEQ band to a channel without
// disturbing what's already there -- it's just folded into the next export.
// A single-mic sum overstates how much of a peak is really there (combing and
// position account for some of it), so never cut the full measured excess --
// under-correct, and don't bother below a meaningful threshold.
const TOUCHUP_MIN_GAP_DB = 2.0;   // ignore anything closer than this to target
const TOUCHUP_FRACTION   = 0.75;  // correct ~3/4 of the excess, not all of it
const TOUCHUP_MAX_CUT_DB = 9;     // hard ceiling on a single suggested cut
const TOUCHUP_MAX_SUGGESTIONS = 4; // don't overwhelm the UI (or the PEQ slots)

// freqs already covered by existing touch-up bands, on the tweeter channels --
// suggestions walk PAST these so they never re-propose one you've already added
function touchupExistingFreqs(){
  return [0,1].flatMap(on=>((ST.stepState['ch'+on]||{}).filters||[]).filter(f=>f._touchup).map(f=>f.freq));
}

// Repeatedly call findBiggestPeak, skipping each hit, until the remaining gap
// drops below the meaningful threshold or we hit the cap.
// Crossover frequencies near the touch-up band — a cut landing on a hand-off is
// fixing a summation/phase feature with EQ, which the golden rule forbids. We
// seed the skip-list with them so suggestions walk past (findBiggestPeak excludes
// anything within 1/3 octave of a skip entry).
function touchupCrossoverFreqs(){
  const fs=[];
  [0,1,2,3].forEach(on=>{ const b=effectiveBand(on); if(b.hp) fs.push(b.hp); if(b.lp) fs.push(b.lp); });
  return fs;
}
function findTouchupSuggestions(curve, target, flo, fhi, existingFreqs){
  if(!curve||!target) return [];
  const skip=[...existingFreqs, ...touchupCrossoverFreqs()];
  const out=[];
  for(let i=0;i<TOUCHUP_MAX_SUGGESTIONS;i++){
    const s=findBiggestPeak(curve, target, flo, fhi, skip);
    if(!s||s.gap<TOUCHUP_MIN_GAP_DB) break;
    out.push(s);
    skip.push(s.freq);
  }
  return out;
}

// Is a touch-up peak present on BOTH front sides (symmetric)? If so it's better
// handled as one symmetric Input EQ cut than as Output cuts on both tweeters.
// Returns null when the per-side sweeps aren't both captured.
function touchupIsSymmetric(freq){
  const L=(ST.combinedChecks||{}).frontL, R=(ST.combinedChecks||{}).frontR;
  if(!L||!R||!L.points||!R.points||!ST.targetCurve) return null;
  const tL=alignTargetToCurve(ST.targetCurve,L.points,SIDE_BAND);
  const tR=alignTargetToCurve(ST.targetCurve,R.points,SIDE_BAND);
  const rl=interpMag(L.points,freq), rr=interpMag(R.points,freq);
  const vl=interpMag(tL,freq), vr=interpMag(tR,freq);
  if([rl,rr,vl,vr].some(v=>v==null)) return null;
  return (rl-vl>=1.5) && (rr-vr>=1.5);   // meaningful excess on each side
}

// Convert a raw peak {freq,gap,q} into the actual PEQ band we'd write.
function touchupBandFromSuggestion(s){
  return {
    freq: Math.round(s.freq*10)/10,
    q: Number(s.q.toFixed(2)),
    gain: -Math.round(Math.min(TOUCHUP_MAX_CUT_DB, s.gap*TOUCHUP_FRACTION)*10)/10,
  };
}

function touchupCard(ss){
  const target = ST.targetCurve ? alignTargetToCurve(ST.targetCurve, ss.frPts, null) : null;
  const existing=touchupExistingFreqs();
  const suggestions = target ? findTouchupSuggestions(ss.frPts, target, 3000, 16000, existing) : [];
  const slotInfo=(on)=>{
    const slots=peqSlotCount(on);
    const used=((ST.stepState['ch'+on]||{}).filters||[]).filter(f=>f._written!==false).length;
    return slots!=null?` (${used}/${slots} slots used)`:'';
  };
  const touchupCount=existing.length;

  let topMsg;
  if(!target){
    topMsg=`<div class="indent">Load a target curve (Setup step) for automatic suggestions, or read the frequency of the peak/dip off the chart above and enter it manually below.</div>`;
  } else if(suggestions.length){
    topMsg=`<div class="indent">${suggestions.length} band${suggestions.length>1?'s':''} in 3–16 kHz read ${TOUCHUP_MIN_GAP_DB.toFixed(0)}+ dB above target. Each suggested cut is ≈${Math.round(TOUCHUP_FRACTION*100)}% of the measured excess (a single-seat sum over-reads a peak) at a Q sized to the bump's width. Only the tweeters (Front L/R High) cover this band. Add them one at a time or all at once — each is appended to the channels checked below.</div>`;
  } else {
    const worst=findBiggestPeak(ss.frPts, target, 3000, 16000, existing);
    topMsg = worst
      ? `<div class="indent">The sum is within ${TOUCHUP_MIN_GAP_DB.toFixed(0)} dB of target across 3–16 kHz (worst +${worst.gap.toFixed(1)} dB at ${fmtHz(worst.freq)}) — no touch-up needed up here. Enter values manually only if you hear something the graph doesn't show.</div>`
      : `<div class="indent">No usable overlap with the target in 3–16 kHz — enter values manually if needed.</div>`;
  }

  const channelPickers=`
      <label style="display:flex;align-items:center;gap:5px;font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)"><input type="checkbox" id="tuCh0" checked> Front L High${slotInfo(0)}</label>
      <label style="display:flex;align-items:center;gap:5px;font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)"><input type="checkbox" id="tuCh1" checked> Front R High${slotInfo(1)}</label>`;

  const suggestionRows = suggestions.map(s=>{
    const b=touchupBandFromSuggestion(s);
    const sym=touchupIsSymmetric(s.freq);
    const symNote = sym===true
      ? `<div style="font-family:'IBM Plex Mono';font-size:10px;color:var(--amber);padding:0 0 4px 0">↳ this peak is on both L and R equally — a single symmetric <b>Input EQ</b> cut in PC-Tool fixes it with one filter and no L/R phase mismatch. Add below only if you prefer Output EQ.</div>`
      : '';
    return `<div style="display:flex;align-items:center;gap:14px;padding:5px 0;border-top:1px solid var(--line);font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)">
      <span style="min-width:60px">${fmtHz(s.freq)}</span>
      <span style="color:var(--ink3);min-width:110px">+${s.gap.toFixed(1)} dB over target</span>
      <span>→ ${b.gain.toFixed(1)} dB, Q ${b.q}</span>
      <button class="btn" style="margin-left:auto" onclick="addSuggestedTouchup(${b.freq},${b.q},${b.gain},this)">Add</button>
    </div>${symNote}`;
  }).join('');

  const inStyle="background:var(--bg2);border:1px solid var(--line);color:var(--ink1);border-radius:4px;padding:3px 6px;font-family:'IBM Plex Mono';font-size:12px";

  return `<div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">🔧</div><div class="inst-title-txt">Touch-up filter — fix what only shows up in the sum</div></div>
    <div class="inst-body">
      The system sum above is a <em>real measurement with all your EQ already applied</em>. If it shows peaks the per-channel EQ couldn't see — most often L+R combing at the listening position — add gentle cuts here. Each is appended to the channel's existing filters and folded into the next .afpx export; nothing else is touched. They cut only, never boost — filling a combing dip with gain just wastes headroom and moves with your head.
      ${topMsg}
    </div>
    ${suggestions.length?`<div class="inst-body">
      <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:4px">${channelPickers}</div>
      ${suggestionRows}
      <div class="inst-actions" style="margin-top:8px">
        <button class="btn prim" onclick="addAllSuggestedTouchups(this)">Add all ${suggestions.length}</button>
      </div>
    </div>`:''}
    <div class="inst-body" style="display:flex;gap:16px;flex-wrap:wrap;align-items:flex-end">
      <span style="font-family:'IBM Plex Mono';font-size:10px;color:var(--ink3);align-self:center">Custom band:</span>
      <label style="display:flex;flex-direction:column;gap:3px;font-family:'IBM Plex Mono';font-size:10px;color:var(--ink3)">Freq (Hz)<input type="number" id="tuFreq" value="8000" min="20" max="20000" style="width:90px;${inStyle}"></label>
      <label style="display:flex;flex-direction:column;gap:3px;font-family:'IBM Plex Mono';font-size:10px;color:var(--ink3)">Q<input type="number" id="tuQ" value="2" min="0.3" max="10" step="0.1" style="width:70px;${inStyle}"></label>
      <label style="display:flex;flex-direction:column;gap:3px;font-family:'IBM Plex Mono';font-size:10px;color:var(--ink3)">Gain (dB)<input type="number" id="tuGain" value="-3" step="0.5" style="width:80px;${inStyle}"></label>
      ${suggestions.length?'':channelPickers}
      <button class="btn" onclick="addTouchupFilter(this)" ${!ST.xml?'disabled':''}>Add custom band</button>
    </div>
    <div class="inst-actions">
      ${touchupCount?`<label style="display:flex;align-items:center;gap:5px;font-family:'IBM Plex Mono';font-size:11px;color:var(--ink2)">${touchupCount} touch-up band${touchupCount>1?'s':''} added</label>
      <button class="btn" onclick="removeTouchupFilters()">Remove all touch-up filters (${touchupCount})</button>`:''}
    </div>
  </div>`;
}

// Append one touch-up band to the checked tweeter channels. Disables the
// triggering button immediately (belt) and the re-render drops it from the
// suggestion list entirely (suspenders), so it can't be applied twice.
function applyTouchupBand(freq, q, gain, channels, label){
  if(!ST.xml){toast('Load .afpx first','err');return false;}
  channels.forEach(on=>{
    const ss=ST.stepState['ch'+on];
    if(!ss.filters) ss.filters=[];
    ss.filters.push({freq, q, gain, _touchup:true});
    applyFiltersToXml(on, ss.filters);
  });
  saveSession();
  renderStep(ST.currentStep);
  toast(`Added ${label} to ${channels.map(on=>CH_NAMES[on]).join(' & ')}`,'ok');
  return true;
}

function addSuggestedTouchup(freq, q, gain, btn){
  if(btn) btn.disabled=true;
  const channels=[0,1].filter(on=>document.getElementById('tuCh'+on)?.checked);
  if(!channels.length){toast('Select at least one channel','err'); if(btn) btn.disabled=false; return;}
  if(!applyTouchupBand(freq, q, gain, channels, `${fmtHz(freq)} (Q ${q}, ${gain} dB)`)&&btn) btn.disabled=false;
}

function addAllSuggestedTouchups(btn){
  if(btn) btn.disabled=true;
  if(!ST.xml){toast('Load .afpx first','err'); if(btn) btn.disabled=false; return;}
  const channels=[0,1].filter(on=>document.getElementById('tuCh'+on)?.checked);
  if(!channels.length){toast('Select at least one channel','err'); if(btn) btn.disabled=false; return;}
  const ss=ST.stepState['sum'];
  const target=ST.targetCurve?alignTargetToCurve(ST.targetCurve, ss.frPts, null):null;
  if(!target){toast('Load a target curve first','err'); if(btn) btn.disabled=false; return;}
  const suggestions=findTouchupSuggestions(ss.frPts, target, 3000, 16000, touchupExistingFreqs());
  if(!suggestions.length){toast('Nothing to add','err'); if(btn) btn.disabled=false; return;}
  channels.forEach(on=>{
    const cs=ST.stepState['ch'+on];
    if(!cs.filters) cs.filters=[];
    suggestions.forEach(s=>{
      const b=touchupBandFromSuggestion(s);
      cs.filters.push({freq:b.freq, q:b.q, gain:b.gain, _touchup:true});
    });
    applyFiltersToXml(on, cs.filters);
  });
  saveSession();
  renderStep(ST.currentStep);
  toast(`Added ${suggestions.length} touch-up band${suggestions.length>1?'s':''} to ${channels.map(on=>CH_NAMES[on]).join(' & ')}`,'ok');
}

function addTouchupFilter(btn){
  if(btn) btn.disabled=true;
  const freq=parseFloat(document.getElementById('tuFreq').value);
  const q=parseFloat(document.getElementById('tuQ').value);
  const gain=parseFloat(document.getElementById('tuGain').value);
  if(!isFinite(freq)||!isFinite(q)||!isFinite(gain)){toast('Enter valid frequency, Q and gain','err'); if(btn) btn.disabled=false; return;}
  if(gain>=0){toast('Touch-up is cut-only — enter a negative gain (boosting a combing dip just wastes headroom)','err'); if(btn) btn.disabled=false; return;}
  const channels=[0,1].filter(on=>document.getElementById('tuCh'+on)?.checked);
  if(!channels.length){toast('Select at least one channel','err'); if(btn) btn.disabled=false; return;}
  if(!applyTouchupBand(freq, q, gain, channels, `${fmtHz(freq)} (Q ${q}, ${gain>=0?'+':''}${gain} dB)`)&&btn) btn.disabled=false;
}

function removeTouchupFilters(){
  if(!ST.xml){toast('Load .afpx first','err');return;}
  let removed=0;
  [0,1].forEach(on=>{
    const ss=ST.stepState['ch'+on];
    if(!ss.filters||!ss.filters.length) return;
    const before=ss.filters.length;
    ss.filters=ss.filters.filter(f=>!f._touchup);
    if(ss.filters.length!==before){
      removed+=before-ss.filters.length;
      applyFiltersToXml(on, ss.filters);
    }
  });
  if(!removed){toast('No touch-up filters to remove','err');return;}
  saveSession();
  renderStep(ST.currentStep);
  toast(`Removed ${removed} touch-up filter${removed!==1?'s':''}`,'ok');
}

// ── RETROFIT REFINEMENT ONTO AN ALREADY-TUNED .AFPX ───────────────────────────
// Applies the same restraint pass (refineFilters) to the PEQ bands ALREADY
// written in the loaded .afpx -- no re-measuring. Reads each channel's active
// PK bands straight from the XML, drops the sub-floor / over-cap ones per role,
// and bypasses them (T=17 -> T=1, G=0). Only ever removes bands; never adds or
// moves one, so crossovers/levels/delays are untouched. Idempotent.
function refineLoadedTune(){
  if(!ST.xml){toast('Load your .afpx first','err');return;}
  try{
    const doc=new DOMParser().parseFromString(ST.xml,'text/xml');
    let totalMerged=0, chChanged=0; const summary=[];
    for(let on=0; on<=7; on++){
      const oc=doc.querySelector(`OC[ON="${on}"]`);
      if(!oc) continue;
      const role=CH_ROLE[on]||'midbass';
      const active=[...oc.querySelectorAll('Fil[T="17"]')];
      if(active.length<2) continue;
      const bands=active.map(f=>({
        freq:parseFloat(f.getAttribute('F')),
        q:parseFloat(f.getAttribute('Q')),
        gain:parseFloat(f.getAttribute('G')),
      }));
      const kept=refineFilters(bands, role);
      if(kept.length===bands.length) continue;   // nothing dropped or merged
      // full rewrite of this channel's PEQ slots with the refined set
      active.forEach(el=>{ el.setAttribute('T','1'); el.setAttribute('G','0'); });
      const slots=[...oc.querySelectorAll('Fil')].filter(x=>x.getAttribute('T')==='1');
      const ordered=[...kept].sort((a,b)=>Number(a.freq)-Number(b.freq));
      const count=Math.min(slots.length, ordered.length);
      for(let k=0;k<count;k++){
        slots[k].setAttribute('T','17');
        slots[k].setAttribute('F',Number(ordered[k].freq).toFixed(2));
        slots[k].setAttribute('Q',Number(ordered[k].q).toFixed(3));
        slots[k].setAttribute('G',Number(ordered[k].gain).toFixed(3));
      }
      totalMerged+=kept.filter(k=>k._merged).length;
      chChanged++;
      summary.push(`${CH_NAMES[on]} ${bands.length}→${kept.length}`);
      // keep in-memory state + report + predicted curve in sync
      const ss=ST.stepState['ch'+on];
      if(ss){
        ss.filters=kept;
        ss._refineDropped=(ss._refineDropped||0)+(bands.length-kept.length);
        recomputePredicted(ss);
      }
    }
    if(!chChanged){toast('Nothing to refine — every band is above the floor, within the per-role cap, and not mergeable','ok');return;}
    ST.xml=new XMLSerializer().serializeToString(doc);
    saveSession();
    renderStep(ST.currentStep);
    toast(`Refined: ${summary.join(', ')}${totalMerged?` — ${totalMerged} band${totalMerged!==1?'s':''} merged from overlapping clusters`:''} — export to save`,'ok');
  }catch(e){toast('Refine failed: '+e.message,'err');}
}

function renderVerifyStep(){
  const doneCount=EQ_CHANNELS.filter(c=>ST.stepState[c.id].status==='done').length;
  const ss=ST.stepState['sum'];
  const isDone=ss.status==='done';
  document.getElementById('stepBody').innerHTML=`
<div class="step-main">
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">✨</div><div class="inst-title-txt">Refine this tune — thin micro-bands &amp; merge stacked cuts</div></div>
    <div class="inst-body">Applies the refinement pass to the filters <em>already in your loaded .afpx</em> — no re-measuring. Per channel it drops sub-audibility bands, merges clusters of overlapping narrow cuts into one wider band (only when the single band provably matches the cluster's combined response), and holds rear fill to a light touch.
      <div class="indent">Never deepens or invents a correction. Crossovers, levels and delays are untouched. Safe to re-run; does nothing once a tune is already lean. Export afterwards to save the cleaned file.</div>
    </div>
    <div class="inst-actions"><button class="btn prim" onclick="refineLoadedTune()" ${!ST.xml?'disabled':''}>Refine loaded tune now</button></div>
  </div>
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">01</div><div class="inst-title-txt">Export the patched .afpx</div></div>
    <div class="inst-body">${doneCount} of ${EQ_CHANNELS.length} channels processed. Export the updated tune file and load it into PC-Tool (File → Load, or open the file directly).</div>
    <div class="inst-actions"><button class="btn grn" onclick="exportAfpx()" ${!ST.xml?'disabled':''}>Export .afpx</button></div>
  </div>
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">02</div><div class="inst-title-txt">Unmute all channels and take a full-system measurement</div></div>
    <div class="inst-body">${ST.rewless
      ? `In PC-Tool, unmute every channel and click <em>Save &amp; Store</em>. Then click <em>Measure system sum</em> below — the app sweeps the whole system at the driver's seat.`
      : `In PC-Tool, unmute everything and click <em>Save &amp; Store</em>.<br>In REW, take a full-system sweep with the mic at the driver's seat. Name it <code>System sum</code>.`}<br>
      Check the crossover hand-off regions: sub↔midbass at 80 Hz, midbass↔tweeter at 2.4 kHz.
    </div>
    <div class="inst-actions">
      <button class="btn prim" onclick="${ST.rewless?'measureSystemSum()':`onMeasDone(${STEPS.length-1})`}" ${!ST.connected?'disabled':''}>${ST.rewless?'Measure system sum':'Detect system measurement'}</button>
      ${isDone?`<button class="btn" onclick="reDoStep(${STEPS.length-1})">Re-measure</button>`:''}
    </div>
  </div>
  <div class="note tip">
    <b>Phase check:</b> Show L tweeter and L midbass together on the per-driver charts. The hand-off at 2.4 kHz should be smooth — if there's a dip, try flipping polarity on one driver. Same for sub and midbass at 80 Hz.
  </div>
  ${isDone&&ss.frPts?handoffCard(ss):''}
  ${combinedPairsCard()}
  ${sideBalanceCard()}
  ${lrSummaryCard()}
  ${eqSymmetryCard()}
  ${isDone&&ss.frPts?touchupCard(ss):''}
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">📄</div><div class="inst-title-txt">Full tuning report — every page, one document</div></div>
    <div class="inst-body">An executive summary (scorecard + anything worth checking), then one page per measured driver with its FR chart, EQ filters and L/R balance, plus level matching and the system sum.
      <div class="indent">Opens in a new tab — use the browser's <em>Print → Save as PDF</em> to get a paginated PDF, one section per page.</div>
    </div>
    <div class="inst-actions"><button class="btn prim" onclick="openFullReport()">Open full report</button></div>
  </div>
  <div id="waitArea"></div>
  ${isDone?`
  <div class="inst-card">
    <div class="inst-hdr"><div class="inst-num">03</div><div class="inst-title-txt">Read the result, then decide: done, or one more pass</div></div>
    <div class="inst-body">
      Look at the System sum curve on the right. You're not chasing dead-flat — you're checking for problems:
      <div class="indent">
        • <b>Smooth overall slope</b> — a gentle downward tilt from bass to treble (a "house curve") is normal and usually sounds better than flat. Big jagged peaks/dips (3dB+) are what to chase.<br>
        • <b>80 Hz hand-off</b> — a notch here usually means sub and midbass are out of phase; a big hump means too much overlap. Try flipping the sub's polarity in PC-Tool and re-measuring this step (no need to redo the other channels) to see which is flatter.<br>
        • <b>2.4 kHz hand-off</b> — same idea for midbass↔tweeter.<br>
        • <b>Compare to the per-channel graphs</b> — if one band looks notably worse in the sum than it did solo, that's a sign of a destructive interaction with its neighbour rather than that channel's own EQ.
      </div>
    </div>
    <div class="inst-body">
      <b>If something's off:</b> use the left-hand step list to jump back to the affected channel, re-measure, let it generate new filters, then come back here, re-export, reload in PC-Tool, and re-take the System sum. Repeat until the hand-offs look clean — usually 1-2 passes is enough.
      <div class="indent">
        <b>If it looks good:</b> you're done with the SQ tune for this session. Save the final <code>.afpx</code> with a dated filename (e.g. <code>golf_sq_2026-06-11.afpx</code>) so you have a known-good backup before any future changes. Then do a listen test with familiar music — tonal balance and imaging are the real final check, the graph just gets you in the ballpark.
      </div>
    </div>
  </div>`:''}
</div>
<div class="step-aside">
  ${ST.rewless?'':`<div class="meas-watch"><div class="mw-title">REW measurements</div><div id="measWatchList">Connect to see</div></div>`}
  ${isDone&&ss.frPts?`
    <div class="fr-plot-wrap" style="margin-top:10px">
      <canvas class="fr-cv" id="frCanvas" height="160"></canvas>
      <div class="fr-legend">
        <div class="fl-item"><div class="fl-swatch" style="background:#cc3333"></div> System sum</div>
        ${ST.targetCurve?`<div class="fl-item"><div class="fl-swatch" style="border-top:2px dashed var(--grn)"></div> Target (shape, level-matched)</div>`:''}
      </div>
    </div>`:`<canvas class="fr-cv" id="frCanvas" style="display:none" height="160"></canvas>`}
</div>`;
  refreshMeasWatch();
  if(isDone&&ss.frPts) setTimeout(()=>drawFrCanvas(ss.frPts,null,null),50);
}

// ── MEASUREMENT PROCESSING ────────────────────────────────────────────────────
async function onMeasDone(idx){
  const step=STEPS[idx];
  const ss=ST.stepState[step.id];
  ss.status='running';
  renderRail();

  const waitArea=document.getElementById('waitArea');
  if(waitArea) waitArea.innerHTML=`<div class="wait-box" id="waitBox"><div class="wait-spin"></div><div><div class="wait-text">Fetching measurements from REW…</div><div class="wait-sub" id="waitSub">Checking for new measurement</div></div></div>`;

  try{
    // get current measurements list
    const r=await bridge('/rew/measurements');
    const meas=await r.json();
    if(!Array.isArray(meas)||!meas.length){
      setWait('err','No measurements found in REW','Make sure you ran a sweep in REW first');
      ss.status='pending'; renderRail(); return;
    }

    // find the most recent one
    let latest=meas[meas.length-1];

    // the final "system sum" step is a verification measurement only --
    // there's no per-channel EQ to match here, just pull the FR for review
    if(step.channel===null){
      // Prefer a measurement actually named "sum" (as instructed) over whatever
      // happens to be most recent -- a stray re-take of an earlier channel
      // could otherwise get pulled in as the "System sum".
      const named=[...meas].reverse().find(m=>(m.title||'').toLowerCase().includes('sum'));
      if(named && named.uuid!==latest.uuid){
        latest=named;
      } else if(!named && !(latest.title||'').toLowerCase().includes('sum')){
        toast(`No measurement named "System sum" found — using most recent: "${latest.title}". Rename in REW and re-measure this step if that's wrong.`,'warn');
      }
      ss.uuid=latest.uuid;
      setWait('','Measurement found: '+latest.title,'Pulling frequency response…');
      try{
        const fr=await bridge(`/rew/measurements/${latest.uuid}/fr?smoothing=1%2F12&ppo=96`);
        const fd=await fr.json();
        if(fd.points) ss.frPts=fd.points;
      }catch(_){}
      setWait('done','✓ System sum captured','Review the curve and hand-off regions below');
      ss.status='done';
      saveSession();
      renderRail();
      renderStep(idx);
      return;
    }

    ss.uuid=latest.uuid;
    setWait('','Measurement found: '+latest.title,'Running EQ target matching…');

    // run EQ match -- restrict to this channel's pass-band so REW's match
    // range (default 20-100 Hz) actually overlaps the measurement. The band is
    // the channel's actual crossover (read from the .afpx) or the user override.
    const role=CH_ROLE[step.channel]||'midbass';
    const band=effectiveBand(step.channel);
    const tgtFile=ST.targetPath||'';
    const matchBody={equaliser:'Generic', startFreq: band.hp, endFreq: band.lp, targetShape: role==='sub'?'Subwoofer':'Full range', maxBoost: MAX_BOOST_DB, targetFile: tgtFile};
    const mr=await bridge(`/rew/measurements/${latest.uuid}/eq-match`,{method:'POST',body:JSON.stringify(matchBody)});
    const md=await mr.json();

    if(!md.ok){
      setWait('err','EQ match failed: '+errStr(md.error),'Try selecting the measurement manually in REW and re-running');
      ss.status='pending'; renderRail(); return;
    }

    const rawFilters=md.filters||[];
    if(!rawFilters.length){
      setWait('warn','Match completed but no filters generated','REW may not have a target set — load a target curve and retry');
      ss.status='pending'; renderRail(); return;
    }
    const filters=refineFilters(rawFilters, role);
    ss._refineDropped=rawFilters.length-filters.length;

    ss.filters=filters;
    setWait('done', filters.length?`✓ ${filters.length} PEQ filter${filters.length!==1?'s':''}${ss._refineDropped>0?` (refined from ${rawFilters.length})`:''}`:'✓ Channel already on target — no EQ needed','Pulling frequency response…');

    // pull FR
    try{
      const fr=await bridge(`/rew/measurements/${latest.uuid}/fr?smoothing=1%2F12&ppo=96`);
      const fd=await fr.json();
      if(fd.points) ss.frPts=fd.points;
      const efr=await bridge(`/rew/measurements/${latest.uuid}/eq-fr?ppo=96`);
      const efd=await efr.json();
      if(efd.points) ss.eqFrPts=efd.points;
    }catch(_){}

    // REW's eq-fr was predicted from its FULL raw match -- recompute from the
    // refined set so charts/levels/L+R logic see what's actually written
    recomputePredicted(ss);

    // polarity check -- compare against this channel's L/R counterpart, if measured
    try{
      const pr=await bridge(`/rew/measurements/${latest.uuid}/polarity`);
      const pd=await pr.json();
      if(pd.polarity) ss.polarity=pd.polarity;
    }catch(_){}

    // optional L/R balance correction -- only kicks in once the pair channel
    // has also been measured; merged into the same filter set/slot budget
    const lrFilters=lrCorrectionFilters(step.channel);
    if(lrFilters.length){
      filters.push(...lrFilters);
      ss.filters=dedupeFilters(filters);
      recomputePredicted(ss);   // include the L/R bands in the prediction too
    }

    // apply to afpx XML
    if(step.channel!==null&&ST.xml){
      const applied=applyFiltersToXml(step.channel, filters);
      if(applied) setWait('done',`✓ ${filters.length} filters written to ${CH_NAMES[step.channel]}`,'Export .afpx when all channels are done');
    }

    ss.status='done';
    saveSession();
    renderRail();
    renderStep(idx);

  }catch(e){
    setWait('err','Error: '+e.message,'Check bridge is running and REW is connected');
    ss.status='pending'; renderRail();
  }
}

function setWait(type,text,sub){
  const wb=document.getElementById('waitBox');
  if(!wb)return;
  if(type) wb.className='wait-box '+type;
  wb.querySelector('.wait-text').textContent=text;
  const s=wb.querySelector('#waitSub')||wb.querySelector('.wait-sub');
  if(s) s.textContent=sub||'';
}

// ── APPLY FILTERS TO XML ──────────────────────────────────────────────────────
function applyFiltersToXml(on, filters){
  if(!ST.xml) return false;
  try{
    const parser=new DOMParser();
    const doc=parser.parseFromString(ST.xml,'text/xml');
    const oc=doc.querySelector(`OC[ON="${on}"]`);
    if(!oc) return false;
    const fils=[...oc.querySelectorAll('Fil')];
    // bypass existing PEQs
    fils.filter(f=>f.getAttribute('T')==='17').forEach(f=>{f.setAttribute('T','1');f.setAttribute('G','0');});
    // find free slots
    const slots=fils.filter(f=>f.getAttribute('T')==='1');

    // If REW generated more filters than this channel has slots, keep the most
    // AUDIBLE ones (largest |gain|) instead of just the first N REW returned.
    // Annotate each filter so the UI/report can show which were written/dropped.
    let chosen=filters;
    if(filters.length>slots.length){
      const ranked=[...filters].sort((a,b)=>Math.abs(Number(b.gain))-Math.abs(Number(a.gain)));
      chosen=ranked.slice(0,slots.length);
      const keep=new Set(chosen);
      filters.forEach(f=>{ f._written = keep.has(f); });
    } else {
      filters.forEach(f=>{ f._written = true; });
    }
    // write chosen bands in frequency order for readability
    const ordered=[...chosen].sort((a,b)=>Number(a.freq)-Number(b.freq));
    const count=Math.min(slots.length, ordered.length);
    for(let i=0;i<count;i++){
      slots[i].setAttribute('T','17');
      slots[i].setAttribute('F',parseFloat(ordered[i].freq).toFixed(2));
      slots[i].setAttribute('Q',parseFloat(ordered[i].q).toFixed(3));
      slots[i].setAttribute('G',parseFloat(ordered[i].gain).toFixed(3));
    }
    ST.xml=new XMLSerializer().serializeToString(doc);
    return true;
  }catch(e){toast('XML patch error: '+e.message,'err');return false;}
}

// ── TUNING REPORT ─────────────────────────────────────────────────────────────
function generateReport(){
  const lines=[];
  lines.push('SQ TUNING SESSION REPORT');
  lines.push('Generated: '+new Date().toLocaleString());
  lines.push('Source file: '+(ST.afpxName||'(none loaded)'));
  lines.push('');

  EQ_CHANNELS.forEach(step=>{
    const ss=ST.stepState[step.id];
    const name=CH_NAMES[step.channel];
    lines.push(`── ${name} (${step.phase}) ` + '─'.repeat(Math.max(0,40-name.length-step.phase.length)));
    lines.push('Status: '+ss.status);
    const b=effectiveBand(step.channel);
    lines.push(`EQ-match band: ${b.hp} Hz → ${b.lp} Hz`);
    if(ss.polarity) lines.push('Polarity: '+ss.polarity);
    if(ss.filters&&ss.filters.length){
      lines.push('Filters applied:');
      ss.filters.forEach(f=>{
        const freq=Number(f.freq).toFixed(1).padStart(8);
        const gain=Number(f.gain);
        const tag=f._lrCorrection?'  (L/R balance correction)':'';
        lines.push(`  ${(f.type||'PK').padEnd(4)} ${freq} Hz   gain ${gain>=0?'+':''}${gain.toFixed(1)} dB   Q ${Number(f.q).toFixed(2)}${tag}`);
      });
    } else {
      lines.push('Filters applied: none');
    }
    if(ss.filters&&ss.filters.length){
      const warns=filterWarnings(ss.filters, peqSlotCount(step.channel), step.channel);
      if(warns.length){
        lines.push('Warnings:');
        warns.forEach(w=>lines.push(`  ${w.lvl==='warn'?'! ':'- '}${w.msg}`));
      }
    }
    lines.push('');
  });

  lines.push('── Polarity check summary ' + '─'.repeat(30));
  Object.entries(CH_PAIR).forEach(([a,b])=>{
    if(Number(a)>Number(b)) return; // print each pair once
    const sa=ST.stepState['ch'+a];
    const sb=ST.stepState['ch'+b];
    if(sa?.polarity&&sb?.polarity){
      const ok=sa.polarity===sb.polarity;
      lines.push(`${CH_NAMES[a]} / ${CH_NAMES[b]}: ${sa.polarity} / ${sb.polarity}  ${ok?'OK':'** MISMATCH **'}`);
    }
  });
  lines.push('');

  lines.push('── L/R match summary ' + '─'.repeat(35));
  Object.keys(CH_PAIR).map(Number).forEach(on=>{
    const m=lrMatch(on);
    if(!m||m.on>m.pairOn) return; // each pair once
    let l=`${CH_NAMES[m.on]} / ${CH_NAMES[m.pairOn]}: ${m.score}% match (${m.rms.toFixed(1)} dB RMS, ${m.basis==='eq'?'predicted post-EQ':'raw pre-EQ'})`;
    if(Math.abs(m.mean)>=1) l+=`, ${Math.abs(m.mean).toFixed(1)} dB level offset`;
    if(m.score<72) l+='  ** CHECK **';
    lines.push(l);
    m.worst.forEach(w=>lines.push(`    gap at ${fmtHz(w.f)}: ${w.d>0?CH_NAMES[m.on]:CH_NAMES[m.pairOn]} +${Math.abs(w.d).toFixed(1)} dB`));
  });
  lines.push('');

  if(Object.keys(ST.levelReadings).length){
    lines.push('── Level readings ' + '─'.repeat(38));
    LEVEL_CHANNELS.forEach(ch=>{
      const r=ST.levelReadings[ch.on];
      if(!r) return;
      lines.push(`${ch.name}: ${r.spl.toFixed(1)} dB${ch.isRef?' (reference)':''}`);
    });
    lines.push('');
  }

  const sumSs=ST.stepState['sum'];
  lines.push('── System sum ' + '─'.repeat(42));
  lines.push('Status: '+sumSs.status);

  return lines.join('\n');
}

function downloadReport(){
  const text=generateReport();
  const blob=new Blob([text],{type:'text/plain'});
  const a=document.createElement('a');
  a.href=URL.createObjectURL(blob);
  a.download='tuning_report_'+new Date().toISOString().slice(0,10)+'.txt';
  a.click();
  toast('Report downloaded','ok');
}

// ── FULL HTML TUNING REPORT ────────────────────────────────────────────────────
// A standalone, printable document: an executive summary page, then one page
// per measured driver (FR chart + filters + L/R balance), a level-matching
// page, and a system-sum page. Opens in a new tab; each .rpage section is its
// own page when printed/saved as PDF (page-break-after in the embedded CSS).
function renderChartPNG(opts){
  const {curves, freqLo=20, freqHi=20000, band=null, legend=[], width=640, height=210}=opts;
  const W=width,H=height,DPR=2;
  const cv=document.createElement('canvas');
  cv.width=W*DPR; cv.height=H*DPR;
  const ctx=cv.getContext('2d'); ctx.scale(DPR,DPR);
  ctx.fillStyle='#fff'; ctx.fillRect(0,0,W,H);
  const PL=42,PR=12,PT=14,PB=22,pw=W-PL-PR,ph=H-PT-PB;
  const allV=curves.flatMap(c=>(c.pts||[]).map(p=>p[1]));
  let yMin=Math.floor((Math.min(...allV)-4)/6)*6;
  let yMax=Math.ceil((Math.max(...allV)+4)/6)*6;
  if(!isFinite(yMin)||!isFinite(yMax)||yMax<=yMin){yMin=-18;yMax=6;}
  const FMIN=Math.log10(freqLo),FMAX=Math.log10(freqHi);
  const fx=f=>PL+(Math.log10(Math.max(f,freqLo))-FMIN)/(FMAX-FMIN)*pw;
  const gy=d=>PT+(yMax-d)/(yMax-yMin)*ph;
  if(band){
    const bx0=fx(Math.max(band.hp,freqLo)), bx1=fx(Math.min(band.lp,freqHi));
    ctx.fillStyle='rgba(40,140,200,.07)'; ctx.fillRect(bx0,PT,Math.max(0,bx1-bx0),ph);
  }
  [20,50,100,200,500,1000,2000,5000,10000,20000].filter(f=>f>=freqLo&&f<=freqHi).forEach(f=>{
    ctx.strokeStyle='#ececf1';ctx.lineWidth=1;
    ctx.beginPath();ctx.moveTo(fx(f),PT);ctx.lineTo(fx(f),PT+ph);ctx.stroke();
  });
  for(let d=yMin;d<=yMax;d+=6){
    ctx.strokeStyle = d===0?'#cfcfd6':'#f3f3f6';
    ctx.beginPath();ctx.moveTo(PL,gy(d));ctx.lineTo(PL+pw,gy(d));ctx.stroke();
    ctx.fillStyle='#9a9aa6';ctx.font='9px IBM Plex Mono,monospace';ctx.textAlign='right';
    ctx.fillText(d+' dB',PL-5,gy(d)+3);
  }
  ctx.strokeStyle='#d6d6dd';ctx.strokeRect(PL,PT,pw,ph);
  ctx.fillStyle='#9a9aa6';ctx.font='9px IBM Plex Mono,monospace';ctx.textAlign='center';
  const labelFreqs=[...new Set([freqLo,...[20,50,100,200,500,1000,2000,5000,10000,20000].filter(f=>f>freqLo*1.05&&f<freqHi*0.95),freqHi])];
  labelFreqs.forEach(f=>ctx.fillText(fmtHz(f),fx(f),H-6));
  curves.forEach(c=>{
    if(!c.pts||c.pts.length<2) return;
    ctx.beginPath();ctx.strokeStyle=c.color;ctx.lineWidth=1.8;ctx.lineJoin='round';
    if(c.dash)ctx.setLineDash(c.dash);else ctx.setLineDash([]);
    let first=true;
    c.pts.forEach(([f,v])=>{
      if(f<freqLo*0.99||f>freqHi*1.01) return;
      const x=fx(f),y=gy(Math.max(yMin,Math.min(yMax,v)));
      first?(ctx.moveTo(x,y),first=false):ctx.lineTo(x,y);
    });
    ctx.stroke();ctx.setLineDash([]);
  });
  if(legend.length){
    ctx.font='10px IBM Plex Mono,monospace';ctx.textAlign='left';
    let lx=PL+8;
    legend.forEach(l=>{
      ctx.fillStyle=l.color;ctx.fillRect(lx,PT+6,12,3);
      ctx.fillStyle='#555';ctx.fillText(l.label,lx+16,PT+10);
      lx+=16+ctx.measureText(l.label).width+18;
    });
  }
  return cv.toDataURL('image/png');
}

function reportFiltersTable(filters){
  if(!filters||!filters.length) return '<p class="rp-muted">No EQ filters generated for this channel.</p>';
  const rows=filters.map((f,i)=>{
    const g=Number(f.gain), q=Number(f.q);
    const flag=g>MAX_BOOST_DB+0.05||(g>0&&q>=4)||(g<0&&q>=8);
    const dropped=f._written===false;
    const cls=dropped?'dropped':flag?'flag':f._lrCorrection?'lr':'';
    const tag=f._touchup?' 🔧':f._lrCorrection?' ↔':dropped?' ⨯':flag?' ⚠':'';
    return `<tr class="${cls}"><td>${i+1}${tag}</td><td>${parseFloat(f.freq).toFixed(1)} Hz</td><td>${q.toFixed(2)}</td>
      <td class="${g>0?'pos':g<0?'neg':''}">${g>=0?'+':''}${g.toFixed(2)} dB</td></tr>`;
  }).join('');
  return `<table class="ftab"><thead><tr><th>#</th><th>Freq</th><th>Q</th><th>Gain</th></tr></thead><tbody>${rows}</tbody></table>`;
}

const REPORT_CSS = `
  @page{ size:A4; margin:14mm; }
  *{box-sizing:border-box}
  body{font-family:'IBM Plex Sans',Arial,sans-serif;color:#23232b;margin:0;background:#e9e9ee}
  h1{font-size:28px;margin:0 0 4px}
  h2{font-size:20px;margin:0 0 10px;color:#1a1a1f}
  h3{font-size:13px;margin:18px 0 6px;text-transform:uppercase;letter-spacing:.06em;color:#555}
  .rp-eyebrow{font-family:'IBM Plex Mono',monospace;font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:#c87800;margin-bottom:6px}
  .rp-meta{font-family:'IBM Plex Mono',monospace;font-size:11px;color:#777;margin-bottom:16px}
  .rpage{background:#fff;max-width:780px;margin:0 auto 18px;padding:26px 32px;page-break-after:always;border-radius:4px;box-shadow:0 1px 4px rgba(0,0,0,.08)}
  .rpage:last-child{page-break-after:auto}
  .verdict{font-weight:600;padding:10px 14px;border-radius:4px;margin:12px 0 16px;font-size:13px}
  .verdict.good{background:#e6f8ef;color:#1a7a4c;border:1px solid #b6e8cf}
  .verdict.warn{background:#fdf3e3;color:#9a5d00;border:1px solid #f0d6a6}
  table.scorecard{width:100%;border-collapse:collapse;margin-bottom:14px;font-size:13px}
  table.scorecard td{padding:5px 8px;border-bottom:1px solid #eee}
  table.scorecard td:first-child{color:#777}
  table.scorecard td:last-child{text-align:right;font-family:'IBM Plex Mono',monospace;font-weight:600}
  .rp-warnlist ul{margin:6px 0 0;padding-left:20px;font-size:12px;color:#9a5d00}
  .rp-warnlist li{margin-bottom:3px}
  .rp-note{font-size:12px;color:#1a7a4c;background:#e6f8ef;border:1px solid #b6e8cf;border-radius:4px;padding:8px 10px}
  .rp-toc ol{font-size:12px;color:#555;padding-left:20px}
  .rp-muted{color:#999;font-size:12px}
  img.chart{width:100%;display:block;margin:8px 0 4px;border:1px solid #eee;border-radius:3px}
  table.meta-table{font-size:12px;border-collapse:collapse;margin-bottom:8px}
  table.meta-table td{padding:3px 10px 3px 0;color:#555}
  table.meta-table td:first-child{color:#999}
  table.ftab{width:100%;border-collapse:collapse;font-size:12px;margin-top:6px}
  table.ftab th{text-align:left;font-family:'IBM Plex Mono',monospace;font-size:9px;letter-spacing:.1em;text-transform:uppercase;color:#999;border-bottom:1px solid #ddd;padding:4px 8px}
  table.ftab td{padding:4px 8px;border-bottom:1px solid #f0f0f0;font-family:'IBM Plex Mono',monospace}
  table.ftab td.pos{color:#1a7a4c}
  table.ftab td.neg{color:#c0392b}
  table.ftab tr.flag{background:#fdf3e3}
  table.ftab tr.lr{background:#e9f8f8}
  table.ftab tr.dropped{opacity:.4;text-decoration:line-through}
  .rp-toolbar{position:sticky;top:0;background:#e9e9ee;padding:10px 0;text-align:center;z-index:5}
  .rp-toolbar button{font-family:'IBM Plex Mono',monospace;font-size:12px;padding:8px 18px;border-radius:4px;border:1px solid #ccc;background:#fff;cursor:pointer}
  .rp-toolbar button:hover{background:#f0f0f0}
  @media print{ .no-print{display:none} body{background:#fff} .rpage{box-shadow:none;margin:0;max-width:none} }
`;

function generateFullReportHtml(){
  const dateStr=new Date().toLocaleString();
  const measureSteps=EQ_CHANNELS;
  const doneSteps=measureSteps.filter(s=>ST.stepState[s.id].status==='done');
  const totalFilters=doneSteps.reduce((n,s)=>n+(ST.stepState[s.id].filters||[]).filter(f=>f._written!==false).length,0);

  const pairScores=[];
  Object.keys(CH_PAIR).map(Number).forEach(on=>{
    const m=lrMatch(on);
    if(!m||m.on>m.pairOn) return;
    pairScores.push(m);
  });
  const avgScore=pairScores.length?Math.round(pairScores.reduce((s,m)=>s+m.score,0)/pairScores.length):null;

  const polarityIssues=[];
  Object.entries(CH_PAIR).forEach(([a,b])=>{
    if(Number(a)>Number(b)) return;
    const sa=ST.stepState['ch'+a];
    const sb=ST.stepState['ch'+b];
    if(sa?.polarity&&sb?.polarity&&sa.polarity!==sb.polarity){
      polarityIssues.push(`${CH_NAMES[a]} (${sa.polarity}) vs ${CH_NAMES[b]} (${sb.polarity})`);
    }
  });

  const allWarnings=[];
  doneSteps.forEach(step=>{
    const ss=ST.stepState[step.id];
    filterWarnings(ss.filters||[], peqSlotCount(step.channel), step.channel).filter(w=>w.lvl==='warn')
      .forEach(w=>allWarnings.push(`${CH_NAMES[step.channel]}: ${w.msg}`));
  });
  pairScores.forEach(m=>{ if(m.score<72) allWarnings.push(`${CH_NAMES[m.on]} / ${CH_NAMES[m.pairOn]}: L/R balance only ${m.score}% match — worth evening out.`); });
  polarityIssues.forEach(p=>allWarnings.push(`Polarity mismatch: ${p}`));
  asymmetricEqWarnings().forEach(w=>allWarnings.push(`EQ symmetry — ${w}`));

  const levelsRead=Object.keys(ST.levelReadings).length;
  const allDone=doneSteps.length===measureSteps.length;
  const verdictGood=allWarnings.length===0&&allDone;

  const scorecard=[
    ['Channels tuned', `${doneSteps.length} / ${measureSteps.length}`],
    ['Total PEQ filters written', totalFilters],
    ['L/R balance (avg of pairs)', avgScore!=null?avgScore+'%':'—'],
    ['Polarity', polarityIssues.length?`${polarityIssues.length} mismatch${polarityIssues.length>1?'es':''}`:'all matched'],
    ['Level matching', `${levelsRead} / ${LEVEL_CHANNELS.length} channels read`],
    ['L/R balance correction', ST.lrCorrection?'enabled':'off'],
    ['System sum', ST.stepState['sum'].status==='done'?'captured':'not yet captured'],
  ];
  const cover=`
  <section class="rpage cover">
    <div class="rp-eyebrow">SQ TUNING SESSION — EXECUTIVE REPORT</div>
    <h1>Tuning Report</h1>
    <div class="rp-meta">Generated ${dateStr}<br>Source file: ${ST.afpxName||'(none loaded)'}</div>
    <div class="verdict ${verdictGood?'good':'warn'}">${verdictGood?'✓ Tune looks solid — ready for in-car listening checks.':'⚠ A few items below are worth a look before calling this final.'}</div>
    <table class="scorecard">${scorecard.map(([k,v])=>`<tr><td>${k}</td><td>${v}</td></tr>`).join('')}</table>
    ${allWarnings.length?`<div class="rp-warnlist"><h3>Worth checking</h3><ul>${allWarnings.map(w=>`<li>${w}</li>`).join('')}</ul></div>`:'<div class="rp-note">No outstanding warnings flagged across channels, L/R balance, or polarity.</div>'}
    <div class="rp-toc"><h3>Contents</h3><ol>
      ${doneSteps.map(s=>`<li>${CH_NAMES[s.channel]} — ${s.phase}</li>`).join('')}
      ${levelsRead?'<li>Level matching</li>':''}
      <li>System sum / verification</li>
    </ol></div>
  </section>`;

  const channelPages=doneSteps.map(step=>{
    const ss=ST.stepState[step.id];
    const band=effectiveBand(step.channel);
    const m=lrMatch(step.channel);
    const curves=[];
    if(ST.targetCurve) curves.push({pts:alignTargetToCurve(ST.targetCurve, ss.eqFrPts||ss.frPts, band), color:'#22aa66', dash:[4,4]});
    if(ss.eqFrPts) curves.push({pts:ss.eqFrPts, color:'#1aa8a8', dash:[3,3]});
    if(ss.frPts) curves.push({pts:ss.frPts, color:'#cc3333'});
    const legend=[
      ...(ST.targetCurve?[{label:'Target (shape)',color:'#22aa66'}]:[]),
      ...(ss.eqFrPts?[{label:'EQ predicted',color:'#1aa8a8'}]:[]),
      ...(ss.frPts?[{label:'Raw measured',color:'#cc3333'}]:[]),
    ];
    const frImg=ss.frPts?renderChartPNG({curves,band,legend}):null;

    let lrBlock='';
    if(m){
      const lrImg=renderChartPNG({
        curves:[{pts:m.a,color:'#1aa8a8'},{pts:m.b,color:'rgba(217,154,48,.95)'}],
        freqLo:m.lo, freqHi:m.hi,
        legend:[{label:CH_NAMES[m.on],color:'#1aa8a8'},{label:CH_NAMES[m.pairOn],color:'rgba(217,154,48,.95)'}],
      });
      const offTxt=Math.abs(m.mean)>=1?`, ${Math.abs(m.mean).toFixed(1)} dB level offset`:'';
      const worstTxt=m.worst.length?` Biggest gaps: `+m.worst.map(w=>`${fmtHz(w.f)} (${w.d>0?CH_NAMES[m.on]:CH_NAMES[m.pairOn]} +${Math.abs(w.d).toFixed(1)} dB)`).join(', ')+'.':'';
      lrBlock=`<h3>L/R balance vs ${CH_NAMES[m.pairOn]}</h3>
        <p><strong>${m.score}% match</strong> (${m.rms.toFixed(1)} dB RMS, ${m.basis==='eq'?'predicted post-EQ':'raw, pre-EQ'})${offTxt}.${worstTxt}</p>
        <img class="chart" src="${lrImg}">`;
    }

    const polTxt=ss.polarity?`<tr><td>Polarity</td><td>${ss.polarity}</td></tr>`:'';
    const slots=peqSlotCount(step.channel);

    return `
  <section class="rpage">
    <div class="rp-eyebrow">${step.phase}</div>
    <h2>${CH_NAMES[step.channel]}</h2>
    <table class="meta-table">
      <tr><td>EQ-match band</td><td>${band.hp} Hz – ${band.lp} Hz</td></tr>
      ${polTxt}
      <tr><td>PEQ filters used</td><td>${(ss.filters||[]).filter(f=>f._written!==false).length}${slots!=null?` / ${slots} slots`:''}</td></tr>
    </table>
    ${frImg?`<img class="chart" src="${frImg}">`:'<p class="rp-muted">No measurement captured.</p>'}
    <h3>EQ filters</h3>
    ${reportFiltersTable(ss.filters)}
    ${lrBlock}
  </section>`;
  }).join('');

  let levelsPage='';
  if(levelsRead){
    const refSpl=ST.levelReadings[2]?.spl;
    const rows=LEVEL_CHANNELS.map(ch=>{
      const r=ST.levelReadings[ch.on];
      const trim=(r&&refSpl!=null&&!ch.isRef)?(refSpl-r.spl+levelOffset(ch.on)):null;
      return `<tr><td>${ch.name}</td><td>${ch.amp}</td><td>${r?r.spl.toFixed(1)+' dB':'—'}</td>
        <td>${ch.isRef?'reference':trim!=null?(trim>0?'+':'')+trim.toFixed(1)+' dB':'—'}</td></tr>`;
    }).join('');
    levelsPage=`
  <section class="rpage">
    <div class="rp-eyebrow">LEVELS</div>
    <h2>Level Matching</h2>
    <p>Per-driver SPL readings and the trim applied to balance each channel against the L midbass reference (rear fill deliberately ~10 dB below front).</p>
    <table class="ftab"><thead><tr><th>Channel</th><th>Output</th><th>SPL reading</th><th>Trim</th></tr></thead><tbody>${rows}</tbody></table>
  </section>`;
  }

  const sumSs=ST.stepState['sum'];
  let sumImg=null;
  if(sumSs.frPts){
    const curves=[{pts:sumSs.frPts,color:'#cc3333'}];
    const legend=[{label:'System sum',color:'#cc3333'}];
    if(ST.targetCurve){ curves.push({pts:alignTargetToCurve(ST.targetCurve, sumSs.frPts, null),color:'#22aa66',dash:[4,4]}); legend.push({label:'Target (shape)',color:'#22aa66'}); }
    sumImg=renderChartPNG({curves,legend});
  }
  const lrRows=pairScores.map(m=>{
    const off=Math.abs(m.mean)>=1?` · ${Math.abs(m.mean).toFixed(1)} dB level offset`:'';
    return `<tr><td>${CH_NAMES[m.on]} ↔ ${CH_NAMES[m.pairOn]}</td><td>${m.score}% match${off}</td></tr>`;
  }).join('');
  const sumPage=`
  <section class="rpage">
    <div class="rp-eyebrow">VERIFY</div>
    <h2>System Sum</h2>
    ${sumImg?`<img class="chart" src="${sumImg}">`:'<p class="rp-muted">No full-system measurement captured yet.</p>'}
    ${lrRows?`<h3>L/R balance summary</h3><table class="ftab"><thead><tr><th>Pair</th><th>Match</th></tr></thead><tbody>${lrRows}</tbody></table>`:''}
    <p class="rp-muted">Status: ${sumSs.status}</p>
  </section>`;

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>SQ Tuning Report — ${dateStr}</title>
<style>${REPORT_CSS}</style>
</head><body>
  <div class="no-print rp-toolbar"><button onclick="window.print()">Print / Save as PDF</button></div>
  ${cover}
  ${channelPages}
  ${levelsPage}
  ${sumPage}
</body></html>`;
}

function openFullReport(){
  if(!EQ_CHANNELS.some(s=>ST.stepState[s.id].status==='done')){
    toast('Measure at least one channel before generating the report','err');
    return;
  }
  const html=generateFullReportHtml();
  const w=window.open('','_blank');
  if(!w){ toast('Pop-up blocked — allow pop-ups for this page to view the report','err'); return; }
  w.document.open();
  w.document.write(html);
  w.document.close();
  toast('Report opened in a new tab — use Print → Save as PDF for a multi-page PDF','ok');
}

// ── EXPORT AFPX ───────────────────────────────────────────────────────────────
function exportAfpx(){
  if(!ST.xml){toast('No .afpx loaded','err');return;}
  if(typeof pako==='undefined'){toast('pako not loaded','err');return;}
  const bytes=new TextEncoder().encode(ST.xml);
  const comp=pako.deflate(bytes,{level:6});
  const header=new Uint8Array(ST.xmlHeader||[0,0,98,18]);
  const out=new Uint8Array(4+comp.length);
  out.set(header,0);out.set(comp,4);
  const blob=new Blob([out],{type:'application/octet-stream'});
  const a=document.createElement('a');
  a.href=URL.createObjectURL(blob);
  a.download=(ST.afpxName||'tune').replace('.afpx','')+'_tuned.afpx';
  a.click();
  toast('Exported '+a.download,'ok');
}

// ── MEASUREMENT WATCH LIST ────────────────────────────────────────────────────
async function refreshMeasWatch(){
  if(ST.rewless) return;   // no REW measurement list in rewless mode
  if(!ST.connected){
    const el=document.getElementById('measWatchList');
    if(el) el.innerHTML='<div style="font-family:IBM Plex Mono;font-size:10px;color:var(--ink3)">Connect to REW first</div>';
    return;
  }
  try{
    const r=await bridge('/rew/measurements');
    const meas=await r.json();
    const el=document.getElementById('measWatchList');if(!el)return;
    if(!Array.isArray(meas)||!meas.length){el.innerHTML='<div style="font-family:IBM Plex Mono;font-size:10px;color:var(--ink3)">No measurements yet</div>';return;}
    const snap=meas.map(m=>m.uuid);
    const isNew=uuid=>ST.measSnapshot.length&&!ST.measSnapshot.includes(uuid);
    el.innerHTML=meas.slice(-6).reverse().map(m=>`
<div class="mw-item">
  <div class="mw-dot ${isNew(m.uuid)?'fresh':''}"></div>
  <div class="mw-name ${isNew(m.uuid)?'fresh':''}">${m.title||'Untitled'}</div>
  <div class="mw-date">${(m.date||'').split(' ')[0]}</div>
  <button class="mw-assign" onclick="assignMeas('${m.uuid}','${(m.title||'').replace(/'/g,"\\'")}')">Use</button>
</div>`).join('');
    ST.measSnapshot=snap;
  }catch(_){}
}

async function assignMeas(uuid,title){
  const i=ST.currentStep;
  const step=STEPS[i];
  // On the consolidated EQ screen there's no single "current channel" -- route the
  // chosen measurement to whichever channel its title names.
  if(step&&step.type==='eq'){
    const c=EQ_CHANNELS.find(c=>title.toLowerCase().includes((CH_NAMES[c.channel]||'').toLowerCase()));
    if(!c){ toast(`"${title}" doesn't match a channel name (e.g. "Front L Low") — rename it in REW or use the per-row Process button.`,'warn'); return; }
    return withEqLock(async()=>{
      toast(`Using "${title}" → ${c.label}`,'ok');
      ST.stepState[c.id].status='running'; renderRail();
      const res=await runChannelEq(c.channel, uuid);
      saveSession(); renderRail(); renderStep(ST.currentStep);
      if(res.ok&&res.targetMissed){ toast(`${c.label}: ${res.n} filters, but EQ'd to FLAT not your curve — ${res.targetReason}`,'warn'); return; }
      toast(res.ok?`${c.label}: ${res.n} filter${res.n!==1?'s':''}`:`${c.label} failed — ${errStr(res.error)}`, res.ok?'ok':'err');
    });
  }
  const ss=ST.stepState[step.id];
  ss.uuid=uuid;
  toast('Using: '+title,'ok');
  // trigger processing with this specific uuid
  await processUuid(i, uuid);
}

// ── CONSOLIDATED EQ: shared per-channel core + single / batch drivers ─────────
function setEqProgress(msg){ const el=document.getElementById('eqProgress'); if(el) el.textContent=msg||''; }

// Most-recent-first measurement whose REW title contains the channel's name
// (e.g. "Front L Low"). The channel names are all unique and none is a substring
// of another, so a plain contains-match is unambiguous.
function findMeasForChannel(meas, on){
  const name=(CH_NAMES[on]||'').toLowerCase();
  if(!name||!Array.isArray(meas)) return null;
  return [...meas].reverse().find(m=>(m.title||'').toLowerCase().includes(name))||null;
}

// The per-channel EQ pipeline, run against a specific measurement uuid. Identical
// math to the old per-step flow (eq-match over the channel's band -> refine ->
// pull FR/EQ-FR -> polarity -> optional L/R correction -> write to the .afpx).
// Updates ST.stepState['ch'+on] but does NO rendering/toasting -- the caller owns
// that, so it works for both a single channel and a batch loop.
// Coerce any error value (string, Error, or a raw object from the bridge) into
// a readable string -- avoids "[object Object]" toasts when REW's API returns
// a JSON error body instead of a plain message.
function errStr(e){
  if(e==null) return 'unknown error';
  if(typeof e==='string') return e;
  if(e instanceof Error) return e.message;
  if(typeof e==='object'){
    if(e.message) return typeof e.message==='string'?e.message:JSON.stringify(e.message);
    try{ return JSON.stringify(e); }catch(_){ return String(e); }
  }
  return String(e);
}

async function runChannelEq(on, uuid){
  const ss=ST.stepState['ch'+on];
  ss.status='running'; ss.uuid=uuid;
  try{
    const role=CH_ROLE[on]||'midbass';
    const band=effectiveBand(on);
    // Per-driver EQ target: prefer this driver's exact Nono SUM slice (already has
    // its crossover baked in) over the single combined house curve.
    const tgtFile=ST.targetPath||'';
    const matchBody={equaliser:'Generic', startFreq:band.hp, endFreq:band.lp, targetShape: role==='sub'?'Subwoofer':'Full range', maxBoost:MAX_BOOST_DB, targetFile:tgtFile};
    const md=await (await bridge(`/rew/measurements/${uuid}/eq-match`,{method:'POST',body:JSON.stringify(matchBody)})).json();
    if(!md.ok){ ss.status='pending'; return {ok:false, error:errStr(md.error)||'match failed'}; }
    // Did REW actually aim at the Resonix curve, or silently fall back to flat?
    // hc.applied===false with a target requested means the match targeted FLAT --
    // the result will look "EQ'd" but won't follow the chosen house curve.
    const hc=md.houseCurve;
    ss.targetMissed = !!(hc && hc.requested && !hc.applied);
    ss.targetReason = ss.targetMissed ? (hc.reason||'house curve not applied') : null;
    const rawFilters=md.filters||[];
    if(!rawFilters.length){ ss.status='pending'; return {ok:false, error:'no filters generated (set a target curve?)'}; }
    const filters=refineFilters(rawFilters, role);
    ss._rawCount=rawFilters.length;
    ss._refineDropped=rawFilters.length-filters.length;
    ss._matchBand={hp:band.hp, lp:band.lp};
    ss.filters=filters;
    try{
      const fd=await (await bridge(`/rew/measurements/${uuid}/fr?smoothing=1%2F12&ppo=96`)).json();
      if(fd.points)ss.frPts=fd.points;
      const efd=await (await bridge(`/rew/measurements/${uuid}/eq-fr?ppo=96`)).json();
      if(efd.points)ss.eqFrPts=efd.points;
    }catch(_){}
    recomputePredicted(ss);
    try{ const pd=await (await bridge(`/rew/measurements/${uuid}/polarity`)).json(); if(pd.polarity) ss.polarity=pd.polarity; }catch(_){}
    const lrFilters=lrCorrectionFilters(on);
    if(lrFilters.length){ filters.push(...lrFilters); ss.filters=dedupeFilters(filters); recomputePredicted(ss); }
    if(ST.xml) applyFiltersToXml(on, filters);
    ss.status='done';
    return {ok:true, n:ss.filters.length, title:'', targetMissed:ss.targetMissed, targetReason:ss.targetReason};
  }catch(e){ ss.status='pending'; return {ok:false, error:errStr(e)}; }
}

// REW can only run ONE "Match target" at a time -- firing a second eq-match while
// one is still settling makes REW return an "already running" error. This guards
// every entry point (per-row Process, Process all, watch-list "Use") so they
// serialise instead of colliding.
let _eqBusy=false;
async function withEqLock(fn){
  if(_eqBusy){ toast('An EQ match is already running — wait for it to finish.','warn'); return null; }
  _eqBusy=true;
  try{ return await fn(); }
  finally{ _eqBusy=false; }
}

// Single driver: find its named sweep and process it.
async function processChannel(on){
  if(!ST.connected){toast('Connect to REW first','err');return;}
  return withEqLock(async()=>{
  const ss=ST.stepState['ch'+on];
  setEqProgress(`Looking for "${CH_NAMES[on]}"…`);
  try{
    const meas=await (await bridge('/rew/measurements')).json();
    if(!Array.isArray(meas)||!meas.length){ setEqProgress(''); toast('No measurements found in REW','err'); return; }
    const m=findMeasForChannel(meas, on);
    if(!m){ setEqProgress(''); toast(`No measurement named "${CH_NAMES[on]}" found in REW — name the sweep that, then retry.`,'warn'); return; }
    setEqProgress(`Processing ${CH_NAMES[on]}…`);
    ss.status='running'; renderRail();
    const res=await runChannelEq(on, m.uuid);
    saveSession(); renderRail(); renderStep(ST.currentStep);
    setEqProgress('');
    if(res.ok&&res.targetMissed){ toast(`${CH_NAMES[on]}: ${res.n} filters, but EQ'd to FLAT not your curve — ${res.targetReason}`,'warn'); return; }
    toast(res.ok?`${CH_NAMES[on]}: ${res.n} filter${res.n!==1?'s':''} from "${m.title}"`:`${CH_NAMES[on]} failed — ${errStr(res.error)}`, res.ok?'ok':'err');
  }catch(e){ ss.status='pending'; renderRail(); setEqProgress(''); toast('Error: '+e.message,'err'); }
  });
}

// All drivers in one pass: fetch the measurement list once, name-match each
// channel, run them in L-before-R order (so L/R correction folds the second side
// toward the first), skipping + reporting any whose sweep is missing.
async function processAllChannels(){
  if(!ST.connected){toast('Connect to REW first','err');return;}
  return withEqLock(async()=>{
  let meas;
  try{ meas=await (await bridge('/rew/measurements')).json(); }
  catch(e){ toast('Could not reach REW: '+e.message,'err'); return; }
  if(!Array.isArray(meas)||!meas.length){ toast('No measurements found in REW','err'); return; }
  const done=[], missing=[], failed=[]; let targetMissed=false;
  let i=0;
  for(const c of EQ_CHANNELS){
    i++;
    const m=findMeasForChannel(meas, c.channel);
    if(!m){ missing.push(c.label); continue; }
    setEqProgress(`Processing ${c.label}… (${i}/${EQ_CHANNELS.length})`);
    ST.stepState[c.id].status='running'; renderRail();
    const res=await runChannelEq(c.channel, m.uuid);
    if(res.ok){ done.push(c.label); if(res.targetMissed) targetMissed=true; } else failed.push(`${c.label} (${errStr(res.error)})`);
    saveSession(); renderRail();
  }
  setEqProgress('');
  renderStep(ST.currentStep);
  const parts=[`${done.length} processed`];
  if(missing.length) parts.push(`${missing.length} not found (${missing.join(', ')})`);
  if(failed.length) parts.push(`${failed.length} failed (${failed.join(', ')})`);
  if(targetMissed) parts.push(`⚠ EQ'd to FLAT — your target curve file wasn't found, fix the path & re-run`);
  toast(parts.join(' · '), (failed.length||targetMissed)?'err':missing.length?'warn':'ok');
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// REW-LESS PATH: connect to the bridge directly, capture via in-app log sweep,
// match with our own JS optimiser (matchTargetPeq). No REW process involved.
// ═══════════════════════════════════════════════════════════════════════════

// In rewless mode "connected" just means the bridge process is reachable — there
// is no REW API to talk to. connect() (toolbar + setup) dispatches here.
async function connectBridge(){
  const dot=document.getElementById('connDot'); const lbl=document.getElementById('connLbl');
  if(dot){dot.className='conn-dot';} if(lbl) lbl.textContent='Connecting…';
  try{
    const r=await bridge('/');
    if(!r.ok) throw new Error('HTTP '+r.status);
    const d=await r.json().catch(()=>({}));
    ST.connected=true;
    if(dot) dot.className='conn-dot live';
    if(lbl) lbl.textContent='Bridge connected';
    toast('Connected to bridge'+(d.version?' v'+d.version:'')+' — REW-less mode','ok');
    loadAudioDevices();           // populate the device pickers in the background
    renderRail(); renderStep(ST.currentStep);
  }catch(e){
    ST.connected=false;
    if(dot) dot.className='conn-dot err';
    if(lbl) lbl.textContent='Disconnected';
    const port=document.getElementById('bridgePort')?.value||8765;
    toast(`Bridge not reachable on port ${port} — is rew_bridge.py running? (${e.message})`,'err');
  }
}

// Pull the audio I/O list so the user can pick the UMIK-1 (input) and the device
// that feeds the DSP (output). Auto-selects the UMIK input if found.
async function loadAudioDevices(){
  try{
    const r=await bridge('/sd/devices'); const d=await r.json().catch(()=>null);
    if(!r.ok||!d?.devices){ toast('Could not list audio devices: '+errStr(d?.error||('HTTP '+r.status)),'warn'); return; }
    ST._devices=d.devices;
    if(ST.inDevice==null){
      const umik=d.devices.find(x=>x.maxInput>0 && /umik|minidsp/i.test(x.name));
      if(umik) ST.inDevice=umik.index;
    }
    if(ST.outDevice==null){
      const def=d.devices.find(x=>x.maxOutput>0);
      if(def) ST.outDevice=def.index;
    }
    saveSession();
    if(ST.currentStep!=null) renderStep(ST.currentStep);
  }catch(e){ toast('Could not reach bridge for devices: '+e.message,'warn'); }
}

async function browseCal(){
  try{
    const r=await bridge('/cal/browse',{method:'POST'});
    const d=await r.json().catch(()=>null);
    if(!r.ok){ toast('Cal browse failed: '+errStr(d?.error||('HTTP '+r.status)),'err'); return; }
    if(d.cancelled||!d.path) return;
    await loadCal(d.path);
  }catch(e){ toast('Could not reach bridge to browse: '+e.message,'err'); }
}

async function loadCal(path){
  try{
    const r=await bridge('/cal/load',{method:'POST',body:JSON.stringify({path})});
    const d=await r.json().catch(()=>null);
    if(!r.ok||!d?.points){ toast('Cal load failed: '+errStr(d?.error||('HTTP '+r.status)),'err'); return; }
    ST.calCurve={points:d.points, sensFactor:d.sensFactor, serno:d.serno, path};
    saveSession();
    toast(`Mic cal loaded — serial ${d.serno||'?'}, ${d.count} pts, sens ${d.sensFactor} dB`,'ok');
    renderStep(ST.currentStep);
  }catch(e){ toast('Could not reach bridge for cal: '+e.message,'err'); }
}

// Play a log sweep through the chosen output, record from the UMIK-1, return a
// cal-corrected magnitude curve. Stores it on the channel's state as frPts.
async function measureChannelSweep(on){
  const ss=ST.stepState['ch'+on];
  const body={
    f1:20, f2:20000, dur:ST.sweepDur||3.0, fs:48000,
    outDevice:ST.outDevice, inDevice:ST.inDevice, outChannel:0,
    cal: ST.calCurve?{points:ST.calCurve.points, sensFactor:ST.calCurve.sensFactor}:null,
    ppo:96, fracOct:12, includeSens:false, gain:ST.sweepGain??0.5,
  };
  const r=await bridge('/sd/measure',{method:'POST',body:JSON.stringify(body)});
  const d=await r.json().catch(()=>null);
  if(!r.ok||!d?.points){ return {ok:false, error:errStr(d?.error||('HTTP '+r.status))}; }
  ss.frPts=d.points;
  if(d.polarity) ss.polarity=d.polarity;
  ss.uuid='sweep-'+Date.now();
  return {ok:true, points:d.points};
}

// The rewless equivalent of runChannelEq: match the already-measured curve with
// our JS optimiser instead of REW, then run the SAME refine/L-R/XML pipeline.
function runChannelEqRewless(on){
  const ss=ST.stepState['ch'+on];
  const role=CH_ROLE[on]||'midbass';
  const band=effectiveBand(on);
  if(!ss.frPts||ss.frPts.length<2) return {ok:false, error:'no measurement — sweep this channel first'};
  if(!ST.targetCurve||ST.targetCurve.length<2) return {ok:false, error:'no target curve loaded (Setup step)'};
  const raw=matchTargetPeq(ss.frPts, ST.targetCurve, {hp:band.hp, lp:band.lp, maxBoost:MAX_BOOST_DB});
  if(!raw.length){ return {ok:false, error:'matcher produced no filters (already on target?)'}; }
  const filters=refineFilters(raw, role);
  ss._rawCount=raw.length;
  ss._refineDropped=raw.length-filters.length;
  ss._matchBand={hp:band.hp, lp:band.lp};
  ss.targetMissed=false; ss.targetReason=null;
  ss.filters=filters;
  ss.eqFrPts=applyEqToCurve(ss.frPts, filters);   // predicted post-EQ, our own math
  recomputePredicted(ss);
  const lrFilters=lrCorrectionFilters(on);
  if(lrFilters.length){ filters.push(...lrFilters); ss.filters=dedupeFilters(filters); recomputePredicted(ss); }
  if(ST.xml) applyFiltersToXml(on, ss.filters);
  ss.status='done';
  return {ok:true, n:ss.filters.length};
}

// One click per driver in rewless mode: sweep the currently-soloed driver, then
// match it. (Soloing still happens in PC-Tool — that's the DSP's job, not REW's.)
async function measureAndEqChannel(on){
  if(!ST.connected){ toast('Connect to the bridge first','err'); return; }
  if(!ST.calCurve){ toast('Load your UMIK-1 cal file first (EQ step panel)','err'); return; }
  if(ST.inDevice==null||ST.outDevice==null){ toast('Pick input (UMIK-1) and output devices first','err'); return; }
  if(!ST.targetCurve){ toast('Load a target curve in Setup first','err'); return; }
  return withEqLock(async()=>{
    const ss=ST.stepState['ch'+on];
    ss.status='running'; renderRail();
    setEqProgress(`Sweeping ${CH_NAMES[on]}… (make sure only it is un-muted in PC-Tool)`);
    try{
      const m=await measureChannelSweep(on);
      if(!m.ok){ ss.status='pending'; renderRail(); setEqProgress(''); toast(`${CH_NAMES[on]} sweep failed — ${m.error}`,'err'); return; }
      setEqProgress(`Matching ${CH_NAMES[on]}…`);
      const res=runChannelEqRewless(on);
      saveSession(); renderRail(); renderStep(ST.currentStep); setEqProgress('');
      toast(res.ok?`${CH_NAMES[on]}: ${res.n} filter${res.n!==1?'s':''}`:`${CH_NAMES[on]} failed — ${errStr(res.error)}`, res.ok?'ok':'err');
    }catch(e){ ss.status='pending'; renderRail(); setEqProgress(''); toast('Error: '+e.message,'err'); }
  });
}

// System-sum (verify step): a full-range sweep of the whole system at once.
async function measureSystemSum(){
  if(!ST.connected){ toast('Connect to the bridge first','err'); return; }
  if(ST.calCurve==null||ST.inDevice==null||ST.outDevice==null){ toast('Set mic cal + devices on the EQ step first','err'); return; }
  const ss=ST.stepState['sum'];
  ss.status='running'; renderRail();
  const waitArea=document.getElementById('waitArea');
  if(waitArea) waitArea.innerHTML=`<div class="wait-box" id="waitBox"><div class="wait-spin"></div><div><div class="wait-text">Sweeping the full system…</div><div class="wait-sub">unmute all channels in PC-Tool first</div></div></div>`;
  try{
    const body={f1:20,f2:20000,dur:ST.sweepDur||3.0,fs:48000,outDevice:ST.outDevice,inDevice:ST.inDevice,outChannel:0,
                cal:ST.calCurve?{points:ST.calCurve.points,sensFactor:ST.calCurve.sensFactor}:null,ppo:96,fracOct:12,includeSens:false,gain:ST.sweepGain??0.5};
    const r=await bridge('/sd/measure',{method:'POST',body:JSON.stringify(body)});
    const d=await r.json().catch(()=>null);
    if(!r.ok||!d?.points){ ss.status='pending'; renderRail(); toast('System sweep failed — '+errStr(d?.error||('HTTP '+r.status)),'err'); return; }
    ss.frPts=d.points; ss.uuid='sum-'+Date.now(); ss.status='done';
    saveSession(); renderRail(); renderStep(ST.currentStep);
    toast('System sum captured','ok');
  }catch(e){ ss.status='pending'; renderRail(); toast('Error: '+e.message,'err'); }
}

async function processUuid(idx, uuid){
  const step=STEPS[idx];
  const ss=ST.stepState[step.id];
  ss.status='running';
  renderRail();
  const waitArea=document.getElementById('waitArea');
  if(waitArea) waitArea.innerHTML=`<div class="wait-box" id="waitBox"><div class="wait-spin"></div><div><div class="wait-text">Running EQ match…</div><div class="wait-sub" id="waitSub"></div></div></div>`;

  // verify/system-sum step has no channel -- just pull the FR for review, no EQ match
  if(step.channel===null){
    try{
      const fd=await (await bridge(`/rew/measurements/${uuid}/fr?smoothing=1%2F12&ppo=96`)).json();
      if(fd.points)ss.frPts=fd.points;
    }catch(_){}
    ss.status='done';
    saveSession();
    renderRail();renderStep(idx);
    toast('System sum captured','ok');
    return;
  }

  try{
    // restrict the match to this channel's pass-band (same as onMeasDone) --
    // without this REW uses its default 20-100 Hz range and generates nothing
    // for mid/tweeter channels
    const role=CH_ROLE[step.channel]||'midbass';
    const band=effectiveBand(step.channel);
    const tgtFile=ST.targetPath||'';
    const matchBody={equaliser:'Generic', startFreq: band.hp, endFreq: band.lp, targetShape: role==='sub'?'Subwoofer':'Full range', maxBoost: MAX_BOOST_DB, targetFile: tgtFile};
    const mr=await bridge(`/rew/measurements/${uuid}/eq-match`,{method:'POST',body:JSON.stringify(matchBody)});
    const md=await mr.json();
    if(!md.ok){setWait('err','Match failed: '+errStr(md.error),'');ss.status='pending';renderRail();return;}
    const rawFilters=md.filters||[];
    if(!rawFilters.length){setWait('warn','Match completed but no filters generated','Load a target curve in REW and retry');ss.status='pending';renderRail();return;}
    const filters=refineFilters(rawFilters, role);
    ss._rawCount=rawFilters.length;
    ss._refineDropped=rawFilters.length-filters.length;
    ss._matchBand={hp:band.hp, lp:band.lp};
    ss.filters=filters;
    try{
      const fd=await (await bridge(`/rew/measurements/${uuid}/fr?smoothing=1%2F12&ppo=96`)).json();
      if(fd.points)ss.frPts=fd.points;
      const efd=await (await bridge(`/rew/measurements/${uuid}/eq-fr?ppo=96`)).json();
      if(efd.points)ss.eqFrPts=efd.points;
    }catch(_){}
    recomputePredicted(ss);   // predict from the refined set, not REW's raw match
    try{
      const pd=await (await bridge(`/rew/measurements/${uuid}/polarity`)).json();
      if(pd.polarity) ss.polarity=pd.polarity;
    }catch(_){}
    const lrFilters=lrCorrectionFilters(step.channel);
    if(lrFilters.length){
      filters.push(...lrFilters);
      ss.filters=dedupeFilters(filters);
      recomputePredicted(ss);
    }
    if(step.channel!==null&&ST.xml) applyFiltersToXml(step.channel,filters);
    ss.status='done';
    saveSession();
    renderRail();renderStep(idx);
    toast(`${filters.length} filters → ${CH_NAMES[step.channel]||'channel'}`,'ok');
  }catch(e){setWait('err',e.message,'');ss.status='pending';renderRail();}
}

function reDoStep(idx){
  const step=STEPS[idx];
  ST.stepState[step.id]={status:'pending',uuid:null,filters:[],frPts:null,eqFrPts:null};
  saveSession();
  renderRail();renderStep(idx);
}

// ── FR CANVAS ─────────────────────────────────────────────────────────────────
function drawFrCanvas(raw,eq,band){
  const cv=document.getElementById('frCanvas');if(!cv||!raw)return;
  const W=cv.parentElement?.clientWidth||290,H=160;
  cv.width=W*devicePixelRatio;cv.height=H*devicePixelRatio;
  cv.style.width=W+'px';cv.style.height=H+'px';
  const ctx=cv.getContext('2d');ctx.scale(devicePixelRatio,devicePixelRatio);
  ctx.fillStyle='#070709';ctx.fillRect(0,0,W,H);
  const PL=28,PR=8,PT=8,PB=14;
  const pw=W-PL-PR,ph=H-PT-PB;
  const target=ST.targetCurve?alignTargetToCurve(ST.targetCurve, eq||raw, band):null;
  const all=[...raw,...(eq||[]),...(target||[])];
  const vs=all.map(p=>p[1]);
  let yMin=Math.floor((Math.min(...vs)-4)/6)*6;
  let yMax=Math.ceil((Math.max(...vs)+4)/6)*6;
  const FMIN=Math.log10(20),FMAX=Math.log10(20000);
  const fx=f=>PL+(Math.log10(Math.max(f,1))-FMIN)/(FMAX-FMIN)*pw;
  const gy=d=>PT+(yMax-d)/(yMax-yMin)*ph;
  ctx.strokeStyle='rgba(255,255,255,.05)';ctx.lineWidth=1;
  [100,1000,10000].forEach(f=>{ctx.beginPath();ctx.moveTo(fx(f),PT);ctx.lineTo(fx(f),PT+ph);ctx.stroke();});
  ctx.strokeStyle='rgba(255,255,255,.15)';ctx.beginPath();ctx.moveTo(PL,gy(0));ctx.lineTo(PL+pw,gy(0));ctx.stroke();
  ctx.fillStyle='#333';ctx.font='8px IBM Plex Mono';ctx.textAlign='center';
  [[100,'100'],[1000,'1k'],[10000,'10k']].forEach(([f,l])=>ctx.fillText(l,fx(f),H-2));
  const drawCurve=(pts,col,dash)=>{
    ctx.beginPath();ctx.strokeStyle=col;ctx.lineWidth=1.4;ctx.lineJoin='round';
    if(dash)ctx.setLineDash(dash);else ctx.setLineDash([]);
    pts.forEach(([f,v],i)=>{
      const x=fx(f),y=gy(Math.max(yMin,Math.min(yMax,v)));
      i===0?ctx.moveTo(x,y):ctx.lineTo(x,y);
    });
    ctx.stroke();ctx.setLineDash([]);
  };
  if(target)drawCurve(target,'rgba(34,204,136,.5)',[4,4]);
  if(eq)drawCurve(eq,'rgba(48,208,208,.75)',[3,3]);
  drawCurve(raw,'#cc3333');
}

// ── FILTER TABLE ──────────────────────────────────────────────────────────────
function renderFilterTable(filters,container,channel){
  if(!container||!filters.length)return;
  const warns = filterWarnings(filters, channel!=null?peqSlotCount(channel):null, channel);
  const lrCount = filters.filter(f=>f._lrCorrection).length;
  if(channel!=null){
    const css=ST.stepState['ch'+channel];
    if(css && css._refineDropped>0){
      const kept=filters.filter(f=>!f._lrCorrection&&!f._touchup).length;
      warns.unshift({lvl:'tip', msg:`Trimmed ${css._refineDropped} tiny/duplicate band${css._refineDropped>1?'s':''} from the raw match — kept the ${kept} that do audible work. Fewer bands sound less processed for the same result.`});
    }
  }
  const mergedCount=filters.filter(f=>f._merged).length;
  if(mergedCount){
    warns.unshift({lvl:'tip', msg:`∪ ${mergedCount} band${mergedCount>1?'s':''} merged from clusters of overlapping stacked cuts — one wider filter does the same acoustic job with less phase rotation. Only merged where the single band reproduces the cluster's combined response within ~1 dB.`});
  }
  if(lrCount){
    const pairName=channel!=null?CH_NAMES[CH_PAIR[channel]]:'its pair';
    warns.unshift({lvl:'tip', msg:`↔ ${lrCount} band${lrCount>1?'s':''} added for L/R balance correction — half-correction toward ${pairName}.`});
  }
  const warnHtml = warns.length ? `<div style="margin-top:8px;display:flex;flex-direction:column;gap:5px">
    ${warns.map(w=>`<div class="note ${w.lvl==='warn'?'warn':'tip'}" style="margin:0">${w.lvl==='warn'?'⚠ ':'• '}${w.msg}</div>`).join('')}
  </div>` : `<div class="note tip" style="margin-top:8px">No problem filters flagged — boosts are capped at +${MAX_BOOST_DB} dB and nothing looks overly narrow.</div>`;
  container.innerHTML=`<div style="font-family:'IBM Plex Mono';font-size:9px;letter-spacing:.12em;text-transform:uppercase;color:var(--ink3);margin-bottom:6px">Generated PEQ bands</div>
<table class="filter-table"><thead><tr><th>#</th><th>Freq</th><th>Q</th><th>Gain</th></tr></thead><tbody>
${filters.map((f,i)=>{
  const g=Number(f.gain), q=Number(f.q);
  const flag = g>MAX_BOOST_DB+0.05 || (g>0&&q>=4) || (g<0&&q>=8);
  const dropped = f._written===false;
  const rowStyle = dropped ? ' style="opacity:.4;text-decoration:line-through"' : (flag?' style="background:rgba(230,160,40,.07)"':((f._lrCorrection||f._touchup)?' style="background:rgba(48,208,208,.07)"':''));
  const marker = f._touchup?' 🔧':dropped?' ⨯':flag?' ⚠':f._lrCorrection?' ↔':f._merged?' ∪':'';
  return `<tr${rowStyle}><td>${i+1}${marker}</td><td>${parseFloat(f.freq).toFixed(1)} Hz</td><td>${q.toFixed(3)}</td>
<td class="${g>0?'pos':g<0?'neg':'zero'}">${g>=0?'+':''}${g.toFixed(2)} dB</td></tr>`;
}).join('')}
</tbody></table>${warnHtml}`;
}

// ── GENERATOR & SPL ───────────────────────────────────────────────────────────
async function startGen(){
  try{
    await genPlayPinkNoise(-12);
    toast('Pink noise started','ok');
  }catch(e){toast('Generator error: '+e.message,'err');}
}
async function stopGen(){
  try{await genStopAll();}catch(_){}
}

let splPoll=null;
function toggleSPL(){
  if(splPoll){clearInterval(splPoll);splPoll=null;document.getElementById('splBtn').textContent='Monitor';return;}
  document.getElementById('splBtn').textContent='Stop';
  splPoll=setInterval(async()=>{
    try{
      const r=await bridge('/rew/input-levels');
      const d=await r.json();
      const rms=d?.rms;
      if(Array.isArray(rms)&&rms.length){
        const v=rms[0];
        document.getElementById('splVal').textContent=v.toFixed(1)+' dBFS';
        document.getElementById('splBar').style.width=Math.max(0,Math.min(100,(v+60)/60*100))+'%';
      }
    }catch(_){}
  },200);
}

// ── TARGET FILE ───────────────────────────────────────────────────────────────
function loadTargetFile(inp){
  const file=inp.files[0];if(!file)return;
  const reader=new FileReader();
  reader.onload=e=>{
    const lines=e.target.result.split('\n');
    const pts=[];
    for(const line of lines){
      const l=line.trim();
      if(!l||l.startsWith('*'))continue;
      const p=l.split(/\s+/);
      if(p.length>=2){const f=parseFloat(p[0]),v=parseFloat(p[1]);if(!isNaN(f)&&!isNaN(v))pts.push([f,v]);}
    }
    if(pts.length<2){toast('No valid data','err');return;}
    ST.targetCurve=pts;
    document.getElementById('tcName').textContent=file.name+` (${pts.length} pts)`;
    toast('Target curve loaded','ok');
    saveSession();
  };
  reader.readAsText(file);
}

// Browsers can't expose real filesystem paths from <input type="file"> (security),
// but REW's house-curve endpoint needs an absolute path on the bridge machine. So
// the bridge itself pops a native file dialog (tkinter) and hands back the path
// the user picked.
async function browseTargetFile(){
  try{
    const r=await bridge('/target/browse',{method:'POST'});
    const d=await r.json().catch(()=>null);
    if(!r.ok){ toast('Browse failed: '+errStr(d?.error||('HTTP '+r.status)),'err'); return; }
    if(d.cancelled||!d.path) return;
    const inp=document.getElementById('tcPath');
    if(inp) inp.value=d.path;
    ST.targetPath=d.path; saveSession();
    await loadAndSetTarget();
  }catch(e){ toast('Could not reach bridge to browse: '+e.message,'err'); }
}

// One click, both halves of "target curve":
//  1. Ask the bridge to read+parse the .txt from disk -> ST.targetCurve, so
//     every chart/touch-up suggestion in this app overlays it.
//  2. Push the same path to REW's house curve, so every eq-match call (which
//     also sends targetFile=ST.targetPath) aims at the same file. (2) needs
//     REW connected; (1) only needs the bridge process.
async function loadAndSetTarget(){
  const p=(document.getElementById('tcPath')?.value||ST.targetPath||'').trim();
  const statusEl=document.getElementById('tcStatus');
  if(!p){toast('Enter the full path to your target .txt first','err');return;}
  ST.targetPath=p; saveSession();
  const msgs=[];
  try{
    const r=await bridge('/target/load',{method:'POST',body:JSON.stringify({path:p})});
    const d=await r.json().catch(()=>null);
    if(r.ok&&d?.points?.length>1){
      ST.targetCurve=d.points; saveSession();
      msgs.push(`Target loaded (${d.points.length} pts)`);
    } else {
      msgs.push('Chart overlay: '+(d?.error||('HTTP '+r.status)));
    }
  }catch(e){
    msgs.push('Could not reach bridge for chart overlay: '+e.message);
  }
  if(ST.rewless){
    msgs.push(ST.targetCurve?'The in-app matcher will aim every channel at this curve.':'');
  } else if(ST.connected){
    try{
      const r2=await bridge('/rew/proxy?path=/eq/house-curve',{method:'POST',body:JSON.stringify(p)});
      const d2=await r2.json().catch(()=>null);
      msgs.push(r2.ok?'REW house curve set — every EQ match now aims at this curve.'
        :'REW rejected the house curve ('+(d2?.message||d2?.error||('HTTP '+r2.status))+') — check the path is exact, including the drive letter');
    }catch(e){msgs.push('Could not reach bridge for REW house curve: '+e.message);}
  } else {
    msgs.push('Connect to REW to also push this as the house curve.');
  }
  toast(msgs.join(' '), ST.targetCurve?'ok':'err');
  if(statusEl) statusEl.textContent=ST.targetCurve?`Target loaded (${ST.targetCurve.length} pts)`:'No target loaded';
  renderStep(ST.currentStep);
}

// ── NAV ───────────────────────────────────────────────────────────────────────
function nextStep(){
  if(ST.currentStep<STEPS.length-1){ST.currentStep++;saveSession();renderRail();renderStep(ST.currentStep);}
}

// ── AUTO-REFRESH WATCH ────────────────────────────────────────────────────────
setInterval(()=>{if(ST.connected)refreshMeasWatch();},4000);

// ── TOAST ─────────────────────────────────────────────────────────────────────
let _tt;
function toast(msg,type='ok'){const e=document.querySelector('.toast');if(e)e.remove();clearTimeout(_tt);const d=document.createElement('div');d.className=`toast t${type}`;d.textContent=msg;document.body.appendChild(d);_tt=setTimeout(()=>d.remove(),3500);}

// ── INIT ──────────────────────────────────────────────────────────────────────
if(!loadEmbeddedSession()) loadSessionFromStorage();
renderRail();
renderStep(ST.currentStep);
