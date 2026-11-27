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

// ---------- Optimal-parse deflate (self-authored) ----------
// Shortest-path LZ77 parse scored with real bit costs from a dynamic
// Huffman code built from the parse's own symbol frequencies. Work is
// bounded by fixed constants (block size, hash-chain cap, iteration
// count), never by the clock, so output is deterministic.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE_OF = new Int32Array(259);
const DIST_CODE_OF = new Int32Array(32769);
for (let len = 3; len <= 258; len++) { let c = 0; for (let i = 0; i < 29; i++) if (LEN_BASE[i] <= len) c = i; LEN_CODE_OF[len] = c; }
for (let d = 1; d <= 32768; d++) { let c = 0; for (let i = 0; i < 30; i++) if (DIST_BASE[i] <= d) c = i; DIST_CODE_OF[d] = c; }
const CAND_LENS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

// Length-limited Huffman code lengths via package-merge.
function codeLengthsFromFreq(freq, maxBits) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) { lengths[0] = 1; if (n > 1) lengths[1] = 1; return lengths; }
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    lengths[syms[0] === 0 ? 1 : 0] = 1;
    return lengths;
  }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const leaves = syms.map((s) => ({ w: freq[s], sym: s, l: null, r: null }));
  let list = leaves;
  for (let level = 1; level < maxBits; level++) {
    const pkgs = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      pkgs.push({ w: list[i].w + list[i + 1].w, sym: -1, l: list[i], r: list[i + 1] });
    }
    // merge packages with leaves, both sorted by weight (stable)
    const merged = [];
    let a = 0, b = 0;
    while (a < leaves.length || b < pkgs.length) {
      if (b >= pkgs.length || (a < leaves.length && leaves[a].w <= pkgs[b].w)) merged.push(leaves[a++]);
      else merged.push(pkgs[b++]);
    }
    list = merged;
  }
  const take = Math.min(list.length, 2 * syms.length - 2);
  const counts = new Map();
  const stack = [];
  for (let i = 0; i < take; i++) stack.push(list[i]);
  while (stack.length) {
    const node = stack.pop();
    if (node.sym >= 0) counts.set(node.sym, (counts.get(node.sym) || 0) + 1);
    else { stack.push(node.l); stack.push(node.r); }
  }
  for (const [s, c] of counts) lengths[s] = c;
  return lengths;
}

function buildCodes(lengths) {
  const maxBits = 15;
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return codes;
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(value, n) {
    this.acc |= value << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeCode(code, len) { // Huffman codes are emitted MSB-first
    let rev = 0;
    for (let i = 0; i < len; i++) { rev = (rev << 1) | ((code >> i) & 1); }
    this.write(rev, len);
  }
  flush() { if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; } }
}

