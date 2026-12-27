/**
 * Self-contained, 100% offline ISO/IEC 18004 QR Code SVG generator (Byte mode, EC Level M, V1-V10).
 * Zero external CDNs, zero third-party APIs, pure crisp black-on-white SVG for 80mm thermal printers.
 */

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(function initGf() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// ISO/IEC 18004 EC Level M table (Versions 1..10):
// [totalDataCodewords, ecPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw]
const VERSION_M_SPECS = {
  1:  [16,  10, 1, 16, 0, 0],
  2:  [28,  16, 1, 28, 0, 0],
  3:  [44,  26, 1, 44, 0, 0],
  4:  [64,  18, 2, 32, 0, 0],
  5:  [86,  24, 2, 43, 0, 0],
  6:  [108, 16, 4, 27, 0, 0],
  7:  [124, 18, 4, 31, 0, 0],
  8:  [154, 22, 2, 38, 2, 39],
  9:  [182, 22, 3, 36, 2, 37],
  10: [216, 26, 4, 43, 1, 44]
};

// ISO/IEC 18004 alignment pattern centers (Versions 1..10)
const ALIGN_CENTERS = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50]
};

// Precomputed BCH(15,5) format bits for EC Level M (00) + masks 0..7, XOR 0x5412
function computeFormatBits(maskPattern) {
  const data = (0b00 << 3) | (maskPattern & 7); // Level M = 00
  let v = data << 10;
  for (let i = 4; i >= 0; i--) {
    if ((v >> (i + 10)) & 1) {
      v ^= 0x537 << i;
    }
  }
  return ((data << 10) | (v & 0x3ff)) ^ 0x5412;
}

// BCH(18,6) version info bits for versions 7..40
function computeVersionBits(version) {
  let v = version << 12;
  for (let i = 5; i >= 0; i--) {
    if ((v >> (i + 12)) & 1) {
      v ^= 0x1f25 << i;
    }
  }
  return (version << 12) | (v & 0xfff);
}

function utf8Bytes(str) {
  if (typeof TextEncoder !== "undefined") {
    return Array.from(new TextEncoder().encode(String(str)));
  }
  const encoded = unescape(encodeURIComponent(String(str)));
  const out = [];
  for (let i = 0; i < encoded.length; i++) out.push(encoded.charCodeAt(i));
  return out;
}

function selectVersion(byteLength) {
  for (let ver = 1; ver <= 10; ver++) {
    const totalDataCw = VERSION_M_SPECS[ver][0];
    const countBits = ver <= 9 ? 8 : 16;
    const totalBits = totalDataCw * 8;
    const headerBits = 4 + countBits;
    if (headerBits + byteLength * 8 <= totalBits) {
      return ver;
    }
  }
  return -1;
}

function buildCodewords(bytes, version) {
  const [totalDataCw, ecPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw] = VERSION_M_SPECS[version];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >> i) & 1);
    }
  };

  // Mode indicator: Byte mode (0100)
  pushBits(0b0100, 4);
  // Character count indicator
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  // Payload bytes
  for (const b of bytes) pushBits(b & 0xff, 8);

  const maxBits = totalDataCw * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    dataCw.push(byte);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (dataCw.length < totalDataCw) {
    dataCw.push(padBytes[padIdx % 2]);
    padIdx++;
  }

  // Split into RS blocks
  const dataBlocks = [];
  const eccBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1Blocks; i++) {
    const blk = Uint8Array.from(dataCw.slice(offset, offset + g1DataCw));
    offset += g1DataCw;
    dataBlocks.push(blk);
    eccBlocks.push(rsComputeEcc(blk, ecPerBlock));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const blk = Uint8Array.from(dataCw.slice(offset, offset + g2DataCw));
    offset += g2DataCw;
    dataBlocks.push(blk);
    eccBlocks.push(rsComputeEcc(blk, ecPerBlock));
  }

  // Interleave data codewords, then ECC codewords
  const interleaved = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) interleaved.push(blk[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of eccBlocks) {
      interleaved.push(blk[i]);
    }
  }
  return interleaved;
}

function createEmptyMatrix(size) {
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  return { modules, reserved, size };
}

function setFunctionModule(mat, r, c, dark) {
  mat.modules[r][c] = dark ? 1 : 0;
  mat.reserved[r][c] = 1;
}

function placeFinderAndSeparators(mat, top, left) {
  const { size } = mat;
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      let dark = false;
      if (inOuter) {
        const border = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const center = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        dark = border || center;
      }
      setFunctionModule(mat, r, c, dark);
    }
  }
}

function placeAlignment(mat, cr, cc) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
      setFunctionModule(mat, cr + dr, cc + dc, dark);
    }
  }
}

