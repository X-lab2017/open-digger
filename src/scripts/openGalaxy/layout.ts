export type Point = [number, number, number];
export type Pair = { a: number; b: number; weight: number; shared: number };

const strongestFirst = (x: Pair, y: Pair) => y.weight - x.weight || x.a - y.a || x.b - y.b;

// Index the strict lower triangle without allocating a string for every lookup.
const pairKey = (a: number, b: number) => b * (b - 1) / 2 + a; // a < b

/** Project the full activity window before limiting the displayed contributors. */
export class ActivityGraph {
  // Most accounts touch just one project. Store alternating project, total values
  // instead of a separate Map and edge objects for every account.
  private readonly totals = new Map<string, number[]>();
  private readonly overlaps = new Map<string, Map<number, number>>();

  /** projects contains the distinct labels matched by a single source. */
  add(projects: number[], userKey: string, activity: number) {
    if (!projects.length || !(activity > 0) || !Number.isFinite(activity)) return;
    let totals = this.totals.get(userKey);
    if (!totals) {
      if (projects.length === 1) {
        this.totals.set(userKey, [projects[0], activity]);
        return;
      }
      this.totals.set(userKey, totals = []);
    }
    for (const project of projects) {
      let i = 0;
      while (i < totals.length && totals[i] !== project) i += 2;
      if (i === totals.length) totals.push(project, activity);
      else totals[i + 1] += activity;
    }
    if (projects.length === 1) return;
    let overlaps = this.overlaps.get(userKey);
    if (!overlaps) this.overlaps.set(userKey, overlaps = new Map());
    for (const a of projects) {
      for (const b of projects) {
        if (a >= b) continue;
        const key = pairKey(a, b);
        overlaps.set(key, (overlaps.get(key) || 0) + activity);
      }
    }
  }

  pairs(): Pair[] {
    const edges = new Map<number, Pair>();
    for (const [user, totals] of this.totals) {
      if (totals.length < 4) continue;
      const overlaps = this.overlaps.get(user);
      for (let i = 0; i < totals.length; i += 2) {
        for (let j = i + 2; j < totals.length; j += 2) {
          const a = Math.min(totals[i], totals[j]), b = Math.max(totals[i], totals[j]);
          const key = pairKey(a, b);
          // A repository covered by both labels cannot connect them on its own.
          const overlap = overlaps?.get(key) || 0;
          const x = totals[i + 1] - overlap, y = totals[j + 1] - overlap;
          if (Math.min(x, y) <= 1e-6) continue;
          let pair = edges.get(key);
          if (!pair) edges.set(key, pair = { a, b, weight: 0, shared: 0 });
          pair.weight += Math.sqrt(x * y);
          pair.shared++;
        }
      }
    }
    const result = Array.from(edges.values());
    for (const edge of result) edge.weight = Math.round(edge.weight * 1e6) / 1e6;
    return result.sort(strongestFirst);
  }
}

export const selectEdges = (size: number, pairs: Pair[]) => {
  const degree = new Uint8Array(size);
  const overview: [number, number][] = [];
  const nearby: number[][] = Array.from({ length: size }, () => []);
  for (const { a, b, shared } of pairs.slice().sort(strongestFirst)) {
    if (shared >= 3 && degree[a] < 2 && degree[b] < 2) {
      overview.push([a, b]);
      degree[a]++;
      degree[b]++;
    }
    if (nearby[a].length < 8) nearby[a].push(b);
    if (nearby[b].length < 8) nearby[b].push(a);
  }
  return { overview, nearby };
};

