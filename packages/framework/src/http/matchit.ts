/**
 * A radix-path matcher with `matchit`'s semantics for the patterns this slice
 * registers: static segments and whole-segment `{param}` segments
 * (`routing/dispatch.rs:47` routes the request's path through matchit's tree,
 * built from the table's paths in `routing/table.rs`).
 *
 * At each segment a static child wins over the parameter child, and a walk
 * that fails down a static branch backtracks into the parameter branch, as
 * matchit does. Two patterns that register different parameter names at the
 * same position conflict at registration, as `matchit::Router::insert`
 * reports `InsertError::Conflict`.
 */

interface Node<Value> {
  /** Static children, keyed by segment. */
  readonly children: Map<string, Node<Value>>;
  /** The position's single parameter child, shared by every `{name}` written there. */
  param: { name: string; node: Node<Value> } | undefined;
  /** The value registered at a path that ends here. */
  value: Value | undefined;
  hasValue: boolean;
}

function newNode<Value>(): Node<Value> {
  return { children: new Map(), param: undefined, value: undefined, hasValue: false };
}

/** The parameter name of a whole `{name}` segment, or nothing for a static one. */
const PARAMETER = /^\{([a-zA-Z_][a-zA-Z0-9_]*)\}$/;

export interface PathMatch<Value> {
  value: Value;
  /** The raw, still-encoded parameter values, in path order. */
  params: string[];
}

export class PathTrie<Value> {
  readonly #root: Node<Value> = newNode();

  /** Register `value` at `path`. A second registration of the same path, or a
   * `{name}` that doesn't match an existing parameter's name at a position,
   * throws — at registration, as matchit does. */
  insert(path: string, value: Value): void {
    let node = this.#root;
    for (const segment of path.split("/").slice(1)) {
      const parameter = PARAMETER.exec(segment);
      if (parameter === null) {
        let child = node.children.get(segment);
        if (child === undefined) {
          child = newNode<Value>();
          node.children.set(segment, child);
        }
        node = child;
        continue;
      }
      const existing = node.param;
      if (existing === undefined) {
        const leaf = newNode<Value>();
        node.param = { name: parameter[1]!, node: leaf };
        node = leaf;
        continue;
      }
      if (existing.name !== parameter[1]) {
        throw new Error(
          `\`{${parameter[1]}}\` in \`${path}\` conflicts with the parameter \`{${existing.name}}\` registered at the same position`,
        );
      }
      node = existing.node;
    }
    if (node.hasValue) throw new Error(`the route \`${path}\` is registered twice`);
    node.value = value;
    node.hasValue = true;
  }

  /** Match `path`, preferring a static child at every segment and backtracking
   * into the parameter child when the static branch dead-ends. */
  at(path: string): PathMatch<Value> | undefined {
    const segments = path.split("/");
    const params: string[] = [];
    // Where a static segment was preferred over a parameter: the node the
    // parameter leads to, the index after the segment it consumes, and the
    // parameters collected so far.
    const backtracking: Array<[Node<Value>, number, number]> = [];
    let node = this.#root;
    let index = 1;

    for (;;) {
      if (index === segments.length) {
        if (node.hasValue) return { value: node.value!, params };
        const checkpoint = backtracking.pop();
        if (checkpoint === undefined) return undefined;
        params.length = checkpoint[2];
        params.push(segments[checkpoint[1] - 1]!);
        node = checkpoint[0];
        index = checkpoint[1];
        continue;
      }

      const segment = segments[index]!;
      const child = node.children.get(segment);
      if (child !== undefined) {
        if (node.param !== undefined) {
          backtracking.push([node.param.node, index + 1, params.length]);
        }
        node = child;
        index += 1;
        continue;
      }
      if (node.param !== undefined) {
        params.push(segment);
        node = node.param.node;
        index += 1;
        continue;
      }
      const checkpoint = backtracking.pop();
      if (checkpoint === undefined) return undefined;
      params.length = checkpoint[2];
      params.push(segments[checkpoint[1] - 1]!);
      node = checkpoint[0];
      index = checkpoint[1];
    }
  }
}
