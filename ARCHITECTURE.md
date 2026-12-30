# How treadle-js is built, and why

How treadle-js keeps the guarantees its [README](README.md) makes, and where each part of it lives.

## Principles

Both implementations of treadle, treadle-js and [treadle-jvm](https://github.com/joshualibrarian/treadle-jvm), are built on these:

1. **Hand-written recursive descent.** One parser, one grammar: data and expressions share the token stream, and operators are read by their precedence. Writing it by hand is what buys the error messages and the recovery below.
2. **Error-resilient, every phase — the lexer included.** No phase throws, and none stops at the first problem: lexing gives tokens plus errors, parsing a tree plus errors, evaluation a value plus errors. An editor parses a broken document on every keystroke, so one stray fullwidth colon from an IME costs one message, and every entry around it reads as written. A malformed entry reports its first error, the earliest place its text leaves the grammar, and the parser reads no further into it: it skips to the next newline or comma outside the brackets the entry opens — a bracket left unclosed takes the rest of its container — or to the closer of a bracket around it (SPEC §12.2).
3. **⊥ is a value, not an exception.** A conflict that unwound the stack could not be reported where it was introduced, nor let the rest of the document load.
4. **Role decides the meet.** Every value is either vocabulary — a shape, offered for things to satisfy — or a claim, and its role is decided where it is bound. The meet reads the two roles and asks the one question SPEC §3.3 gives the pair: compose, conform or co-author. Key rules, annotations, disjunctions and demands each follow from that question.
5. **Fields are lazy, with a cycle guard.** A bundle's fragments resolve in one scope, in any order, and a reference cycle is an error, not a stack overflow. What a conditional entry, a comprehension or a computed key adds to a container waits until the container is settled.
6. **A newline is a token.** The lexer keeps it, because an expression does not cross one except inside `( )` or an index's `[ ]`, and inside `{ }` or a list's or a sequence's `[ ]` it separates entries and items as a comma does (SPEC §2.2).
7. **Phases run in order.** Lex, parse, then load: bind every fragment's names into one scope, declare the axes and the oracles' contracts, read the claims under their facets — lazily, merging fragments, meeting shapes, inferring formulas — force the whole, and finish with the sweeps that judge the load once it is whole (closedness, demands, annotations). What only reports — a demand left unanswered, a read no one can tell apart, a shape nothing uses — is verification's: the load keeps what its sweeps found of it, and `verify` runs the rest on the load's budget the first time it is called, so `found` is what the reading found and `verify` everything.
8. **Spans everywhere, and a code on every error.** Every token and node carries its place, every span a host is handed names its fragment, and every error carries a code from SPEC Appendix C, the same in both implementations, so a host acts on a kind of problem without reading prose.
9. **Doc comments live in the tree; other trivia does not.** `///` attaches to the entry after it, whatever its kind, and survives parsing, so reflection can carry it. `//` comments and whitespace are dropped by the lexer: the tree does not round-trip its source.
10. **Untrusted input is the design point, so nothing recurses without a wall.** Documents travel, and a host evaluates a stranger's source. The parser charges a level of `depth` for each bracket and for each link of a chain of operators or members, and the evaluator for each level it nests: one budget, since it is one question asked at two phases (SPEC §11). An interpolation's text spends it too, and a pattern's groups are bounded by it; a chain of `&`, or of `|`, is one node holding its operands, so it nests one level however long. A walk over a value works out each value once however many paths share it — reflection, host data read in, and the export's size, which counts a value once for every path that reaches it, the annotations `annotationsUnder` writes included — and what a run keeps grows linearly in the formulas it reads. Patterns are matched by treadle's own linear-time engine, never the host's regex engine.
11. **Export is charged to the steps.** When the load is whole, the size of what it exports — a value once for every path that reaches it, and each container's annotations as `annotationsUnder` writes them — is charged to its steps, so a load that is clean exports in bounded size, and a load or a run that a budget stops is ⊥ (SPEC §11).
12. **The standard library spends budgets of its own.** What the load reads of the standard library for its own sake — its source, literals, patterns, axes, contracts and bindings — is read under the default budgets and counts of its own, whatever the host gives; what a document evaluates of it spends the document's budgets. It is read once for each host's declarations: a load with it ahead is built over the library's own load (19).
13. **The conformance suite is the test that counts.** The language's conformance suite runs with the tests, and a checkout without it fails, because the suite is the claim that the implementation conforms to the language version it pins. Each way of attacking the evaluator — nesting, doubling, huge ranges, runaway numbers — has a test of its own.
14. **No runtime dependencies.** A host evaluates a stranger's source, and every dependency would be another party to trust with it.

And treadle-js's own:

15. **A walk whose length a document controls is a worklist, and past the host's stack is `budget-depth`.** Host data read in, export, the call graph's cycles, the paths that declare functions, the chain of definitions an annotation's declaration is inherited through and a pattern's split chains are walked on a stack of their own; where the host's stack runs out within a raised `depth` anyway, a load, a run, a parse, a pattern, a host's `meet` and `unansweredDemands` say `budget-depth`, and each other public function that walks a value — `describeDefinitions`, `describeType`, `describeContracts`, `annotationsOf`, `takeDefaults`, `isAnswer`, `inspect` — answers as for nothing it could read (`withinHostStack` in `host-stack.ts`, SPEC §11).
16. **A measure is sized once.** A measure's units are sized when first needed; measures declared alike are taken from a cache, the standard library's generated with it and the last few, which charges the steps sizing them took, so a load spends the same whatever loaded before it.
17. **A parse tree is read, never written.** Loading reads each parse tree as given, so a host may load one parse many times: what a tree does not say — the fragment it was read as, the shape an expression is written in — the evaluator carries as it reads, and a span is placed in its fragment when a binding or an error keeps it. What a load learns of a tree, such as the name a computed key reads to, is that load's own.
18. **The functions the language fixes to fdlibm are a port of fdlibm** (`fdlibm.ts`), line for line from fdlibm 5.3: `math.ln`, `math.log10`, `math.exp` and a power that is not exact return the same double as treadle-jvm's `StrictMath` (SPEC §5.3, §5.4).
19. **A load may be built over a base, a load made before** (`load(fragments, { base })`). It reads, binds and judges only its own fragments, and holds the base's root bindings as they are, read whole already. What a load keeps is its own, so what a pattern answered is kept with the load and its runs (`LoadMemory`), never with a base's pattern, and a load spends the same whatever was loaded over its base before it. Nothing a base's values keep reads in the base's evaluator after it: a field's reader in a container and a requirement are read by the evaluator reading them, and the shapes a base's literals hold are read whole before any load over it, as reflection reads them. Where its fragments write what the base writes, it is the load of both.
20. **The formatter reads what the tree drops from the source.** `format` lays out the tokens as written, with the `//` comments and line breaks read from the source between their spans, and the tree to say what each one does.
21. **A claim costs what it writes.** A field a shape declares and no claim answers is one slot, the shape's, which every claim that wears the shape holds (`ClaimFields` in `fields.ts`); and an array a load keeps is built to its length (`exactly`).

## Where things are

A module takes the name of treadle-jvm's file for the same part: `call-graph.ts` is `CallGraph.kt`.

```
index.ts          the public surface: every name a host imports, each from the module that defines it;
                  treadle-js's alone
characters.ts     what each character is to treadle (SPEC §2.1): whitespace, name characters, the punctuation a
                  lookalike resembles, the characters with no visible form; and what a name is, and how names
                  compare
unit-text.ts      a unit as a quantity literal spells it: its terms and their powers, `kg·m/s²`
unicode-escape.ts the code point a `\u` escape spells, in a string and in a pattern alike
lexer.ts          tokens, each kind holding what it holds
token-cursor.ts   where the parser is in the tokens, and what it sees next, past the line breaks it
                  ignores; each bracket's partner
entry-errors.ts   the entries being read and each one's one error (SPEC §12.2): the earliest place its text
                  leaves the grammar, a character the lexer refused or the grammar's error, and nothing after it;
                  what the lexer said claimed by the entry it falls in
parser.ts         recursive descent + Pratt, to the tree of ast.ts; a number's unit, read by its position alone,
                  before any unit is known
ast.ts            the tree
source.ts         a fragment, and where a token, a node or an error is, placed in its fragment, or nowhere
errors.ts         the error codes (SPEC Appendix C), an error, and how one is written: on a line, or framed for
                  a terminal; what an error says is wrong apart from what it says of it after; the fault an error
                  is, fixed as it is made, and the registry a load, a run or a host's question says its errors to,
                  each fault once, a probe's taken back, what is said in a value several fields hold said at each
host-stack.ts     this host's stack running out under a raised depth budget, said as `budget-depth` (SPEC §11)
message-text.ts   how a message writes what it quotes: code, counts, strings, names, keys, characters and tagged
                  literals, and what a document wrote, each clipped to its first code points
syntax.ts         what evaluation reads off the tree: an expression's children, and a map over them; a field's
                  value apart from the annotations that describe it; the names an expression reads; the entries
                  a chain writes in its own text, and which are edits; what a fragment's patterns refuse, and where
treadle.ts        `load`: fragments parsed, imports spliced, the standard library in front; a directory's
                  fragment names and order (SPEC §2.7)
evaluation.ts     `Evaluation`, what a load gives a host
host-meet.ts      a host's `meet` and the demands it is told, read in the load, verified first: a value met with a
                  shape it was written against is that value, and nothing the load said is said again (SPEC §12.6)
loader.ts         a load's phases, over the documents of its fragments in load order, and its verification
run.ts            `Run`: one run of a loaded bundle's formulas, and the host's calls of its functions
device.ts         the device: its settings from the platform at load, its week and hours from CLDR by the
                  locale's region, its time at a run, each under what a host answers (SPEC §10.5)
run-memory.ts     what a run keeps of what it computes, and what a load and its runs keep in common, the
                  fields of a call's value among it, the cheaper half forgotten past the most each keeps;
                  treadle-js's own: SPEC §11 leaves it to each implementation
evaluator.ts      the lazy evaluator: what it is reading — the fragment and shape the text is written in, and
                  the field it is read for, entered and left in one place; names, members, indexes and calls,
                  and each other kind of expression handed to the collaborator below that owns it
thunk.ts          a field's value, computed when it is first read and kept, or read anew where it read a
                  container before that was built; read again while it is computed, a cycle, said at its first
                  field in the bundle; a host's field read and held to its contract; probes, and what they take
                  back or keep; a value read whole
containment.ts    the claims a containment ring holds, decided once by a walk of what claims hold: each ⊥
                  wherever it is read from outside its ring (SPEC §3.2)
literals.ts       numbers, quantities, strings, tagged literals and lists, each item read when asked for
operators.ts      the unary and binary operators, ranges, `&&`, `||` and `?:`, each operand's default taken
meets.ts          the meet as a load makes it: its hooks into the evaluator, arms refuted and probed
                  (SPEC §12.2), annotations met, and `|` as written
settling.ts       where each claim a fold gathers is, and its fields under its conditional requirements
                  (SPEC §4.3)
comprehensions.ts `for`, `each` and `if`, one guarded round at a time, and the containers whose generators
                  are deciding their fields (SPEC §3.5, §7.2)
formulas.ts       which expressions wait for a run (formulas), and what one comes to there (SPEC §10.4)
awaiting.ts       what a shape's field computes from what the shape leaves open: no value yet, and the names it
                  awaits (SPEC §3.5)
folds.ts          `math.sum` and `math.fold`, which apply a function of their own (SPEC §7.5)
host-functions.ts a host's functions, called with data, once for each set of arguments (SPEC §10.2)
binder.ts         a load's binding: each literal's entries bound into one map of lazy fields, written fields,
                  computed keys, then comprehensions and conditionals, run once their container is whole; its
                  root's entries from every fragment, and what each fragment says of the bundle
fold.ts           the one fold over a field's chain of operands, at every depth, and a chain of `&` written in
                  one expression: cut at each edit in one pass, what is beneath it kept as it constrains, what a
                  claim's term names claimed, its disjunctions distributed, each choice of arms the chain it
                  spells, its shapes composed and its claims co-authored, then conformed to them once; containers
                  of one kind gathered in one pass, each key's operands those of every container that names it
                  and the key rules that claim it, what a shape's field alone gives them judged once for every
                  claim; and what each operand says of the field (SPEC §2.7, §3.2, §3.3, §3.4, §4.2, §9, §12.2)
axes.ts           the `~` declarations: a facet's keys, a measure's units
unit-table.ts     what each unit name means: a measure's units, each sized on first need, and measures declared
                  alike taken from a cache: the standard library's, as generated with it, and the last few
facets.ts         the keys each fragment selects, each facet's pattern compiled once, and the wrap that files its
                  claims, and the annotations of its definitions at any depth, under them
arithmetic.ts     the operators, on numbers, instants and strings, and on quantities through quantities.ts
call-graph.ts     the call graph, built once for a load: each cycle of calls by name, refused at load (SPEC §7.1)
function-paths.ts each function's fragment, and the path that declares it, as a message names it: `math.abs`, `#d.g`
import.ts         the host boundary inward: host data read as treadle values, each host object once however
                  many paths reach it, and a value treadle made read as it is
host-check.ts     a host's answers held to their contracts, each part where it is read; the fields a constant
                  leaves out, which wait for a run and are answered there (SPEC §10.2, §10.3)
json-answers.ts   constants and answers given as JSON, read by their contracts as the conformance suite writes
                  them, and a load with them; treadle-js's alone
sweep.ts          the load's last word and its verification's, each sweep one walk over the value: what was
                  set aside, claim cycles, annotations, requirements, closedness, undecided disjunctions,
                  ambiguous reads, demands, shapes' rules
value-walk.ts     a walk over a value graph that enters each value once, spending a step and a level for each
meet.ts           the meet, `&` — schema conformance, the operator and a host's meet alike: which meet two
                  values ask for, containers gathered by the fold
meet-context.ts   the hooks through which a load's evaluator takes part in a meet, and where a meet is
container-meet.ts sequences met in order, their fields gathered by the fold, and lists item by item (SPEC §3.3,
                  §3.7)
scalar-meet.ts    constraints and scalars: a value judged by what constrains it, two constraints narrowed
disjunction-meet.ts
                  disjunctions distributed over what they meet: a chain folded left to right, what survives
                  so far met with each arm of the next value and probed, merged after each step, or, where
                  a claim's container is among the values, each whole choice met as one chain, its claims
                  admitting what the shapes they conform to after admit; a meet that
                  is ⊥ dropped, a choice whose kinds or keys refuse it, or that leaves a demand nothing
                  names, dropped unprobed, and the default the survivors' marks decide (SPEC §3.4)
arm-comparison.ts when two arms are one, and arms merged with their marks (SPEC §3.4)
sequence-order.ts how two sequences' entries order (SPEC §3.7)
edits.ts          what a term beneath an edit keeps: of a claim's, the definitions it names; of a shape's, what
                  it constrains, its data dropped, a shape whole to be gathered beneath (SPEC §9); where the
                  load's edits are written, which the `=` hint reads
key-rules.ts      which key rules claim a key, what closed shapes admit, and what a shape asks of a field
                  (SPEC §4.2)
placement.ts      where a meet says what it finds — at the claim's side where a shape's meets it — and the notes
                  its error carries (SPEC §12.2)
value.ts          the value model: values, each kind's own, a container's fields and its definitions apart, and
                  who speaks each (SPEC §3.2)
fields.ts         a container's field or definition, as a binding: what wrote it and where, its chain of
                  operands in load order, its path, and a conditional requirement; a claim's fields, the slots
                  its shape gives it unanswered held as the shape has them (SPEC §2.7, §4.3)
declarations.ts   what a bundle declares beyond its fields: its units, facets, axes and oracles' contracts
collections.ts    small helpers over maps, sets, arrays and objects, and the walk export, reflection, `inspect`
                  and `takeDefaults` share, which works each value out once and meets a value on its own path as
                  a cycle; treadle-js's alone
scope.ts          scopes, and how a name or a `#name` is looked up through them
names.ts          the names the language declares itself, `_` and each primitive type, and the field or
                  definition a reference to a name reads (SPEC §3.5, §4.4)
place.ts          places in the bundle, what every fragment writes in a container there, a name the shapes its
                  field is met with declare, read there before the container is built, and a field read in a
                  container it lands in, among its fields and definitions (SPEC §3.5); the names the load's
                  computed keys read to, the load's own
answers.ts        the questions asked of a value: whether it answers a demand, is data or is given, whether
                  it failed, and its defaults taken
defaults.ts       a disjunction's default, decided from the `*`s each arm was met from (SPEC §3.4)
value-text.ts     a value as an error spells it, a number as a document spells it, a path, and `inspect`
budgets.ts        the cost model: every resource a document could exhaust (SPEC §11)
ratio.ts          an exact number in lowest terms, its arithmetic, and the double nearest it
numbers.ts        the number tower: exact ratios and floats (SPEC §5)
exact-number.ts   the exact number a conversion is worked out in, and whether a float went into it (SPEC §6.2)
units.ts          a unit as its measure declares it: its size exactly, whether it counts a point or a level,
                  the dimension it measures, a measure's base, a number made a quantity in a unit, and what
                  a message says of units and dimensions (SPEC §6.2)
conversion.ts     a quantity in another unit, and two quantities compared and ordered, worked out exactly and
                  rounded once (SPEC §6.2)
quantities.ts     a quantity's operators: units multiplied, amounts added in one dimension, points and levels
                  moved, as treadle-jvm's `eval/Quantities.kt` (SPEC §6.2)
instants.ts       an instant's payload, the range treadle holds, and its literal (SPEC §8.3)
colors.ts         a colour's payload and its canonical text (SPEC §8.4)
tags.ts           a value a tag holds by its canonical text, a colour or a host's tag's, and a host's tag's name
                  and parser (SPEC §8.1)
fdlibm.ts         exp, log, log10 and pow, ported line for line from fdlibm 5.3, so every
                  implementation returns the same double
math-built-in.ts  math.ln, math.log10, math.exp, math.exact, math.sum and math.fold as a document
                  calls them, built into `math`
library-natives.ts
                  `math`'s abs, min, max, clamp, floor, ceil and floorDiv on plain numbers, computed by the
                  operations their text does; treadle-js's alone
pattern.ts        the portable pattern subset and its Thompson matcher (SPEC §8.2)
locales.ts        reading text in a locale, by RFC 4647's lookup: a value `~locale` stamped, or `#text` written
                  by hand; any other value is every reader's (SPEC §6.4)
export.ts         toHost and the size an export comes to: one walk, each value exported once for each position
                  it is reached in, into a sink that builds the export or counts it (SPEC §11, §12.1)
ordered-json.ts   JSON read and written with its objects' members in order, as a struct exports and as a host's
                  constants are read; treadle-js's alone
schema.ts         a schema's types, as a host reads them (SPEC §12.3)
reflect.ts        a schema reflected as data (SPEC §12.3), each value's type worked out once and equal types one
                  object; emit.ts and drift.ts consume the reflection
schema-check.ts   a bundle's `@schema` checked against the schema a host reads (SPEC §12.4)
emit.ts           TypeScript declarations for a schema — a thin pass over that reflection, a type it reaches
                  twice declared once; treadle-js's alone
drift.ts          a host's hand-written shape checked against the schema, so the two cannot drift;
                  treadle-js's alone
standard-library.ts
                  the standard library's fragments (standard-library.generated.ts), each read from the tree
                  generated with it when first read, with `math`'s built-ins in place, ready for a host to load, and the text they write,
                  which the load reads for its own sake under the default budgets
version.ts        VERSION; LANGUAGE_VERSION; PARSE_TREE_FORMAT, which a parse tree is stamped with;
                  ParseTreeFormatError
format.ts         `format`, treadle's one layout: the tokens as written, with the comments and line
                  breaks read from the source between them, and the tree to say what each one does;
                  treadle-js's alone
display-width.ts  the columns text takes in a monospace font, which `format` aligns by and an error's
                  caret is drawn by: two for a wide character, none for a mark, a format character or
                  a joined emoji, from the Unicode tables in display-width-tables.generated.ts
cli.ts            the `treadle` command, `check`, `export` and `fmt`, over files and directory-form bundles;
                  treadle-js's alone
bin.ts            the command's entry point, which the published package installs; treadle-js's alone
```

Eight modules hold what treadle-jvm keeps in files of other names:

- `collections.ts`: Kotlin's own collections, and `value/Identity.kt`, whose `Judgements` works a value out once as `PathMemo` does.
- `ordered-json.ts`: none, since a Kotlin `Map` keeps its keys' order; the tests' `Json.kt` reads JSON in order.
- `json-answers.ts`: the tests' `DocumentCorpus.kt`, which hands a conformance case's constants and answers over by their contracts.
- `host-meet.ts`: `Evaluation.kt`, whose `meet` and `unansweredDemands` a host calls on the evaluation.
- `container-meet.ts`: `lattice/Gather.kt`, which holds the gather of `fold.ts` too.
- `edits.ts`: `lattice/Constraint.kt`.
- `names.ts`: `value/Scope.kt`, whose `PREDECLARED` holds the names the language declares itself.
- `version.ts`: `Treadle.kt`, which holds the versions.

Seventeen of treadle-jvm's files have no module of their name, and treadle-js keeps what each holds elsewhere:

- `eval/World.kt` and `eval/Moment.kt`: the `Evaluator` of `evaluator.ts`, which `loader.ts` builds, holds what a load decides and what the load or a run spends, says and keeps.
- `eval/LiteralBinding.kt`: `binder.ts`.
- `value/ContainerFields.kt`: `fields.ts` and `settling.ts`.
- `value/Identity.kt`: `collections.ts`'s `PathMemo`, which works a value out once as `Judgements` does; JavaScript's `Map` and `Set` key an object by its identity.
- `value/Outcome.kt`: each function's own result, a value or the error that says why there is none.
- `value/Definition.kt`: a definition is a `Binding` of `fields.ts` in its struct's `definitions`.
- `value/Walk.kt`: `thunk.ts`'s `Thunks` and `comprehensions.ts`'s `Comprehensions`, which the `Evaluator` holds.
- `lattice/Constraint.kt`: `edits.ts`.
- `lattice/Gather.kt`: `container-meet.ts`, and the gather of `fold.ts`.
- `lattice/Taking.kt`: `answers.ts`'s `Taken`.
- `number/UnitArithmetic.kt`: `units.ts` and `quantities.ts`.
- `host/HostCalls.kt`: `host-functions.ts`.
- `syntax/Token.kt`: `lexer.ts`.
- `HostCallbacks.kt`: `value.ts`'s `HostFunction`, and the resolver among `treadle.ts`'s `LoadOptions`.
- `Options.kt`: each options type beside what it is for: `treadle.ts`, `parser.ts`, `run.ts` and `export.ts`.
- `UnstableTreadleApi.kt`: none; the parse tree's instability is `PARSE_TREE_FORMAT` in `version.ts`.

Modules depend on one another one way at run time: no module imports, as a value, one that imports it, so none is read half-initialized. The evaluator's collaborators — thunk, containment, literals, operators, meets, settling, comprehensions, formulas, folds, host-functions, binder, fold, axes, unit-table, host-check, place's places and sweep's set-aside — reach it and one another through the `Evaluator` it hands them, and name its class only as a type; the meet's — container-meet, scalar-meet and disjunction-meet — reach it through the `Meet` that makes them, in the same way. The meet hands two containers to the evaluator's fold through its `gather` hook, which folds their fields, and their definitions apart. The lexer knows nothing of values: what it shares with the messages a value makes is in characters.ts, message-text.ts and unit-text.ts, which know nothing of values either.
