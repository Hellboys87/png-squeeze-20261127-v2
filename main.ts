// Lossless PNG re-encoder: decode to RGBA, try reduced colour forms,
// try per-row adaptive filtering, and keep the smallest deflate result.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { inflateSync, deflateSync, constants as ZC } from "node:zlib";

// ---------- CRC-32 ----------
const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
function crc32(buf, start, len) {
  let c = 0xffffffff;
  for (let i = start; i < start + len; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  // CRC covers type + data
  out.writeUInt32BE(crc32(out, 4, 4 + data.length), 8 + data.length);
  return out;
}
function ihdr(w, h, colourType) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(w, 0);
  d.writeUInt32BE(h, 4);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}
const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// ---------- PNG decoding ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
function decodePng(buf) {
  if (buf.length < 8) throw new Error("short file");
  let pos = 8;
  let w = 0, h = 0, depth = 8, ctype = 6;
  let plte = null, trns = null;
  const idatParts = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const dataStart = pos + 8;
    if (type === "IHDR") {
      w = buf.readUInt32BE(dataStart); h = buf.readUInt32BE(dataStart + 4);
      depth = buf[dataStart + 8]; ctype = buf[dataStart + 9];
    } else if (type === "PLTE") {
      plte = buf.subarray(dataStart, dataStart + len);
    } else if (type === "tRNS") {
      trns = buf.subarray(dataStart, dataStart + len);
    } else if (type === "IDAT") {
      idatParts.push(buf.subarray(dataStart, dataStart + len));
    } else if (type === "IEND") break;
    pos = dataStart + len + 4;
  }
  if (depth !== 8) throw new Error("only bit depth 8 supported");
  const ch = ctype === 0 ? 1 : ctype === 2 ? 3 : ctype === 3 ? 1 : ctype === 4 ? 2 : 4;
  const raw = inflateSync(Buffer.concat(idatParts));
  const stride = w * ch;
  const recon = new Uint8Array(stride * h);
  let rp = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[rp++];
    const rowOff = y * stride;
    const upOff = rowOff - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[rp++];
      const left = x >= ch ? recon[rowOff + x - ch] : 0;
      const up = y > 0 ? recon[upOff + x] : 0;
      const ul = y > 0 && x >= ch ? recon[upOff + x - ch] : 0;
      let out;
      if (f === 0) out = v;
      else if (f === 1) out = v + left;
      else if (f === 2) out = v + up;
      else if (f === 3) out = v + ((left + up) >> 1);
      else if (f === 4) out = v + paeth(left, up, ul);
      else throw new Error("bad filter " + f);
      recon[rowOff + x] = out & 0xff;
    }
  }
  // Convert to RGBA
  const rgba = new Uint8Array(w * h * 4);
  if (ctype === 6) {
    rgba.set(recon);
  } else if (ctype === 2) {
    for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
      rgba[j] = recon[i]; rgba[j + 1] = recon[i + 1]; rgba[j + 2] = recon[i + 2]; rgba[j + 3] = 255;
    }
  } else if (ctype === 0) {
    for (let i = 0, j = 0; i < recon.length; i++, j += 4) {
      rgba[j] = rgba[j + 1] = rgba[j + 2] = recon[i]; rgba[j + 3] = 255;
    }
  } else if (ctype === 4) {
    for (let i = 0, j = 0; i < recon.length; i += 2, j += 4) {
      rgba[j] = rgba[j + 1] = rgba[j + 2] = recon[i]; rgba[j + 3] = recon[i + 1];
    }
  } else if (ctype === 3) {
    for (let i = 0, j = 0; i < recon.length; i++, j += 4) {
      const idx = recon[i];
      rgba[j] = plte[idx * 3]; rgba[j + 1] = plte[idx * 3 + 1]; rgba[j + 2] = plte[idx * 3 + 2];
      rgba[j + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  } else throw new Error("unsupported colour type " + ctype);
  return { w, h, rgba };
}

// ---------- Filtering ----------
// Build a filtered stream. mode 0 = adaptive MSAD, mode 1 = all Paeth,
// mode 2 = adaptive weighted (squared residuals, favours smooth rows).
function filterStream(rows, w, h, bpp, mode) {
  const stride = w * bpp;
  const out = new Uint8Array((stride + 1) * h);
  if (mode === 1) {
    for (let y = 0; y < h; y++) {
      const o = y * (stride + 1);
      const r = y * stride, u = r - stride;
      out[o] = 4;
      for (let x = 0; x < stride; x++) {
        const left = x >= bpp ? rows[r + x - bpp] : 0;
        const up = y > 0 ? rows[u + x] : 0;
        const ul = y > 0 && x >= bpp ? rows[u + x - bpp] : 0;
        out[o + 1 + x] = (rows[r + x] - paeth(left, up, ul)) & 0xff;
      }
    }
    return out;
  }
  if (mode >= 10) {
    // one fixed filter for the whole image
    const f = mode - 10;
    for (let y = 0; y < h; y++) {
      const o = y * (stride + 1);
      const r = y * stride, u = r - stride;
      out[o] = f;
      for (let x = 0; x < stride; x++) {
        const left = x >= bpp ? rows[r + x - bpp] : 0;
        const up = y > 0 ? rows[u + x] : 0;
        const ul = y > 0 && x >= bpp ? rows[u + x - bpp] : 0;
        let pred = 0;
        if (f === 1) pred = left;
        else if (f === 2) pred = up;
        else if (f === 3) pred = (left + up) >> 1;
        else if (f === 4) pred = paeth(left, up, ul);
        out[o + 1 + x] = (rows[r + x] - pred) & 0xff;
      }
    }
    return out;
  }
  // adaptive: evaluate all five filters per row
  const cand = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const o = y * (stride + 1);
    const r = y * stride, u = r - stride;
    let bestFilter = 0, bestCost = Infinity;
    let bestBytes = null;
    for (let f = 0; f < 5; f++) {
      let cost = 0;
      for (let x = 0; x < stride; x++) {
        const v = rows[r + x];
        const left = x >= bpp ? rows[r + x - bpp] : 0;
        const up = y > 0 ? rows[u + x] : 0;
        const ul = y > 0 && x >= bpp ? rows[u + x - bpp] : 0;
        let pred = 0;
        if (f === 1) pred = left;
        else if (f === 2) pred = up;
        else if (f === 3) pred = (left + up) >> 1;
        else if (f === 4) pred = paeth(left, up, ul);
        const d = (v - pred) & 0xff;
        cand[x] = d;
        const s = d < 128 ? d : 256 - d;
        cost += mode === 2 ? s * s : s;
        if (cost >= bestCost) break; // early exit, cannot win
      }
      if (cost < bestCost) {
        bestCost = cost; bestFilter = f;
        bestBytes = cand.slice();
        if (cost === 0) break;
      }
    }
    out[o] = bestFilter;
    out.set(bestBytes, o + 1);
  }
  return out;
}

