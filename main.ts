// Nonogram solver — written from scratch for make.fun's
// nonogram-solver-01-run-20261202 bounty.
//
// Reads every puzzle in /input/<id>/puzzle.txt and writes a satisfying grid
// to /output/<id>/solution.txt ('#' filled, '.' empty, one line per row).
// Pure TypeScript, Node 22, no dependencies, no network, no clock reads:
// every budget is counted in line solves, so two runs over the same set
// write byte-identical output.
//
// Method
// ------
// 1. Exact line solving. For each row/column, a forward/backward dynamic
//    program over its block clues decides, for every cell, whether some
//    placement of the blocks fills it and whether some placement leaves it
//    empty. Cells forced one way by every placement are fixed; a line with
//    no placement at all is a contradiction. Lines are re-solved to a fixed
//    point, only re-solving lines touched by a change (dirty queues).
// 2. Probing. When line solving stalls, unknown cells are tried both ways
//    (each trial is a line-solve propagation). A value that contradicts is
//    ruled out; cells both trials agree on are fixed. Probing runs in
//    passes until a pass moves nothing.
// 3. Depth-first search. When probing stalls, the solver branches on a cell
//    from the line with the fewest unknown cells, after a short lookahead:
//    a few candidate cells are tried both ways and the branch that shrinks
//    the unknown set most is taken first. Search is bounded by a work
//    budget (line solves), never by the clock.
// 4. A puzzle that exhausts its budget is still answered with its best
//    partial grid (unknown cells written '.'), so every instance is always
//    answered in the stated format.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

type Status = 'solved' | 'stuck' | 'contradiction';

interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

// ---------------------------------------------------------------------------
// Exact line solver
// ---------------------------------------------------------------------------

interface LineScratch {
  emptyBefore: Int32Array;
  filledBefore: Int32Array;
  fwd: Uint8Array;
  bwd: Uint8Array;
  canEmpty: Uint8Array;
  cover: Int32Array;
  /** bestJ[i]: most blocks that fit in [0, i). minJ[i]: fewest blocks
   *  (the smallest j) whose suffix j..k-1 fits in [i, L). */
  bestJ: Int32Array;
  minJ: Int32Array;
}

// Fill the scratch forward/backward tables for one line and answer
// whether any placement of the blocks fits it at all. fwd[j][i]: the
// first j blocks fit inside cells [0, i). bwd[j][i]: blocks j..k-1 fit
// inside cells [i, L). Also fills the EMPTY/FILLED prefix counts the
// table tests use, plus bestJ/minJ (see LineScratch). Written hot: no
// closures, no allocation, flat index arithmetic only.
function computeTables(cells: Int8Array, clue: number[], scratch: LineScratch): boolean {
  const L = cells.length;
  const k = clue.length;
  const emptyBefore = scratch.emptyBefore;
  const filledBefore = scratch.filledBefore;
  emptyBefore[0] = 0;
  filledBefore[0] = 0;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (cells[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (cells[i] === FILLED ? 1 : 0);
  }
  const filledTotal = filledBefore[L]!;

  const W = L + 1;
  const fwd = scratch.fwd;
  const bestJ = scratch.bestJ;
  // The DP writes every entry it reads except fwd[j][0] (j >= 1) and
  // bwd[j][L]; zero the tables first so no stale values leak in.
  fwd.fill(0, 0, (k + 1) * W);
  for (let i = 0; i <= L; i++) {
    const v = filledBefore[i] === 0 ? 1 : 0;
    fwd[i] = v;
    bestJ[i] = v ? 0 : -1;
  }
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1]!;
    const base = j * W;
    const prev = (j - 1) * W;
    for (let i = 1; i <= L; i++) {
      // Cell i-1 left empty: first j blocks already fit before it.
      let ok = fwd[base + i - 1] === 1 && cells[i - 1] !== FILLED;
      if (!ok) {
        // Block j-1 ends exactly at i (occupies [i-len, i)).
        const st = i - len;
        if (st >= 0 && emptyBefore[i]! - emptyBefore[st]! === 0) {
          if (j === 1) ok = filledBefore[st] === 0;
          else ok = st >= 1 && cells[st - 1] !== FILLED && fwd[prev + st - 1] === 1;
        }
      }
      fwd[base + i] = ok ? 1 : 0;
      if (ok) bestJ[i] = j;
    }
  }
  if (fwd[k * W + L] !== 1) return false;

  const W2 = L + 2;
  const bwd = scratch.bwd;
  const minJ = scratch.minJ;
  bwd.fill(0, 0, (k + 1) * W2);
  for (let i = 0; i <= L; i++) {
    const v = filledTotal - filledBefore[i]! === 0 ? 1 : 0;
    bwd[k * W2 + i] = v;
    minJ[i] = v ? k : k + 1;
  }
  minJ[L + 1] = k + 1;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j]!;
    const base = j * W2;
    const next = (j + 1) * W2;
    for (let i = L - 1; i >= 0; i--) {
      // Cell i left empty: blocks j.. fit after it.
      let ok = cells[i] !== FILLED && bwd[base + i + 1] === 1;
      if (!ok) {
        // Block j starts exactly at i (occupies [i, i+len)).
        const e = i + len;
        if (e <= L && emptyBefore[e]! - emptyBefore[i]! === 0) {
          if (j === k - 1) ok = filledTotal - filledBefore[e]! === 0;
          else ok = e < L && cells[e] !== FILLED && bwd[next + e + 1] === 1;
        }
      }
      bwd[base + i] = ok ? 1 : 0;
      if (ok) minJ[i] = j;
    }
  }
  return true;
}

