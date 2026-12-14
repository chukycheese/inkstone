import { describe, expect, it } from 'vitest'
import { graphScaleAfterWheel } from './GraphPanel'
import { buildQuadtree, prewarmGraphLayout, stepGraphLayout, type GraphSimEdge, type GraphSimNode } from './layout'

function makeNodes(count: number): GraphSimNode[] {
  return Array.from({ length: count }, (_, index) => {
    const angle = index * 2.399963
    const radius = 18 * Math.sqrt(index)
    return {
      id: `n-${index}`,
      x: Math.cos(angle) * radius,
      y: Math.sin(angle) * radius,
      vx: 0,
      vy: 0,
      r: 5,
    }
  })
}

describe('graph layout (CKCZ-85)', () => {
  it('builds a quadtree safely even with coincident nodes', () => {
    const nodes: GraphSimNode[] = [
      { id: 'a', x: 10, y: 10, vx: 0, vy: 0, r: 5 },
      { id: 'b', x: 10, y: 10, vx: 0, vy: 0, r: 5 },
      { id: 'c', x: 10, y: 10, vx: 0, vy: 0, r: 5 },
    ]
    const tree = buildQuadtree(nodes)
    expect(tree).not.toBeNull()
    expect(tree!.mass).toBe(3)
    const movement = stepGraphLayout(nodes, [], { repulsion: 900, linkDistance: 76 })
    expect(Number.isFinite(movement)).toBe(true)
    for (const node of nodes) {
      expect(Number.isFinite(node.x)).toBe(true)
      expect(Number.isFinite(node.y)).toBe(true)
    }
  })

  it('prewarms and steps 750+ nodes smoothly without NaN or stalling', () => {
    const nodes = makeNodes(750)
    const edges: GraphSimEdge[] = nodes.map((node, index) => ({
      a: node,
      b: nodes[(index + 1) % nodes.length]!,
    }))

    const steps = prewarmGraphLayout(nodes, edges, { repulsion: 900, linkDistance: 76 }, 24, 500)
    expect(steps).toBeGreaterThan(0)

    const start = performance.now()
    for (let frame = 0; frame < 10; frame++) {
      const movement = stepGraphLayout(nodes, edges, { repulsion: 900, linkDistance: 76 })
      expect(Number.isFinite(movement)).toBe(true)
    }
    const elapsed = performance.now() - start
    expect(elapsed).toBeLessThan(500)

    for (const node of nodes) {
      expect(Number.isFinite(node.x)).toBe(true)
      expect(Number.isFinite(node.y)).toBe(true)
    }
  })

  it('bounds wheel zoom scaling within [0.2, 4]', () => {
    expect(graphScaleAfterWheel(1, -100)).toBeGreaterThan(1)
    expect(graphScaleAfterWheel(1, 100)).toBeLessThan(1)
    expect(graphScaleAfterWheel(4, -100)).toBe(4)
    expect(graphScaleAfterWheel(0.2, 100)).toBe(0.2)
  })
})
