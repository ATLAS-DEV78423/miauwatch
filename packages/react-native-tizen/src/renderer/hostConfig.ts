// The React renderer: react-reconciler drives host components whose tree lives in .NET. Each
// commit becomes one batch of operations (bridge.ts); layout and drawing happen natively.
import { createContext, type ReactNode } from 'react';
import createReconciler from 'react-reconciler';
import {
  ConcurrentRoot,
  DefaultEventPriority,
  DiscreteEventPriority,
} from 'react-reconciler/constants';

import type { AnimatedNode } from '../apis/Animated';
import type { LayoutChangeEvent } from '../types';
import { beginCommit, endCommit, enqueue, type NativeProps } from './bridge';
import { onLayout, registerMeasure, setKeyDispatcher } from './events';
import { type HostType, nativeProps, sameProps } from './props';

const ROOT = 0;

/** A mounted host component; also what a ref to it receives (React Native's host instance). */
export class HostInstance {
  readonly _nativeTag: number;
  readonly type: HostType;
  props: Record<string, unknown>;
  native: NativeProps;
  animated: Set<AnimatedNode>;

  constructor(
    id: number,
    type: HostType,
    props: Record<string, unknown>,
    native: NativeProps,
    animated: Set<AnimatedNode>
  ) {
    this._nativeTag = id;
    this.type = type;
    this.props = props;
    this.native = native;
    this.animated = animated;
  }

  /** x/y in the parent, and pageX/pageY on screen, as drawn now (translate included). */
  measure(
    callback: (
      x: number,
      y: number,
      width: number,
      height: number,
      pageX: number,
      pageY: number
    ) => void
  ) {
    enqueue(['m', this._nativeTag, registerMeasure(callback)]);
  }

  measureInWindow(callback: (x: number, y: number, width: number, height: number) => void) {
    this.measure((_x, _y, width, height, pageX, pageY) => callback(pageX, pageY, width, height));
  }
}

type Container = { id: number };

let nextId = 1;

// Modals' layer: the root's last child, so what portals into it draws over the app. The app's
// own root views go in before it.
let modalLayer: number | undefined;
// One container object for every portal into the layer: React compares portal containers by
// identity, so a new object would remount the portal's children on each render.
let modalContainer: Container | undefined;

function ensureModalLayer() {
  if (modalLayer !== undefined) return modalLayer;
  modalLayer = nextId++;
  enqueue([
    'c',
    modalLayer,
    'View',
    { position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 },
  ]);
  enqueue(['a', ROOT, modalLayer]);
  return modalLayer;
}

function appendToContainer(container: Container, child: HostInstance) {
  if (container.id === ROOT) enqueue(['i', ROOT, child._nativeTag, ensureModalLayer()]);
  else enqueue(['a', container.id, child._nativeTag]);
}
let currentUpdatePriority = 0;

function listenToLayout(instance: HostInstance) {
  onLayout(
    instance._nativeTag,
    typeof instance.props.onLayout === 'function'
      ? (x, y, width, height) =>
          (instance.props.onLayout as ((event: LayoutChangeEvent) => void) | undefined)?.({
            nativeEvent: { layout: { x, y, width, height } },
          })
      : undefined
  );
}

function detachAll(animated: Set<AnimatedNode>) {
  animated.forEach(value => value.__detach());
}

