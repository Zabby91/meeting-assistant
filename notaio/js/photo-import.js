// Place photos and screenshots taken outside the app on a recording, using the time each was taken.
// Time sources, best first: EXIF (camera photos), the file name (Mac / phone screenshots), the file date.

function exifDate(buf) {
  const dv = new DataView(buf);
  if (dv.byteLength < 12 || dv.getUint16(0) !== 0xffd8) return null;
  let p = 2;
  while (p + 4 < dv.byteLength) {
    const marker = dv.getUint16(p), len = dv.getUint16(p + 2);
    if (marker === 0xffe1 && dv.getUint32(p + 4) === 0x45786966) { // "Exif"
      const t = p + 10, le = dv.getUint16(t) === 0x4949;
      const u16 = (o) => dv.getUint16(o, le), u32 = (o) => dv.getUint32(o, le);
      const str = (o, n) => { let s = ''; for (let i = 0; i < n && o + i < dv.byteLength; i++) { const c = dv.getUint8(o + i); if (!c) break; s += String.fromCharCode(c); } return s; };
      const readIfd = (off) => { const out = {}; const n = u16(t + off); for (let i = 0; i < n; i++) { const e = t + off + 2 + i * 12; const tag = u16(e), type = u16(e + 2), cnt = u32(e + 4); out[tag] = type === 2 ? str(cnt > 4 ? t + u32(e + 8) : e + 8, cnt) : u32(e + 8); } return out; };
      try {
        const ifd0 = readIfd(u32(t + 4));
        const ex = ifd0[0x8769] ? readIfd(ifd0[0x8769]) : {};
        const when = ex[0x9003] || ex[0x9004] || ifd0[0x0132];
        const m = when && String(when).match(/(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
        if (!m) return null;
        const off = String(ex[0x9011] || ex[0x9010] || '').match(/([+-])(\d{2}):(\d{2})/);
        if (off) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - (off[1] === '-' ? -1 : 1) * (+off[2] * 60 + +off[3]) * 60000;
        return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime(); // no zone stored: this phone's zone
      } catch { return null; }
    }
    if ((marker & 0xff00) !== 0xff00 || marker === 0xffda) break;
    p += 2 + len;
  }
  return null;
}

// "Screenshot 2026-12-10 at 15.04.22", "Schermata 2026-12-10 alle 3.04.22 PM", "20261210_150422", "2026-12-10 15-04-22"
export function nameDate(name) {
  let m = name.match(/(\d{4})-(\d{2})-(\d{2})\D{1,8}?(\d{1,2})[.:\-h](\d{2})[.:\-m](\d{2})\s*(AM|PM)?/i);
  if (!m) m = name.match(/(20\d{2})(\d{2})(\d{2})[_\-T ]?(\d{2})(\d{2})(\d{2})()/);
  if (!m) return null;
  let h = +m[4];
  if (m[7]) { const pm = /pm/i.test(m[7]); if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0; }
  const d = new Date(+m[1], +m[2] - 1, +m[3], h, +m[5], +m[6]).getTime();
  return isNaN(d) ? null : d;
}

export async function photoTime(file) {
  let t = null;
  try { if (/jpe?g$/i.test(file.name) || file.type === 'image/jpeg') t = exifDate(await file.slice(0, 256 * 1024).arrayBuffer()); } catch {}
  if (t) return { t, src: 'exif' };
  t = nameDate(file.name || '');
  if (t) return { t, src: 'name' };
  return { t: file.lastModified || Date.now(), src: 'file' };
}

// When did the recording start? We may know it exactly (recorded in the app), or have one or two candidates
// from an imported file. Pick the candidate that puts the most photos inside the recording.
export function placePhotos(m, times) {
  // Recorded in the app in one or more sittings: each part knows when it started.
  if ((m.parts || []).length && m.parts.every((p) => p.wall)) {
    const ps = m.parts, secs = [], ok = [];
    for (const t of times) {
      let i = 0; while (i + 1 < ps.length && ps[i + 1].wall <= t) i++;
      const end = i + 1 < ps.length ? ps[i + 1].at : m.duration, s = ps[i].at + (t - ps[i].wall) / 1000;
      ok.push(s >= ps[i].at - 30 && s <= end + 30); secs.push(Math.max(ps[i].at, Math.min(end, s)));
    }
    return { start: ps[0].wall, inside: ok.filter(Boolean).length, secs };
  }
  const dur = m.duration * 1000;
  const cands = [];
  if (m.recStartedAt) cands.push(m.recStartedAt);
  if (m.fileCreated) { cands.push(m.fileCreated); cands.push(m.fileCreated - dur); } // file stamped at the start, or at the end
  if (m.fileModified) cands.push(m.fileModified - dur);
  if (!cands.length) cands.push(m.createdAt - dur);
  let best = cands[0], bestIn = -1;
  for (const c of cands) { const n = times.filter((t) => t >= c - 30000 && t <= c + dur + 30000).length; if (n > bestIn) { bestIn = n; best = c; } }
  return { start: best, inside: bestIn, secs: times.map((t) => Math.max(0, Math.min(m.duration, (t - best) / 1000))) };
}
