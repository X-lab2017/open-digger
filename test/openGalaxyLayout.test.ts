import assert from 'assert';
import { ActivityGraph, layoutDevelopers, layoutProjects, Pair, Point, selectEdges } from '../src/scripts/openGalaxy/layout';

const distance = (a: Point, b: Point) => Math.hypot(...a.map((v, i) => v - b[i]));

describe('OpenGalaxy layout', () => {
  it('subtracts each common source before adding one geometric mean per account', () => {
    const graph = new ActivityGraph();
    graph.add([3, 0, 2], 'GitHub:1', 100);
    graph.add([0, 2], 'GitHub:1', 20);
    graph.add([0], 'GitHub:1', 1);
    graph.add([0], 'GitHub:1', 3);
    graph.add([2], 'GitHub:1', 9);
    graph.add([2], 'Gitee:1', 1);
    graph.add([0], 'Gitee:1', 25);
    graph.add([0, 2], 'GitHub:2', 50);
    graph.add([0], 'GitHub:3', 50);
    assert.deepStrictEqual(graph.pairs(), [{ a: 0, b: 2, shared: 2, weight: 11 }]);
  });

  it('limits both overview endpoints and independently orders each neighborhood', () => {
    const pairs = Array.from({ length: 12 }, (_, i) => ({ a: 0, b: i + 1, weight: i + 1, shared: i === 11 ? 2 : 3 }));
    pairs.push({ a: 1, b: 11, weight: 9, shared: 3 }, { a: 2, b: 11, weight: 8, shared: 3 });
    const { overview, nearby } = selectEdges(14, pairs);
    assert.deepStrictEqual(overview, [[0, 11], [0, 10], [1, 11]]);
    assert.deepStrictEqual(nearby[0], [12, 11, 10, 9, 8, 7, 6, 5]);
    assert.deepStrictEqual(nearby[11], [0, 1, 2]);
    assert.deepStrictEqual(nearby[13], []);
  });

  it('supports empty graphs and reproducible unconnected projects', () => {
    assert.deepStrictEqual(layoutProjects([], []), []);
    assert.deepStrictEqual(layoutProjects(['A'], []), [[0, 0, 0]]);
    const ids = ['A', 'B', 'C', 'D'];
    const points = layoutProjects(ids, []);
    assert.deepStrictEqual(points, layoutProjects(ids, []));
    assert.strictEqual(new Set(points.map(p => p.join(','))).size, ids.length);
    assert.ok(points.flat().every(Number.isFinite));
  });

  it('uses all edges in a centered 3D layout and reuses prior positions without changing them', () => {
    const ids = ['A', 'B', 'C', 'D', 'E'];
    const pairs: Pair[] = [
      { a: 0, b: 1, weight: 200, shared: 2 },
      { a: 2, b: 3, weight: 150, shared: 1 },
      { a: 1, b: 2, weight: 1, shared: 1 },
    ];
    const points = layoutProjects(ids, pairs);
    assert.deepStrictEqual(layoutProjects(ids, pairs), points);
    assert.ok(distance(points[0], points[1]) < distance(points[1], points[2]));
    for (const axis of [0, 1, 2]) {
      assert.ok(Math.abs(points.reduce((s, p) => s + p[axis], 0)) < 1e-9);
      assert.ok(points.some(p => p[axis] > 0.01));
    }
    const previous = new Map(ids.map((id, i) => [id, points[i]]));
    const snapshot = JSON.stringify(points);
    const updated = layoutProjects([...ids, 'F'], pairs, previous);
    assert.strictEqual(JSON.stringify(points), snapshot);
    assert.ok(updated.every(p => Math.hypot(...p) <= 1 + 1e-9));
    assert.deepStrictEqual(updated, layoutProjects([...ids, 'F'], pairs, previous));
  });

  it('positions one account per developer, using rank or a weighted center', () => {
    const projects: Point[] = [[0, 0, 0], [1, 0, 0]];
    const links = [
      [{ project: 0, rank: 1, score: 100 }],
      [{ project: 0, rank: 20, score: 1 }],
      [{ project: 0, rank: 2, score: 32 }, { project: 1, rank: 1, score: 1 }],
    ];
    const points = layoutDevelopers(projects, links);
    assert.deepStrictEqual(points, layoutDevelopers(projects, links));
    assert.strictEqual(points.length, 3);
    assert.ok(Math.abs(distance(projects[0], points[0]) - 0.017) < 1e-9);
    assert.ok(Math.abs(distance(projects[0], points[1]) - 0.046) < 1e-9);
    assert.ok(distance([0.2, 0, 0], points[2]) <= 0.028);
  });
});
