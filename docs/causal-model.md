# Causal model

CausalLoom represents a TypeScript/JavaScript repository snapshot as source-backed behavior atoms and typed relationships. It is a **static candidate generator**, not a runtime proof engine.

## Atom vocabulary

- `source`: a request/event input boundary recognized by built-in shapes or an exact project selector.
- `parameter`: a function parameter, represented independently so call arguments can be connected across modules.
- `binding`: a local variable or assignment that carries tainted data.
- `call`: a call expression with compiler-resolved project target when available.
- `ambiguous-call`: multiple executable declarations were resolved and the engine cannot choose one safely.
- `validation-gate` / `authorization-gate`: a recognized predicate or `safeParse().success` check. This identifies a possible guard, not semantic sufficiency.
- `effect`: a configured or recognized database, network, queue, process, file or unknown data operation.
- `return`: a tainted return value.
- `async-boundary`: an `await` expression.

## Edge vocabulary

- `CONTAINS`: an atom is inside a function.
- `CALLS`: a function contains a call whose TypeScript symbol resolves to one project implementation.
- `FLOWS_TO`: a value flows into a new local binding.
- `CALL_ARGUMENT`: a tainted call argument maps to the corresponding callee parameter.
- `RETURN_FLOW`: a tainted expression reaches a return atom.
- `CALL_RETURN`: a callee return atom reaches the corresponding resolved call-result atom.
- `PASSES_THROUGH`: a source lineage reaches a candidate validation gate.
- `GATES_EFFECT`: a candidate guard is associated with a downstream effect.
- `REACHES_EFFECT`: a source lineage reaches a candidate effect without a recognized active guard.

The analyzer uses TypeScript compiler symbol identity for variable and callable resolution; matching identifier spelling alone does not create a data or call edge. Same-repository imports and configured path aliases are resolved in the compiler project. Unresolved dynamic dispatch remains unknown.

## Control-flow and guard semantics

A guard is associated with an effect only when bounded propositional analysis proves that the recognized predicate is true on every path reaching the relevant branch. `&&`, `||`, and `!` are evaluated exactly for up to eight independent boolean leaves; larger or unsupported expressions remain unclassified. `safeParse()` is not treated as a guard unless its `.success` property is checked on a fail-closed path. Even then, the engine has not proved that the schema is the intended business or security policy, nor that the effect uses the validated output correctly in every dynamic path.

## Interprocedural semantics

Tainted actual arguments are connected to corresponding formal parameters when the TypeScript checker resolves a unique project implementation. Explicit tainted return sites in that implementation are then connected back to the exact call result. These summaries compose through nested local wrappers and are independent of source-file declaration order. The analyzer also tracks tainted values captured by nested callbacks declared in the enclosing function and resolves TypeScript overload calls to their executable implementation. Dynamic dispatch, dependency-injection containers, reflective calls and distributed service boundaries remain unresolved unless the project supplies exact selectors.

## Counterfactual operation

Given a source atom and an effect atom, the counterfactual operation compares graph reachability before and after selected causal edges are removed. It answers a narrow question: does the extracted graph still connect this source to this effect if these graph edges are removed?

It does **not** execute modified source code, prove exploitability, or establish runtime happens-before, transaction, race, retry, or distributed-system behavior. It is a graph counterfactual, not a program proof.

## Evidence and confidence

Every source-backed atom carries a normalized path, offsets, line/column range, excerpt, and extraction basis. The record distinguishes observed syntax from heuristic interpretation. Findings are always `candidate`; they are never marked confirmed by CausalLoom. `application` and `test-or-fixture` surfaces are reported separately.

A review agent must inspect the exact current source, trace callers/callees and state, challenge the hypothesis with counterexamples, and run a focused test or isolated reproduction before reporting a confirmed defect. A zero-candidate result does not mean a repository is bug-free.


## Field-sensitive provenance

A request object is not one indivisible trust value. CausalLoom projects member reads and destructured bindings into distinct source atoms. For example, validating `body.email` must not mark `body.role` as validated merely because both originate in `req.body`. Object rest bindings are retained as wildcard projections because their exact field set is not statically fixed. Projection edges are source-backed and participate in causal path tracing; they do not establish runtime validation or semantic safety.


## Dynamic property and reachability semantics

Literal property reads such as `body.email` share a stable projection identity across reads. Computed reads such as `body[key]` receive occurrence-specific identities: the analyzer does not assume that a mutable key expression selects the same property at validation and effect sites. The rendered field label remains `*`, while the internal identity preserves the access occurrence.

Within a block, statements after a return/throw or a conditional whose branches all terminate are not analyzed as reachable continuation code. A `break` exits its switch/loop only; it is never treated as a function exit.
