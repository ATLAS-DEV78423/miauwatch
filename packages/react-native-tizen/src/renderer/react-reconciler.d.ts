// The parts of react-reconciler 0.33 this renderer uses. hostConfig.ts defines the host callbacks.
declare module 'react-reconciler' {
  import type { ReactNode } from 'react';

  export interface Reconciler<Container> {
    createContainer(
      container: Container,
      tag: number,
      hydrationCallbacks: null,
      isStrictMode: boolean,
      concurrentUpdatesByDefaultOverride: null,
      identifierPrefix: string,
      onUncaughtError: (error: unknown) => void,
      onCaughtError: (error: unknown) => void,
      onRecoverableError: (error: unknown) => void,
      onDefaultTransitionIndicator: () => void
    ): unknown;
    updateContainerSync(element: ReactNode, root: unknown, parent: null, callback: null): void;
    updateContainer(element: ReactNode, root: unknown, parent: null, callback: null): void;
    flushSyncWork(): void;
    flushSyncFromReconciler<T>(fn: () => T): T;
    batchedUpdates<T>(fn: () => T): T;
    createPortal(
      children: ReactNode,
      container: Container,
      implementation: unknown,
      key?: string | null
    ): ReactNode;
  }

  export default function createReconciler<Container>(hostConfig: object): Reconciler<Container>;
}

declare module 'react-reconciler/constants' {
  export const ConcurrentRoot: number;
  export const LegacyRoot: number;
  export const DefaultEventPriority: number;
  export const DiscreteEventPriority: number;
}