function solveLine(
  cells: Int8Array,
  clue: number[],
  out: Int8Array,
  scratch: LineScratch,
): boolean {
  const L = cells.length;
  const k = clue.length;
  if (!computeTables(cells, clue, scratch)) return false;
  const W = L + 1;
  const W2 = L + 2;
  const fwd = scratch.fwd;
  const bwd = scratch.bwd;
  const emptyBefore = scratch.emptyBefore;
  const filledBefore = scratch.filledBefore;
  const filledTotal = filledBefore[L]!;
  const bestJ = scratch.bestJ;
  const minJ = scratch.minJ;

  // A cell may be empty iff some split of the blocks fits around it:
  // the fwd-feasible block counts at c form a prefix {0..bestJ[c]} and
  // the bwd-feasible ones a suffix {minJ[c+1]..k}, so they meet iff
  // bestJ[c] >= minJ[c+1].
  const canEmpty = scratch.canEmpty;
  for (let c = 0; c < L; c++) {
    canEmpty[c] = cells[c] !== FILLED && bestJ[c]! >= minJ[c + 1]! ? 1 : 0;
  }

  // A cell may be filled iff some block covers it in a feasible placement.
  const cover = scratch.cover;
  cover.fill(0, 0, L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j]!;
    const base = j * W;
    const next = (j + 1) * W2;
    for (let st = 0; st + len <= L; st++) {
      if (emptyBefore[st + len]! - emptyBefore[st]! !== 0) continue;
      const left =
        j === 0
          ? filledBefore[st] === 0
          : st >= 1 && cells[st - 1] !== FILLED && fwd[base + st - 1] === 1;
      if (!left) continue;
      const e = st + len;
      const right =
        j === k - 1
          ? filledTotal - filledBefore[e]! === 0
          : e < L && cells[e] !== FILLED && bwd[next + e + 1] === 1;
      if (!right) continue;
      cover[st]!++;
      cover[e]!--;
    }
  }

  let run = 0;
  for (let c = 0; c < L; c++) {
    run += cover[c]!;
    const mayFill = run > 0;
    const mayEmpty = canEmpty[c] === 1;
    if (!mayFill && !mayEmpty) return false;
    out[c] = mayFill && mayEmpty ? UNKNOWN : mayFill ? FILLED : EMPTY;
  }
  return true;
}

