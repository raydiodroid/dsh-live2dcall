// Model height is one unit, with the origin at its center and positive Y up.
// The renderer and cursor-anchored zoom must use exactly the same projection.
function avatarFrame(framing, { aspect, modelAspect, insetTop = 0, insetBottom = 0 }) {
  const progress = Math.max(0, Math.min(1, (framing - 0.6) / 0.4));
  const fit = progress * progress * (3 - 2 * progress);
  const usable = Math.max(0.12, 1 - insetTop - insetBottom);
  const fitted = 1.08 * Math.max(1 / usable, modelAspect / aspect);
  const size = framing * (1 + (fitted - 1) * fit);
  const anchoredY = 0.526 - framing / 2;
  const centeredY = (insetTop - insetBottom) * size / 2;
  return { size, y: anchoredY + (centeredY - anchoredY) * fit };
}

export { avatarFrame };
