import type { preferences as english } from '../en/preferences';
import type { Translation } from '../types';

export const preferences: Translation<typeof english> = {
  'profileMenu.label': 'Profilo',
  'profileMenu.session': 'Sessione',
  'profileMenu.watchingNow': 'Sta guardando',
  'profileMenu.switch': 'Cambia profilo',
  'profileMenu.edit': 'Modifica profilo',
  'profileMenu.preferences': 'Preferenze',
  'profileMenu.logout': 'Esci',
  'preferences.title': 'Preferenze',
  'preferences.description': 'Preferenze di lingua di {name} su tutti i dispositivi.',
  'preferences.back': 'Torna alla Home',
  'preferences.interface': 'Interfaccia',
  'preferences.interfaceLanguage': "Lingua dell'interfaccia",
  'preferences.interfaceLanguageDescription': 'Menu, pulsanti e messaggi.',
  'preferences.watchOnce': 'Download da guardare una sola volta',
  'preferences.watchOnceDescription':
    'Scarica l’intero file prima della riproduzione e lo elimina al termine.',
  'preferences.sourceStats': 'Dettagli della fonte in tempo reale',
  'preferences.sourceStatsDescription':
    'Durante la riproduzione, mostra sopra la barra di avanzamento i seeder, i leecher e le velocità di download e upload della fonte.',
  'preferences.dualSource': 'Cerca una qualità video migliore',
  'preferences.dualSourceDescription':
    "Quando scegli un audio diverso dall'originale, cerca in background una copia più nitida del film e passa a quella con il tuo audio sincronizzato.",
  'preferences.playback': 'Riproduzione',
  'preferences.maxVideoQuality': 'Qualità video massima',
  'preferences.maxVideoQualityDescription':
    "Le fonti superiori vengono riprodotte solo se non c'è altro, e la ricerca di una qualità video migliore si ferma qui.",
  'preferences.anyQuality': 'Qualsiasi',
  'preferences.maxBitrate': 'Bitrate massimo',
  'preferences.maxBitrateDescription':
    "Quanto regge la tua connessione: le fonti oltre questo valore vengono riprodotte solo se non c'è altro. Sostituisce il limite del dispositivo.",
  'preferences.deviceBitrate': 'Quello del dispositivo',
  'preferences.megabits': '{value} Mbit/s',
  'preferences.audio': 'Audio',
  'preferences.subtitles': 'Sottotitoli',
  'preferences.moviesAndShows': 'Film e serie TV',
  'preferences.anime': 'Anime',
  'preferences.audioDescription':
    'La riproduzione inizia in questa lingua se è disponibile una traccia audio.',
  'preferences.animeAudioDescription': 'Puoi scegliere una lingua audio diversa per gli anime.',
  'preferences.subtitlesDescription':
    'Miauwatch cerca prima i sottotitoli in questa lingua e li propone sotto la barra di avanzamento.',
  'preferences.autoSubtitles': 'Sottotitoli automatici',
  'preferences.autoSubtitlesDescription':
    "I sottotitoli nella tua lingua dei sottotitoli si attivano all'avvio di un titolo, a meno che tu non li abbia cambiati per quel titolo.",
  'preferences.animeSubtitlesDescription':
    'Puoi scegliere una lingua diversa per i sottotitoli degli anime.',
  'preferences.deviceLanguage': 'Lingua del dispositivo ({language})',
  'preferences.sameAsMovies': 'Come film e serie TV',
  'preferences.original': 'Lingua originale',
  'preferences.saving': 'Salvataggio…',
  'preferences.saved': 'Preferenze salvate',
  'preferences.saveFailed': 'Impossibile salvare le preferenze. Riprova.',
};
