// Gradient layers (the experimental_gradients and experimental_mask styles), encoded for the
// native rasterizer (tizen/Miauwatch.Native/Paint/Gradients.cs). Coordinates are in the view's
// points, like a canvas gradient drawn over it.
import { colorToRgba } from './colors';

type Stops = readonly (readonly [offset: number, color: string])[];

export interface GradientRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A canvas-style gradient in the view's points, optionally filling only `rect`. */
export type GradientLayer =
  | {
      type: 'linear';
      x0: number;
      y0: number;
      x1: number;
      y1: number;
      stops: Stops;
      rect?: GradientRect;
    }
  | {
      type: 'radial';
      cx: number;
      cy: number;
      rx: number;
      ry: number;
      stops: Stops;
      rect?: GradientRect;
    };

const round = (n: number) => Math.round(n * 100) / 100;

// "L x0 y0 x1 y1 [rect]|offset r g b a|…;R cx cy rx ry [rect]|…"
export function encodeGradients(layers: readonly GradientLayer[]): string {
  return layers
    .map(layer => {
      const geometry =
        layer.type === 'linear'
          ? [layer.x0, layer.y0, layer.x1, layer.y1]
          : [layer.cx, layer.cy, layer.rx, layer.ry];
      const rect = layer.rect
        ? [layer.rect.left, layer.rect.top, layer.rect.width, layer.rect.height]
        : [];
      const head = [layer.type === 'linear' ? 'L' : 'R', ...geometry.concat(rect).map(round)].join(
        ' '
      );
      return [
        head,
        ...layer.stops.map(([offset, color]) => `${round(offset)} ${colorToRgba(color)}`),
      ].join('|');
    })
    .join(';');
}
