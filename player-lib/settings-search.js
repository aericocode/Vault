/* =========================================================================
   SETTINGS SEARCH - the search box at the top of the Settings menu.

   One index (SETTINGS_INDEX below): a line per setting with its page, its
   anchor, its name, a short description and extra words people might use.
   A new setting needs one line here plus data-sfind="<anchor>" on its row
   (settings.js toggleRow / numberRow / segRow add it from the key).

   Typing shows results grouped by page, best first, with the matched words
   marked. The keyboard shortcuts table (player-lib/shortcuts.js) is searched
   too; its rows jump to the Keyboard shortcuts page. Enter or a click goes
   to the page, scrolls to the setting and flashes it. Esc clears the box
   (an empty box lets Esc close Settings as before). Ctrl+F or / focuses the
   box, only while Settings is open; the ? window keeps its own keys.

   Hooks in settings.js: vaultSettingsSearchMount (modal built),
   vaultSettingsSearchReset (modal opened), and from there
   vaultSettingsSelect / vaultSettingsIsOpen.

   Each index line names the page its setting is on (player-lib/settings-kit.js
   SETTINGS_PAGES_MODERN).
   ========================================================================= */

/** The Settings pages, in menu order, with their names in plain words (settings-kit.js). */
const SETTINGS_SEARCH_PAGES = SETTINGS_PAGES_MODERN.flatMap(g => g.pages.map(p => ({ id: p.id, title: p.title })));

/**
 * Every setting on every page. id is the row's data-sfind value; page is the
 * page it is on.
 */
/* The few index lines that read differently on Windows follow the server's
   OS, like the Settings rows (player-lib/platform-words.js). Without that
   file loaded they read as on Windows. */
const settingsSearchOnWindows = () => typeof vaultServerPlatform !== 'function' || vaultServerPlatform() === 'win32';

