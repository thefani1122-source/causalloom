import { stableId } from './parser.mjs';

export class CausalGraph {
  constructor(snapshot) {
    this.snapshot = snapshot;
    this.nodes = new Map();
    this.edges = new Map();
    this.outgoing = new Map();
    this.incoming = new Map();
  }

  addNode(node) {
    const previous = this.nodes.get(node.id);
    if (previous && JSON.stringify(previous) !== JSON.stringify(node)) {
      throw new Error(`Node identity collision: ${node.id}`);
    }
    this.nodes.set(node.id, node);
    if (!this.outgoing.has(node.id)) this.outgoing.set(node.id, []);
    if (!this.incoming.has(node.id)) this.incoming.set(node.id, []);
    return node.id;
  }

  addEdge(from, to, kind, evidence = {}, certainty = 'established') {
    if (!this.nodes.has(from) || !this.nodes.has(to)) throw new Error(`Cannot connect missing node: ${from} -> ${to}`);
    // Provenance participates in edge identity. Two distinct source spans must
    // not silently collapse into one evidence record.
    const id = stableId('edge', from, to, kind, JSON.stringify(evidence));
    if (this.edges.has(id)) return id;
    const edge = { id, from, to, kind, certainty, evidence };
    this.edges.set(id, edge);
    this.outgoing.get(from).push(id);
    this.incoming.get(to).push(id);
    return id;
  }

  getNode(id) { return this.nodes.get(id); }
  getOutgoing(id, kind) {
    return (this.outgoing.get(id) ?? []).map(edgeId => this.edges.get(edgeId)).filter(edge => !kind || edge.kind === kind);
  }
  getIncoming(id, kind) {
    return (this.incoming.get(id) ?? []).map(edgeId => this.edges.get(edgeId)).filter(edge => !kind || edge.kind === kind);
  }

  shortestPath(start, goal, { maxDepth = 40, allow = null } = {}) {
    if (!this.nodes.has(start) || !this.nodes.has(goal)) return null;
    const queue = [[start]];
    const seen = new Set([start]);
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const path = queue[cursor];
      const current = path[path.length - 1];
      if (current === goal) return path;
      if (path.length >= maxDepth) continue;
      for (const edge of this.getOutgoing(current)) {
        if (allow && !allow(edge)) continue;
        if (seen.has(edge.to)) continue;
        seen.add(edge.to);
        queue.push([...path, edge.to]);
      }
    }
    return null;
  }

  reachable(start, { maxDepth = 80, blocked = new Set(), allow = null } = {}) {
    if (!this.nodes.has(start)) return new Set();
    const queue = [[start, 0]];
    const seen = new Set([start]);
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const [current, depth] = queue[cursor];
      if (depth >= maxDepth) continue;
      for (const edge of this.getOutgoing(current)) {
        if ((allow && !allow(edge)) || blocked.has(edge.id) || seen.has(edge.to)) continue;
        seen.add(edge.to);
        queue.push([edge.to, depth + 1]);
      }
    }
    return seen;
  }

  toJSON() {
    return {
      schema: 'causalloom.graph.v2', snapshot: this.snapshot,
      nodes: [...this.nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
      edges: [...this.edges.values()].sort((a, b) => a.id.localeCompare(b.id))
    };
  }
}
