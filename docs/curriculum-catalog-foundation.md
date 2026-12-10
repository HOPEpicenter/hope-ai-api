# Curriculum catalog foundation

This internal, read-only foundation validates explicitly supplied,
versioned curriculum catalogs. It does not load or bundle a catalog, expose
an HTTP endpoint, or activate any runtime workflow.

`parseCurriculumCatalog` returns an isolated, deeply frozen catalog.
`readCurriculumCatalog` and `readCurriculumModule` accept only catalogs
returned by the parser. Invalid input and invalid week requests throw.
Catalogs must be marked `draft_not_published`; this foundation does not
implement publication.

Validation checks identifiers, versions, contiguous ordered stages and
modules, and source references. Source hashes, revision text, and recorded
approval references are claims supplied with the data. Structural validation
does not authenticate their origin, content, or approval. Independent
verification is required before relying on them.

The regression fixture is entirely fictional. This foundation provides no
participant, assessment, promotion, or storage functionality.