const hostConfig = {
  rendererPackageName: '@miauwatch/react-native-tizen',
  rendererVersion: '0.1.0',
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  supportsMicrotasks: true,
  scheduleMicrotask: (fn: () => void) => Promise.resolve().then(fn),
  isPrimaryRenderer: true,
  noTimeout: -1,
  scheduleTimeout: setTimeout,
  cancelTimeout: clearTimeout,

  getRootHostContext: () => ({}),
  getChildHostContext: (parent: object) => parent,
  getPublicInstance: (instance: HostInstance) => instance,
  prepareForCommit: () => {
    beginCommit();
    return null;
  },
  resetAfterCommit: () => endCommit(),
  preparePortalMount: () => {},
  clearContainer: () => {},

  createInstance(type: HostType, props: Record<string, unknown>): HostInstance {
    const id = nextId++;
    const animated = new Set<AnimatedNode>();
    const native = nativeProps(type, props, animated);
    enqueue(['c', id, type, native]);
    const instance = new HostInstance(id, type, props, native, animated);
    listenToLayout(instance);
    return instance;
  },
  createTextInstance(text: string): never {
    // As in React Native, strings only go inside <Text>, which takes them as its content.
    throw new Error(`Text strings must be rendered within a <Text> component ("${text}")`);
  },
  shouldSetTextContent: (type: HostType) => type === 'Text',
  appendInitialChild: (parent: HostInstance, child: HostInstance) =>
    enqueue(['a', parent._nativeTag, child._nativeTag]),
  finalizeInitialChildren: () => false,
  appendChild: (parent: HostInstance, child: HostInstance) =>
    enqueue(['a', parent._nativeTag, child._nativeTag]),
  appendChildToContainer: appendToContainer,
  insertBefore: (parent: HostInstance, child: HostInstance, before: HostInstance) =>
    enqueue(['i', parent._nativeTag, child._nativeTag, before._nativeTag]),
  insertInContainerBefore: (container: Container, child: HostInstance, before: HostInstance) =>
    enqueue(['i', container.id, child._nativeTag, before._nativeTag]),
  removeChild: (parent: HostInstance, child: HostInstance) =>
    enqueue(['r', parent._nativeTag, child._nativeTag]),
  removeChildFromContainer: (container: Container, child: HostInstance) =>
    enqueue(['r', container.id, child._nativeTag]),
  commitUpdate(
    instance: HostInstance,
    type: HostType,
    _oldProps: unknown,
    newProps: Record<string, unknown>
  ) {
    const hadLayout = typeof instance.props.onLayout === 'function';
    instance.props = newProps;
    const animated = new Set<AnimatedNode>();
    const native = nativeProps(type, newProps, animated);
    detachAll(instance.animated);
    instance.animated = animated;
    if (hadLayout !== (typeof newProps.onLayout === 'function')) listenToLayout(instance);
    if (sameProps(instance.native, native)) return;
    instance.native = native;
    enqueue(['p', instance._nativeTag, native]);
  },
  commitTextUpdate: () => {},
  resetTextContent: () => {},
  commitMount: () => {},
  detachDeletedInstance: (instance: HostInstance) => {
    onLayout(instance._nativeTag, undefined);
    detachAll(instance.animated);
    instance.animated = new Set();
  },
  hideInstance: (instance: HostInstance) =>
    enqueue(['p', instance._nativeTag, { ...instance.native, display: 'none' }]),
  unhideInstance: (instance: HostInstance) => enqueue(['p', instance._nativeTag, instance.native]),
  hideTextInstance: () => {},
  unhideTextInstance: () => {},

  getCurrentUpdatePriority: () => currentUpdatePriority,
  setCurrentUpdatePriority: (priority: number) => {
    currentUpdatePriority = priority;
  },
  resolveUpdatePriority: () => currentUpdatePriority || DefaultEventPriority,
  resolveEventType: () => null,
  resolveEventTimeStamp: () => -1.1,
  shouldAttemptEagerTransition: () => false,
  trackSchedulerEvent: () => {},

  // Suspense, transitions and view transitions: nothing native to wait for.
  maySuspendCommit: () => false,
  maySuspendCommitOnUpdate: () => false,
  maySuspendCommitInSyncRender: () => false,
  preloadInstance: () => true,
  startSuspendingCommit: () => {},
  suspendInstance: () => {},
  suspendOnActiveViewTransition: () => {},
  waitForCommitToBeReady: () => null,
  getSuspendedCommitReason: () => null,
  NotPendingTransition: null,
  HostTransitionContext: createContext(null),
  resetFormInstance: () => {},
  requestPostPaintCallback: () => {},
  prepareScopeUpdate: () => {},
  getInstanceFromScope: () => null,
  getInstanceFromNode: () => null,
  beforeActiveInstanceBlur: () => {},
  afterActiveInstanceBlur: () => {},
  startViewTransition: () => null,
  startGestureTransition: () => null,
  stopViewTransition: () => {},
  createViewTransitionInstance: () => null,
  cancelViewTransitionName: () => {},
  cancelRootViewTransitionName: () => {},
  restoreRootViewTransitionName: () => {},
  cloneRootViewTransitionContainer: () => null,
  removeRootViewTransitionClone: () => {},
  measureClonedInstance: () => null,
  hasInstanceChanged: () => false,
  hasInstanceAffectedParent: () => false,
  getCurrentGestureOffset: () => 0,
  createFragmentInstance: () => null,
  updateFragmentInstanceFiber: () => {},
  commitNewChildToFragmentInstance: () => {},
  deleteChildFromFragmentInstance: () => {},
  bindToConsole: (methodName: string, args: unknown[]) =>
    Function.prototype.bind.apply(
      (console as unknown as Record<string, (...a: unknown[]) => void>)[methodName]!,
      [console as unknown].concat(args) as [unknown, ...unknown[]]
    ),
};

const reconciler = createReconciler<Container>(hostConfig);

const report = (kind: string) => (error: unknown) =>
  console.error(`${kind} error: ${String((error as Error)?.stack ?? error)}`);

let root: unknown;

/** Renders `element` as the whole screen, synchronously. */
export function render(element: ReactNode) {
  root ??= reconciler.createContainer(
    { id: ROOT },
    ConcurrentRoot,
    null,
    false,
    null,
    '',
    report('uncaught'),
    report('caught'),
    report('recoverable'),
    () => {}
  );
  reconciler.updateContainerSync(element, root, null, null);
  reconciler.flushSyncWork();
}

/** Renders `children` in the modal layer, over the whole app (Modal's portal). */
export function createRootPortal(children: ReactNode, key?: string): ReactNode {
  modalContainer ??= { id: ensureModalLayer() };
  return reconciler.createPortal(children, modalContainer, null, key ?? null);
}

/** Runs `fn`'s state updates and commits them before returning (React Native's discrete events). */
export function flushSync<T>(fn: () => T): T {
  const previous = currentUpdatePriority;
  currentUpdatePriority = DiscreteEventPriority;
  try {
    return reconciler.flushSyncFromReconciler(fn);
  } finally {
    currentUpdatePriority = previous;
  }
}

// A remote key is a discrete event: its updates commit before the next key.
setKeyDispatcher(run => flushSync(run));