const SETTINGS_INDEX = [
  // General, Privacy and security
  { page: 'privacy', id: 'privacyMode', label: 'Privacy mode',
    desc: 'Hide personal data on screen. Ctrl+Shift+H turns it on or off.',
    keywords: ['streaming', 'screen share', 'hide', 'blur', 'private'] },
  { page: 'privacy', id: 'privacyHide', label: 'Privacy mode: what to hide',
    desc: 'File paths, notes, note chips, saved searches, import folders, thumbnails, file names, My shares.',
    keywords: ['hide while on', 'blur thumbnails', 'streaming', 'screen share'] },
  { page: 'general', id: 'resumePlayback', label: 'Resume playback positions',
    desc: 'Go back to where you left off when you open a video or audio file again.',
    keywords: ['continue', 'seek', 'left off', 'position', 'where i left off'] },
  { page: 'general', id: 'restoreSession', label: 'Restore last session on open',
    desc: 'When Vault starts, open the last file you played, paused.',
    keywords: ['reopen', 'last file', 'startup', 'launch', 'session'] },
  { page: 'general', id: 'libraryLayout', label: 'Library layout',
    desc: 'Pages fill the screen with whole rows. Continuous scrolls freely.',
    keywords: ['pages', 'continuous', 'scroll', 'infinite', 'pagination', 'browsing'] },
  { page: 'general', id: 'theme', label: 'Theme',
    desc: 'Dark, Light or Match system, and the colors: six palettes or your own.',
    keywords: ['light mode', 'dark mode', 'brightness', 'colors', 'colours', 'palette', 'accent', 'highlight', 'custom', 'appearance'] },
  // The card size is the slider above the grid, outside Settings:
  // outside names that element (db-viewer.html); going there closes Settings.
  { page: 'general', id: 'cardSizeRange', outside: 'cardSizeRange', label: 'Card size',
    desc: 'The Size slider above the library grid. Drag it for smaller or bigger tiles.',
    keywords: ['tile size', 'thumbnail size', 'bigger', 'smaller', 'zoom', 'slider'] },
  { page: 'general', id: 'gamifyHidden', label: 'Show or hide the Obsession Score',
    desc: 'The score chip and its toasts. Scoring carries on in the background.',
    keywords: ['gamify', 'points', 'streak', 'level', 'achievements', 'flame'] },
  { page: 'general', id: 'hiddenTabs', label: 'Tabs',
    desc: 'Show, hide or reorder the tabs at the top: Collections, Faces, Editor, Games and Wall. Library always shows, first.',
    keywords: ['hide tab', 'show tab', 'tab order', 'reorder', 'move tab', 'header', 'games', 'wall', 'editor', 'faces', 'collections', 'menu'] },
  { page: 'general', id: 'aiScan', label: 'AI scan',
    desc: 'Off, On or Auto. Off never scans files with AI and never asks. Auto waits while something is playing.',
    keywords: ['ai', 'scan', 'tagging', 'lm studio', 'off', 'auto', 'analyse', 'analyze', 'describe', 'model'] },
  { page: 'general', id: 'instanceName', label: 'Instance name',
    desc: 'The page title and the word at the top left.',
    keywords: ['rename', 'title', 'second vault', 'this copy'] },
  { page: 'general', id: 'port', label: 'Port',
    desc: 'The port Vault runs on. Takes effect at the next launch.',
    keywords: ['address', 'url', 'localhost', 'network', '8765'] },
  { page: 'privacy', id: 'modelDownloads', label: 'AI model downloads',
    desc: 'Approve the one-time model downloads for subtitles, translation, speaker detection and face search.',
    keywords: ['download', 'consent', 'hugging face', 'whisper', 'offline', 'internet'] },
  { page: 'privacy', id: 'vaultSecurity', label: 'Vault security',
    desc: 'The vault password and how the library locks itself.',
    keywords: ['password', 'encrypt', 'encryption', 'lock', 'padlock'] },
  { page: 'privacy', id: 'vaultPassword', label: 'Vault password',
    desc: 'Set a password to encrypt the library, or change it.',
    keywords: ['password', 'encrypt', 'encryption', 'lock', 'change password', 'set password'] },
  { page: 'privacy', id: 'autolockMinutes', label: 'Auto-lock after',
    desc: 'Lock the vault after this many minutes with no activity. 0 means never.',
    keywords: ['password', 'lock', 'timeout', 'idle', 'security', 'minutes'] },

  // Library
  { page: 'library', id: 'dbFile', label: 'Library file',
    desc: 'Which database file this library uses, and where it is.',
    keywords: ['database', 'db', 'sqlite', 'path', 'location'] },
  // Watched folders (player-lib/watchers-ui.js)
  { page: 'library', id: 'watchFolders', label: 'Watched folders',
    desc: 'Folders Vault keeps an eye on. New files are added on their own, and files that disappear are marked Missing.',
    keywords: ['watch', 'monitor', 'auto import', 'automatic', 'sync', 'folder', 'new files', 'missing', 'drop folder', 'downloads'] },
  { page: 'library', id: 'watchPauseAll', label: 'Pause all watched folders',
    desc: 'Stop watching every folder until you resume, for example before a big reorganise.',
    keywords: ['watch', 'monitor', 'sync', 'pause', 'resume', 'stop', 'auto import'] },
  { page: 'library', id: 'watchCheckOnStart', label: 'Check for changes when Vault starts',
    desc: 'A quiet walk of every watched folder to catch what changed while Vault was closed.',
    keywords: ['watch', 'monitor', 'sync', 'startup', 'launch', 'catch up', 'scan', 'auto import'] },
  { page: 'library', id: 'thMake', label: 'Make thumbnails',
    desc: 'Off, for every file, or when shown. The small pictures on tiles, in the preview pane and on the Wall.',
    keywords: ['thumbnail', 'pictures', 'previews', 'disk', 'storage', 'space'] },
  { page: 'library', id: 'thKeep', label: 'Keep thumbnails',
    desc: 'When shown: keep them, keep up to a disk limit, or only while Vault is running.',
    keywords: ['disk', 'storage', 'space', 'limit', 'memory', 'cache', 'thumbnails'] },
  { page: 'library', id: 'th-inside', label: 'Use pictures already inside files',
    desc: 'Album art in music and the cover art some videos carry.',
    keywords: ['album art', 'cover', 'embedded', 'thumbnails'] },
  { page: 'library', id: 'th-hover', label: 'Hover preview frames',
    desc: 'Extra pictures for scrubbing when you hover a video tile.',
    keywords: ['scrub', 'hover', 'preview', 'thumbnails', 'disk', 'storage', 'space'] },
  { page: 'library', id: 'thSpace', label: 'Thumbnail space used and cleanup',
    desc: 'See how much space thumbnails take and delete saved ones.',
    keywords: ['disk', 'storage', 'space', 'delete', 'clean', 'cache', 'size', 'free up'] },
  { page: 'library', id: 'deleteMode', label: 'Delete mode',
    get desc() {
      return settingsSearchOnWindows()
        ? 'What the trash button does: soft to the trash folder, the Recycle Bin, or permanent.'
        : 'What the trash button does: soft to the trash folder, the System Trash, or permanent.';
    },
    keywords: ['trash', 'recycle bin', 'system trash', 'remove', 'erase', 'permanent'] },
  // Import from Stash (player-lib/stash-import.js)
  { page: 'library', id: 'stashImport', label: 'Import from Stash',
    desc: 'Bring your notes, tags, ratings, views, people, studios and groups over from Stash.',
    keywords: ['stash', 'stashapp', 'import', 'move', 'switch', 'migrate', 'transfer', 'tags', 'performers',
      'studios', 'ratings', 'o counter', 'groups', 'movies', 'saved filters', 'backup', 'sqlite'] },
  // Tidy up tags (player-lib/tag-tidy.js)
  { page: 'library', id: 'tagTidy', label: 'Tidy up tags',
    desc: 'Merge tags that mean the same thing, like beach and beaches.',
    keywords: ['tags', 'tidy', 'clean up', 'cleanup', 'merge', 'duplicate tags', 'spelling', 'plural', 'rename tag',
      'same tag', 'consistent'] },
  { page: 'library', id: 'mig-prefix', label: 'Quick move',
    desc: 'Moved your files to a new drive or folder? Change the start of their paths, no rescan.',
    keywords: ['relink', 'move', 'moved', 'migrate', 'drive', 'path', 'prefix', 'moved your files'] },
  { page: 'library', id: 'mig-auto', label: 'Deep search for moved files',
    desc: 'Finds renamed and shuffled files in a new folder and relinks them.',
    keywords: ['relink', 'move', 'moved', 'renamed', 'migrate', 'missing'] },
  { page: 'library', id: 'playbackCheck', label: 'Check playback support for all files',
    desc: 'Read the video and audio format of older files, so Vault knows which ones play.',
    keywords: ['codec', 'format', 'ffprobe', 'plays', 'compatibility'] },

  // Face search
  { page: 'faces', id: 'faces-enabled', label: 'Face search',
    desc: 'Click a face to see every file that person is in, or search with a photo.',
    keywords: ['faces', 'people', 'person', 'recognition'] },
  { page: 'faces', id: 'facesLibrary', label: 'Face search progress',
    desc: 'How many files are checked and people found. Check everything, pause or stop.',
    keywords: ['people', 'progress', 'queue', 'check all', 'faces'] },
  { page: 'faces', id: 'facesModel', label: 'Face model',
    desc: 'Standard or Best: how well people are told apart.',
    keywords: ['accuracy', 'recognition', 'faces', 'model'] },
  { page: 'faces', id: 'faces-autoIndex', label: 'Find faces in new imports automatically',
    desc: 'New photos and videos are checked for faces after they are added.',
    keywords: ['auto', 'import', 'faces', 'people'] },
  { page: 'faces', id: 'facesInterval', label: 'How closely to check videos',
    desc: 'Check a frame every few seconds. Closer finds more faces but takes longer.',
    keywords: ['frames', 'interval', 'seconds', 'accuracy', 'speed', 'faces'] },
  { page: 'faces', id: 'facesMaxFrames', label: 'Most frames per video',
    desc: 'Long videos spread these frames evenly.',
    keywords: ['frames', 'limit', 'faces'] },
  { page: 'faces', id: 'facesDelete', label: 'Delete all face data',
    desc: 'Remove every face Vault has found. Your photos and videos are not touched.',
    keywords: ['erase', 'reset', 'privacy', 'faces', 'people'] },

  // Share privately (player-lib/share-settings-ui.js)
  { page: 'sharing', id: 'sharing', label: 'Private sharing',
    desc: 'Share privately: pack files into a locked archive and upload it to gofile.io.',
    keywords: ['share', 'gofile', 'upload', 'send', 'private', 'archive', '7z', '7-zip'] },
  { page: 'sharing', id: 'shareEnabled', label: 'Turn on Share privately',
    desc: 'Off by default. Nothing is uploaded until you tick the box and press Upload.',
    keywords: ['share', 'gofile', 'upload', 'enable', 'on', 'off', 'send'] },
  { page: 'sharing', id: 'shareMyShares', label: 'My shares',
    desc: 'Every upload Vault made for you: copy the link and password, open it, delete it.',
    keywords: ['share', 'gofile', 'upload', 'list', 'links', 'delete', 'history'] },
  { page: 'sharing', id: 'sharePasswordChoice', label: 'Password for a new share',
    desc: 'A new random password each time, or your saved password.',
    keywords: ['share', 'gofile', 'upload', 'password', 'random', 'saved'] },
  { page: 'sharing', id: 'shareDeleteAfter', label: 'Delete from gofile after',
    desc: '7 days, 1 day, 30 days, or never.',
    keywords: ['share', 'gofile', 'upload', 'expiry', 'expire', 'timer', 'days', 'auto delete'] },
  { page: 'sharing', id: 'shareSplit', label: 'Split big archives into parts',
    desc: '2 GB parts unless you pick another size.',
    keywords: ['share', 'gofile', 'upload', 'split', 'parts', 'size', 'volume'] },
  { page: 'sharing', id: 'shareSavedPassword', label: 'Saved share password',
    desc: 'Show or change the password Vault offers for new shares.',
    keywords: ['share', 'gofile', 'upload', 'password', 'saved', 'change', 'show'] },
  { page: 'sharing', id: 'shareAfterPack', label: 'When packing is done',
    desc: 'Wait for me to check the packed archive, or upload it on its own.',
    keywords: ['share', 'gofile', 'upload', 'pack', 'packing', 'automatic', 'auto', 'background', 'check', 'wait'] },
  { page: 'sharing', id: 'shareCustomPart', label: 'Custom part size',
    desc: 'Any part size from 50 MB to 16 GB, when Custom size is picked.',
    keywords: ['share', 'gofile', 'upload', 'split', 'parts', 'size', 'mb', 'gb'] },
  { page: 'sharing', id: 'shareKeepLocal', label: 'Keep the packed archive after upload',
    desc: 'Leave the packed archive on this computer.',
    keywords: ['share', 'gofile', 'upload', 'keep', 'archive', 'local', 'disk'] },
  { page: 'sharing', id: 'shareOnPartFail', label: 'If a part fails',
    desc: 'Try 3 more times and then ask, or ask straight away.',
    keywords: ['share', 'gofile', 'upload', 'retry', 'fail', 'error', 'part'] },
  { page: 'sharing', id: 'shareAccount', label: 'gofile guest account',
    desc: 'New one each time Vault starts, one per share, or the same one.',
    keywords: ['share', 'gofile', 'upload', 'account', 'guest', 'token'] },
  { page: 'sharing', id: 'shareCopyFormat', label: 'Copy format',
    desc: 'What Copy as block puts on the clipboard: link, code, password, name.',
    keywords: ['share', 'gofile', 'upload', 'copy', 'format', 'clipboard', 'block', 'template'] },
  // People packs (player-lib/peoplepack.js)
  { page: 'sharing', id: 'peoplePacks', label: 'People packs',
    desc: 'Make a locked file of names, studios and face fingerprints for a friend, open one they gave you, or take a pack out again.',
    keywords: ['people pack', 'share people', 'share studios', 'names', 'performers', 'creators', 'models', 'studios',
      'import', 'export', 'vaultpeople', 'friend', 'take out', 'undo', 'face fingerprints', 'fingerprints',
      'remove imported fingerprints'] },
  { page: 'sharing', id: 'shareRememberPasswords', label: 'Remember passwords of past shares',
    desc: 'Turning it off deletes the stored passwords.',
    keywords: ['share', 'gofile', 'upload', 'password', 'remember', 'forget'] },
  { page: 'sharing', id: 'shareRememberFiles', label: 'Remember which files were in each share',
    desc: 'Turning it off deletes the stored file lists.',
    keywords: ['share', 'gofile', 'upload', 'files', 'remember', 'forget', 'list'] },
  { page: 'sharing', id: 'shareHideInPrivacy', label: 'Hide My shares in privacy mode',
    desc: 'Blur My shares, the share list under the Activity button and the share window file list.',
    keywords: ['share', 'gofile', 'upload', 'privacy', 'hide', 'blur', 'streaming'] },
  { page: 'sharing', id: 'shareReset', label: 'Share privately: back to the defaults',
    desc: 'Every share choice back to its default. The on or off switch stays.',
    keywords: ['share', 'gofile', 'upload', 'reset', 'defaults', 'restore'] },
  // Stage, the window shared in Discord (player-lib/stage-settings-ui.js)
  { page: 'stage', id: 'stagePlayer', label: 'Player: mpv or Basic',
    get desc() {
      return 'Which Stage opens: mpv (the full Stage) or Basic (picture-in-picture, no extra program). '
        + (settingsSearchOnWindows() ? 'Choose mpv.exe if Vault does not find it.' : 'Choose the mpv program if Vault does not find it.');
    },
    keywords: ['stage', 'mpv', 'player', 'basic', 'picture-in-picture', 'pip', 'path', 'program', 'discord'] },
  { page: 'stage', id: 'stagePicture', label: 'On the Stage picture',
    desc: 'What Stage draws on the picture: the name, the time, the progress line, the countdown, subtitles, or nothing at all. Full Stage only.',
    keywords: ['stage', 'overlay', 'osd', 'name', 'title', 'time', 'time left', 'elapsed', 'length', 'duration', 'progress', 'line', 'countdown', 'subtitles', 'nothing', 'hide', 'clean', 'ui', 'discord', 'stream'] },
  { page: 'stage', id: 'stageSubtitles', label: 'Subtitles on Stage',
    desc: 'The Subtitles pill in Show on the Stage picture: a file\'s subtitles on Stage, so viewers see them too. For every file or other languages only, from Vault or built into the file, in the size, place and look you pick. mpv Stage only.',
    keywords: ['stage', 'subtitles', 'subs', 'captions', 'cc', 'translation', 'english', 'language', 'languages', 'other', 'foreign', 'speaker', 'colors', 'box', 'outline', 'size', 'discord', 'stream'] },
  { page: 'stage', id: 'stagePictureWhen', label: 'When the name, time and line appear on Stage, and what stays on',
    desc: 'Appear as a file starts or when the mouse moves over Stage. Keep the time or the progress line on after, while the file plays. A preview shows each moment.',
    keywords: ['stage', 'when', 'appear', 'start', 'always', 'stay', 'keep', 'rest', 'mouse', 'hover', 'move', 'seconds', 'fade', 'name', 'time', 'line', 'progress', 'preview'] },
  { page: 'stage', id: 'stageShowName', label: 'Show the name as a file opens',
    desc: 'In the player: the name of the file with the time left, for a few seconds.',
    keywords: ['title', 'name', 'card', 'time left', 'remaining', 'progress', 'player'] },
  { page: 'stage', id: 'stageProgressAlways', label: 'Always show the progress line',
    desc: 'Keep the pink line along the top of each video on the Wall. The name and time left still fade.',
    keywords: ['progress', 'line', 'bar', 'pink', 'position', 'time left', 'remaining', 'wall', 'always'] },
  { page: 'stage', id: 'stageWarnings', label: 'Warnings before the end',
    desc: 'A short message on Stage, like 10 minutes left, at the minutes you list before the list ends. mpv Stage only.',
    keywords: ['stage', 'warning', 'warnings', 'minutes', 'left', 'end', 'countdown', 'timer', 'reminder', 'stream', 'mpv'] },
  { page: 'stage', id: 'stageCountdown', label: 'Countdown to the end',
    desc: 'A clock on Stage that counts down the last minutes of the list. mpv Stage only.',
    keywords: ['stage', 'countdown', 'timer', 'clock', 'time left', 'remaining', 'end', 'stream', 'mpv'] },
  { page: 'stage', id: 'stageCountdownLook', label: 'Countdown corner and size',
    desc: 'Where the countdown and warnings show on Stage, and how big.',
    keywords: ['stage', 'countdown', 'corner', 'position', 'size', 'overlay', 'timer'] },
  { page: 'stage', id: 'stageWindowName', label: 'Window name',
    desc: 'What Discord lists in its share window, and may show on the stream.',
    keywords: ['stage', 'discord', 'title', 'window', 'share', 'stream'] },
  { page: 'stage', id: 'stageImageSeconds', label: 'Show pictures for',
    desc: 'How long a picture stays on Stage. GIFs play at least one full loop.',
    keywords: ['stage', 'pictures', 'images', 'gif', 'seconds', 'slideshow'] },
  { page: 'stage', id: 'stageCursor', label: 'Hide the cursor',
    desc: 'The cursor hides after it stops moving over Stage.',
    keywords: ['stage', 'cursor', 'mouse', 'pointer'] },
  { page: 'stage', id: 'stageOpenSize', label: 'Size when Stage opens',
    desc: 'Free size, or exactly 720p, 1080p or 1440p for the picture.',
    keywords: ['stage', 'size', '720p', '1080p', '1440p', 'resolution', 'window'] },
  { page: 'stage', id: 'stageMuteVault', label: 'Mute Vault while Stage is open',
    desc: 'So viewers do not hear the file twice.',
    keywords: ['stage', 'mute', 'sound', 'audio', 'discord'] },
  { page: 'stage', id: 'stageSetLog', label: 'Set log',
    desc: 'What Stage played, with the times. The last 20 sets are kept.',
    keywords: ['stage', 'log', 'history', 'played', 'set', 'setlist', 'chapters', 'vod', 'what was that'] },
  { page: 'stage', id: 'stageTips', label: 'Show the Stage tips again',
    desc: 'How to share Stage in Discord. They show once, the next time Stage opens.',
    keywords: ['stage', 'tips', 'help', 'discord', 'again', 'once', 'opens'] },
  // Flow (player-lib/flow.js) and Even out loudness, on the Stage page too
  { page: 'stage', id: 'stageEvenLoudness', label: 'Even out loudness on Stage',
    desc: 'Quiet files are turned up and loud ones down, so viewers do not reach for the volume. mpv Stage only.',
    keywords: ['stage', 'loudness', 'volume', 'normalize', 'normalise', 'level', 'lufs', 'replaygain', 'quiet', 'loud'] },
  { page: 'stage', id: 'stageHwDecoding', label: 'Hardware decoding',
    desc: 'The graphics card decodes videos on Stage. Turn it off if Stage shows a green line along an edge. mpv Stage only, from the next open.',
    keywords: ['stage', 'hardware', 'decoding', 'hwdec', 'gpu', 'graphics', 'green', 'line', 'edge', 'mpv'] },
  { page: 'stage', id: 'stageFlowMeasure', label: 'Measure for Flow',
    desc: 'When Vault listens to files for Flow order: only when you use Flow, new files too, or the whole library now.',
    keywords: ['flow', 'measure', 'tempo', 'bpm', 'energy', 'music', 'order', 'playlist', 'analyse', 'analyze'] },
  { page: 'stage', id: 'stageFlowEdges', label: 'Ignore calm intros and credits',
    desc: 'When Flow orders files, look past a quiet start or end. Playback is not changed.',
    keywords: ['flow', 'intro', 'outro', 'credits', 'calm', 'quiet', 'skip', 'ignore', 'start', 'end', 'order'] },
  { page: 'stage', id: 'stageFlowShuffle', label: 'Flow shuffle',
    desc: 'A collection’s Shuffle lines files up so each one tends to flow into the next, instead of pure random. It still mixes things up.',
    keywords: ['flow', 'shuffle', 'random', 'tempo', 'bpm', 'energy', 'collection'] },
  // Stream tags (player-lib/stream-tags-settings.js), on the Stage page too
  { page: 'stage', id: 'stageLanes', label: 'Lanes and stream tags',
    desc: 'Your own labels for files in a stream set, like Opener or Closer: lanes, tags, colours, keys and where Flow order puts them.',
    keywords: ['stream', 'tags', 'lanes', 'role', 'mood', 'opener', 'closer', 'centerpiece', 'label', 'keys', 'hotkey', 'place', 'flow'] },
  // Settings › Toys (player-lib/toys-settings-ui.js): the toys for the player and for Stage
  { page: 'toys', id: 'toysLovense', label: 'Lovense Remote',
    desc: 'Is a toy connected? Open toy setup goes to the toy button at the top right of Vault, where it is connected.',
    keywords: ['toy', 'toys', 'lovense', 'remote', 'connect', 'disconnect', 'address', 'ip', 'device', 'vibe'] },
  { page: 'toys', id: 'toysYours', label: 'Your toys',
    desc: 'Each toy keeps its own motors and strength. Pick the one that follows the beats, or forget one.',
    keywords: ['toy', 'toys', 'lovense', 'motors', 'motor', 'strength', 'vibrate', 'rotate', 'in use', 'forget', 'device'] },
  { page: 'toys', id: 'toysFeel', label: 'Feel',
    desc: 'Energy keeps a soft hum between beats. Pulse gives one short hit on each beat. The same for every toy.',
    keywords: ['toy', 'lovense', 'energy', 'pulse', 'mode', 'feel', 'beats'] },
  { page: 'toys', id: 'toysTiming', label: 'Timing and Test the toy',
    desc: 'How early each change is sent, so the toy is on the beat, and a short test buzz.',
    keywords: ['toy', 'lovense', 'lead', 'latency', 'late', 'early', 'delay', 'test', 'buzz', 'ms'] },
  { page: 'toys', id: 'toysFollow', label: 'Follow the beats on Stage',
    desc: 'While Stage plays, Vault itself talks to Lovense Remote, so the toy keeps going when this tab is in the background. Full Stage only.',
    keywords: ['stage', 'toy', 'lovense', 'vibe', 'vibrate', 'vibration', 'beats', 'beat', 'music', 'sync', 'background'] },

  // Keyboard shortcuts (its rows are searched from shortcuts.js as well)
  { page: 'shortcuts', id: 'shortcutsList', label: 'Keyboard shortcuts',
    desc: 'Every key Vault answers to. Press ? anywhere to see them.',
    keywords: ['keys', 'hotkeys', 'keyboard'] },

  // Guides
  { page: 'guides', id: 'guide-ai-scanning', label: 'Guide: AI scanning',
    desc: 'Describe, tag and title your media with a local vision model.',
    keywords: ['lm studio', 'ollama', 'vision model', 'scan', 'tags'] },
  { page: 'guides', id: 'guide-semantic-search', label: 'Guide: Semantic search',
    desc: 'Find media by meaning instead of exact words.',
    keywords: ['meaning', 'embedding', 'search'] },
  { page: 'guides', id: 'guide-music-id', label: 'Guide: Music ID',
    desc: 'Name the songs inside your files by fingerprinting them.',
    keywords: ['fingerprint', 'songs', 'chromaprint', 'music'] },
  { page: 'guides', id: 'guide-beat-bar', label: 'Guide: Beat bar',
    desc: 'A beat overlay for videos, synced to playback.',
    keywords: ['beat', 'rhythm', 'visualizer'] },
  { page: 'guides', id: 'guide-subtitles', label: 'Guide: Subtitles',
    desc: 'Make subtitles and transcripts with a local tool, with translation.',
    keywords: ['transcription', 'captions', 'translate', 'whisper'] },
  { page: 'guides', id: 'guide-games', label: 'Guide: Games',
    desc: 'Reel Order and Frame Fit, made from your videos.',
    keywords: ['reel order', 'frame fit', 'puzzle', 'jigsaw'] },
  { page: 'guides', id: 'guide-obsession-score', label: 'Guide: Obsession Score',
    desc: 'Points, streaks, levels and achievements, all offline.',
    keywords: ['gamify', 'points', 'streak', 'level'] },
  { page: 'guides', id: 'guide-encryption', label: 'Guide: Encryption',
    desc: 'Set a database password and lock the library.',
    keywords: ['password', 'lock', 'encrypt', 'security'] },

  // Models
  { page: 'models', id: 'scanModel', label: 'Scan model',
    desc: 'The model Vault uses to analyse new files, picked from the models LM Studio has on disk.',
    keywords: ['vision model', 'ai scan', 'lm studio', 'analyse', 'analyze', 'default model', 'which model'] },
  { page: 'models', id: 'scanWhenNotLoaded', label: 'When the scan model is not loaded',
    desc: 'Load it if there is room on the GPU, wait until you load it, or always load it.',
    keywords: ['load model', 'auto load', 'vram', 'gpu memory', 'waiting', 'not loaded', 'lms'] },
  { page: 'models', id: 'scanGpuFree', label: 'Only scan watched folders when the GPU is free',
    desc: 'Watched folder files wait while any other model is loaded.',
    keywords: ['watch', 'folder watchers', 'gpu busy', 'text model', 'wait'] },
  { page: 'models', id: 'scanUnloadIdle', label: 'Unload the scan model after',
    desc: 'Free GPU memory once the queue has been idle. Only a copy Vault loaded itself.',
    keywords: ['unload', 'idle', 'eject', 'free vram', 'gpu memory', 'timeout'] },
  { page: 'models', id: 'modelTable', label: 'Model recommendations by GPU size',
    desc: 'Which vision model to load for your graphics card.',
    keywords: ['vram', 'gpu', 'graphics card', 'lm studio', 'vision model', 'whisper', 'quant'] },

  // Seed packs
  { page: 'seedpacks', id: 'seedpacks', label: 'Song seed packs',
    desc: 'Import song references without the audio, then open them in the Editor.',
    keywords: ['songs', 'music id', 'import', 'fingerprints'] },

  // AI servers
  { page: 'servers', id: 'backendInstances', label: 'Loaded models',
    desc: 'What LM Studio has loaded right now, and which copies scans use.',
    keywords: ['lm studio', 'models', 'gpu', 'instances', 'loaded', 'backend', 'ai servers'] },
  { page: 'servers', id: 'scanWorkers', label: 'Scans at once, per copy',
    desc: 'How many files each loaded model scans at once.',
    keywords: ['parallel', 'concurrency', 'speed', 'threads', 'scan', 'backend', 'workers', 'instances'] },
  { page: 'servers', id: 'backendModel', label: 'Model for scans',
    desc: 'Auto uses whatever is loaded, or pick one model family.',
    keywords: ['vision model', 'family', 'choose model', 'scan', 'backend'] },
  { page: 'servers', id: 'backendAiServer', label: 'AI server',
    desc: 'Where scans go: LM Studio, Ollama or vLLM on this PC.',
    keywords: ['lm studio', 'ollama', 'vllm', 'endpoint', 'url', 'address', 'backend', 'ai servers'] },
  { page: 'servers', id: 'backendAdvanced', label: 'Advanced: AI servers',
    desc: 'Add a second machine or another program, and test a server.',
    keywords: ['endpoint', 'network', 'remote', 'ollama', 'url', 'lm_studio_urls', 'backend'] },

  // About
  { page: 'about', id: 'about', label: 'About Vault',
    desc: 'Version, license and links.',
    keywords: ['version', 'license', 'github', 'ko-fi', 'donate', 'support'] },
  { page: 'about', id: 'aboutUpdate', label: 'Check for updates',
    desc: 'Compare your version with the latest one on GitHub.',
    keywords: ['update', 'version', 'new version', 'upgrade'] },
  { page: 'about', id: 'setupNotices', label: 'Setup notices',
    desc: 'Show again the setup notices you hid with "Don\'t show again".',
    keywords: ['ffmpeg', 'missing tools', 'banner', 'hidden', 'notice'] },
  { page: 'about', id: 'diagnostics', label: 'Copy diagnostics',
    desc: 'Copy your version, system, graphics card and helper programs for a bug report.',
    keywords: ['bug', 'report', 'support', 'debug', 'system info', 'linux', 'discord', 'help'] },
];