function placeFunctionPatterns(mat, version) {
  const { size } = mat;
  placeFinderAndSeparators(mat, 0, 0);
  placeFinderAndSeparators(mat, 0, size - 7);
  placeFinderAndSeparators(mat, size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    setFunctionModule(mat, 6, i, dark);
    setFunctionModule(mat, i, 6, dark);
  }

  // Dark module
  setFunctionModule(mat, 4 * version + 9, 8, true);

  // Alignment patterns (skip corners overlapping finder patterns)
  const centers = ALIGN_CENTERS[version];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const isTopLeft = i === 0 && j === 0;
      const isTopRight = i === 0 && j === centers.length - 1;
      const isBottomLeft = i === centers.length - 1 && j === 0;
      if (isTopLeft || isTopRight || isBottomLeft) continue;
      placeAlignment(mat, centers[i], centers[j]);
    }
  }

  // Reserve format info strips
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      mat.reserved[8][i] = 1;
      mat.reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    mat.reserved[8][size - 1 - i] = 1;
  }
  for (let i = 0; i < 7; i++) {
    mat.reserved[size - 1 - i][8] = 1;
  }

  // Version info blocks (versions >= 7)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunctionModule(mat, a, b, dark);
      setFunctionModule(mat, b, a, dark);
    }
  }
}

function placeDataBits(mat, codewords) {
  const { size, modules, reserved } = mat;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip vertical timing column
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let lr = 0; lr < 2; lr++) {
        const c = right - lr;
        if (reserved[r][c]) continue;
        let dark = 0;
        if (bitIdx < totalBits) {
          dark = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        modules[r][c] = dark;
      }
    }
    upward = !upward;
  }
}

function maskCondition(maskPattern, r, c) {
  switch (maskPattern) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function writeFormatInfo(mat, maskPattern) {
  const { size, modules } = mat;
  const bits = computeFormatBits(maskPattern);
  const getBit = (i) => (bits >> i) & 1;

  // Copy 1: around top-left finder
  const coords1 = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
  ];
  for (let i = 0; i < 15; i++) {
    const [r, c] = coords1[i];
    modules[r][c] = getBit(14 - i);
  }

  // Copy 2: bottom-left (LSB->bit 6) and top-right (bit 7->MSB)
  for (let i = 0; i < 7; i++) {
    modules[size - 1 - i][8] = getBit(14 - i);
  }
  for (let i = 0; i < 8; i++) {
    modules[8][size - 8 + i] = getBit(7 - i);
  }
}

function computePenalty(mat) {
  const { size, modules } = mat;
  let penalty = 0;

  // Rule 1: runs of 5+ same color in rows and columns
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (modules[r][c + 1] === v && modules[r + 1][c] === v && modules[r + 1][c + 1] === v) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like pattern 1011101 with 4 light modules on either side
  const isFinderSeq = (arr, start, dir) => {
    const p1 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    const p2 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    let m1 = true;
    let m2 = true;
    for (let k = 0; k < 11; k++) {
      const v = dir === 0 ? arr[start + k] : arr[start + k][dir - 1];
      if (v !== p1[k]) m1 = false;
      if (v !== p2[k]) m2 = false;
    }
    return m1 || m2;
  };
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      if (isFinderSeq(modules[r], c, 0)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r <= size - 11; r++) {
      if (isFinderSeq(modules, r, c + 1)) penalty += 40;
    }
  }

  // Rule 4: dark module ratio deviation from 50%
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      darkCount += modules[r][c];
    }
  }
  const pct = (darkCount * 100) / (size * size);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

/**
 * Generates an ISO/IEC 18004 QR matrix ({ version, size, maskPattern, modules }).
 * Returns null if text is empty or exceeds Version 10-M byte capacity (213 bytes).
 */
export function generateQrMatrix(text) {
  const str = String(text ?? "");
  if (!str) return null;
  const bytes = utf8Bytes(str);
  const version = selectVersion(bytes.length);
  if (version < 0) return null;

  const size = 17 + 4 * version;
  const codewords = buildCodewords(bytes, version);

  let bestPenalty = Infinity;
  let bestMatrix = null;
  let bestMask = 0;

  for (let mask = 0; mask < 8; mask++) {
    const mat = createEmptyMatrix(size);
    placeFunctionPatterns(mat, version);
    placeDataBits(mat, codewords);

    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!mat.reserved[r][c] && maskCondition(mask, r, c)) {
          mat.modules[r][c] ^= 1;
        }
      }
    }
    writeFormatInfo(mat, mask);

    const p = computePenalty(mat);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestMatrix = mat.modules;
      bestMask = mask;
    }
  }

  return { version, size, maskPattern: bestMask, modules: bestMatrix };
}

/**
 * Renders a razor-sharp, pure black-on-white thermal-printer-friendly inline SVG QR code.
 * Uses horizontal run-length merging + crispEdges so 203dpi/300dpi printers print crisp edges.
 */
export function renderQrSvg(text, { pixelSize = 148, quietZone = 4 } = {}) {
  const qr = generateQrMatrix(text);
  if (!qr) return "";

  const totalUnits = qr.size + quietZone * 2;
  let pathData = "";
  for (let r = 0; r < qr.size; r++) {
    let c = 0;
    while (c < qr.size) {
      if (qr.modules[r][c] === 1) {
        const start = c;
        while (c < qr.size && qr.modules[r][c] === 1) c++;
        const len = c - start;
        pathData += `M${start + quietZone},${r + quietZone}h${len}v1h-${len}z`;
      } else {
        c++;
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalUnits} ${totalUnits}" width="${pixelSize}" height="${pixelSize}" shape-rendering="crispEdges" role="img" aria-label="UPI Payment QR Code"><rect width="${totalUnits}" height="${totalUnits}" fill="#ffffff"/><path d="${pathData}" fill="#000000"/></svg>`;
}
