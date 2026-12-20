import type { ContentSource } from '@entities/content-source.entity';
import type { PlayableRef } from '@mytypes/playable.types';
import type { MediaProbeRepository } from '@repositories/media-probe.repository';
import type { MediaService } from '@services/media/media.service';
import type { SourceService } from '@services/source/source.service';
import { isUsableSource } from '@services/source/source-availability.service';
import { releaseLanguageCode } from '@utils/release-language.util';

import {
  type AudioPlaybackPreferences,
  playsLanguage,
  type ProbeResult,
} from './audio-playback.service';

/** An audio track of a source's file, as its probe gives it. */
export interface AudioSourceTrack {
  /** The track's language tag (`ita`, `en`); null when the file gives none. */
  language: string | null;
  title: string | null;
  codec: string | null;
  channels: number | null;
  /**
   * Whether the file plays here in this track's language, for the client the list was asked
   * for: false when it needs a conversion the server can't make (AV1 video with audio the client
   * doesn't decode, say). Absent when unknown: no client preferences, or no language tag.
   */
  playsHere?: boolean;
}

/** A source of a playable, with what is known about the languages it plays in. */
export interface AudioSourceDto {
  id: number;
  quality: ContentSource['quality'];
  sourceType: ContentSource['sourceType'];
  videoCodec: ContentSource['videoCodec'];
  size: number;
  /** How it is fetched: a torrent swarm, or a direct http link (no peers to count). */
  transport: ContentSource['transport'];
  broadcasters: number | null;
  /** Peers downloading it (leechers), as last counted; null when unknown. */
  watchers: number | null;
  /**
   * The audio languages its release likely has (ISO 639-1): the estimate from its name and the
   * title (a Dual-Audio anime release: Japanese and English), else the languages its name
   * gives; empty when neither says.
   */
  releaseLanguages: string[];
  /** Its file's audio tracks, once the file was probed; null before. */
  audioTracks: AudioSourceTrack[] | null;
}

export interface AudioSourcesResponse {
  sources: AudioSourceDto[];
}

type Searcher = Pick<
  SourceService,
  | 'getSourcesForEpisode'
  | 'getSourcesForEpisodeWithOnDemandSearch'
  | 'getSourcesForMovie'
  | 'searchMovieSourcesInLanguage'
>;

/**
 * The sources a playable is known to have, with their languages (from the release name and,
 * once probed, the file's audio tracks), and searches for its releases in another language.
 */
export class AudioSourcesService {
  constructor(
    private readonly media: Pick<
      MediaService,
      'getMovieByMediaId' | 'getSeason' | 'getTVShowByMediaId'
    >,
    private readonly sources: Searcher,
    private readonly probes: Pick<MediaProbeRepository, 'findBySourceIds'>,
    /** Whether the server converts video now (as the audio hunt asks). */
    private readonly canConvert: () => boolean = () => true
  ) {}

  /**
   * The playable's known sources: those that may hold video, the best swarm first. With the
   * client's `preferences`, each probed track says whether it plays here.
   */
  async list(
    playable: PlayableRef,
    preferences?: AudioPlaybackPreferences
  ): Promise<AudioSourcesResponse> {
    return this.describe(await this.find(playable), preferences);
  }

  /** Look for the playable's releases in `language` (ISO 639-1), then list its sources. */
  async search(
    playable: PlayableRef,
    language: string,
    preferences?: AudioPlaybackPreferences
  ): Promise<AudioSourcesResponse> {
    return this.describe(await this.find(playable, language), preferences);
  }