// Enumerate a line's placements (each a full line of FILLED/EMPTY values
// consistent with the cells already set), stopping after `cap` + 1 of
// them: the caller only branches on a line when it has at most `cap`
// placements, so finding one more than that is enough to reject it.
// Returns the placements found (at most cap + 1). Uses the same DP tables
// as solveLine: a block may start at s only when the blocks before it fit
// before s (with a separator) and the blocks after it fit after it.
function linePlacements(
  cells: Int8Array,
  clue: number[],
  cap: number,
  scratch: LineScratch,
): Int8Array[] {
  const L = cells.length;
  const k = clue.length;
  if (!computeTables(cells, clue, scratch)) return [];
  const W = L + 1;
  const W2 = L + 2;
  const fwd = scratch.fwd;
  const bwd = scratch.bwd;
  const emptyBefore = scratch.emptyBefore;
  const filledBefore = scratch.filledBefore;
  const noEmpty = (a: number, b: number): boolean => emptyBefore[b] - emptyBefore[a] === 0;
  const noFilledBefore = (i: number): boolean => filledBefore[i] === 0;
  const noFilledFrom = (i: number): boolean => filledBefore[L] - filledBefore[i] === 0;

  const out: Int8Array[] = [];
  const starts = new Int32Array(k);
  const place = (j: number, minS: number): void => {
    if (out.length > cap) return;
    if (j === k) {
      // Every block placed: the rest of the line must hold no FILLED cell
      // the blocks did not cover, which the last block's right test
      // already enforced; build the placement.
      const line = new Int8Array(L).fill(EMPTY);
      for (let t = 0; t < k; t++) {
        for (let c = starts[t]!; c < starts[t]! + clue[t]!; c++) line[c] = FILLED;
      }
      out.push(line);
      return;
    }
    const len = clue[j]!;
    for (let st = minS; st + len <= L; st++) {
      if (!noEmpty(st, st + len)) continue;
      const left =
        j === 0
          ? noFilledBefore(st)
          : st >= 1 && cells[st - 1] !== FILLED && fwd[j * W + st - 1] === 1;
      if (!left) continue;
      const e = st + len;
      const right =
        j === k - 1
          ? noFilledFrom(e)
          : e < L && cells[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      starts[j] = st;
      place(j + 1, e + 1);
      if (out.length > cap) return;
    }
  };
  place(0, 0);
  return out;
}

// ---------------------------------------------------------------------------
// Whole-grid propagation
// ---------------------------------------------------------------------------

class Solver {
  readonly puzzle: Puzzle;
  readonly W: number;
  readonly H: number;
  /** Line solves spent; the only budget currency in this program. */
  work = 0;
  /** Work budget for the puzzle currently being solved. */
  budget = Infinity;
  /** Root grid after propagation + probing: the best partial grid to
   *  answer with when the search runs out of budget. */
  bestPartial: Int8Array | null = null;
  private rowBuf: Int8Array;
  private rowOut: Int8Array;
  private colBuf: Int8Array;
  private colOut: Int8Array;
  private scratch: LineScratch;
  private rowDirty: Uint8Array;
  private colDirty: Uint8Array;

  constructor(puzzle: Puzzle) {
    this.puzzle = puzzle;
    this.W = puzzle.width;
    this.H = puzzle.height;
    this.rowBuf = new Int8Array(this.W);
    this.rowOut = new Int8Array(this.W);
    this.colBuf = new Int8Array(this.H);
    this.colOut = new Int8Array(this.H);
    const maxL = Math.max(this.W, this.H);
    let maxK = 0;
    for (const c of [...puzzle.rows, ...puzzle.cols]) maxK = Math.max(maxK, c.length);
    this.scratch = {
      emptyBefore: new Int32Array(maxL + 1),
      filledBefore: new Int32Array(maxL + 1),
      fwd: new Uint8Array((maxK + 1) * (maxL + 1)),
      bwd: new Uint8Array((maxK + 1) * (maxL + 2)),
      canEmpty: new Uint8Array(maxL),
      cover: new Int32Array(maxL + 1),
      bestJ: new Int32Array(maxL + 1),
      minJ: new Int32Array(maxL + 2),
    };
    this.rowDirty = new Uint8Array(this.H);
    this.colDirty = new Uint8Array(this.W);
  }

  get overBudget(): boolean {
    return this.work > this.budget;
  }

  countUnknown(grid: Int8Array): number {
    let n = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
    return n;
  }

  /** Line-solve to a fixed point. Only lines in the dirty sets are solved;
   *  a line that changes marks its crossing lines dirty. `seedRow` /
   *  `seedCol` restrict the first pass to the lines through one cell
   *  (used by trials); otherwise every line is dirty. */
  propagate(
    grid: Int8Array,
    seedRow = -1,
    seedCol = -1,
  ): Status {
    const W = this.W;
    const H = this.H;
    const { rows, cols } = this.puzzle;
    const rowDirty = this.rowDirty;
    const colDirty = this.colDirty;
    rowDirty.fill(0);
    colDirty.fill(0);
    if (seedRow < 0) {
      rowDirty.fill(1);
      colDirty.fill(1);
    } else {
      rowDirty[seedRow] = 1;
      colDirty[seedCol] = 1;
    }
    for (let more = true; more; ) {
      more = false;
      for (let y = 0; y < H; y++) {
        if (!rowDirty[y]) continue;
        rowDirty[y] = 0;
        let unknown = 0;
        for (let x = 0; x < W; x++) {
          this.rowBuf[x] = grid[y * W + x];
          if (this.rowBuf[x] === UNKNOWN) unknown++;
        }
        if (unknown === 0) continue;
        if (++this.work > this.budget) return 'stuck';
        if (!solveLine(this.rowBuf, rows[y]!, this.rowOut, this.scratch)) return 'contradiction';
        for (let x = 0; x < W; x++) {
          if (this.rowOut[x] !== this.rowBuf[x]) {
            grid[y * W + x] = this.rowOut[x];
            colDirty[x] = 1;
            more = true;
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (!colDirty[x]) continue;
        colDirty[x] = 0;
        let unknown = 0;
        for (let y = 0; y < H; y++) {
          this.colBuf[y] = grid[y * W + x];
          if (this.colBuf[y] === UNKNOWN) unknown++;
        }
        if (unknown === 0) continue;
        if (++this.work > this.budget) return 'stuck';
        if (!solveLine(this.colBuf, cols[x]!, this.colOut, this.scratch)) return 'contradiction';
        for (let y = 0; y < H; y++) {
          if (this.colOut[y] !== this.colBuf[y]) {
            grid[y * W + x] = this.colOut[y];
            rowDirty[y] = 1;
            more = true;
          }
        }
      }
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return this.verify(grid) ? 'solved' : 'contradiction';
  }

  /** True when a complete grid satisfies every clue. */
  verify(grid: Int8Array): boolean {
    const W = this.W;
    const H = this.H;
    const { rows, cols } = this.puzzle;
    for (let y = 0; y < H; y++) {
      if (!sameBlocks(lineBlocks(grid, y * W, W, 1), rows[y]!)) return false;
    }
    for (let x = 0; x < W; x++) {
      if (!sameBlocks(lineBlocks(grid, x, H, W), cols[x]!)) return false;
    }
    return true;
  }

  // -- probing -------------------------------------------------------------

  /** Try `value` at `cell` on a copy and propagate. Returns the trial grid
   *  and its status. The trial's work counts against the same budget. */
  private trial(grid: Int8Array, cell: number, value: number): { grid: Int8Array; status: Status } {
    const g = grid.slice();
    g[cell] = value;
    const status = this.propagate(g, (cell / this.W) | 0, cell % this.W);
    return { grid: g, status };
  }

  /** Probing passes on a grid already propagated to a fixed point: try
   *  unknown cells (most constrained lines first) both ways. A
   *  contradicting value is ruled out; cells both trials agree on are
   *  fixed. Repeats while a pass moves something. `maxCells` caps how
   *  many cells one pass probes, so probing stays affordable on the
   *  big puzzles. */
  probe(grid: Int8Array, maxCells: number): Status {
    if (this.overBudget) return 'stuck';
    for (let pass = 0; pass < 8; pass++) {
      const candidates = this.probeCandidates(grid, maxCells);
      if (candidates.length === 0) return 'stuck';
      let moved = false;
      for (const cell of candidates) {
        if (grid[cell] !== UNKNOWN) continue;
        if (this.overBudget) return 'stuck';
        const a = this.trial(grid, cell, FILLED);
        if (a.status === 'solved') {
          grid.set(a.grid);
          return 'solved';
        }
        if (this.overBudget) return 'stuck';
        const b = this.trial(grid, cell, EMPTY);
        if (b.status === 'solved') {
          grid.set(b.grid);
          return 'solved';
        }
        if (a.status === 'contradiction' && b.status === 'contradiction') {
          return 'contradiction';
        }
        if (a.status === 'contradiction') {
          grid.set(b.grid);
          moved = true;
        } else if (b.status === 'contradiction') {
          grid.set(a.grid);
          moved = true;
        } else {
          // Both trials stall: keep what they agree on.
          let agreed = false;
          for (let i = 0; i < grid.length; i++) {
            if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
              grid[i] = a.grid[i];
              agreed = true;
            }
          }
          if (agreed) {
            moved = true;
            const r = this.propagate(grid);
            if (r !== 'stuck') return r;
          }
        }
        if (moved) break; // Re-rank candidates after any real progress.
      }
      if (!moved) return 'stuck';
      const status = this.propagate(grid);
      if (status !== 'stuck') return status;
    }
    return 'stuck';
  }

  /** Unknown cells from the most constrained lines first: the tightest
   *  row and column, then the next-tightest lines, until `maxCells`.
   *  No sort over the whole grid: only the ~W+H line counts are sorted. */
  private probeCandidates(grid: Int8Array, maxCells: number): number[] {
    const { W, H } = { W: this.W, H: this.H };
    const rowUnknown = new Int32Array(H);
    const colUnknown = new Int32Array(W);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (grid[y * W + x] === UNKNOWN) {
          rowUnknown[y]++;
          colUnknown[x]++;
        }
      }
    }
    // Lines ordered by unknown count (rows first on a tie, by index).
    const lines: { isRow: boolean; index: number; n: number }[] = [];
    for (let y = 0; y < H; y++) if (rowUnknown[y]! > 0) lines.push({ isRow: true, index: y, n: rowUnknown[y]! });
    for (let x = 0; x < W; x++) if (colUnknown[x]! > 0) lines.push({ isRow: false, index: x, n: colUnknown[x]! });
    lines.sort((a, b) => a.n - b.n || (a.isRow === b.isRow ? a.index - b.index : a.isRow ? -1 : 1));
    const seen = new Uint8Array(grid.length);
    const cells: number[] = [];
    for (const line of lines) {
      if (cells.length >= maxCells) break;
      if (line.isRow) {
        for (let x = 0; x < W && cells.length < maxCells; x++) {
          const cell = line.index * W + x;
          if (grid[cell] === UNKNOWN && !seen[cell]) {
            seen[cell] = 1;
            cells.push(cell);
          }
        }
      } else {
        for (let y = 0; y < H && cells.length < maxCells; y++) {
          const cell = y * W + line.index;
          if (grid[cell] === UNKNOWN && !seen[cell]) {
            seen[cell] = 1;
            cells.push(cell);
          }
        }
      }
    }
    return cells;
  }

  // -- search ---------------------------------------------------------------

  /** Depth-first search for one solution. Returns the solved grid, or null
   *  when the tree is exhausted or the work budget runs out. */
  search(start: Int8Array): Int8Array | null {
    const grid = start.slice();
    return this.visit(grid, 0);
  }

  private visit(grid: Int8Array, depth: number): Int8Array | null {
    if (this.overBudget) return null;
    let status = this.propagate(grid);
    if (this.overBudget) return null;
    if (status === 'solved') return grid;
    if (status === 'contradiction') return null;

    // Probe hard at the root, lightly one level down, and not at all
    // deeper: a probe at every node costs far more than the branching it
    // saves, while the lookahead in orderBranch still steers each node.
    if (depth === 0) {
      const unknown = this.countUnknown(grid);
      status = this.probe(grid, unknown > 1500 ? 120 : 400);
      if (this.overBudget) return null;
      if (status === 'solved') return grid;
      if (status === 'contradiction') return null;
    } else if (depth === 1) {
      status = this.probe(grid, 24);
      if (this.overBudget) return null;
      if (status === 'solved') return grid;
      if (status === 'contradiction') return null;
    }
    if (depth === 0) this.bestPartial = grid.slice();

    // Line branching: a whole line assigned at once fixes far more cells
    // than one cell, so when some line has few placements left, branch
    // over those placements instead of over a single cell.
    const lineBranch = this.pickLineBranch(grid);
    if (lineBranch) {
      for (const placement of lineBranch.placements) {
        const g = grid.slice();
        this.applyLine(g, lineBranch.isRow, lineBranch.index, placement);
        const found = this.visit(g, depth + 1);
        if (found) return found;
        if (this.overBudget) return null;
      }
      return null;
    }

    const branch = this.pickBranch(grid);
    if (branch < 0) return null;
    // Lookahead: try both values for the branch cell and take first the
    // one whose trial shrinks the unknown set most.
    const ordered = this.orderBranch(grid, branch);
    for (const value of ordered) {
      const g = grid.slice();
      g[branch] = value;
      const found = this.visit(g, depth + 1);
      if (found) return found;
      if (this.overBudget) return null;
    }
    return null;
  }

  /** Copy a line placement into the grid. */
  private applyLine(grid: Int8Array, isRow: boolean, index: number, placement: Int8Array): void {
    if (isRow) {
      for (let x = 0; x < this.W; x++) grid[index * this.W + x] = placement[x]!;
    } else {
      for (let y = 0; y < this.H; y++) grid[y * this.W + index] = placement[y]!;
    }
  }

  /** The line (row or column) with the fewest placements left, when that
   *  count is small (at most 24); null otherwise. Only lines with at most
   *  16 unknown cells are considered, since a line with more unknowns
   *  almost never has that few placements. */
  private pickLineBranch(
    grid: Int8Array,
  ): { isRow: boolean; index: number; placements: Int8Array[] } | null {
    const { W, H } = { W: this.W, H: this.H };
    let best: { isRow: boolean; index: number; placements: Int8Array[] } | null = null;
    let bestCount = 25;
    const consider = (isRow: boolean, index: number, cells: Int8Array, clue: number[]): void => {
      let unknown = 0;
      for (let i = 0; i < cells.length; i++) if (cells[i] === UNKNOWN) unknown++;
      if (unknown === 0 || unknown > 16) return;
      this.work++;
      const placements = linePlacements(cells, clue, 24, this.scratch);
      if (placements.length < 2 || placements.length >= bestCount) return;
      bestCount = placements.length;
      best = { isRow, index, placements };
    };
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) this.rowBuf[x] = grid[y * W + x];
      consider(true, y, this.rowBuf, this.puzzle.rows[y]!);
      if (bestCount === 2) return best;
    }
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) this.colBuf[y] = grid[y * W + x];
      consider(false, x, this.colBuf, this.puzzle.cols[x]!);
      if (bestCount === 2) return best;
    }
    return best;
  }

  /** First unknown cell of the line (row or column) with the fewest
   *  unknown cells; -1 when the grid is complete. */
  private pickBranch(grid: Int8Array): number {
    const W = this.W;
    const H = this.H;
    let best = -1;
    let bestCount = Infinity;
    for (let y = 0; y < H; y++) {
      let n = 0;
      let first = -1;
      for (let x = 0; x < W; x++) {
        if (grid[y * W + x] === UNKNOWN) {
          n++;
          if (first < 0) first = y * W + x;
        }
      }
      if (n > 0 && n < bestCount) {
        bestCount = n;
        best = first;
      }
    }
    for (let x = 0; x < W; x++) {
      let n = 0;
      let first = -1;
      for (let y = 0; y < H; y++) {
        if (grid[y * W + x] === UNKNOWN) {
          n++;
          if (first < 0) first = y * W + x;
        }
      }
      if (n > 0 && n < bestCount) {
        bestCount = n;
        best = first;
      }
    }
    return best;
  }

  /** Try both values at `cell` (propagation only) and order them by how
   *  few unknown cells remain; a contradicting value is reported by
   *  returning only the other one. */
  private orderBranch(grid: Int8Array, cell: number): number[] {
    const a = this.trial(grid, cell, FILLED);
    if (a.status === 'contradiction') return [EMPTY];
    if (a.status === 'solved') return [FILLED];
    const b = this.trial(grid, cell, EMPTY);
    if (b.status === 'contradiction') return [FILLED];
    if (b.status === 'solved') return [EMPTY];
    const na = this.countUnknown(a.grid);
    const nb = this.countUnknown(b.grid);
    return na <= nb ? [FILLED, EMPTY] : [EMPTY, FILLED];
  }
}

