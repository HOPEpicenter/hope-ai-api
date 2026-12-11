# Curriculum catalog foundation

This internal, read-only foundation validates explicitly supplied,
versioned curriculum catalogs. The foundation itself does not load or bundle
a catalog, expose an HTTP endpoint, or activate any runtime workflow.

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

## Creation Pathway adapter

`adaptCreationPathwayCatalog` accepts the private catalog's UTF-8 bytes and
an independently trusted SHA-256 digest. It rejects a checksum mismatch,
malformed or unsupported input, non-draft status, invalid source references,
and missing or inconsistent Week 42 approval provenance. The digest must come
from a trusted source separate from the catalog; a digest supplied by an
untrusted catalog provider does not establish provenance.

The adapter passes a projection through the generic validator and returns the
validated catalog along with an immutable, complete source representation.
The source retains archive and document hashes, stage themes, policy and
module editorial statuses, and the original editorial review and approval
reference. An `owner_approved` review maps to `recorded_approved`; this records
the source's claim and does not establish publication approval. Source hashes
and approvals still require independent verification.

The adapter does not load or bundle the private file, provide storage, expose
an endpoint, or authorize callers. Both returned representations can contain
private curriculum content and require an independently enforced private
access boundary. The original source bytes are not modified.

## Private read service

`createPrivateCurriculumReadService` accepts a trusted server-side reader,
an independently trusted digest, and enabled administrator authorization
configuration. Each read verifies a delegated `staff.access` token from an
allowed client using the existing canonical, active, linked administrator
boundary before invoking the reader. Missing or disabled authorization
configuration fails closed; the legacy administrator fallback is not used.
The reader is invoked and the checksum and draft catalog are validated on
every request. No catalog or authorization result is cached.

Catalog reads return the complete adapted source and generic catalog; weekly
reads include the corresponding module and editorial review. These results
contain private material and must not be logged. Failure codes contain no
source content or underlying provider errors. An HTTP integration must
independently enforce its request boundary and disable response caching.
No live reader, storage connection, or endpoint is registered by this service.

## Private Table read service

`createPrivateCurriculumTableReadService` composes the private read service
with a managed-identity Table point reader. Trusted server configuration
specifies the endpoint, user-assigned identity, table, partition and row keys,
and an independently controlled SHA-256. The entity's `catalogBytes` property
must be nonempty `Edm.Binary` and no larger than 64 KiB. The SDK decodes it
to bytes; the existing service verifies the digest and draft status on every
authorized read. The digest must not be taken from the entity.

The reader never creates a table, writes data, falls back to credentials or
cached content, or exposes an unauthenticated read method. Configuration and
dependency injection are trusted server-only inputs. An approved isolated
table, effective read-only identity access, and a separately controlled digest
remain prerequisites; this code does not configure or activate them.

## Private GET integration

The Azure Functions GET route `private/curriculum/{week?}` defaults off unless
`FEATURE_PRIVATE_CURRICULUM_READ=true`. It requires the existing administrator
API key and a verified active linked administrator token before reading.
Responses are non-cacheable and failures contain no catalog or provider data.
The host binding is anonymous, as with existing functions; access is enforced
by the application checks, not by host-level or network isolation.
The exported runtime handler has no storage configuration or reader attached,
so enabling the flag alone cannot activate live reads. Synthetic acceptance
uses only trusted server-side injected reader configuration.

Activation remains blocked until an isolated approved storage location,
effective read-only runtime identity permissions, private runtime connectivity,
and independently controlled checksum configuration are established and
separately approved.
