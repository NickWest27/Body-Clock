/* Apple Health export reader: sleep records only, read on this device. Nothing is sent anywhere.
   Accepts the export.zip from Health (the file inside, apple_health_export/export.xml) or export.xml itself.
   The XML is read in pieces, so a large export does not have to fit in memory at once. */
var HEALTH = (function(){
'use strict';
var MIN = 60000;
/* sleep values we keep: 1 asleep (any stage), 0 awake, -1 in bed */
var STAGE = {
  'HKCategoryValueSleepAnalysisAsleepCore': 1, 'HKCategoryValueSleepAnalysisAsleepDeep': 1,
  'HKCategoryValueSleepAnalysisAsleepREM': 1, 'HKCategoryValueSleepAnalysisAsleepUnspecified': 1,
  'HKCategoryValueSleepAnalysisAwake': 0, 'HKCategoryValueSleepAnalysisInBed': -1
};

/* "2026-12-14 23:40:12 -0500" -> milliseconds (UTC) */
function healthTime(s){
  var m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) ([+-])(\d\d)(\d\d)$/.exec(s || '');
  if(!m) return NaN;
  var t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  var off = (+m[8]*60 + +m[9])*MIN*(m[7] === '-' ? -1 : 1);
  return t - off;
}
function attr(tag, name){
  var m = new RegExp('\\s' + name + '="([^"]*)"').exec(tag);
  return m ? m[1] : null;
}
function handleTag(tag, out){
  if(tag.indexOf('HKCategoryTypeIdentifierSleepAnalysis') < 0) return;
  var code = STAGE[attr(tag, 'value')];
  if(code === undefined) return;
  var a = healthTime(attr(tag, 'startDate')), b = healthTime(attr(tag, 'endDate'));
  if(!(b > a)) return;
  out.push([a, b, code]);
}
/* feed a piece of text; whole <Record ...> tags are handled, an unfinished one waits for the next piece */
function scanText(state, text){
  state.buf += text;
  var re = /<Record\b[^>]*>/g, m, last = 0;
  while((m = re.exec(state.buf))){ handleTag(m[0], state.out); last = re.lastIndex; }
  var k = state.buf.lastIndexOf('<');
  var keep = (k >= last && state.buf.indexOf('>', k) < 0) ? k : last;
  state.buf = state.buf.slice(keep);
}

/* a stream of the bytes of export.xml inside a zip (stored or deflated), found through the zip's directory */
async function zipEntry(file){
  var size = file.size, tailLen = Math.min(size, 70000);
  var tail = new DataView(await file.slice(size - tailLen).arrayBuffer());
  var eocd = -1;
  for(var i = tail.byteLength - 22; i >= 0; i--){ if(tail.getUint32(i, true) === 0x06054b50){ eocd = i; break; } }
  if(eocd < 0) throw new Error('This is not a zip file.');
  var n = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
  if(cdOff === 0xffffffff || cdSize === 0xffffffff) throw new Error('This zip is too large for this reader. Unzip it and choose export.xml.');
  var cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
  var p = 0, pick = null, dec = new TextDecoder();
  for(var k = 0; k < n; k++){
    if(cd.getUint32(p, true) !== 0x02014b50) break;
    var method = cd.getUint16(p + 10, true), csize = cd.getUint32(p + 20, true), nlen = cd.getUint16(p + 28, true);
    var elen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true), loff = cd.getUint32(p + 42, true);
    var name = dec.decode(new Uint8Array(cd.buffer, p + 46, nlen));
    if(/(^|\/)export\.xml$/.test(name)){ pick = {method:method, csize:csize, loff:loff}; break; }
    p += 46 + nlen + elen + clen;
  }
  if(!pick) throw new Error('No export.xml in this zip. Choose the export.zip from Health.');
  var lh = new DataView(await file.slice(pick.loff, pick.loff + 30).arrayBuffer());
  var start = pick.loff + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
  var data = file.slice(start, start + pick.csize).stream();
  if(pick.method === 8){
    if(typeof DecompressionStream === 'undefined') throw new Error('This browser cannot unzip here. Unzip the file and choose export.xml.');
    return data.pipeThrough(new DecompressionStream('deflate-raw'));
  }
  if(pick.method === 0) return data;
  throw new Error('This zip uses a compression this reader does not handle.');
}

/* all sleep records in the file: [startMs, endMs, code] (see STAGE). onProgress gets bytes read so far */
async function readExport(file, onProgress){
  var stream = /\.zip$/i.test(file.name) ? await zipEntry(file) : file.stream();
  var reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  var state = {buf:'', out:[]}, got = 0;
  for(;;){
    var r = await reader.read();
    if(r.done) break;
    scanText(state, r.value);
    got += r.value.length;
    if(onProgress && got % (1 << 22) < r.value.length) onProgress(got);
  }
  scanText(state, '');
  return state.out.sort(function(p, q){ return p[0] - q[0]; });
}

/* what the watch recorded during one of your rests or naps (a to b, milliseconds).
   any: the watch recorded something then; slept: minutes asleep (asleep stages, overlaps counted once);
   lat: minutes from the start to the first asleep stage (null if none) */
function summarize(samples, a, b){
  var asleep = [], any = false;
  samples.forEach(function(s){
    if(s[1] <= a || s[0] >= b) return;
    any = true;
    if(s[2] === 1) asleep.push([Math.max(s[0], a), Math.min(s[1], b)]);
  });
  asleep.sort(function(p, q){ return p[0] - q[0]; });
  var merged = [];
  asleep.forEach(function(iv){
    var l = merged[merged.length - 1];
    if(l && iv[0] <= l[1]) l[1] = Math.max(l[1], iv[1]); else merged.push(iv.slice());
  });
  var slept = merged.reduce(function(s, iv){ return s + (iv[1] - iv[0]); }, 0)/MIN;
  return {any:any, slept:Math.round(slept), lat:merged.length ? Math.max(0, Math.round((merged[0][0] - a)/MIN)) : null};
}

return {healthTime:healthTime, readExport:readExport, summarize:summarize, scanText:scanText, zipEntry:zipEntry};
})();
