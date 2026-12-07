import type { audio as english } from '../en/audio';
import type { Translation } from '../types';

export const audio: Translation<typeof english> = {
  'audio.trigger': 'Garsas',
  'audio.panelTitle': 'Garsas',
  'audio.close': 'Uždaryti',
  'audio.language': 'Garso kalba',
  'audio.original': 'Originalas',
  'audio.dubbed': 'Įgarsinta',
  'audio.track': '{number} takelis',
  'audio.channels': 'Kanalai: {count}',
  'audio.moreLanguages': 'Daugiau kalbų',
  'audio.noTracks': 'Garso takeliai paaiškės, kai vaizdo įrašas prasidės.',
  'audio.searching': 'Ieškoma…',
  'audio.searchFailed': 'Nepavyko ieškoti šaltinių. Bandykite vėliau.',
  'audio.loadFailed': 'Nepavyko įkelti šio pavadinimo šaltinių.',
  'audio.switching': 'Keičiamas šaltinis…',
  'audio.back': 'Atgal',
  'audio.count': '({count})',
  'audio.trackCount': {
    one: '{count} takelis šiame vaizdo įraše',
    few: '{count} takeliai šiame vaizdo įraše',
    other: '{count} takelių šiame vaizdo įraše',
  },
  'audio.sourceCount': {
    one: '{count} kitas šaltinis',
    few: '{count} kiti šaltiniai',
    other: '{count} kitų šaltinių',
  },
  'audio.languageOptions': 'Takeliai ir šaltiniai: {language}',
  'audio.tracks': 'Garso takeliai',
  'audio.otherSources': 'Kiti šaltiniai',
  'audio.searchSources': 'Ieškoti šaltinių',
  'audio.noSources': 'Kitų šaltinių šia kalba dar nėra.',
  'audio.noneFound': 'Šaltinių šia kalba nerasta.',
  'audio.unknownLanguage': 'Nežinoma kalba',
};
