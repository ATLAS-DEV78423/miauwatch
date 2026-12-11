import type { storage as english } from '../en/storage';
import type { Translation } from '../types';

export const storage: Translation<typeof english> = {
  'storage.kind.movie': 'Film',
  'storage.kind.episode': 'Episodio',
  'storage.kind.anime': 'Anime',
  'storage.category.movie': 'Film',
  'storage.category.episode': 'Episodi',
  'storage.category.anime': 'Anime',
  'storage.category.unknown': 'Download non riconosciuti',
  'storage.category.remux': 'Remux per TV',
  'storage.category.database': 'Database',
  'storage.category.other': 'Altri dati',
  'storage.unavailable': 'Non disponibile',
  'storage.sort.size': 'Dimensione (dalla più grande)',
  'storage.sort.name': 'Nome (A–Z)',
  'storage.sort.type': 'Tipo',
  'storage.sort.progress': 'Avanzamento del download',
  'storage.sort.status': 'Stato',
  'storage.status.active': 'Attivo',
  'storage.status.available_offline': 'Disponibile offline',
  'storage.status.local_only': 'Solo locale',
  'storage.status.inactive': 'Inattivo',
  'storage.status.unknown': 'Sconosciuto',
  'storage.freeFailed': 'Impossibile eliminare il download. Riprova.',
  'storage.seedingConfigured':
    'Miauwatch condivide i download completati per il tempo indicato nelle impostazioni di archiviazione, poi li conserva solo sul server.',
  'storage.seedingNone': 'Miauwatch interrompe la condivisione appena il download termina.',
  'storage.seedingFor':
    'Miauwatch condivide i download completati per {duration}, poi li conserva solo sul server.',
  'storage.freed': 'Liberati {size} occupati da {name}.',
  'storage.title': 'Archiviazione',
  'storage.description':
    'Qui trovi i file che Miauwatch conserva sul server. Elimina i download per liberare spazio.',
  'storage.back': 'Torna alla Home',
  'storage.confirmTitle': 'Eliminare il download di {name}?',
  'storage.confirmDescription':
    'Libererai {size} sul server. Per guardarlo di nuovo dovrai riscaricarlo.',
  'storage.deleteDownload': 'Elimina download',
  'storage.updating': 'Aggiornamento dell’archiviazione…',
  'storage.loading': 'Caricamento dell’archiviazione…',
  'storage.refreshFailed':
    'Impossibile aggiornare i dati di archiviazione. Vedi gli ultimi dati disponibili.',
  'storage.loadFailed': 'Impossibile caricare l’archiviazione. Controlla la connessione e riprova.',
  'storage.downloads': 'Download',
  'storage.sortBy': 'Ordina per',
  'storage.empty': 'Nessun download salvato sul server.',
  'storage.list': 'Contenuti scaricati',
  'storage.freeLabel': 'Elimina il download di {name}',
  'storage.beingWatched': 'In riproduzione',
  'storage.freeSpace': 'Elimina download',
  'storage.legend':
    'Attivo. Il download è incompleto e il torrent è caricato. Inattivo. Il download è incompleto e il torrent non è caricato. Disponibile offline. Il video è completo e Miauwatch può ancora caricarne il torrent. Solo locale. Il video è completo e resta sul server senza che Miauwatch ne ricarichi il torrent. {seeding}',
  'storage.videoComplete': 'Video completo',
  'storage.percentDownloaded': '{percent}% scaricato',
  'storage.currentlyWatched': 'In riproduzione ora',
  'storage.reserved': '{size} riservati',
  'storage.tvRemux': 'Remux per TV {size}',
  'storage.torrentLoadedUntil': 'Torrent caricato fino al {date}',
  'storage.torrentMayReloadUntil': 'Il torrent può ricaricarsi fino al {date}',
  'storage.duration.day': { one: '{count} giorno', other: '{count} giorni' },
  'storage.duration.hour': { one: '{count} ora', other: '{count} ore' },
  'storage.duration.minute': { one: '{count} minuto', other: '{count} minuti' },
  'storage.duration.second': { one: '{count} secondo', other: '{count} secondi' },
  'storage.field.STORAGE_THRESHOLD': 'Limite di archiviazione',
  'storage.field.STORAGE_PLAYBACK_RESERVE': 'Riservato alla riproduzione',
  'storage.field.CONTENT_SEED_DURATION_SECONDS': 'Condivisione dopo il download',
  'storage.field.DOWNLOAD_PATH': 'Cartella dei download',
  'storage.field.DOWNLOAD_PATH_EXCLUSIVE': 'La cartella dei download è riservata a Miauwatch',
  'storage.field.STORAGE_PAD_FILE_SIZES': 'Prealloca spazio per i file',
  'storage.seedDescription':
    'Scegli per quanto tempo condividere un download dopo che è terminato. Imposta 0 per interrompere subito la condivisione.',
  'storage.zeroLimit': 'Con un limite di 0, Miauwatch non può salvare i download.',
  'storage.limitOverDisk':
    'Il limite supera lo spazio che Miauwatch può usare su questo disco ({capacity}). I download si fermeranno quando il disco sarà pieno.',
  'storage.reserveTakesAll':
    'Tutto lo spazio è riservato alla riproduzione. Miauwatch non scaricherà nulla in anticipo.',
  'storage.settingsTitle': 'Impostazioni di archiviazione',
  'storage.settingsDescription':
    'Scegli quanto spazio può usare Miauwatch, quanto riservarne alla riproduzione e per quanto tempo condividere i download completati. Le modifiche si applicano senza riavvio.',
  'storage.settingsLoading': 'Caricamento delle impostazioni di archiviazione…',
  'storage.settingsLoadFailed':
    'Impossibile caricare le impostazioni di archiviazione. Puoi comunque modificarle nella pagina Configurazione.',
  'storage.advanced': 'Avanzate',
  'storage.advancedDescription':
    'Scegli la cartella dei download e come Miauwatch salva i file al suo interno.',
  'storage.settingsActions': 'Azioni delle impostazioni di archiviazione',
  'storage.saved': 'Impostazioni di archiviazione salvate.',
  'storage.saveFailed': 'Impossibile salvare le impostazioni di archiviazione. Riprova.',
  'storage.diskUsage': 'Uso del disco',
  'storage.storageUsage': 'Uso dell’archiviazione',
  'storage.usageUnavailable': 'Utilizzo non disponibile',
  'storage.limit': 'Limite {size}',
  'storage.notSaved': '(non salvato)',
  'storage.spaceByKind': 'Spazio occupato per tipo di file',
  'storage.free': 'Libero',
  'storage.counts':
    'Miauwatch usa o ha già riservato {charged} su un limite di {limit}, compreso lo spazio per i download in corso.',
  'storage.aheadStop':
    'Miauwatch scarica in anticipo fino a {size} e riserva lo spazio restante alla riproduzione.',
  'storage.checkValues': 'Controlla questi valori: {keys}.',
  'storage.databases': 'Database',
  'storage.database.server': 'Database del server',
  'storage.database.backups': {
    one: '{count} backup del database del server',
    other: '{count} backup del database del server',
  },
  'storage.database.media-load': 'Database dei download',
  'storage.databasesNote':
    'La barra conta i database come salvati sullo stesso disco dei download.',
  'storage.deleteBackups': 'Elimina backup',
  'storage.deleteBackupsTitle': {
    one: 'Eliminare il backup del database?',
    other: 'Eliminare {count} backup del database?',
  },
  'storage.deleteBackupsDescription':
    'Libera {size}. I backup sono copie del database del server fatte prima degli aggiornamenti; il prossimo aggiornamento che modifica il database ne crea uno nuovo.',
  'storage.backupsDeleted': 'Liberati {size} occupati dai backup del database.',
  'storage.deleteBackupsFailed': 'Impossibile eliminare i backup. Riprova.',
  'storage.databaseTables': 'Tabelle del database del server',
  'storage.databaseTablesDescription':
    'Quanto occupano ogni tabella e i suoi indici. La misura richiede qualche istante.',
  'storage.databaseTablesLoading': 'Misurazione del database…',
  'storage.databaseTablesFailed': 'Impossibile misurare il database. Riprova.',
  'storage.databaseTablesRefresh': 'Misura di nuovo',
  'storage.databaseFile':
    'File del database {size}, di cui {free} è spazio libero lasciato da dati eliminati.',
  'storage.tableRows': { one: '{rows} riga', other: '{rows} righe' },
  'storage.tableData': 'dati {size}',
  'storage.tableIndexes': { one: '{count} indice {size}', other: '{count} indici {size}' },
  'storage.tableUnused': '{size} inutilizzati',
  'storage.field.DUPLICATE_DOWNLOAD_GRACE': 'Elimina le copie in più dopo',
  'storage.duplicateGraceDescription':
    'Quando un film o un episodio è stato scaricato più volte e una copia è completa, Miauwatch tiene la copia completa riprodotta per ultima ed elimina le altre quando nessuno le usa da così tanto tempo.',
  'storage.field.DOWNLOAD_ABANDONED_AFTER': 'Elimina i download non guardati dopo',
  'storage.abandonedDescription':
    'Un download viene eliminato quando nessuno ha riprodotto nessuno dei suoi titoli, o nessun episodio della sua serie, da così tanto tempo. I download dei titoli in una watchlist restano.',
  'storage.field.WATCH_ONCE_ABANDONED_HOURS': 'Elimina i download da guardare una volta dopo (ore)',
  'storage.watchOnceAbandonedDescription':
    'Un download da guardare una volta viene eliminato quando è finito, o quando nessuno lo riproduce da questo numero di ore.',
  'storage.field.SOURCE_FILES_ENGAGED': 'File torrent per i titoli in visione',
  'storage.field.SOURCE_FILES_NOT_STARTED': 'File torrent per i titoli non iniziati',
  'storage.field.SOURCE_FILES_UNLIKELY': 'File torrent per gli altri titoli',
  'storage.sourceFilesDescription.SOURCE_FILES_ENGAGED':
    'Quante delle fonti migliori conservano il file torrent per i film e gli episodi riprodotti negli ultimi 30 giorni e non ancora finiti, i prossimi episodi delle serie in visione e ciò che gli utenti hanno salvato nella loro watchlist. Le altre lo scaricano di nuovo quando vengono riprodotte, il che richiede qualche secondo.',
  'storage.sourceFilesDescription.SOURCE_FILES_NOT_STARTED':
    'Quante delle fonti migliori conservano il file torrent per i film e gli episodi che nessuno ha iniziato ma che qualcuno potrebbe guardare: quelli nelle liste, gli episodi successivi di una serie in visione e i titoli lasciati a metà da più di 30 giorni.',
  'storage.sourceFilesDescription.SOURCE_FILES_UNLIKELY':
    'Quante delle fonti migliori conservano il file torrent per tutti gli altri film ed episodi, compresi quelli già finiti. Imposta 0 per non conservarne nessuno.',
};
