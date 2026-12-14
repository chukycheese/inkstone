export interface GraphSimNode {
  id: string
  x: number
  y: number
  vx: number
  vy: number
  r: number
}

export interface GraphSimEdge<T extends GraphSimNode = GraphSimNode> {
  a: T
  b: T
}

export interface GraphLayoutOptions {
  repulsion: number
  linkDistance: number
  theta?: number
  centerGravity?: number
  damping?: number
  maxSpeed?: number
  maxRepulsionDistSq?: number
}

interface QuadNode {
  x: number
  y: number
  size: number
  cx: number
  cy: number
  mass: number
  node: GraphSimNode | null
  coincident: GraphSimNode[] | null
  children: [QuadNode | null, QuadNode | null, QuadNode | null, QuadNode | null] | null
}

const MAX_QUAD_DEPTH = 24

function createQuadNode(x: number, y: number, size: number): QuadNode {
  return {
    x,
    y,
    size,
    cx: 0,
    cy: 0,
    mass: 0,
    node: null,
    coincident: null,
    children: null,
  }
}

function quadrantIndex(quad: QuadNode, px: number, py: number): number {
  const midX = quad.x + quad.size * 0.5
  const midY = quad.y + quad.size * 0.5
  const east = px >= midX ? 1 : 0
  const south = py >= midY ? 2 : 0
  return east + south
}

function insertQuadNode(quad: QuadNode, node: GraphSimNode, depth: number): void {
  const nextMass = quad.mass + 1
  quad.cx = (quad.cx * quad.mass + node.x) / nextMass
  quad.cy = (quad.cy * quad.mass + node.y) / nextMass
  quad.mass = nextMass

  if (!quad.children && quad.node === null && quad.coincident === null) {
    quad.node = node
    return
  }

  if (depth >= MAX_QUAD_DEPTH) {
    if (!quad.coincident) {
      quad.coincident = quad.node ? [quad.node] : []
      quad.node = null
    }
    quad.coincident.push(node)
    return
  }

  if (!quad.children) {
    const existing = quad.node
    quad.node = null
    const half = quad.size * 0.5
    quad.children = [null, null, null, null]
    if (existing) {
      const idx = quadrantIndex(quad, existing.x, existing.y)
      const childX = quad.x + (idx & 1 ? half : 0)
      const childY = quad.y + (idx & 2 ? half : 0)
      const child = createQuadNode(childX, childY, half)
      quad.children[idx] = child
      insertQuadNode(child, existing, depth + 1)
    }
  }

  const idx = quadrantIndex(quad, node.x, node.y)
  let child = quad.children[idx]
  if (!child) {
    const half = quad.size * 0.5
    const childX = quad.x + (idx & 1 ? half : 0)
    const childY = quad.y + (idx & 2 ? half : 0)
    child = createQuadNode(childX, childY, half)
    quad.children[idx] = child
  }
  insertQuadNode(child, node, depth + 1)
}

export function buildQuadtree(nodes: readonly GraphSimNode[]): QuadNode | null {
  if (!nodes.length) return null
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!
    if (n.x < minX) minX = n.x
    if (n.x > maxX) maxX = n.x
    if (n.y < minY) minY = n.y
    if (n.y > maxY) maxY = n.y
  }
  const size = Math.max(maxX - minX, maxY - minY, 1)
  const root = createQuadNode(minX, minY, size)
  for (let i = 0; i < nodes.length; i++) {
    insertQuadNode(root, nodes[i]!, 0)
  }
  return root
}

