import { z } from 'zod';

export const subtitleSearchRequestSchema = z
  .object({
    streamingKey: z.string().min(10).max(256),
    language: z.string().regex(/^[a-z]{2,3}$/i),
    /** Ignored: searches list SDH tracks with the others. Accepted from older clients. */
    hearingImpaired: z.boolean().optional(),
    refresh: z.boolean().default(false),
    localOnly: z.boolean().optional(),
  })
  .strict();

export type SubtitleSearchRequest = z.infer<typeof subtitleSearchRequestSchema>;

export interface SubtitleCandidateDto {
  id: string;
  provider: 'embedded' | 'http-source' | 'opensubtitles' | 'torrent';
  fileId: number | string;
  language: string;
  languageLabel: string;
  release: string;
  hearingImpaired: boolean;
  trusted: boolean;
  match: 'file' | 'release' | 'title';
  /** Filename similarity from 0 to 100, or null when the video filename is unavailable. */
  filenameSimilarity: number | null;
  /** The release carries fonts for this track; its dialogue font may be fetched. */
  embeddedFonts?: boolean;
  /** ASS/SSA: `?format=ass` returns the track as-is for a full renderer. */
  styled?: boolean;
}

/** Fonts attached to a styled track; each is fetched from `fonts/:id`. */
export interface SubtitleFontListResponse {
  fonts: Array<{ id: number; names: string[] }>;
}

export interface SubtitleSearchResponse {
  configured: boolean;
  available: boolean;
  /** OpenSubtitles answered for the language: only then can it be said to have nothing. */
  searchedOnline: boolean;
  candidates: SubtitleCandidateDto[];
}
