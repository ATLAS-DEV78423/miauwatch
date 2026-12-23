import { pictureRank } from './picture';

describe('pictureRank', () => {
  it('ranks a frame by its width, as the release is named', () => {
    expect(pictureRank({ width: 1920, height: 804 })).toBe(2);
    expect(pictureRank({ width: 1920, height: 1080 })).toBe(2);
    expect(pictureRank({ width: 1280, height: 534 })).toBe(1);
    expect(pictureRank({ width: 3840, height: 1608 })).toBe(4);
    expect(pictureRank({ width: 2560, height: 1440 })).toBe(3);
    expect(pictureRank({ width: 720, height: 576 })).toBe(0);
  });

  it('ranks a 4:3 or pillarboxed frame by its height', () => {
    expect(pictureRank({ width: 1440, height: 1080 })).toBe(2);
    expect(pictureRank({ width: 2880, height: 2160 })).toBe(4);
  });

  it('falls back to the height, and is -1 without a frame', () => {
    expect(pictureRank({ width: 0, height: 1080 })).toBe(2);
    expect(pictureRank({ width: 0, height: 720 })).toBe(1);
    expect(pictureRank({ width: 0, height: 0 })).toBe(-1);
  });
});