function applyQuadForce(
  quad: QuadNode,
  node: GraphSimNode,
  repulsion: number,
  thetaSq: number,
  maxDistSq: number,
): void {
  if (quad.mass === 0) return

  if (quad.node !== null) {
    if (quad.node === node) return
    let dx = quad.node.x - node.x
    let dy = quad.node.y - node.y
    let distSq = dx * dx + dy * dy
    if (distSq > maxDistSq) return
    if (distSq < 0.01) {
      dx = (Math.random() - 0.5) * 0.6
      dy = (Math.random() - 0.5) * 0.6
      distSq = 0.36
    }
    const dist = Math.sqrt(distSq)
    const force = repulsion / distSq
    node.vx -= (dx / dist) * force
    node.vy -= (dy / dist) * force
    return
  }

  if (quad.coincident !== null) {
    for (let i = 0; i < quad.coincident.length; i++) {
      const other = quad.coincident[i]!
      if (other === node) continue
      let dx = other.x - node.x
      let dy = other.y - node.y
      let distSq = dx * dx + dy * dy
      if (distSq < 0.01) {
        dx = (Math.random() - 0.5) * 0.6
        dy = (Math.random() - 0.5) * 0.6
        distSq = 0.36
      }
      const dist = Math.sqrt(distSq)
      const force = repulsion / distSq
      node.vx -= (dx / dist) * force
      node.vy -= (dy / dist) * force
    }
    return
  }

  const dx = quad.cx - node.x
  const dy = quad.cy - node.y
  const distSq = dx * dx + dy * dy
  if (quad.size * quad.size < thetaSq * distSq) {
    if (distSq > maxDistSq || distSq < 0.01) return
    const dist = Math.sqrt(distSq)
    const force = (repulsion * quad.mass) / distSq
    node.vx -= (dx / dist) * force
    node.vy -= (dy / dist) * force
    return
  }

  const children = quad.children
  if (!children) return
  for (let i = 0; i < 4; i++) {
    const child = children[i]
    if (child) applyQuadForce(child, node, repulsion, thetaSq, maxDistSq)
  }
}

export function stepGraphLayout<T extends GraphSimNode>(
  nodes: readonly T[],
  edges: readonly GraphSimEdge<T>[],
  options: GraphLayoutOptions,
  pinnedNode: T | null = null,
): number {
  const count = nodes.length
  if (count === 0) return 0

  const theta = options.theta ?? 0.8
  const thetaSq = theta * theta
  const centerGravity = options.centerGravity ?? 0.0022
  const damping = options.damping ?? 0.86
  const maxSpeed = options.maxSpeed ?? 8
  const maxDistSq = options.maxRepulsionDistSq ?? 120000

  const tree = buildQuadtree(nodes)
  if (tree) {
    for (let i = 0; i < count; i++) {
      const node = nodes[i]!
      applyQuadForce(tree, node, options.repulsion, thetaSq, maxDistSq)
      node.vx -= node.x * centerGravity
      node.vy -= node.y * centerGravity
    }
  }

  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i]!
    const dx = edge.b.x - edge.a.x
    const dy = edge.b.y - edge.a.y
    const distance = Math.hypot(dx, dy) || 1
    const force = (distance - options.linkDistance) * 0.008
    const fx = (dx / distance) * force
    const fy = (dy / distance) * force
    edge.a.vx += fx
    edge.a.vy += fy
    edge.b.vx -= fx
    edge.b.vy -= fy
  }

  let movement = 0
  for (let i = 0; i < count; i++) {
    const node = nodes[i]!
    if (pinnedNode === node) continue
    node.vx *= damping
    node.vy *= damping
    const moveX = Math.max(-maxSpeed, Math.min(maxSpeed, node.vx))
    const moveY = Math.max(-maxSpeed, Math.min(maxSpeed, node.vy))
    node.x += moveX
    node.y += moveY
    movement += Math.abs(moveX) + Math.abs(moveY)
  }
  return movement
}

export function prewarmGraphLayout<T extends GraphSimNode>(
  nodes: readonly T[],
  edges: readonly GraphSimEdge<T>[],
  options: GraphLayoutOptions,
  maxSteps = 48,
  timeBudgetMs = 36,
): number {
  const started = performance.now()
  let steps = 0
  while (steps < maxSteps) {
    const movement = stepGraphLayout(nodes, edges, options)
    steps++
    if (steps > 12 && movement < nodes.length * 0.02) break
    if (performance.now() - started >= timeBudgetMs) break
  }
  return steps
}
