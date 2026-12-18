import { isDeepStrictEqual } from "node:util";
import { createGeographicSnapshotCandidate, type GeographicSnapshotCandidate } from "./contracts";

/** 01S: canonical candidate persistence, not source acceptance or publication.
 * Recover input fields and regenerate every derived field and both identities
 * with the existing strict factory. A stored hash alone establishes no trust. */
export function canonicalGeographicSnapshot(value: unknown): GeographicSnapshotCandidate {
  try {
    const supplied = value as GeographicSnapshotCandidate;
    const manifest = supplied.manifest;
    const reconstructed = createGeographicSnapshotCandidate({
      schemaVersion: manifest.schemaVersion,
      packageId: manifest.packageId,
      evidenceKind: manifest.evidenceKind,
      datasetId: manifest.dataset.datasetId,
      release: manifest.dataset.release,
      periodStart: manifest.dataset.periodStart,
      periodEnd: manifest.dataset.periodEnd,
      retrievedDate: manifest.retrievedDate,
      expectedGeoIds: manifest.expectedGeoIds,
      archives: manifest.archives.map(archive => ({
        tableId: archive.tableId, archiveName: archive.archiveName,
        archiveSha256: archive.archiveSha256, byteLength: archive.byteLength,
        members: archive.members.map(member => ({
          kind: member.kind, filename: member.filename, sha256: member.sha256,
          byteLength: member.byteLength
        }))
      }))
    }, {
      geoId: supplied.geography.geoId,
      indicators: supplied.indicators.map(indicator => ({
        id: indicator.definition.id, status: indicator.status,
        estimate: indicator.estimate, countMoe: indicator.countMoe,
        reason: indicator.reason,
        share: indicator.share === null ? null : {
          denominator: indicator.share.denominator,
          denominatorMoe: indicator.share.denominatorMoe,
          percent: indicator.share.percent,
          moePercentagePoints: indicator.share.moePercentagePoints,
          method: indicator.share.method
        }
      }))
    });
    // Reject extra fields, altered labels, source references, derived intervals,
    // status promotion, inconsistent identities and noncanonical indicator order.
    if (!isDeepStrictEqual(supplied, reconstructed)) throw new Error("Mismatch");
    return reconstructed;
  } catch {
    throw new Error("INVALID_GEOGRAPHIC_SNAPSHOT");
  }
}