function tryDeflate(stream, strategy) {
  return deflateSync(stream, { level: 9, memLevel: 9, strategy });
}

// ---------- Per-image encoding ----------
function encodeImage(w, h, rgba) {
  const npix = w * h;
  // Single analysis pass
  const counts = new Map();
  let allOpaque = true, allGrey = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  // Candidate representations: {ctype, rows(Uint8Array), bpp, plte, trns}
  const reps = [];
  if (counts.size <= 256) {
    const byFreq = [...counts.entries()].sort((x, y) => y[1] - x[1]).map((e) => e[0]);
    // Ordering B: greedy nearest-colour walk starting from the most
    // frequent colour, so spatially adjacent shades get nearby indices.
    const walk = [];
    {
      const pool = new Set(byFreq);
      let cur = byFreq[0];
      while (cur !== undefined) {
        walk.push(cur); pool.delete(cur);
        const cr = cur >>> 24, cg = (cur >>> 16) & 0xff, cb = (cur >>> 8) & 0xff, ca = cur & 0xff;
        let nxt = undefined, nd = Infinity;
        for (const k of pool) {
          const d = Math.abs((k >>> 24) - cr) + Math.abs(((k >>> 16) & 0xff) - cg) +
            Math.abs(((k >>> 8) & 0xff) - cb) + Math.abs((k & 0xff) - ca);
          if (d < nd) { nd = d; nxt = k; }
        }
        cur = nxt;
      }
    }
    // Ordering C: plain numeric sort of the packed RGBA key.
    const byKey = [...byFreq].sort((a, b) => a - b);
    for (const order of [byFreq, walk, byKey]) {
      const plte = Buffer.alloc(order.length * 3);
      const alphas = [];
      const indexOf = new Map();
      order.forEach((key, idx) => {
        plte[idx * 3] = key >>> 24; plte[idx * 3 + 1] = (key >>> 16) & 0xff; plte[idx * 3 + 2] = (key >>> 8) & 0xff;
        alphas.push(key & 0xff);
        indexOf.set(key, idx);
      });
      const rows = new Uint8Array(npix);
      for (let p = 0, i = 0; p < npix; p++, i += 4) {
        const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0;
        rows[p] = indexOf.get(key);
      }
      let trns = null;
      let lastAlpha = -1;
      for (let i = 0; i < alphas.length; i++) if (alphas[i] < 255) lastAlpha = i;
      if (lastAlpha >= 0) trns = Buffer.from(alphas.slice(0, lastAlpha + 1));
      reps.push({ ctype: 3, rows, bpp: 1, plte, trns, isPalette: true });
    }
  }
  if (allGrey && allOpaque) {
    const rows = new Uint8Array(npix);
    for (let p = 0, i = 0; p < npix; p++, i += 4) rows[p] = rgba[i];
    reps.push({ ctype: 0, rows, bpp: 1, isPalette: false });
  } else if (allGrey && !allOpaque) {
    const rows = new Uint8Array(npix * 2);
    for (let p = 0, i = 0, j = 0; p < npix; p++, i += 4, j += 2) { rows[j] = rgba[i]; rows[j + 1] = rgba[i + 3]; }
    reps.push({ ctype: 4, rows, bpp: 2, isPalette: false });
  }
  if (allOpaque && !allGrey) {
    const rows = new Uint8Array(npix * 3);
    for (let p = 0, i = 0, j = 0; p < npix; p++, i += 4, j += 3) {
      rows[j] = rgba[i]; rows[j + 1] = rgba[i + 1]; rows[j + 2] = rgba[i + 2];
    }
    reps.push({ ctype: 2, rows, bpp: 3, isPalette: false });
  }
  // RGBA fallback (skip when a smaller-or-equal rep surely covers it:
  // grey and grey+alpha reps are strictly smaller raw forms of the same data)
  if (!allGrey) {
    reps.push({ ctype: 6, rows: rgba, bpp: 4, isPalette: false });
  }

  let best = null; // {rep, stream, compressed}
  const consider = (rep, stream, compressed) => {
    if (!best || compressed.length < best.compressed.length) best = { rep, stream, compressed };
  };
  for (const rep of reps) {
    for (const mode of [0, 1]) {
      const stream = filterStream(rep.rows, w, h, rep.bpp, mode);
      consider(rep, stream, tryDeflate(stream, ZC.Z_DEFAULT_STRATEGY));
    }
  }
  // Extra strategies on the winning stream, plus the squared-cost heuristic
  // stream for the winning representation.
  const winRep = best.rep;
  consider(winRep, best.stream, tryDeflate(best.stream, ZC.Z_FILTERED));
  if (winRep.isPalette) consider(winRep, best.stream, tryDeflate(best.stream, ZC.Z_RLE));
  const altStream = filterStream(winRep.rows, w, h, winRep.bpp, 2);
  consider(winRep, altStream, tryDeflate(altStream, ZC.Z_DEFAULT_STRATEGY));
  consider(winRep, altStream, tryDeflate(altStream, ZC.Z_FILTERED));
  if (winRep.bpp <= 2) {
    for (const f of [0, 1, 2, 3]) {
      const s = filterStream(winRep.rows, w, h, winRep.bpp, 10 + f);
      consider(winRep, s, tryDeflate(s, ZC.Z_DEFAULT_STRATEGY));
    }
  }

  const parts = [SIG, chunk("IHDR", ihdr(w, h, best.rep.ctype))];
  if (best.rep.ctype === 3) parts.push(chunk("PLTE", best.rep.plte));
  if (best.rep.trns) parts.push(chunk("tRNS", best.rep.trns));
  parts.push(chunk("IDAT", best.compressed));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------- Main ----------
const inDir = process.env.MAKEFUN_INPUT_DIR || "/input";
const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
const ids = readdirSync(inDir, { withFileTypes: true })
  .filter((e) => e.isDirectory()).map((e) => e.name).sort();
for (const id of ids) {
  const src = join(inDir, id, "image.png");
  let buf;
  try { buf = readFileSync(src); } catch { continue; }
  const { w, h, rgba } = decodePng(buf);
  const out = encodeImage(w, h, rgba);
  const destDir = join(outDir, id);
  mkdirSync(destDir, { recursive: true });
  writeFileSync(join(destDir, "image.png"), out);
}
