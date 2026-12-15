/**
 * Dependency fingerprints for incremental indexing.
 *
 * A file's semantic facts (resolved call targets, type hierarchy) depend on
 * its own content and on every file it can see through imports. The
 * fingerprint is a Merkle hash over the strongly-connected-component
 * condensation of the import graph:
 *
 *   fp(SCC) = H(salt, content hashes in SCC, sorted fp(successor SCCs))
 *
 * so it changes exactly when the file or anything it transitively imports
 * changes. Computed in O(V + E) with an iterative Tarjan traversal.
 */
import { createHash } from 'node:crypto';

/**
 * @param {string[]} nodes file paths
 * @param {Map<string,string[]>} edges path -> imported paths (only paths in `nodes`)
 * @param {Map<string,string>} hashes path -> content hash
 * @param {string} salt adapter version + resolver configuration hash
 * @returns {{ fingerprints: Map<string,string>, components: number, largestComponent: number }}
 */
export function dependencyFingerprints(nodes, edges, hashes, salt) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const componentOf = new Map();
  const components = [];
  let counter = 0;

  for (const start of nodes) {
    if (index.has(start)) continue;
    // Iterative Tarjan: frames of [node, neighbor iterator position].
    const frames = [[start, 0]];
    index.set(start, counter); low.set(start, counter); counter++;
    stack.push(start); onStack.add(start);
    while (frames.length) {
      const frame = frames.at(-1);
      const [node] = frame;
      const neighbors = edges.get(node) ?? [];
      if (frame[1] < neighbors.length) {
        const next = neighbors[frame[1]++];
        if (!hashes.has(next)) continue;
        if (!index.has(next)) {
          index.set(next, counter); low.set(next, counter); counter++;
          stack.push(next); onStack.add(next);
          frames.push([next, 0]);
        } else if (onStack.has(next)) {
          low.set(node, Math.min(low.get(node), index.get(next)));
        }
        continue;
      }
      frames.pop();
      if (frames.length) {
        const parent = frames.at(-1)[0];
        low.set(parent, Math.min(low.get(parent), low.get(node)));
      }
      if (low.get(node) === index.get(node)) {
        const members = [];
        let member;
        do { member = stack.pop(); onStack.delete(member); members.push(member); componentOf.set(member, components.length); } while (member !== node);
        components.push(members.sort());
      }
    }
  }

  // Tarjan emits components in reverse topological order: successors first.
  const componentFp = new Array(components.length);
  let largest = 0;
  for (let id = 0; id < components.length; id++) {
    const members = components[id];
    largest = Math.max(largest, members.length);
    const successors = new Set();
    for (const member of members) for (const next of edges.get(member) ?? []) {
      const target = componentOf.get(next);
      if (target !== undefined && target !== id) successors.add(componentFp[target]);
    }
    const hash = createHash('sha256').update(salt).update('\0');
    for (const member of members) hash.update(member).update('\0').update(hashes.get(member) ?? '').update('\0');
    for (const fp of [...successors].sort()) hash.update(fp).update('\0');
    componentFp[id] = hash.digest('hex').slice(0, 32);
  }
  const fingerprints = new Map();
  for (const node of nodes) if (componentOf.has(node)) fingerprints.set(node, componentFp[componentOf.get(node)]);
  return { fingerprints, components: components.length, largestComponent: largest };
}

/** Reverse transitive closure: every file that (transitively) imports one of `targets`. */
export function reverseClosure(targets, importers, { limit = Infinity } = {}) {
  const seen = new Set(targets);
  const queue = [...targets];
  for (let cursor = 0; cursor < queue.length && seen.size < limit; cursor++) {
    for (const next of importers.get(queue[cursor]) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}
