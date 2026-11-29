// What tizen/Miauwatch.Native/Js/host-shims.js defines before the bundle runs (and what Node gives
// the tests). Only what this package uses.
declare function setTimeout(callback: () => void, ms?: number): number;
declare function clearTimeout(id: number | undefined): void;

declare const console: {
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
};