/** How many keyboard shortcut rows show before "Show all". */
const SETTINGS_SEARCH_SHORTCUT_LIMIT = 6;

/* ── Matching ─────────────────────────────────────────────────────────── */

function settingsSearchWords(query) {
  return String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * How well one entry matches every word (null: some word is not there).
 * A word in the name counts most (more at the start of a word), then the
 * description, then the extra words. related: the extra words that matched
 * a query word found nowhere else, shown so the result makes sense.
 */
function settingsSearchScore(entry, words) {
  if (!words.length) return null;
  const label = entry.label.toLowerCase();
  const desc = (entry.desc || '').toLowerCase();
  const kws = (entry.keywords || []).map(k => k.toLowerCase());
  let score = 0;
  const related = [];
  for (const w of words) {
    const atStart = new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(label);
    if (label.includes(w)) { score += atStart ? 6 : 4; continue; }
    if (desc.includes(w)) { score += 2; continue; }
    const kw = kws.find(k => k.includes(w));
    if (kw) { score += 1; if (!related.includes(kw)) related.push(kw); continue; }
    return null;
  }
  return { score, related };
}

/** A keyboard shortcut row as a result: its words, its keys and its group. */
function settingsSearchShortcutItem(row) {
  const keyText = row.keys.map(alt => (Array.isArray(alt) ? alt : [alt])
    .map(k => (k === 'click' ? 'click' : (typeof shortcutKeyLabel === 'function' ? shortcutKeyLabel(k) : k)))
    .join('+')).join(' or ');
  const group = (typeof SHORTCUT_GROUPS !== 'undefined' && SHORTCUT_GROUPS.find(g => g.id === row.ctx)) || null;
  return {
    page: 'shortcuts',
    id: `sk-${(typeof shortcutsAll === 'function' ? shortcutsAll() : SHORTCUTS).indexOf(row)}`,
    label: row.desc,
    desc: `${keyText}${group ? ` · ${group.title}` : ''}`,
    shortcut: true,
  };
}

/**
 * The results for a query: groups in the order of their best match (menu
 * order breaks ties), each with its items best first. The shortcuts group lists its first few rows; more says how many it left out.
 */
function settingsSearch(query, opts = {}) {
  const words = settingsSearchWords(query);
  if (!words.length) return [];
  const limit = opts.shortcutLimit == null ? SETTINGS_SEARCH_SHORTCUT_LIMIT : opts.shortcutLimit;
  const byPage = new Map();
  const add = (item, m) => {
    if (!byPage.has(item.page)) byPage.set(item.page, []);
    byPage.get(item.page).push({ item, score: m.score, related: m.related });
  };
  for (const e of SETTINGS_INDEX) {
    const m = settingsSearchScore(e, words);
    if (m) add(e, m);
  }
  let more = 0;
  if (typeof SHORTCUTS !== 'undefined' && typeof shortcutsFilter === 'function') {
    // shortcuts.js decides what a row matches (its words, keys and group), as
    // the ? window and the Keyboard shortcuts page do.
    const rows = shortcutsFilter(typeof shortcutsAll === 'function' ? shortcutsAll() : SHORTCUTS, query);
    rows.slice(0, limit).forEach(r => {
      const item = settingsSearchShortcutItem(r);
      add(item, settingsSearchScore(item, words) || { score: 1, related: [] });
    });
    more = Math.max(0, rows.length - limit);
  }
  const pages = SETTINGS_SEARCH_PAGES;
  const order = pages.map(p => p.id);
  return [...byPage.entries()]
    .map(([page, items]) => {
      // Within a page: best first; the shortcut rows keep the table's order
      // after the page's own entries.
      items.sort((a, b) => (a.item.shortcut === b.item.shortcut ? b.score - a.score : a.item.shortcut ? 1 : -1));
      return {
        page,
        title: (pages.find(p => p.id === page) || { title: page }).title,
        items,
        best: Math.max(...items.filter(i => !i.item.shortcut).map(i => i.score), 0),
        more: page === 'shortcuts' ? more : 0,
      };
    })
    .sort((a, b) => b.best - a.best || order.indexOf(a.page) - order.indexOf(b.page));
}

function settingsSearchEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Text with every query word marked (<mark>), escaped. */
function settingsSearchMark(text, words) {
  const s = String(text || '');
  const lower = s.toLowerCase();
  const spans = [];
  for (const w of words) {
    let i = lower.indexOf(w);
    while (w && i >= 0) { spans.push([i, i + w.length]); i = lower.indexOf(w, i + w.length); }
  }
  spans.sort((a, b) => a[0] - b[0]);
  let out = '', at = 0;
  for (const [a, b] of spans) {
    if (b <= at) continue;
    const from = Math.max(a, at);
    out += settingsSearchEsc(s.slice(at, from)) + `<mark>${settingsSearchEsc(s.slice(from, b))}</mark>`;
    at = b;
  }
  return out + settingsSearchEsc(s.slice(at));
}

/** Where a result goes: "page|anchor" in Settings, or "@id" for a control
    outside it (the library Size slider). */
function settingsSearchTarget(item) {
  return item.outside ? `@${item.outside}` : `${item.page}|${item.id}`;
}

/** The results panel for a query: a listbox of options, grouped by page.
    Items carry data-sfind-go (settingsSearchTarget). */
function settingsSearchResultsHtml(groups, query) {
  const words = settingsSearchWords(query);
  if (!groups.length) {
    return `<p class="sfind-empty">No settings match "${settingsSearchEsc(String(query).trim())}".</p>`;
  }
  let n = 0;
  return groups.map(g => `
    <section class="sfind-group" role="group" aria-label="${settingsSearchEsc(g.title)}">
      <h3 class="settings-h sfind-gh" aria-hidden="true">${settingsSearchEsc(g.title)}</h3>
      ${g.items.map(({ item, related }) => `
        <button type="button" class="sfind-item${item.shortcut ? ' sfind-sk' : ''}" role="option" id="sfindOpt${n++}"
                aria-selected="false" tabindex="-1" data-sfind-go="${settingsSearchEsc(settingsSearchTarget(item))}">
          <span class="sfind-text">
            <span class="sfind-label">${settingsSearchMark(item.label, words)}</span>
            <span class="sfind-desc">${settingsSearchMark(item.desc, words)}</span>
            ${related.length ? `<span class="sfind-rel">Also matches: ${settingsSearchMark(related.join(', '), words)}</span>` : ''}
          </span>
          <span class="sfind-go">Go to it<kbd class="sfind-enter" aria-hidden="true">Enter</kbd></span>
        </button>`).join('')}
      ${g.more ? `<button type="button" class="sfind-item sfind-more" role="option" id="sfindOpt${n++}" aria-selected="false"
                tabindex="-1" data-sfind-all="${settingsSearchEsc(String(query).trim())}">Show all ${g.items.filter(i => i.item.shortcut).length + g.more} shortcuts</button>` : ''}
    </section>`).join('');
}

/** What takes focus on the row you land on: a field only, never a button,
    so a held Enter cannot press Delete, Check for updates or anything else
    the row carries. null: just scroll and flash. */
const SETTINGS_SEARCH_FIELD = 'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]), select, textarea';
function settingsSearchFocusTarget(el) {
  if (!el) return null;
  const c = el.matches(SETTINGS_SEARCH_FIELD) ? el : el.querySelector(SETTINGS_SEARCH_FIELD);
  return c && !c.disabled ? c : null;
}

/* ── The box ──────────────────────────────────────────────────────────── */

(function () {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.addEventListener) return;

  const $input = () => document.getElementById('settingsSearch');
  const $results = () => document.getElementById('settingsResults');
  const $body = () => document.getElementById('settingsBody');
  let active = 0;
  let goSeq = 0;      // a newer jump (or a new search) cancels a pending one

  function items() { const r = $results(); return r ? [...r.querySelectorAll('.sfind-item')] : []; }

  function setActive(i) {
    const list = items();
    if (!list.length) return;
    active = (i + list.length) % list.length;
    list.forEach((el, n) => {
      el.classList.toggle('is-active', n === active);
      el.setAttribute('aria-selected', n === active ? 'true' : 'false');
    });
    list[active].scrollIntoView({ block: 'nearest' });
    $input()?.setAttribute('aria-activedescendant', list[active].id);
  }

  function show(on) {
    const r = $results(), b = $body(), input = $input();
    if (r) r.hidden = !on;
    if (b) b.hidden = on;
    if (input) {
      input.setAttribute('aria-expanded', on ? 'true' : 'false');
      if (!on) input.removeAttribute('aria-activedescendant');
    }
  }

  function run() {
    const input = $input(), r = $results();
    if (!input || !r) return;
    goSeq++;
    const q = input.value;
    if (!q.trim()) { show(false); return; }
    r.innerHTML = settingsSearchResultsHtml(settingsSearch(q), q);
    r.scrollTop = 0;
    show(true);
    active = 0;
    if (items().length) setActive(0);
    else $input()?.removeAttribute('aria-activedescendant');
  }

  function clear() {
    goSeq++;
    const input = $input();
    if (input) input.value = '';
    show(false);
  }

  const visible = (el) => !!el && el.getClientRects().length > 0;

  /** The row to show for an anchor that is hidden right now (its group is
      folded away): the nearest one above it. */
  function fallbackFor(el, body) {
    const all = [...body.querySelectorAll('[data-sfind]')];
    const i = el ? all.indexOf(el) : -1;
    for (let n = (i < 0 ? all.length : i) - 1; n >= 0; n--) if (visible(all[n])) return all[n];
    return all.find(visible) || null;
  }

  function flash(el) {
    el.classList.remove('sfind-flash');
    void el.offsetWidth;   // restart the animation on a second visit
    el.classList.add('sfind-flash');
    setTimeout(() => el.classList.remove('sfind-flash'), 2200);
  }

  function reveal(anchor, seq, tries = 0) {
    const body = $body();
    if (!body || seq !== goSeq) return;
    let el = body.querySelector(`[data-sfind="${anchor.replace(/["\\]/g, '\\$&')}"]`);
    const det = el && (el.tagName === 'DETAILS' ? el : el.closest('details'));
    if (det) det.open = true;
    // On a tab that is not picked (Settings › Stage): pick it.
    const panel = el && !visible(el) ? el.closest('[role="tabpanel"][hidden][id]') : null;
    const tab = panel && body.querySelector(`[role="tab"][aria-controls="${panel.id}"]`);
    if (tab) tab.click();
    // Folded behind a "show more" button (Deep search): unfold it.
    const fold = el && !visible(el) ? el.closest('[hidden][id]') : null;
    const opener = fold && body.querySelector(`[aria-controls="${fold.id}"][aria-expanded="false"]`);
    if (opener) opener.click();
    // Some rows fill in once the server answers (setup notices, face search):
    // give them a moment before settling for the row above.
    if (!visible(el) && tries < 8) { setTimeout(() => reveal(anchor, seq, tries + 1), 100); return; }
    // The row above stands in, but only to be seen: its own field is a
    // different setting, so nothing takes focus then.
    const standIn = !visible(el);
    if (standIn) el = fallbackFor(el, body);
    if (!el) return;
    const smooth = !(typeof prefersReducedMotion === 'function' && prefersReducedMotion());
    el.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
    flash(el);
    // Inside a dialog the result itself takes focus when it is a button
    // (Pause all), so the dialog's own first field does not keep it.
    const inDialog = !standIn && el.closest('.settings-dlg-ov') && el.matches('button:not([disabled])');
    const control = standIn ? null : (inDialog ? el : settingsSearchFocusTarget(el));
    if (control && visible(control)) {
      try { control.focus({ preventScroll: true }); } catch {}
    }
  }

  /** A control outside Settings (the library Size slider): close Settings,
      show the Library, and flash and focus it there. */
  function goOutside(id) {
    clear();
    window.vaultCloseSettings?.();
    if (typeof currentTab !== 'undefined' && currentTab !== 'library' && typeof switchTab === 'function') switchTab('library');
    const el = document.getElementById(id);
    if (!el) return;
    const box = el.closest('.card-size-control') || el;
    const smooth = !(typeof prefersReducedMotion === 'function' && prefersReducedMotion());
    box.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
    flash(box);
    const control = settingsSearchFocusTarget(el);
    if (control) { try { control.focus({ preventScroll: true }); } catch {} }
  }

  function go(target) {
    if (String(target).startsWith('@')) { goOutside(String(target).slice(1)); return; }
    const [page, anchor] = String(target).split('|');
    clear();
    window.vaultSettingsSelect?.(page);
    const seq = ++goSeq;
    // selectSection renders the page synchronously, so the anchor is there now.
    if (anchor) reveal(anchor, seq);
  }

  /** "Show all N shortcuts": the Keyboard shortcuts page, its own box filled in. */
  function showAllShortcuts(query) {
    clear();
    window.vaultSettingsSelect?.('shortcuts');
    const box = document.getElementById('skSettingsSearch');
    if (!box) return;
    box.value = query;
    box.dispatchEvent(new Event('input'));
    box.focus();
  }

  function mount() {
    const nav = document.getElementById('settingsNav');
    const body = $body();
    if (!nav || !body || $input()) return;
    const ic = typeof vaultIconSwap === 'function' ? vaultIconSwap('🔍', 'search') : '🔍';
    nav.insertAdjacentHTML('afterbegin', `
      <div class="sfind-box" role="search">
        <span class="sfind-ic" aria-hidden="true">${ic}</span>
        <input type="search" class="sfind-input" id="settingsSearch" placeholder="Search settings"
               role="combobox" aria-autocomplete="list" aria-expanded="false"
               aria-label="Search settings" aria-controls="settingsResults" aria-keyshortcuts="Control+F /"
               autocomplete="off" spellcheck="false">
      </div>`);
    body.insertAdjacentHTML('afterend',
      '<div class="settings-body sfind-results" id="settingsResults" role="listbox" aria-label="Search results" hidden></div>');

    const input = $input();
    input.addEventListener('input', run);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        // An empty box lets Esc through, so Settings closes as it always has.
        if (!input.value) return;
        e.preventDefault();
        e.stopPropagation();
        clear();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!items().length) return;
        e.preventDefault();
        setActive(active + (e.key === 'ArrowDown' ? 1 : -1));
      } else if (e.key === 'Enter') {
        const pick = items()[active];
        if (!pick) return;
        e.preventDefault();
        if (pick.dataset.sfindAll != null) showAllShortcuts(pick.dataset.sfindAll);
        else go(pick.dataset.sfindGo);
      }
    });
    $results().addEventListener('click', (e) => {
      const item = e.target.closest('[data-sfind-go]');
      if (item) { go(item.dataset.sfindGo); return; }
      const all = e.target.closest('[data-sfind-all]');
      if (all) showAllShortcuts(all.dataset.sfindAll);
    });
    $results().addEventListener('mousemove', (e) => {
      const item = e.target.closest('.sfind-item');
      if (item) { const i = items().indexOf(item); if (i !== active) setActive(i); }
    });
    // Picking a page from the menu leaves the search.
    nav.addEventListener('click', (e) => { if (e.target.closest('.settings-nav-item')) clear(); });
  }

  /* Ctrl+F (Cmd+F) or / while Settings is open: the search box. Capture on
     window, after shortcuts.js (which loads first and owns every key while
     the ? window is open), so nothing behind Settings hears these. Ctrl+F
     with Settings closed is the browser's find, as before. */
  window.addEventListener('keydown', (e) => {
    if (!(typeof window.vaultSettingsIsOpen === 'function' && window.vaultSettingsIsOpen())) return;
    const input = $input();
    if (!input || e.altKey || e.isComposing) return;
    const ctrlF = (e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'f' || e.key === 'F');
    const typing = typeof shortcutsIsTyping === 'function'
      ? shortcutsIsTyping(e.target) : /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '');
    const slash = e.key === '/' && !e.ctrlKey && !e.metaKey && !typing;
    if (!ctrlF && !slash) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    input.focus();
    input.select();
  }, true);

  window.vaultSettingsSearchMount = mount;
  window.vaultSettingsSearchReset = clear;
  // Go to a setting from outside the search box ("Tab settings…" in the
  // header's tab menu): 'page|anchor', scrolled to and flashed.
  window.vaultSettingsGo = go;
  // Settings may already be built (this script loads after settings.js).
  mount();
})();