// Local PRNG so exporting the same snapshot twice reproduces the same geometry.
function randomSource(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function direction(random: () => number, radius: number): Point {
  const theta = 2 * Math.PI * random(), z = 2 * random() - 1;
  const r = radius * Math.sqrt(1 - z * z);
  return [r * Math.cos(theta), r * Math.sin(theta), radius * z];
}

// Use every projected edge. Partially balance endpoint strengths so many weak
// connections to large hubs do not collapse the entire graph into its center.
function springs(size: number, pairs: Pair[]) {
  const a = Int32Array.from(pairs, p => p.a), b = Int32Array.from(pairs, p => p.b);
  const k = Float64Array.from(pairs, p => p.weight ** 2.2);
  const sum = new Float64Array(size);
  const accumulate = () => {
    sum.fill(0);
    for (let e = 0; e < k.length; e++) {
      sum[a[e]] += k[e];
      sum[b[e]] += k[e];
    }
  };
  for (const exponent of [0.41, 0.24]) {
    accumulate();
    for (let e = 0; e < k.length; e++) k[e] /= (sum[a[e]] * sum[b[e]]) ** exponent;
  }
  accumulate();
  const positive = sum.filter(s => s > 0).sort();
  const median = positive[Math.floor(positive.length / 2)];
  for (let e = 0; e < k.length; e++) k[e] /= median;
  accumulate();
  const weights = Float64Array.from(pairs, p => p.weight).sort();
  const scale = Math.log1p(weights[Math.floor(weights.length * 0.995)]);
  const length = Float64Array.from(pairs, p => 1.8 - 1.35 * Math.min(1, Math.log1p(p.weight) / scale));
  return { a, b, k, length, sum };
}

function simulate(points: Point[], pairs: Pair[], importance: number[], warm: boolean[]) {
  if (!pairs.length) return [];
  const n = points.length;
  const { a, b, k, length, sum } = springs(n, pairs);
  const active = points.map((_, i) => i).filter(i => sum[i] > 0);
  const charge = importance.map(s => 0.84 + 1.1 * s * s);
  const mass = charge.map((q, i) => Math.max(q, Math.sqrt(sum[i])));
  const p = new Float64Array(points.flat()), start = p.slice();
  const force = new Float64Array(p.length), speed = new Float64Array(p.length);
  const steps = 700;
  for (let step = 0; step < steps; step++) {
    const cooling = (1 - step / steps) ** 1.6, cap = 0.001 + 0.65 * cooling;
    for (const i of active) {
      for (let d = i * 3; d < i * 3 + 3; d++) {
        force[d] = -0.006 * charge[i] * p[d] + (warm[i] ? 0.025 * (start[d] - p[d]) : 0);
      }
    }
    // Exact 3D repulsion. Flat arrays avoid allocations in both inner loops.
    for (let u = 1; u < active.length; u++) {
      const i = active[u], x = i * 3;
      for (let v = 0; v < u; v++) {
        const j = active[v], y = j * 3;
        const dx = p[x] - p[y], dy = p[x + 1] - p[y + 1], dz = p[x + 2] - p[y + 2];
        const r2 = dx * dx + dy * dy + dz * dz + 0.012;
        const f = charge[i] * charge[j] * (0.003 + 0.19 / r2) / r2;
        force[x] += dx * f; force[y] -= dx * f;
        force[x + 1] += dy * f; force[y + 1] -= dy * f;
        force[x + 2] += dz * f; force[y + 2] -= dz * f;
      }
    }
    for (let e = 0; e < a.length; e++) {
      const x = 3 * a[e], y = 3 * b[e];
      const dx = p[x] - p[y], dy = p[x + 1] - p[y + 1], dz = p[x + 2] - p[y + 2];
      const r = Math.sqrt(dx * dx + dy * dy + dz * dz + 1e-7);
      const f = k[e] * (length[e] - r) / (r * (1 + r));
      force[x] += dx * f; force[y] -= dx * f;
      force[x + 1] += dy * f; force[y + 1] -= dy * f;
      force[x + 2] += dz * f; force[y + 2] -= dz * f;
    }
    for (const i of active) {
      const x = 3 * i;
      let norm = 0;
      for (let d = x; d < x + 3; d++) {
        speed[d] = speed[d] * (0.64 + 0.1 * cooling) + force[d] * (0.064 + 0.45 * cooling) / mass[i];
        norm += speed[d] ** 2;
      }
      const limit = Math.min(1, cap / Math.sqrt(norm));
      for (let d = x; d < x + 3; d++) {
        speed[d] *= limit;
        p[d] += speed[d];
      }
    }
  }
  // Compress the long radial tail without flattening any dimension.
  let max = 0;
  for (const i of active) {
    const xyz = p.subarray(i * 3, i * 3 + 3);
    const radius = Math.hypot(...xyz) || 1;
    const compressed = Math.asinh(radius / 8);
    max = Math.max(max, compressed);
    for (let d = 0; d < 3; d++) points[i][d] = xyz[d] * compressed / radius;
  }
  for (const i of active) {
    for (let d = 0; d < 3; d++) points[i][d] *= 0.955 / max;
  }
  return active;
}

// Separate nearby discs in the initial perspective view, keeping depth intact.
function separate(points: Point[], importance: number[]) {
  const scale = points.map(p => 680 / (2.8 - p[2]));
  const radius = importance.map(s => 1.4 + 4 * s);
  const x = points.map((p, i) => p[0] * scale[i]), y = points.map((p, i) => p[1] * scale[i]);
  const order = points.map((_, i) => i);
  for (let step = 0; step < 120; step++) {
    order.sort((a, b) => x[a] - x[b]);
    let max = 0;
    for (let u = 0; u < order.length; u++) {
      const i = order[u];
      for (let v = u + 1; v < order.length; v++) {
        const j = order[v], dx = x[j] - x[i], dy = y[j] - y[i];
        if (dx > 12) break;
        const r = Math.sqrt(dx * dx + dy * dy);
        const shift = (radius[i] + radius[j] - r) / 2;
        if (shift <= 0) continue;
        max = Math.max(max, shift);
        const sx = r ? dx * shift / r : shift, sy = r ? dy * shift / r : 0;
        x[i] -= sx; x[j] += sx;
        y[i] -= sy; y[j] += sy;
      }
    }
    if (max < 0.02) break;
  }
  points.forEach((p, i) => {
    p[0] = x[i] / scale[i];
    p[1] = y[i] / scale[i];
  });
}

/** IDs follow descending global OpenRank. A previous snapshot seeds and gently anchors returning projects. */
export const layoutProjects = (ids: string[], pairs: Pair[], previous?: Map<string, Point>): Point[] => {
  if (ids.length < 2) return ids.map(() => [0, 0, 0]);
  const random = randomSource(1209);
  const anchors = ids.map(id => {
    const old = previous?.get(id);
    return old?.every(Number.isFinite) ? old : undefined;
  });
  const points = anchors.map((old): Point => {
    if (!old) return direction(random, random() * 10 + 1);
    const radius = Math.hypot(...old) || 1;
    const factor = 8 * Math.sinh(radius * 1.9) / radius;
    return old.map(v => v * factor + (random() - 0.5) * 0.001) as Point;
  });
  const importance = ids.map((_, i) => 1 - i / (ids.length - 1));
  const active = simulate(points, pairs, importance, anchors.map(Boolean));
  // Isolates occupy open space near the outside, without invented springs.
  const connected = new Set(active);
  for (let i = 0; i < ids.length; i++) {
    if (connected.has(i)) continue;
    const old = anchors[i];
    let best = -1;
    for (let t = 0; t < 6; t++) {
      const reuse = old && Math.hypot(...old) > 0.75 && t === 0;
      const candidate: Point = reuse ? [...old] : direction(random, 0.79 + 0.21 * random());
      let nearest = Infinity;
      for (const j of active) {
        const p = points[j];
        nearest = Math.min(nearest, (candidate[0] - p[0]) ** 2 + (candidate[1] - p[1]) ** 2 + (candidate[2] - p[2]) ** 2);
      }
      if (nearest > best) {
        points[i] = candidate;
        best = nearest;
      }
      if (reuse && nearest > 0.0025) break;
    }
    active.push(i);
  }
  separate(points, importance);
  let max = 0;
  for (let d = 0; d < 3; d++) {
    const center = points.reduce((acc, p) => acc + p[d], 0) / points.length;
    for (const p of points) p[d] -= center;
  }
  for (const p of points) max = Math.max(max, Math.hypot(...p));
  for (const p of points) for (let d = 0; d < 3; d++) p[d] /= max || 1;
  return points;
};

/** Each account gets one point even when it is ranked by several projects. */
export const layoutDevelopers = (projects: Point[], links: { project: number; rank: number; score: number }[][]): Point[] => {
  const random = randomSource(47612);
  const phase = projects.map(() => random() * 2 * Math.PI);
  return links.map(edges => {
    if (!edges.length) return [0, 0, 0];
    if (edges.length === 1) {
      // Fibonacci sphere, with one-based ranks 1..20 closer to farther.
      const { project, rank } = edges[0], p = projects[project];
      const ordinal = rank - 1;
      const slot = (ordinal * 7 + project) % 20;
      const theta = phase[project] + slot * Math.PI * (3 - Math.sqrt(5));
      const radius = 0.017 + 0.029 * ordinal / 19;
      const z = 1 - 2 * (slot + 0.5) / 20;
      const r = radius * Math.sqrt(1 - z * z);
      return [p[0] + r * Math.cos(theta), p[1] + r * Math.sin(theta), p[2] + radius * z];
    }
    const center: Point = [0, 0, 0];
    let sum = 0;
    const unweighted = edges.every(edge => edge.score <= 0);
    for (const { project, score } of edges) {
      const weight = unweighted ? 1 : Math.max(0, score) ** 0.4;
      sum += weight;
      for (let d = 0; d < 3; d++) center[d] += projects[project][d] * weight;
    }
    const jitter = direction(random, 0.01 + 0.018 * random());
    for (let d = 0; d < 3; d++) center[d] = center[d] / (sum || 1) + jitter[d];
    return center;
  });
};
