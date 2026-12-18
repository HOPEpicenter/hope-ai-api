/** 01R: disconnected ACS 90% sampling-margin arithmetic. No I/O. */
export type ApproximateShare = Readonly<{
  percent: number;
  moePercentagePoints: number;
  method: "subset_approximate" | "ratio_fallback_approximate";
}>;

function nonnegativeFinite(value: number): void {
  if (!Number.isFinite(value) || value < 0) throw new Error("INVALID_ACS_STATISTICS: uncertainty");
}

/** Root-sum-of-squares approximation for eligible mutually exclusive cells. */
export function sumApproximateMoe(values: readonly number[]): number {
  if (!values.length) throw new Error("INVALID_ACS_STATISTICS: empty components");
  values.forEach(nonnegativeFinite);
  const result = Math.hypot(...values);
  nonnegativeFinite(result);
  return result;
}

/** Returns null only for an otherwise valid zero denominator. The merged
 * candidate factory derives the raw interval and boundary flag, not this helper. */
export function calculateSubsetShare(n: number, d: number, numeratorMoe: number,
  denominatorMoe: number): ApproximateShare | null {
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(d) || n < 0 || d < 0 || n > d)
    throw new Error("INVALID_ACS_STATISTICS: numerator/denominator");
  nonnegativeFinite(numeratorMoe);
  nonnegativeFinite(denominatorMoe);
  if (d === 0) return null;
  const p = n / d;
  let method: ApproximateShare["method"] = "subset_approximate";
  let uncertainty: number;
  if (n === d) {
    // 01H documented all-of-denominator special case; still a subset approximation.
    uncertainty = numeratorMoe;
  } else {
    const radicand = numeratorMoe ** 2 - (p * denominatorMoe) ** 2;
    if (!Number.isFinite(radicand)) throw new Error("INVALID_ACS_STATISTICS: radicand");
    if (radicand < 0) {
      method = "ratio_fallback_approximate";
      uncertainty = Math.hypot(numeratorMoe, p * denominatorMoe);
    } else {
      uncertainty = Math.sqrt(radicand);
    }
  }
  const percent = 100 * n / d;
  const moePercentagePoints = 100 * (uncertainty / d);
  nonnegativeFinite(moePercentagePoints);
  return Object.freeze({ percent, moePercentagePoints, method });
}
