/** The rank `size` reaches in `steps` (from 8K down to HD); -1 when it is unknown. */
const rankIn = (size: number, steps: number[]) => {
  if (!(size > 0)) return -1;
  const index = steps.findIndex(step => size >= step);
  return index < 0 ? 0 : 5 - index;
};

/**
 * A picture's resolution class, ranked as `QUALITIES` (SD 0, HD 1, FHD 2, 2K 3, 4K 4, 8K 5),
 * from its frame: the higher of what its width and its height say, as releases are cropped in one
 * of them. A widescreen film's 1080p release is 1920×800, a 4:3 one's 1440×1080. -1 when neither
 * is known.
 */
export function pictureRank(file: { width: number; height: number }): number {
  return Math.max(
    rankIn(file.width, [7000, 3200, 2400, 1700, 1200]),
    rankIn(file.height, [4000, 2000, 1300, 1000, 700])
  );
}
