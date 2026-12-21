/** Check components at pgvector's storage precision, including holes in sparse arrays. */
export const vectorProblem = (
  value: readonly number[],
  half: boolean,
  cosine = false,
): "not finite" | "out of range" | "zero" | "magnitude" | undefined => {
  let squared = 0;
  for (const component of value) {
    if (!Number.isFinite(component)) {
      return "not finite";
    }

    // pgvector parses as float32 first. At 65520 a half rounds to infinity.
    const rounded = Math.fround(component);
    if (!Number.isFinite(rounded) || (half && Math.abs(rounded) >= 65520)) {
      return "out of range";
    }
    if (cosine) {
      // Cosine uses float32 products and sums: even a storable vector
      // like [1e30, 0] has NaN distance to itself. Half values cannot
      // overflow the sum, but the midpoint to 2^-24 still rounds to zero.
      if (half) {
        if (Math.abs(rounded) > 2 ** -25) {
          squared = 1;
        }
      } else {
        squared = Math.fround(squared + Math.fround(rounded * rounded));
      }
    }
  }
  if (cosine && squared === 0) {
    return !half && value.some((n) => Math.fround(n) !== 0)
      ? "magnitude"
      : "zero";
  }
  return Number.isFinite(squared) ? undefined : "magnitude";
};
