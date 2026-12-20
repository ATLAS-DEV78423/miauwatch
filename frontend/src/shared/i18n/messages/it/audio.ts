import type { audio as english } from '../en/audio';
import type { Translation } from '../types';

export const audio: Translation<typeof english> = {
  'audio.trigger': 'Audio',
  'audio.panelTitle': 'Audio',
  'audio.close': 'Chiudi',
  'audio.language': 'Lingua audio',
  'audio.original': 'Originale',
  'audio.dubbed': 'Doppiato',
  'audio.track': 'Traccia {number}',
  'audio.channels': '{count} canali',
  'audio.moreLanguages': 'Altre lingue',
  'audio.noTracks': 'Le tracce audio sono note quando il video parte.',
  'audio.searching': 'Ricerca…',
  'audio.searchFailed': 'Impossibile cercare fonti. Riprova più tardi.',
  'audio.loadFailed': 'Impossibile caricare le fonti di questo titolo.',
  'audio.switching': 'Cambio fonte…',
  'audio.cannotPlayHere': 'Non riproducibile su questo dispositivo',
  'audio.inPlace': 'Cambio immediato, senza ricaricare',
  'audio.inPlaceBadge': 'Immediato',
  'audio.back': 'Indietro',
  'audio.count': '({count})',
  'audio.trackCount': {
    one: '{count} traccia in questo video',
    other: '{count} tracce in questo video',
  },
  'audio.sourceCount': {
    one: '{count} altra fonte',
    other: '{count} altre fonti',
  },
  'audio.languageOptions': 'Tracce e fonti in {language}',
  'audio.tracks': 'Tracce audio',
  'audio.otherSources': 'Altre fonti',
  'audio.searchSources': 'Cerca fonti',
  'audio.noSources': 'Ancora nessun’altra fonte in questa lingua.',
  'audio.noneFound': 'Nessuna fonte trovata in questa lingua.',
  'audio.unknownLanguage': 'Lingua sconosciuta',
};