  private async find(
    playable: PlayableRef,
    language?: string
  ): Promise<Array<{ source: ContentSource; filePath?: string }>> {
    if (playable.kind === 'movie') {
      const movie = await this.media.getMovieByMediaId(playable.mediaId);
      if (!movie) return [];
      const sources = language
        ? await this.sources.searchMovieSourcesInLanguage(movie.local.id, language)
        : await this.sources.getSourcesForMovie(movie.local.id);
      return sources.map(source => ({ source }));
    }
    const show = await this.media.getTVShowByMediaId(playable.showMediaId);
    if (!show) return [];
    const season = await this.media.getSeason(playable.showMediaId, playable.seasonNumber);
    const episode = season?.episodes.find(item => item.episodeNumber === playable.episodeNumber);
    if (!episode) return [];
    const matches = language
      ? await this.sources.getSourcesForEpisodeWithOnDemandSearch({
          episodeId: episode.id,
          showMediaId: show.local.mediaId,
          showTitle: show.local.name,
          showTmdbId: show.local.mediaId,
          showYear: show.local.firstAirDate ? Number(show.local.firstAirDate.slice(0, 4)) : null,
          showImdbId: show.local.imdbId ?? null,
          seasonNumber: playable.seasonNumber,
          episodeNumber: playable.episodeNumber,
          episodeTitle: episode.name,
          providerSeasonNumber: episode.providerSeasonNumber,
          providerEpisodeNumber: episode.providerEpisodeNumber,
          airDate: episode.airDate,
          language,
        })
      : await this.sources.getSourcesForEpisode(episode.id);
    return matches
      .filter(match => match.source && match.videoFilePath)
      .map(match => ({ source: match.source, filePath: match.videoFilePath ?? undefined }));
  }

  private async describe(
    found: Array<{ source: ContentSource; filePath?: string }>,
    preferences?: AudioPlaybackPreferences
  ): Promise<AudioSourcesResponse> {
    const canConvert = preferences ? this.canConvert() : false;
    const usable = found.filter(({ source }) => isUsableSource(source));
    const probes = await this.probes
      .findBySourceIds(usable.map(({ source }) => source.id))
      .catch(() => []);
    const seen = new Set<number>();
    const sources = usable
      .filter(({ source }) => !seen.has(source.id) && seen.add(source.id))
      .sort((left, right) => (right.source.broadcasters ?? 0) - (left.source.broadcasters ?? 0))
      .map(({ source, filePath }): AudioSourceDto => {
        // An episode's own file; a movie's main video, the only file playback probes
        const probe = probes.find(
          item => item.sourceId === source.id && (!filePath || item.filePath === filePath)
        );
        return {
          id: source.id,
          quality: source.quality,
          sourceType: source.sourceType,
          videoCodec: source.videoCodec,
          size: source.size,
          transport: source.transport ?? 'torrent',
          broadcasters: source.broadcasters ?? null,
          watchers: source.watchers ?? null,
          releaseLanguages: [
            ...new Set(
              source.audioLangEstimate?.length
                ? source.audioLangEstimate
                : (source.languages ?? []).flatMap(language => releaseLanguageCode(language) ?? [])
            ),
          ],
          audioTracks: probe ? audioTracksOf(probe.result, preferences, canConvert) : null,
        };
      });
    return { sources };
  }
}

function audioTracksOf(
  result: string,
  preferences: AudioPlaybackPreferences | undefined,
  canConvert: boolean
): AudioSourceTrack[] | null {
  try {
    const probe = JSON.parse(result) as ProbeResult;
    // One verdict per language: the delivery plays a language's first track
    const verdicts = new Map<string, boolean | undefined>();
    const playsHere = (language: string | null) => {
      if (!preferences || !language) return undefined;
      if (!verdicts.has(language))
        verdicts.set(language, playsLanguage(probe, preferences, language, canConvert));
      return verdicts.get(language);
    };
    return (probe.streams ?? [])
      .filter(stream => stream.codec_type === 'audio')
      .map(stream => {
        const verdict = playsHere(stream.tags?.language ?? null);
        return {
          language: stream.tags?.language ?? null,
          title: stream.tags?.title ?? null,
          codec: stream.codec_name ?? null,
          channels: stream.channels ?? null,
          ...(verdict === undefined ? {} : { playsHere: verdict }),
        };
      });
  } catch {
    return null;
  }
}
