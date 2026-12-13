import { FocusScope, NavigationProvider } from '@shared/navigation';
import { fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { PlayerControls } from './PlayerControls';

type NextPrompt = NonNullable<Parameters<typeof PlayerControls>[0]['nextPrompt']>;

function Player({ nextPrompt, engine }: { nextPrompt: NextPrompt; engine: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  return (
    <main>
      <video ref={videoRef} aria-label="Fixture video" />
      <NavigationProvider>
        <FocusScope id="player">
          <PlayerControls
            // As PlayerView does: a change of engine draws the controls again
            key={engine}
            videoRef={videoRef}
            durationSeconds={600}
            onBack={() => undefined}
            subtitleCandidates={[]}
            subtitleConfigured={false}
            subtitleAvailable={false}
            subtitleLoading={false}
            subtitleMessage=""
            selectedSubtitleId={null}
            subtitleOffset={0}
            onSearchSubtitles={() => undefined}
            onSelectSubtitle={() => undefined}
            onSubtitleOffsetChange={() => undefined}
            subtitlePreferencesKey={null}
            nextPrompt={nextPrompt}
          />
        </FocusScope>
      </NavigationProvider>
    </main>
  );
}

describe('PlayerControls next-episode prompt', () => {
  const prompt = (cancelled: boolean): NextPrompt => ({
    remaining: 20,
    duration: 90,
    ...(cancelled ? { cancelled } : {}),
    play: vi.fn(),
    stay: vi.fn(),
    cancel: vi.fn(),
  });

  it('counts down until stopped', () => {
    render(<Player engine="video" nextPrompt={prompt(false)} />);
    const button = screen.getByRole('button', { name: 'Play next episode (20s)' });
    expect(button).toHaveAttribute('data-progress', 'true');
  });

  it('stays stopped once the controls are drawn again, still playing on Confirm', () => {
    const stopped = prompt(true);
    const { rerender } = render(<Player engine="video" nextPrompt={stopped} />);
    rerender(<Player engine="avplay" nextPrompt={stopped} />);

    const button = screen.getByRole('button', { name: 'Next episode' });
    expect(button).not.toHaveAttribute('data-progress');
    fireEvent.click(button);
    expect(stopped.play).toHaveBeenCalledTimes(1);
  });
});
