export interface AnnotationBox {
  ref: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const SOM_PALETTE = [
  "#e11d48",
  "#2563eb",
  "#059669",
  "#d97706",
  "#7c3aed",
  "#0891b2",
] as const;

interface AnnotationStyle {
  readonly strokeWidth: number;
  readonly fontSize: number;
  readonly padX: number;
  readonly padY: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly originX: number;
  readonly originY: number;
}

function isValidAnnotationBox(box: AnnotationBox): boolean {
  return (
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    Number.isFinite(box.width) &&
    Number.isFinite(box.height) &&
    box.width > 0 &&
    box.height > 0
  );
}

function drawSingleAnnotation(
  ctx: OffscreenCanvasRenderingContext2D,
  box: AnnotationBox,
  color: string,
  style: AnnotationStyle,
): boolean {
  if (!isValidAnnotationBox(box)) {
    return false;
  }

  const rx = (box.x - style.originX) * style.scaleX;
  const ry = (box.y - style.originY) * style.scaleY;
  const rw = box.width * style.scaleX;
  const rh = box.height * style.scaleY;

  if (rx + rw <= 0 || ry + rh <= 0 || rx >= style.canvasWidth || ry >= style.canvasHeight) {
    return false;
  }

  // Subtle interior tint so overlays remain legible on busy pages.
  ctx.save();
  ctx.globalAlpha = 0.08;
  ctx.fillStyle = color;
  ctx.fillRect(rx, ry, rw, rh);
  ctx.restore();

  // White halo + high-contrast colored border.
  ctx.lineWidth = style.strokeWidth + 2;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
  ctx.strokeRect(rx, ry, rw, rh);

  ctx.lineWidth = style.strokeWidth;
  ctx.strokeStyle = color;
  ctx.strokeRect(rx, ry, rw, rh);

  // Numbered @eN badge clamped inside the canvas bounds.
  const label = box.ref;
  const textWidth =
    typeof ctx.measureText === "function"
      ? ctx.measureText(label).width
      : label.length * style.fontSize * 0.62;
  const badgeW = Math.ceil(textWidth + style.padX * 2);
  const badgeH = Math.ceil(style.fontSize + style.padY * 2);
  const rawBy = ry >= badgeH ? ry - badgeH : ry;
  const bx = Math.max(0, Math.min(style.canvasWidth - badgeW, Math.round(rx)));
  const by = Math.max(0, Math.min(style.canvasHeight - badgeH, Math.round(rawBy)));

  ctx.fillStyle = color;
  ctx.fillRect(bx, by, badgeW, badgeH);

  ctx.lineWidth = 1;
  ctx.strokeStyle = "#ffffff";
  ctx.strokeRect(bx, by, badgeW, badgeH);

  ctx.fillStyle = "#ffffff";
  ctx.fillText(label, bx + style.padX, by + style.padY);
  return true;
}

export function drawAnnotations(
  ctx: OffscreenCanvasRenderingContext2D,
  annotations: ReadonlyArray<AnnotationBox>,
  canvasWidth: number,
  canvasHeight: number,
  dpr: number,
  resizeX: number,
  resizeY: number,
  originX: number,
  originY: number,
): number {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const scaleX = safeDpr * resizeX;
  const scaleY = safeDpr * resizeY;
  const avgScale = (scaleX + scaleY) / 2;
  const fontSize = Math.max(10, Math.min(22, Math.round(11 * avgScale)));
  const style: AnnotationStyle = {
    strokeWidth: Math.max(1.5, Math.min(4, 2 * Math.max(0.75, avgScale * 0.75))),
    fontSize,
    padX: Math.max(3, Math.round(fontSize * 0.35)),
    padY: Math.max(2, Math.round(fontSize * 0.2)),
    scaleX,
    scaleY,
    canvasWidth,
    canvasHeight,
    originX,
    originY,
  };

  let drawn = 0;
  ctx.save();
  try {
    ctx.font = `bold ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textBaseline = "top";

    for (let i = 0; i < annotations.length; i++) {
      const color = SOM_PALETTE[i % SOM_PALETTE.length]!;
      if (drawSingleAnnotation(ctx, annotations[i]!, color, style)) {
        drawn += 1;
      }
    }
  } finally {
    ctx.restore();
  }
  return drawn;
}
