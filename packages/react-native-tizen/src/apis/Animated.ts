// React Native's Animated, native-driven only: values live in .NET (AnimatedValues.cs) while they
// are used, and timing() runs on the TV's frame clock with no JavaScript per frame. Only props the
// native side can animate take animated values: opacity, and translate and scale in transform.
//
// A value exists natively while a mounted node uses it or an animation runs on it (the renderer
// attaches and detaches it), so `useRef(new Animated.Value(0)).current`, which builds a throwaway
// value on every render, costs nothing natively.
import { enqueue } from '../renderer/bridge';
import { onAnimationEnd } from '../renderer/events';
import { Easing, type EasingFunction, sampleFrames } from './Easing';

let nextValueId = 1;
let nextAnimationId = 1;

type ExtrapolateType = 'extend' | 'clamp';

interface InterpolationConfig {
  inputRange: readonly number[];
  outputRange: readonly number[];
  extrapolate?: ExtrapolateType;
  extrapolateLeft?: ExtrapolateType;
  extrapolateRight?: ExtrapolateType;
}

export abstract class AnimatedNode {
  /** The number as JS last knew it: set, or reported when an animation ended. */
  abstract __getValue(): number;
  /** The prop value the native side reads: "@<id>" with an optional interpolation. */
  abstract __binding(): string;
  abstract __attach(): void;
  abstract __detach(): void;

  interpolate(config: InterpolationConfig): AnimatedInterpolation {
    return new AnimatedInterpolation(this.__root(), config);
  }

  abstract __root(): AnimatedValue;
}

export class AnimatedValue extends AnimatedNode {
  private value: number;
  private id: number | undefined;
  private refs = 0;
  private revision = 0;
  private running: { revision: number; onStop: ((value: number) => void)[] } | undefined;

  constructor(value: number) {
    super();
    this.value = value;
  }

  __getValue() {
    return this.value;
  }

  __root() {
    return this;
  }

  __binding() {
    if (this.id === undefined) throw new Error('Animated value used before it was attached');
    return '@' + this.id;
  }

  __attach() {
    this.refs++;
    if (this.id !== undefined) return;
    this.id = nextValueId++;
    enqueue(['v', this.id, this.value]);
  }

  __detach() {
    this.refs--;
    if (this.refs > 0 || this.id === undefined) return;
    enqueue(['d', this.id]);
    this.id = undefined;
  }

  setValue(value: number) {
    this.revision++;
    this.value = value;
    if (this.id !== undefined) enqueue(['x', this.id, value]);
  }

  /** Stops a running animation; `callback` gets the value it stopped at. */
  stopAnimation(callback?: (value: number) => void) {
    if (!this.running || this.running.revision !== this.revision || this.id === undefined) {
      callback?.(this.value);
      return;
    }
    if (callback) this.running.onStop.push(callback);
    enqueue(['s', this.id]);
  }

  /** @internal Starts a native timing; `done` runs when it finishes or is stopped. */
  __animate(
    to: number,
    duration: number,
    frames: number[],
    delay: number,
    done: (finished: boolean) => void
  ) {
    this.__attach();
    const animation = nextAnimationId++;
    const running = { revision: this.revision, onStop: [] as ((value: number) => void)[] };
    this.running = running;
    onAnimationEnd(animation, (finished, value) => {
      if (running.revision === this.revision) this.value = value;
      if (this.running === running) this.running = undefined;
      running.onStop.forEach(callback => callback(value));
      this.__detach();
      done(finished);
    });
    enqueue(['t', animation, this.id!, to, duration, frames, delay]);
    return animation;
  }
}

export class AnimatedInterpolation extends AnimatedNode {
  private readonly parent: AnimatedValue;
  private readonly input: readonly number[];
  private readonly output: readonly number[];
  private readonly clamp: boolean;

  constructor(parent: AnimatedValue, config: InterpolationConfig) {
    super();
    if (config.inputRange.length !== config.outputRange.length || config.inputRange.length < 2) {
      throw new Error(
        'interpolate() needs inputRange and outputRange of the same length (2 or more)'
      );
    }
    const left = config.extrapolateLeft ?? config.extrapolate ?? 'extend';
    const right = config.extrapolateRight ?? config.extrapolate ?? 'extend';
    if (left !== right)
      throw new Error('interpolate() on the TV takes the same extrapolate on both sides');
    this.parent = parent;
    this.input = config.inputRange;
    this.output = config.outputRange;
    this.clamp = left === 'clamp';
  }

  __root() {
    return this.parent;
  }

  __getValue() {
    const x = this.parent.__getValue();
    const input = this.input;
    const last = input.length - 1;
    if (this.clamp) {
      if (x <= input[0]!) return this.output[0]!;
      if (x >= input[last]!) return this.output[last]!;
    }
    let i = 1;
    while (i < last && x > input[i]!) i++;
    const x0 = input[i - 1]!;
    const x1 = input[i]!;
    const t = x1 === x0 ? 0 : (x - x0) / (x1 - x0);
    return this.output[i - 1]! + (this.output[i]! - this.output[i - 1]!) * t;
  }

