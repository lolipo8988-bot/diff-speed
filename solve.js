// diff-speed: a faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns makefun-diff's own patch of { old, new }, as one string,
// byte for byte. The rule (kit RULES.txt): lines are cut after every "\n"
// (a "\r" is part of its line; a last line with no "\n" is a line too); the
// edit script is the common prefix, then the common suffix, then Myers's
// greedy search between them, deletion preferred on a tie, no edge pruning,
// every equal run followed as far as it goes; the patch lists deletions
// before insertions in each change run, 3 kept lines of context, hunks
// merged when at most 6 kept lines apart; a line with no trailing newline
// is written with one and followed by "%".
//
// Speed comes from three changes over the reference, none of which changes
// the script: lines are interned to small integers once per case (equality
// becomes an integer compare), the greedy search runs on flat Int32Array
// rows instead of one heap object per path, and the script is recovered by
// backtracking the stored furthest-reach table instead of carrying a
// linked history on every diagonal. No result is cached across cases: each
// run() builds its own table from its own two texts.

/**
 * Myers's greedy search on the interned middle slices a[0..n), b[0..m).
 * Returns { rows, d, k }: rows[d] is an Int32Array holding, for each diagonal
 * k in [-d, d] step 2 at index k + d, the furthest old-lines count reached
 * with d edits after following its equal run (-1 when unreachable); d is
 * the smallest edit count reaching both ends, k = n - m its diagonal.
 * Tie-break (the reference's): a deletion is taken when it reaches at
 * least as far into the old text as the insertion; a step past either
 * text's end is no candidate; no edge diagonal is pruned.
 */
function myers(a, b) {
  const n = a.length;
  const m = b.length;
  const rows = [];
  // d = 0: the equal run from the start (empty after the trim unless a side is empty).
  let row = new Int32Array(1).fill(-1);
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[x] === b[y]) {
    x++;
    y++;
  }
  row[0] = x;
  rows.push(row);
  if (x === n && y === m) return { rows, d: 0, k: 0 };
  for (let d = 1; ; d++) {
    const prev = rows[d - 1];
    const cur = new Int32Array(2 * d + 1).fill(-1);
    // By row index i = k + d (0, 2, ..., 2d): the deletion source is
    // prev[i - 2] and the insertion source prev[i]; both are in range
    // except at the two edge diagonals, where the source is -1.
    for (let i = 0, k = -d; i <= 2 * d; i += 2, k += 2) {
      const delPrev = i >= 2 ? prev[i - 2] : -1;
      const delValid = delPrev >= 0 && delPrev < n;
      const xDel = delPrev + 1;
      const insPrev = i <= 2 * d - 2 ? prev[i] : -1;
      const insValid = insPrev >= 0 && insPrev - k <= m;
      const xIns = insPrev;
      let xx;
      if (delValid && (!insValid || xDel >= xIns)) xx = xDel;
      else if (insValid) xx = xIns;
      else continue;
      let yy = xx - k;
      while (xx < n && yy < m && a[xx] === b[yy]) {
        xx++;
        yy++;
      }
      cur[i] = xx;
      if (xx === n && yy === m) {
        rows.push(cur);
        return { rows, d, k };
      }
    }
    rows.push(cur);
  }
}

/**
 * Recover the edit script from the stored furthest-reach rows: a list of
 * runs { kind, count } with kind "=" | "-" | "+", in order, covering the
 * middle slices. The backtrack mirrors the forward tie-break exactly: at
 * each step the deletion is the source when it was valid and reached at
 * least as far as the insertion. The equal run (snake) after each edit is
 * unwound by counting back to the edit's landing point, read from the
 * stored rows -- never by re-testing line equality, which could step past
 * the landing point when the lines just before it also match.
 */
