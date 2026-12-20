import { fn } from 'storybook/test';

// Settings stories replace these hooks with story-local data (`mocked(...)` in `beforeEach`).
export const diagnosticsApi = {
  util: { resetApiState: fn().mockName('diagnosticsApi.util.resetApiState') },
};

const loading = () => ({ data: undefined, isLoading: true, isFetching: true, refetch: fn() });

export const useGetJourneysQuery = fn().mockReturnValue(loading());
export const useGetJourneyQuery = fn().mockReturnValue(loading());
export const useGetJourneyStatsQuery = fn().mockReturnValue(loading());
export const useGetTransferChartQuery = fn().mockReturnValue(loading());
export const useGetVpnChartQuery = fn().mockReturnValue(loading());
export const useGetSearchChartQuery = fn().mockReturnValue(loading());
export const useGetSourceTransferChartQuery = fn().mockReturnValue(loading());