// Match search state for one block.
const OP_BLOCK = 262144;
const OP_CHAIN = 24;
function makeSearcher(data, start, n) {
  const head = new Int32Array(1 << 15).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  let inserted = 0;
  const hashAt = (i) => {
    const v = (data[start + i] << 16) ^ (data[start + i + 1] << 8) ^ data[start + i + 2];
    return (v * 0x9e3779b1 >>> 17) & 0x7fff;
  };
  const insertUpTo = (limit) => {
    while (inserted < limit) {
      const i = inserted++;
      if (i + 2 < n) { const hh = hashAt(i); prev[i] = head[hh]; head[hh] = i; }
    }
  };
  const findMatch = (i) => {
    const remaining = n - i;
    if (remaining < 3) return 0;
    const maxLen = remaining < 258 ? remaining : 258;
    let cand = head[hashAt(i)];
    let bestLen = 0, bestDist = 0;
    let chain = OP_CHAIN;
    while (cand >= 0 && chain-- > 0) {
      const dist = i - cand;
      if (dist > 32768) break;
      // quick reject: byte just past current best must match
      if (bestLen >= 3 && bestLen < maxLen &&
          data[start + cand + bestLen] !== data[start + i + bestLen]) { cand = prev[cand]; continue; }
      let len = 0;
      while (len < maxLen && data[start + cand + len] === data[start + i + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = dist;
        if (len >= maxLen) break;
        if (len >= 32 && chain > 4) chain = 4; // good enough; stop searching far
      }
      cand = prev[cand];
    }
    return bestLen >= 3 ? (bestLen << 16) | bestDist : 0;
  };
  return { insertUpTo, findMatch };
}

function greedyFreq(data, start, n, litFreq, distFreq) {
  const s = makeSearcher(data, start, n);
  let i = 0;
  while (i < n) {
    s.insertUpTo(i);
    const m = i + 2 < n ? s.findMatch(i) : 0;
    if (m) {
      const len = m >> 16, dist = m & 0xffff;
      litFreq[257 + LEN_CODE_OF[len]]++;
      distFreq[DIST_CODE_OF[dist]]++;
      i += len;
    } else { litFreq[data[start + i]]++; i++; }
  }
  litFreq[256]++;
}

// One shortest-path parse; returns token list [{len,dist} with len=0 for
// literal byte stored in dist field] and fills freq arrays.
function optimalParse(data, start, n, litLens, distLens, litFreq, distFreq) {
  const litCost = new Int32Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLens[i];
  const lenCost = new Int32Array(259);
  for (let len = 3; len <= 258; len++) {
    const c = LEN_CODE_OF[len];
    lenCost[len] = litLens[257 + c] + LEN_EXTRA[c];
  }
  const INF = 0x3fffffff;
  const dp = new Int32Array(n + 1).fill(INF);
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  dp[0] = 0;
  const s = makeSearcher(data, start, n);
  for (let i = 0; i < n; i++) {
    if (dp[i] === INF) continue;
    const base = dp[i];
    const cLit = base + litCost[data[start + i]];
    if (cLit < dp[i + 1]) { dp[i + 1] = cLit; choiceLen[i + 1] = 0; choiceDist[i + 1] = 0; }
    if (i + 2 < n) {
      s.insertUpTo(i);
      const m = s.findMatch(i);
      if (m) {
        const mLen = m >> 16, dist = m & 0xffff;
        const dc = DIST_CODE_OF[dist];
        const dCost = distLens[dc] + DIST_EXTRA[dc];
        if (mLen <= 16) {
          for (let len = 3; len <= mLen; len++) {
            const c = base + lenCost[len] + dCost;
            if (c < dp[i + len]) { dp[i + len] = c; choiceLen[i + len] = len; choiceDist[i + len] = dist; }
          }
        } else {
          for (let k = 0; k < CAND_LENS.length; k++) {
            const len = CAND_LENS[k];
            if (len > mLen) break;
            const c = base + lenCost[len] + dCost;
            if (c < dp[i + len]) { dp[i + len] = c; choiceLen[i + len] = len; choiceDist[i + len] = dist; }
          }
          const c = base + lenCost[mLen] + dCost;
          if (c < dp[i + mLen]) { dp[i + mLen] = c; choiceLen[i + mLen] = mLen; choiceDist[i + mLen] = dist; }
        }
      }
    }
  }
  // backtrack
  const tokens = [];
  let pos = n;
  while (pos > 0) {
    const len = choiceLen[pos];
    if (len === 0) {
      tokens.push(data[start + pos - 1]);
      litFreq[data[start + pos - 1]]++;
      pos -= 1;
    } else {
      const dist = choiceDist[pos];
      tokens.push(-((len << 16) | dist));
      litFreq[257 + LEN_CODE_OF[len]]++;
      distFreq[DIST_CODE_OF[dist]]++;
      pos -= len;
    }
  }
  litFreq[256]++;
  tokens.reverse();
  return tokens;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function rleLengthSeq(seq) {
  // returns array of [symbol, extraValue, extraBits]
  const out = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    if (v === 0) {
      let run = 1;
      while (i + run < seq.length && seq[i + run] === 0) run++;
      let r = run;
      while (r >= 11) { const t = Math.min(r, 138); out.push([18, t - 11, 7]); r -= t; }
      if (r >= 3) { out.push([17, r - 3, 3]); r = 0; }
      while (r-- > 0) out.push([0, 0, 0]);
      i += run;
    } else {
      out.push([v, 0, 0]);
      let run = 1;
      while (i + run < seq.length && seq[i + run] === v) run++;
      let r = run - 1;
      while (r >= 3) { const t = Math.min(r, 6); out.push([16, t - 3, 2]); r -= t; }
      while (r-- > 0) out.push([v, 0, 0]);
      i += run;
    }
  }
  return out;
}

function optimalDeflate(data) {
  const bw = new BitWriter();
  const totalBlocks = Math.max(1, Math.ceil(data.length / OP_BLOCK));
  for (let b = 0; b < totalBlocks; b++) {
    const start = b * OP_BLOCK;
    const n = Math.min(OP_BLOCK, data.length - start);
    const isFinal = b === totalBlocks - 1;
    if (n === 0) { bw.write(1, 1); bw.write(0, 2); break; }
    // seed costs with a greedy parse
    let litFreq = new Int32Array(286), distFreq = new Int32Array(30);
    greedyFreq(data, start, n, litFreq, distFreq);
    let tokens = null, litLens = null, distLens = null;
    for (let round = 0; round < 2; round++) {
      const lf = new Int32Array(286), df = new Int32Array(30);
      for (let i = 0; i < 286; i++) lf[i] = litFreq[i] * 16 + 1;
      for (let i = 0; i < 30; i++) df[i] = distFreq[i] * 16 + 1;
      litLens = codeLengthsFromFreq(lf, 15);
      distLens = codeLengthsFromFreq(df, 15);
      litFreq = new Int32Array(286); distFreq = new Int32Array(30);
      tokens = optimalParse(data, start, n, litLens, distLens, litFreq, distFreq);
    }
    // final code lengths from the last parse's own frequencies
    litLens = codeLengthsFromFreq(litFreq, 15);
    distLens = codeLengthsFromFreq(distFreq, 15);
    // fixed-Huffman alternative cost for the same tokens
    const FIXED_LIT = (s) => (s <= 143 ? 8 : s <= 255 ? 9 : s <= 279 ? 7 : 8);
    let dynBits = 0, fixBits = 0;
    for (const t of tokens) {
      if (t >= 0) { dynBits += litLens[t]; fixBits += FIXED_LIT(t); }
      else {
        const len = (-t) >> 16, dist = (-t) & 0xffff;
        const lc = LEN_CODE_OF[len], dc = DIST_CODE_OF[dist];
        dynBits += litLens[257 + lc] + LEN_EXTRA[lc] + distLens[dc] + DIST_EXTRA[dc];
        fixBits += FIXED_LIT(257 + lc) + LEN_EXTRA[lc] + 5 + DIST_EXTRA[dc];
      }
    }
    dynBits += litLens[256]; fixBits += FIXED_LIT(256);
    // dynamic header size
    let hLit = 286; while (hLit > 257 && litLens[hLit - 1] === 0) hLit--;
    let hDist = 30; while (hDist > 1 && distLens[hDist - 1] === 0) hDist--;
    const seq = [];
    for (let i = 0; i < hLit; i++) seq.push(litLens[i]);
    for (let i = 0; i < hDist; i++) seq.push(distLens[i]);
    const rle = rleLengthSeq(seq);
    const clFreq = new Int32Array(19);
    for (const [sym] of rle) clFreq[sym]++;
    const clLens = codeLengthsFromFreq(clFreq, 7);
    let hClen = 19; while (hClen > 4 && clLens[CL_ORDER[hClen - 1]] === 0) hClen--;
    let headerBits = 5 + 5 + 4 + hClen * 3;
    for (const [sym, , eb] of rle) headerBits += clLens[sym] + eb;
    dynBits += headerBits;
    const useFixed = fixBits <= dynBits;
    bw.write(isFinal ? 1 : 0, 1);
    if (useFixed) {
      bw.write(1, 2);
      const fl = new Int32Array(288), fd = new Int32Array(30);
      for (let i = 0; i < 288; i++) fl[i] = FIXED_LIT(i);
      for (let i = 0; i < 30; i++) fd[i] = 5;
      const litCodes = buildCodes(fl), distCodes = buildCodes(fd);
      for (const t of tokens) {
        if (t >= 0) bw.writeCode(litCodes[t], fl[t]);
        else {
          const len = (-t) >> 16, dist = (-t) & 0xffff;
          const lc = LEN_CODE_OF[len], dc = DIST_CODE_OF[dist];
          bw.writeCode(litCodes[257 + lc], fl[257 + lc]);
          if (LEN_EXTRA[lc]) bw.write(len - LEN_BASE[lc], LEN_EXTRA[lc]);
          bw.writeCode(distCodes[dc], fd[dc]);
          if (DIST_EXTRA[dc]) bw.write(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
        }
      }
      bw.writeCode(litCodes[256], fl[256]);
    } else {
      bw.write(2, 2);
      bw.write(hLit - 257, 5); bw.write(hDist - 1, 5); bw.write(hClen - 4, 4);
      const clCodes = buildCodes(clLens);
      for (let i = 0; i < hClen; i++) bw.write(clLens[CL_ORDER[i]], 3);
      for (const [sym, ev, eb] of rle) {
        bw.writeCode(clCodes[sym], clLens[sym]);
        if (eb) bw.write(ev, eb);
      }
      const litCodes = buildCodes(litLens), distCodes = buildCodes(distLens);
      for (const t of tokens) {
        if (t >= 0) bw.writeCode(litCodes[t], litLens[t]);
        else {
          const len = (-t) >> 16, dist = (-t) & 0xffff;
          const lc = LEN_CODE_OF[len], dc = DIST_CODE_OF[dist];
          bw.writeCode(litCodes[257 + lc], litLens[257 + lc]);
          if (LEN_EXTRA[lc]) bw.write(len - LEN_BASE[lc], LEN_EXTRA[lc]);
          bw.writeCode(distCodes[dc], distLens[dc]);
          if (DIST_EXTRA[dc]) bw.write(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
        }
      }
      bw.writeCode(litCodes[256], litLens[256]);
    }
  }
  bw.flush();
  // zlib wrapper
  let a = 1, bsum = 0;
  for (let i = 0; i < data.length; i++) {
    a += data[i]; if (a >= 65521) a -= 65521;
    bsum += a; if (bsum >= 65521) bsum -= 65521;
  }
  const adler = ((bsum << 16) | a) >>> 0;
  const out = Buffer.alloc(2 + bw.bytes.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  Buffer.from(bw.bytes).copy(out, 2);
  out.writeUInt32BE(adler, 2 + bw.bytes.length);
  return out;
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
  // Optimal-parse deflate on the overall winning filtered stream;
  // kept only when it beats the libz level-9 result for that stream.
  {
    // Skip the optimal parse when libz is already squeezing the stream
    // below 3.5% and 26 KB: on such repetitive data it has never won
    // in practice and the parse is the expensive part.
    const winStream = best.stream, winStreamRep = best.rep;
    const skip = best.compressed.length < 26000 &&
      best.compressed.length < winStream.length * 0.035;
    if (!skip) {
      const op = optimalDeflate(winStream);
      if (op.length < best.compressed.length) consider(winStreamRep, winStream, op);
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
