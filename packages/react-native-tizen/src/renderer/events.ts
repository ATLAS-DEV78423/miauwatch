// Events from the .NET runtime, delivered on the JS thread through globals it calls by name
// (JsHost.cs): keys, layout changes, measurements and finished animations.

type KeyListener = (key: string) => void;
type LayoutListener = (x: number, y: number, width: number, height: number) => void;
type MeasureCallback = (
  x: number,
  y: number,
  width: number,
  height: number,
  pageX: number,
  pageY: number
) => void;
type AnimationEndListener = (finished: boolean, value: number) => void;

const keyListeners = new Set<KeyListener>();
const layoutListeners = new Map<number, LayoutListener>();
const measureCallbacks = new Map<number, MeasureCallback>();
const animationEnds = new Map<number, AnimationEndListener>();
let nextMeasure = 1;
let keyDispatcher: ((run: () => void) => void) | undefined;

/** Every remote key, by its Tizen name (Left, Right, Up, Down, Return, XF86Back, …). */
export function addKeyListener(listener: KeyListener) {
  keyListeners.add(listener);
  return () => {
    keyListeners.delete(listener);
  };
}

/** How keys are dispatched: the renderer runs them as one synchronous React update. */
export function setKeyDispatcher(dispatcher: (run: () => void) => void) {
  keyDispatcher = dispatcher;
}

export function onLayout(nodeId: number, listener: LayoutListener | undefined) {
  if (listener) layoutListeners.set(nodeId, listener);
  else layoutListeners.delete(nodeId);
}

export function registerMeasure(callback: MeasureCallback) {
  const id = nextMeasure++;
  measureCallbacks.set(id, callback);
  return id;
}

export function onAnimationEnd(animation: number, listener: AnimationEndListener) {
  animationEnds.set(animation, listener);
}

export function dispatchKey(key: string) {
  const run = () => keyListeners.forEach(listener => listener(key));
  if (keyDispatcher) keyDispatcher(run);
  else run();
}

const globals = globalThis as unknown as Record<string, unknown>;

globals.__hostKey = dispatchKey;

globals.__hostLayout = (nodeId: number, x: number, y: number, width: number, height: number) =>
  layoutListeners.get(nodeId)?.(x, y, width, height);

globals.__hostMeasure = (
  id: number,
  x: number,
  y: number,
  width: number,
  height: number,
  pageX: number,
  pageY: number
) => {
  const callback = measureCallbacks.get(id);
  measureCallbacks.delete(id);
  callback?.(x, y, width, height, pageX, pageY);
};

globals.__hostAnimationEnd = (animation: number, finished: boolean, value: number) => {
  const listener = animationEnds.get(animation);
  animationEnds.delete(animation);
  listener?.(finished, value);
};
