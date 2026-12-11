import type { storage as english } from '../en/storage';
import type { Translation } from '../types';

export const storage: Translation<typeof english> = {
  'storage.kind.movie': 'Filmas',
  'storage.kind.episode': 'Serija',
  'storage.kind.anime': 'Anime',
  'storage.category.movie': 'Filmai',
  'storage.category.episode': 'Serijos',
  'storage.category.anime': 'Anime',
  'storage.category.unknown': 'Neatpažinti atsisiuntimai',
  'storage.category.remux': 'TV skirtos „remux“ kopijos',
  'storage.category.database': 'Duomenų bazės',
  'storage.category.other': 'Kiti duomenys',
  'storage.unavailable': 'Nepasiekiama',
  'storage.sort.size': 'Dydis (nuo didžiausio)',
  'storage.sort.name': 'Pavadinimas (pagal abėcėlę)',
  'storage.sort.type': 'Tipas',
  'storage.sort.progress': 'Atsisiuntimo eiga',
  'storage.sort.status': 'Būsena',
  'storage.status.active': 'Aktyvus',
  'storage.status.available_offline': 'Galima žiūrėti neprisijungus',
  'storage.status.local_only': 'Tik serveryje',
  'storage.status.inactive': 'Neaktyvus',
  'storage.status.unknown': 'Nežinoma',
  'storage.freeFailed': 'Nepavyko ištrinti atsisiuntimo. Pabandykite dar kartą.',
  'storage.seedingConfigured':
    '„Miauwatch“ dalijasi atsisiųstais failais tiek laiko, kiek nurodyta saugyklos nustatymuose. Paskui jie lieka tik serveryje.',
  'storage.seedingNone': '„Miauwatch“ nustoja dalytis failu iškart, kai jį atsisiunčia.',
  'storage.seedingFor':
    'Atsisiųstų failų dalijimosi trukmė: {duration}. Paskui jie lieka tik serveryje.',
  'storage.freed': 'Atlaisvinta vieta ({size}), kurią užėmė „{name}“.',
  'storage.title': 'Saugykla',
  'storage.description':
    'Čia matote, ką „Miauwatch“ saugo serveryje. Norėdami atlaisvinti vietos, ištrinkite atsisiuntimus.',
  'storage.back': 'Grįžti į pradžią',
  'storage.confirmTitle': 'Ištrinti „{name}“ atsisiuntimą?',
  'storage.confirmDescription':
    'Serveryje atsilaisvins {size}. Norėdami vėl žiūrėti, turėsite atsisiųsti iš naujo.',
  'storage.deleteDownload': 'Ištrinti atsisiuntimą',
  'storage.updating': 'Atnaujinami saugyklos duomenys…',
  'storage.loading': 'Įkeliami saugyklos duomenys…',
  'storage.refreshFailed':
    'Nepavyko atnaujinti saugyklos duomenų. Rodomi paskutiniai turimi duomenys.',
  'storage.loadFailed':
    'Nepavyko įkelti saugyklos duomenų. Patikrinkite ryšį ir bandykite dar kartą.',
  'storage.downloads': 'Atsisiuntimai',
  'storage.sortBy': 'Rikiuoti pagal',
  'storage.empty': 'Šiame serveryje nėra išsaugotų atsisiuntimų.',
  'storage.list': 'Atsisiųstas turinys',
  'storage.freeLabel': 'Ištrinti „{name}“ atsisiuntimą',
  'storage.beingWatched': 'Žiūrima',
  'storage.freeSpace': 'Ištrinti atsisiuntimą',
  'storage.legend':
    'Aktyvus. Atsisiuntimas nebaigtas, o „torrent“ šaltinis įkeltas. Neaktyvus. Atsisiuntimas nebaigtas, o „torrent“ šaltinis neįkeltas. Galima žiūrėti neprisijungus. Vaizdo įrašas atsisiųstas ir „Miauwatch“ dar gali įkelti jo „torrent“ šaltinį. Tik serveryje. Vaizdo įrašas lieka serveryje ir „Miauwatch“ jo „torrent“ šaltinio nebeįkels. {seeding}',
  'storage.videoComplete': 'Vaizdo įrašas atsiųstas',
  'storage.percentDownloaded': 'Atsiųsta {percent} %',
  'storage.currentlyWatched': 'Dabar žiūrima',
  'storage.reserved': 'Rezervuota: {size}',
  'storage.tvRemux': 'TV skirta „remux“ kopija: {size}',
  'storage.torrentLoadedUntil': '„Torrent“ šaltinis įkeltas iki {date}',
  'storage.torrentMayReloadUntil': '„Torrent“ šaltinį dar galima įkelti iki {date}',
  'storage.duration.day': {
    one: '{count} diena',
    few: '{count} dienos',
    many: '{count} dienos',
    other: '{count} dienų',
  },
  'storage.duration.hour': {
    one: '{count} valanda',
    few: '{count} valandos',
    many: '{count} valandos',
    other: '{count} valandų',
  },
  'storage.duration.minute': {
    one: '{count} minutė',
    few: '{count} minutės',
    many: '{count} minutės',
    other: '{count} minučių',
  },
  'storage.duration.second': {
    one: '{count} sekundė',
    few: '{count} sekundės',
    many: '{count} sekundės',
    other: '{count} sekundžių',
  },
  'storage.field.STORAGE_THRESHOLD': 'Saugyklos limitas',
  'storage.field.STORAGE_PLAYBACK_RESERVE': 'Vieta atkūrimui',
  'storage.field.CONTENT_SEED_DURATION_SECONDS': 'Dalijimasis po atsisiuntimo',
  'storage.field.DOWNLOAD_PATH': 'Atsisiuntimų aplankas',
  'storage.field.DOWNLOAD_PATH_EXCLUSIVE': 'Atsisiuntimų aplankas skirtas tik „Miauwatch“',
  'storage.field.STORAGE_PAD_FILE_SIZES': 'Iš anksto skirti vietos failams',
  'storage.seedDescription':
    'Pasirinkite, kiek laiko dalytis failu, kai jis atsisiųstas. Įveskite 0, kad dalijimasis baigtųsi iškart.',
  'storage.zeroLimit': 'Nustačius 0 limitą, „Miauwatch“ negalės išsaugoti atsisiuntimų.',
  'storage.limitOverDisk':
    'Limitas viršija „Miauwatch“ prieinamą vietą diske ({capacity}). Kai diskas prisipildys, atsisiuntimai sustos.',
  'storage.reserveTakesAll': 'Visa vieta skirta atkūrimui. „Miauwatch“ nieko nesiųs iš anksto.',
  'storage.settingsTitle': 'Saugyklos nustatymai',
  'storage.settingsDescription':
    'Nustatykite, kiek vietos gali naudoti „Miauwatch“, kiek jos palikti atkūrimui ir kiek laiko dalytis atsisiųstais failais. Pakeitimai įsigalioja be paleidimo iš naujo.',
  'storage.settingsLoading': 'Įkeliami saugyklos nustatymai…',
  'storage.settingsLoadFailed':
    'Nepavyko įkelti saugyklos nustatymų. Juos vis tiek galite pakeisti konfigūracijos puslapyje.',
  'storage.advanced': 'Išplėstiniai nustatymai',
  'storage.advancedDescription':
    'Pasirinkite atsisiuntimų aplanką ir nustatykite, kaip „Miauwatch“ į jį įrašo failus.',
  'storage.settingsActions': 'Saugyklos nustatymų veiksmai',
  'storage.saved': 'Saugyklos nustatymai išsaugoti.',
  'storage.saveFailed': 'Nepavyko išsaugoti saugyklos nustatymų. Pabandykite dar kartą.',
  'storage.diskUsage': 'Disko vietos naudojimas',
  'storage.storageUsage': 'Saugyklos naudojimas',
  'storage.usageUnavailable': 'Naudojimo duomenų nėra',
  'storage.limit': 'Limitas: {size}',
  'storage.notSaved': '(neišsaugota)',
  'storage.spaceByKind': 'Užimama vieta pagal failų tipą',
  'storage.free': 'Laisva',
  'storage.counts':
    'Iš galimų {limit} „Miauwatch“ jau naudoja arba rezervavo {charged}. Įskaičiuota ir vieta dar siunčiamiems failams.',
  'storage.aheadStop':
    'Išankstiniams atsisiuntimams „Miauwatch“ naudoja iki {size}. Likusi vieta skirta atkūrimui.',
  'storage.checkValues': 'Patikrinkite šias reikšmes: {keys}.',
  'storage.databases': 'Duomenų bazės',
  'storage.database.server': 'Serverio duomenų bazė',
  'storage.database.backups': {
    one: '{count} serverio duomenų bazės atsarginė kopija',
    few: '{count} serverio duomenų bazės atsarginės kopijos',
    other: '{count} serverio duomenų bazės atsarginių kopijų',
  },
  'storage.database.media-load': 'Atsisiuntimų duomenų bazė',
  'storage.databasesNote':
    'Juostoje laikoma, kad duomenų bazės saugomos tame pačiame diske kaip atsisiuntimai.',
  'storage.deleteBackups': 'Ištrinti atsargines kopijas',
  'storage.deleteBackupsTitle': {
    one: 'Ištrinti duomenų bazės atsarginę kopiją?',
    few: 'Ištrinti {count} duomenų bazės atsargines kopijas?',
    other: 'Ištrinti {count} duomenų bazės atsarginių kopijų?',
  },
  'storage.deleteBackupsDescription':
    'Bus atlaisvinta {size}. Atsarginės kopijos yra serverio duomenų bazės kopijos, padarytos prieš atnaujinimus; kitas duomenų bazę keičiantis atnaujinimas sukurs naują.',
  'storage.backupsDeleted': 'Atlaisvinta {size}, kurią užėmė duomenų bazės atsarginės kopijos.',
  'storage.deleteBackupsFailed': 'Nepavyko ištrinti atsarginių kopijų. Bandykite dar kartą.',
  'storage.databaseTables': 'Serverio duomenų bazės lentelės',
  'storage.databaseTablesDescription':
    'Kiek užima kiekviena lentelė ir jos indeksai. Matavimas trunka akimirką.',
  'storage.databaseTablesLoading': 'Matuojama duomenų bazė…',
  'storage.databaseTablesFailed': 'Nepavyko išmatuoti duomenų bazės. Bandykite dar kartą.',
  'storage.databaseTablesRefresh': 'Matuoti dar kartą',
  'storage.databaseFile':
    'Duomenų bazės failas {size}, iš jų {free} – laisva vieta, likusi ištrynus duomenis.',
  'storage.tableRows': { one: '{rows} eilutė', few: '{rows} eilutės', other: '{rows} eilučių' },
  'storage.tableData': 'duomenys {size}',
  'storage.tableIndexes': {
    one: '{count} indeksas {size}',
    few: '{count} indeksai {size}',
    other: '{count} indeksų {size}',
  },
  'storage.tableUnused': '{size} nenaudojama',
  'storage.field.DUPLICATE_DOWNLOAD_GRACE': 'Ištrinti papildomas kopijas po',
  'storage.duplicateGraceDescription':
    'Kai filmas ar serija atsisiųsti kelis kartus ir viena kopija yra baigta, Miauwatch palieka paskutinę žiūrėtą baigtą kopiją, o kitas ištrina, kai jų niekas nenaudojo tiek laiko.',
  'storage.field.DOWNLOAD_ABANDONED_AFTER': 'Ištrinti nežiūrimus atsisiuntimus po',
  'storage.abandonedDescription':
    'Atsisiuntimas ištrinamas, kai niekas tiek laiko nežiūrėjo nė vieno jo pavadinimo ar jo serialo serijos. Pavadinimų, esančių žiūrėjimo sąraše, atsisiuntimai lieka.',
  'storage.field.WATCH_ONCE_ABANDONED_HOURS':
    'Ištrinti vienkartinio žiūrėjimo atsisiuntimus po (valandų)',
  'storage.watchOnceAbandonedDescription':
    'Vienkartinio žiūrėjimo atsisiuntimas ištrinamas, kai jis baigtas arba kai niekas jo nežiūrėjo tiek valandų.',
  'storage.field.SOURCE_FILES_ENGAGED': '„Torrent“ failai žiūrimiems pavadinimams',
  'storage.field.SOURCE_FILES_NOT_STARTED': '„Torrent“ failai nepradėtiems pavadinimams',
  'storage.field.SOURCE_FILES_UNLIKELY': '„Torrent“ failai kitiems pavadinimams',
  'storage.sourceFilesDescription.SOURCE_FILES_ENGAGED':
    'Kiek geriausių šaltinių laiko savo „torrent“ failą filmams ir serijoms, kurie buvo paleisti per pastarąsias 30 dienų ir dar nebaigti žiūrėti, žiūrimų serialų kitoms serijoms ir tam, ką naudotojai išsaugojo savo norimų žiūrėti sąraše. Kiti jį atsisiunčia iš naujo, kai paleidžiami, o tai užtrunka kelias sekundes.',
  'storage.sourceFilesDescription.SOURCE_FILES_NOT_STARTED':
    'Kiek geriausių šaltinių laiko savo „torrent“ failą filmams ir serijoms, kurių niekas nepradėjo, bet kas nors gali pažiūrėti: esantiems sąrašuose, vėlesnėms žiūrimo serialo serijoms ir pavadinimams, nebaigtiems žiūrėti daugiau nei prieš 30 dienų.',
  'storage.sourceFilesDescription.SOURCE_FILES_UNLIKELY':
    'Kiek geriausių šaltinių laiko savo „torrent“ failą visiems kitiems filmams ir serijoms, įskaitant jau pažiūrėtus. Nustatykite 0, kad nebūtų laikomas nė vienas.',
};