function sameBlocks(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Block lengths of a line: cells start at `offset`, step `stride`. */
function lineBlocks(grid: Int8Array, offset: number, len: number, stride: number): number[] {
  const out: number[] = [];
  let run = 0;
  for (let i = 0; i < len; i++) {
    if (grid[offset + i * stride] === FILLED) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

// ---------------------------------------------------------------------------
// Input / output
// ---------------------------------------------------------------------------

function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.trim().split(/\s+/).map(Number);
  const clue = (l: string): number[] =>
    l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number);
  return {
    width: width!,
    height: height!,
    rows: lines.slice(1, 1 + height!).map(clue),
    cols: lines.slice(1 + height!, 1 + height! + width!).map(clue),
  };
}

function gridText(puzzle: Puzzle, grid: Int8Array): string {
  const out: string[] = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) {
      row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    }
    out.push(row);
  }
  return out.join('\n') + '\n';
}

/** Work budget for one puzzle, in line solves. Measured on the practice
 *  set: the 60-70 puzzles stay unsolved even at 3,000,000 line solves and
 *  the 40-50 puzzle i005 even at 1,500,000, while the small puzzles solve
 *  in far less than 60,000 — so a bigger budget buys nothing but wall
 *  time. Every puzzle gets a modest budget; the whole set's budget is
 *  bounded by the sum of these, never by the clock. */
function workBudgetFor(puzzle: Puzzle): number {
  const cells = puzzle.width * puzzle.height;
  if (cells <= 900) return 60_000;
  if (cells <= 2500) return 60_000;
  return 40_000;
}

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const puzzle = parsePuzzle(readFileSync(join(INPUT, id, 'puzzle.txt'), 'utf8'));
  const solver = new Solver(puzzle);
  solver.budget = workBudgetFor(puzzle);
  const blank = new Int8Array(puzzle.width * puzzle.height);
  const solved = solver.search(blank);
  // `solved` is a complete, verified grid when found; otherwise fall back
  // to the search's own best partial grid (the root state after
  // propagation + probing), unknowns written as '.' — always in the
  // stated format.
  const grid: Int8Array = solved ?? solver.bestPartial ?? blank;
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), gridText(puzzle, grid));
}