function backtrack(a, b, rows, d, kEnd) {
  const n = a.length;
  const m = b.length;
  // Ops collected backwards: 0 = keep, 1 = delete, 2 = insert.
  const ops = [];
  let x = rows[d][kEnd + d];
  let y = x - kEnd;
  let k = kEnd;
  for (let dd = d; dd >= 1; dd--) {
    const prev = rows[dd - 1];
    // Which edit step landed here? Recompute both candidates' validity.
    const delIdx = k + dd - 2;
    const delPrev = delIdx >= 0 && delIdx < prev.length ? prev[delIdx] : -1;
    const delValid = delPrev >= 0 && delPrev < n;
    const insIdx = k + dd;
    const insPrev = insIdx >= 0 && insIdx < prev.length ? prev[insIdx] : -1;
    const insValid = insPrev >= 0 && insPrev - k <= m;
    const isDel = delValid && (!insValid || delPrev + 1 >= insPrev);
    // The edit's landing point on this diagonal.
    const landX = isDel ? delPrev + 1 : insPrev;
    // Unwind the equal run from (x, y) back to the landing point.
    while (x > landX) {
      x--;
      y--;
      ops.push(0);
    }
    if (isDel) {
      ops.push(1);
      x--;
      k--;
    } else {
      ops.push(2);
      y--;
      k++;
    }
  }
  // The d = 0 equal run at the start of the middle slices (diagonal 0).
  while (x > 0) {
    x--;
    y--;
    ops.push(0);
  }
  // Fold the reversed ops into runs in forward order.
  const runs = [];
  for (let i = ops.length - 1; i >= 0; i--) {
    const kind = ops[i] === 0 ? "=" : ops[i] === 1 ? "-" : "+";
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count++;
    else runs.push({ kind, count: 1 });
  }
  return runs;
}

/** A line as the patch writes it: op, the line, a newline, "%" if it had none. */
function written(op, line) {
  return line.endsWith("\n") ? `${op}${line}` : `${op}${line}\n%\n`;
}

/**
 * The patch for the full texts, from the runs over the middle slices.
 * oldLines/newLines are the full string line arrays; runs cover
 * [prefix, n - suffix) in the old text and the matching span in the new.
 */
function buildPatch(oldLines, newLines, runs, prefix, suffix) {
  const n = oldLines.length;
  const m = newLines.length;
  const CONTEXT = 3;
  // Full runs: the kept prefix, the middle runs, the kept suffix.
  const full = [];
  if (prefix > 0) full.push({ kind: "=", count: prefix });
  for (const r of runs) full.push(r);
  if (suffix > 0) full.push({ kind: "=", count: suffix });
  // Change runs: each a stretch of deletions/insertions between kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of full) {
    if (r.kind === "=") {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === "-") {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }
  // Hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written("=", oldLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written("-", oldLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written("+", newLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written("=", oldLines[at]));
  }
  return out.join("");
}

/** makefun-diff 1.0.0's answer for one case's input { old, new }. */
export function run(input) {
  if (input === null || typeof input !== "object" || typeof input.old !== "string" || typeof input.new !== "string") {
    throw new TypeError("makefun-diff: the input is { old, new }, two strings");
  }
  const oldLines = tokenize(input.old);
  const newLines = tokenize(input.new);
  const n = oldLines.length;
  const m = newLines.length;
  const [a, b] = intern(oldLines, newLines);
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const midA = a.subarray(prefix, n - suffix);
  const midB = b.subarray(prefix, m - suffix);
  let runs;
  if (midA.length === 0 && midB.length === 0) {
    runs = [];
  } else if (midA.length === 0) {
    runs = [{ kind: "+", count: midB.length }];
  } else if (midB.length === 0) {
    runs = [{ kind: "-", count: midA.length }];
  } else {
    const { rows, d, k } = myers(midA, midB);
    runs = backtrack(midA, midB, rows, d, k);
  }
  return buildPatch(oldLines, newLines, runs, prefix, suffix);
}


/** Split a text into lines, each keeping its "\n" (the last one without). */
function tokenize(text) {
  const lines = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) break;
    lines.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/**
 * Intern both texts' lines to integer ids with one shared map, so equal
 * lines share an id. Returns [oldIds, newIds] as Int32Arrays.
 */
function intern(oldLines, newLines) {
  const ids = new Map();
  const a = new Int32Array(oldLines.length);
  const b = new Int32Array(newLines.length);
  for (let i = 0; i < oldLines.length; i++) {
    const s = oldLines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    a[i] = id;
  }
  for (let i = 0; i < newLines.length; i++) {
    const s = newLines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    b[i] = id;
  }
  return [a, b];
}
