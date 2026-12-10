import { FocusScope, NavigationProvider } from '@shared/navigation';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@shared/config/constants', async importOriginal => ({
  ...(await importOriginal<object>()),
  IS_TV: true,
}));

import { NavItem, NavRail } from './NavRail';

const renderRail = (expandOnFocus?: boolean) =>
  render(
    <NavigationProvider>
      <FocusScope id="page" layout="horizontal">
        <NavRail label="Page" navId="rail" expandOnFocus={expandOnFocus}>
          <NavItem navId="back" icon={null} label="Back" onClick={() => {}} />
        </NavRail>
      </FocusScope>
    </NavigationProvider>
  );

/** Focuses the Back item the way the pointer does (the navigation layer needs real movement). */
const focusBack = () => {
  const back = screen.getByRole('button', { name: 'Back' });
  fireEvent.mouseMove(back, { clientX: 1, clientY: 1 });
  fireEvent.mouseMove(back, { clientX: 2, clientY: 2 });
};

beforeEach(() => {
  // jsdom lays nothing out: every element counts as shown, so navigation can focus it
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(
    () => [{}] as unknown as DOMRectList
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('NavRail on TV', () => {
  it('expands while it holds focus', () => {
    renderRail();
    focusBack();
    expect(screen.getByRole('navigation', { name: 'Page' })).toHaveAttribute('data-expanded');
  });

  it('stays compact with expandOnFocus off (inner pages’ Back rail)', () => {
    renderRail(false);
    focusBack();
    expect(screen.getByRole('button', { name: 'Back' })).toHaveAttribute('data-focused');
    expect(screen.getByRole('navigation', { name: 'Page' })).not.toHaveAttribute('data-expanded');
  });
});
