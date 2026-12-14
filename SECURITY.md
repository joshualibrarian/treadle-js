# Security

Treadle's promise is that a document written by a stranger is safe to load: it finishes, inside the budgets the language sets (SPEC §11), and nothing it says can make treadle-js throw, hang, or reach past what its host offered. A way to break that promise is a security issue:

- a document that makes treadle-js throw, crash, hang, or spend memory or time past its budgets, in its load, its runs, its reflection or its export, `annotationsUnder` included;
- a pattern that defeats the linear-time matcher (SPEC §8.2);
- a document that means something different here than on treadle-jvm, in a way a host could not know to check;
- a way for a document to reach the host beyond the oracles the host answers (SPEC §10).

**Report it privately**, through GitHub's private vulnerability reporting on this repository — *Security → Report a vulnerability* — rather than in a public issue. If the hole is in the language rather than in treadle-js, report it on the [treadle repository](https://github.com/joshualibrarian/treadle) instead: a hole in the language is a hole in every implementation.

A useful report includes the document (or the smallest one you found), the version of treadle-js, and what happened. Only the latest release is supported.