  __binding() {
    return `${this.parent.__binding()}|${this.input.join(',')}|${this.output.join(',')}|${this.clamp ? 'clamp' : 'extend'}`;
  }

  __attach() {
    this.parent.__attach();
  }

  __detach() {
    this.parent.__detach();
  }
}

export interface EndResult {
  finished: boolean;
}

export type EndCallback = (result: EndResult) => void;

export interface CompositeAnimation {
  start(callback?: EndCallback): void;
  stop(): void;
  reset(): void;
}

export interface TimingConfig {
  toValue: number;
  duration?: number;
  easing?: EasingFunction;
  delay?: number;
  /** Always native on the TV; false is accepted for code shared with other platforms. */
  useNativeDriver: boolean;
}

const defaultEasing = Easing.inOut(Easing.ease);

function timing(value: AnimatedValue, config: TimingConfig): CompositeAnimation {
  const start = value.__getValue();
  return {
    start(callback) {
      const duration = config.duration ?? 500;
      const frames = sampleFrames(config.easing ?? defaultEasing, duration);
      value.__animate(config.toValue, duration, frames, config.delay ?? 0, finished =>
        callback?.({ finished })
      );
    },
    stop() {
      value.stopAnimation();
    },
    reset() {
      value.stopAnimation();
      value.setValue(start);
    },
  };
}

function parallel(
  animations: CompositeAnimation[],
  config?: { stopTogether?: boolean }
): CompositeAnimation {
  const stopTogether = config?.stopTogether ?? true;
  // Bumped by each start: a child of an earlier start (ending late, after a restart) mustn't stop
  // this start's children, whose values it shares.
  let generation = 0;
  return {
    start(callback) {
      const started = ++generation;
      if (!animations.length) {
        callback?.({ finished: true });
        return;
      }
      let remaining = animations.length;
      let allFinished = true;
      animations.forEach(animation =>
        animation.start(({ finished }) => {
          const current = started === generation;
          if (!finished) {
            allFinished = false;
            if (stopTogether && current) {
              animations.forEach(other => other !== animation && other.stop());
            }
          }
          if (--remaining === 0) callback?.({ finished: allFinished && current });
        })
      );
    },
    stop: () => animations.forEach(animation => animation.stop()),
    reset: () => animations.forEach(animation => animation.reset()),
  };
}

function sequence(animations: CompositeAnimation[]): CompositeAnimation {
  let current = 0;
  // Bumped by each start: a child of an earlier start ends only that start, without advancing.
  let generation = 0;
  return {
    start(callback) {
      const started = ++generation;
      const next = (result: EndResult) => {
        if (started !== generation) {
          callback?.({ finished: false });
          return;
        }
        if (!result.finished || current >= animations.length) {
          callback?.(result);
          return;
        }
        animations[current++]!.start(next);
      };
      current = 0;
      next({ finished: true });
    },
    stop() {
      animations[current - 1]?.stop();
      current = animations.length;
    },
    reset() {
      animations.forEach(animation => animation.reset());
      current = 0;
    },
  };
}

function delay(ms: number): CompositeAnimation {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done: EndCallback | undefined;
  return {
    start(callback) {
      done = callback;
      timer = setTimeout(() => {
        timer = undefined;
        done?.({ finished: true });
      }, ms);
    },
    stop() {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      done?.({ finished: false });
    },
    reset() {
      this.stop();
    },
  };
}

export interface LoopConfig {
  /** How many times to run; -1 (the default) forever. */
  iterations?: number;
  /** Reset the animation before each run (the default), so a timing starts from its first value. */
  resetBeforeIteration?: boolean;
}

/**
 * Runs `animation` again each time it finishes. Each run is a native timing; JavaScript only
 * restarts it, once per iteration.
 */
function loop(animation: CompositeAnimation, config: LoopConfig = {}): CompositeAnimation {
  const iterations = config.iterations ?? -1;
  const resetBeforeIteration = config.resetBeforeIteration ?? true;
  let stopped = false;
  let done = 0;
  let generation = 0;
  return {
    start(callback) {
      stopped = false;
      done = 0;
      const started = ++generation;
      if (iterations === 0) {
        callback?.({ finished: true });
        return;
      }
      // An iteration that finished inside its own start() (an empty parallel, say) schedules the
      // next one instead of recursing, so the stack can't overflow.
      const next = () => {
        if (started !== generation || stopped) callback?.({ finished: false });
        else run();
      };
      const run = () => {
        if (resetBeforeIteration) animation.reset();
        let starting = true;
        animation.start(({ finished }) => {
          // A run from before a restart ends only its own start().
          if (started !== generation) {
            callback?.({ finished: false });
            return;
          }
          if (!finished || stopped) {
            callback?.({ finished: false });
            return;
          }
          if (++done === iterations) callback?.({ finished: true });
          else if (starting) setTimeout(next, 0);
          else run();
        });
        starting = false;
      };
      run();
    },
    stop() {
      stopped = true;
      animation.stop();
    },
    reset() {
      stopped = true;
      done = 0;
      animation.reset();
    },
  };
}

export const Animated = {
  Value: AnimatedValue,
  timing,
  parallel,
  sequence,
  delay,
  loop,
};
