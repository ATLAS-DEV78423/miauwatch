// React Native's AppRegistry. The bundle registers its root component; the TV runtime starts it by
// calling __hostRunApplication with the app key once the bundle has run (JsHost.Start).
import { type ComponentType, createElement } from 'react';

import { render } from '../renderer/hostConfig';

const components = new Map<string, () => ComponentType<object>>();

export const AppRegistry = {
  registerComponent(appKey: string, getComponent: () => ComponentType<object>) {
    components.set(appKey, getComponent);
    return appKey;
  },
  getAppKeys: () => Array.from(components.keys()),
  runApplication(appKey: string, parameters: { initialProps?: object } = {}) {
    const getComponent = components.get(appKey);
    if (!getComponent)
      throw new Error(`"${appKey}" has not been registered (AppRegistry.registerComponent)`);
    render(createElement(getComponent(), parameters.initialProps ?? {}));
  },
};

(globalThis as unknown as Record<string, unknown>).__hostRunApplication = (appKey: string) =>
  AppRegistry.runApplication(appKey);
