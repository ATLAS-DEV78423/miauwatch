import {
  ConversionBudget,
  conversionCores,
  conversionPlan,
  outputSize,
  sourceFrameRate,
  type SystemLoad,
} from './video-conversion';

const hevc1080 = {
  codec_name: 'hevc',
  pix_fmt: 'yuv420p10le',
  width: 1920,
  height: 1080,
  avg_frame_rate: '24000/1001',
};
const hi10pDvd = {
  codec_name: 'h264',
  profile: 'High 10',
  pix_fmt: 'yuv420p10le',
  width: 704,
  height: 480,
  avg_frame_rate: '24000/1001',
};

describe('video conversion cost', () => {
  it('estimates what the VPS measured: about a quarter core for a DVD, one for 1080p', () => {
    expect(conversionCores(hi10pDvd, 1080)).toBeGreaterThan(0.2);
    expect(conversionCores(hi10pDvd, 1080)).toBeLessThan(0.35);
    expect(conversionCores(hevc1080, 1080)).toBeGreaterThan(0.9);
    expect(conversionCores(hevc1080, 1080)).toBeLessThan(1.4);
  });

  it('costs less at 720p, and the same for a source already smaller', () => {
    expect(conversionCores(hevc1080, 720)).toBeLessThan(conversionCores(hevc1080, 1080) * 0.7);
    expect(conversionCores(hi10pDvd, 720)).toBeCloseTo(conversionCores(hi10pDvd, 1080));
    expect(outputSize(hevc1080, 720)).toEqual({ width: 1280, height: 720 });
    expect(outputSize(hi10pDvd, 720)).toEqual({ width: 704, height: 480 });
  });

  it('reads the average frame rate, and assumes 24 fps when none is known', () => {
    expect(sourceFrameRate({ avg_frame_rate: '30000/1001', r_frame_rate: '60/1' })).toBeCloseTo(
      29.97
    );
    expect(sourceFrameRate({ avg_frame_rate: '0/0', r_frame_rate: '25/1' })).toBe(25);
    expect(sourceFrameRate({})).toBe(24);
  });

  it('limits only a faster source to 30 fps, and gives the encoder threads to keep up', () => {
    expect(conversionPlan(hevc1080).frameRate).toBeUndefined();
    expect(conversionPlan({ ...hevc1080, avg_frame_rate: '60/1' }).frameRate).toBe(30);
    expect(conversionPlan({ ...hevc1080, avg_frame_rate: '61/2' }).frameRate).toBe(30);
    expect(conversionPlan({ ...hevc1080, avg_frame_rate: '30000/1001' }).frameRate).toBeUndefined();
    expect(conversionPlan(hi10pDvd).threads).toBe(1);
    expect(conversionPlan(hevc1080).threads).toBe(2);
  });
});

describe('ConversionBudget', () => {
  const system = (load: number, cores = 8) => {
    const state = { load, now: 0 };
    const load$: SystemLoad = { cores: () => cores, load: () => state.load, now: () => state.now };
    return { state, budget: new ConversionBudget(load$) };
  };

  it('converts at 1080p while 75% of the cores, less the load, has room', () => {
    const { budget } = system(1);
    expect(budget.spare()).toBe(5);
    expect(budget.plan(hevc1080)?.maxHeight).toBe(1080);
  });

  it('steps down to 720p, then refuses, as the machine fills up', () => {
    expect(system(4.9).budget.plan(hevc1080)?.maxHeight).toBe(720);
    expect(system(5.9).budget.plan(hevc1080)).toBeNull();
    expect(system(5.6).budget.plan(hi10pDvd)?.maxHeight).toBe(1080);
  });

  it('counts running conversions until the load average shows them', () => {
    const { state, budget } = system(1);
    const release = budget.reserve('viewer', 2);
    expect(budget.spare()).toBe(3);
    // A minute on, the load average carries the conversion: it is not counted twice.
    state.now = 61_000;
    state.load = 3;
    expect(budget.spare()).toBe(3);
    release();
    state.load = 1;
    expect(budget.spare()).toBe(5);
  });

  it("leaves out a viewer's just-stopped conversion the load average still shows, on a seek", () => {
    const { state, budget } = system(1);
    const release = budget.reserve('viewer', 2);
    state.now = 61_000;
    state.load = 3;
    release();
    expect(budget.spare('viewer')).toBe(5);
    expect(budget.spare('other')).toBe(3);
    // Once the load average no longer shows it, nothing is left out.
    state.now = 125_000;
    state.load = 1;
    expect(budget.spare('viewer')).toBe(5);
  });

  it('leaves out the conversion a viewer is replacing', () => {
    const { budget } = system(0);
    budget.reserve('viewer', 2);
    expect(budget.spare('viewer')).toBe(6);
    expect(budget.spare('other')).toBe(4);
  });
});
