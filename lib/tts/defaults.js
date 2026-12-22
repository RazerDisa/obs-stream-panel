'use strict';

// Настройки по умолчанию. Всё, что меняется в панели, сохраняется в data/settings.json
// и накладывается поверх этих значений.
function alert(enabled, text, extra = {}) {
  return { enabled, text, speak: true, media: '', sound: '', volume: 80, duration: 8, ...extra };
}

function v(id, aliases, engine, voice, rate = 0, pitch = 0, effect = 'none') {
  return { id, aliases, engine, voice, rate, pitch, effect, enabled: true };
}

module.exports = {
  // --- Подключение к Twitch ---
  channel: '',            // канал, чат которого слушаем (без #)
  botUsername: '',        // необязательно: логин бота для ответов в чат
  botToken: '',           // необязательно: OAuth-токен бота (oauth:xxxx)
  replyInChat: false,     // отвечать в чат на команды (нужен токен)

  // --- Общее ---
  enabled: true,          // принимать новые сообщения на озвучку
  paused: false,          // пауза воспроизведения (очередь копится)
  volume: 80,             // громкость 0..100
  rate: 0,                // скорость речи, % (-50..+100)
  pitch: 0,               // высота голоса, Гц (-50..+50)
  defaultVoice: 'дмитрий',

  // --- Триггеры ---
  prefix: '!!!',          // сообщение "!!! текст" будет озвучено
  prefixEnabled: true,
  rewardId: '',           // ID награды за баллы канала (озвучивать всё сообщение)
  minBits: 0,             // озвучивать сообщения с битсами от N (0 = выкл)

  // --- Доступ ---
  accessLevel: 'everyone', // everyone | followers | subscribers | vip | moderators
  followMinutes: 0,       // для уровня «фолловеры»: сколько минут нужно фолловить канал (0 — сразу)
  paidBypassAccess: true,  // награды/битсы озвучиваются независимо от уровня доступа

  // --- Ограничения ---
  maxLength: 200,         // максимальная длина текста (символов)
  maxQueue: 20,           // максимальная длина очереди
  userCooldown: 30,       // кулдаун на зрителя, сек
  globalCooldown: 0,      // пауза между любыми сообщениями, сек
  modsBypassCooldown: true,
  delaySeconds: 0,        // задержка перед озвучкой (модеры успеют удалить сообщение)
  maxDuration: 30,        // максимальная длительность одного сообщения, сек
  syncModeration: true,   // удалённые модераторами сообщения и баны убираются из очереди
  // не перебивать стримера: озвучка ждёт паузы в речи (уровень микрофона из OBS)
  waitSilence: true,
  silenceSeconds: 2,      // сколько секунд стример должен молчать
  silenceMic: '',         // источник микрофона в OBS; пусто — найти по названию («Mic», «Микрофон»…)
  silenceDb: -40,         // громче этого уровня — стример говорит, дБ

  // --- Чтение ---
  readUsername: false,   // читать ник зрителя перед сообщением (по умолчанию выключено)
  usernameTemplate: '{user} говорит: {text}',
  chime: false,           // короткий звук перед сообщением (по умолчанию выключен)
  // Голоса Microsoft Azure Speech (официально, по ключу; бесплатно 500 000 символов в месяц)
  edgeFallback: 'auto',   // если Edge не ответил: auto — Azure (если есть ключ), иначе Google; google; azure; none — голос браузера
  azureKey: '',
  azureRegion: 'westeurope',
  showSubtitles: false,   // показывать текст сообщения на экране стрима (по умолчанию выключено)
  subtitlesOffV153: true, // служебное: субтитры однократно выключены при обновлении до 1.5.4
  nickOffV157: true,      // служебное: чтение ника однократно выключено при обновлении до 1.5.7
  chimeOffV163: true,     // служебное: звук перед сообщением однократно выключен при обновлении до 1.6.3

  // --- Уведомления: фолловы, подписки, подарки, рейды ---
  // Текст показывается на стриме и (если speak) озвучивается. Переменные:
  // {user} — ник (в рейде — канал-рейдер), {tier} — 1/2/3/Prime, {tierName} — «первого уровня»/«Prime»,
  // {months}/{monthsText} — срок подписки («7» / «7 месяцев»), {streak} — месяцев подряд,
  // {recipient} — кому подарили, {count}/{countText} — сколько подписок подарено («5» / «5 подписок»),
  // {viewers}/{viewersText} — зрителей в рейде («42» / «42 зрителя»), {message} — сообщение к переподписке.
  // media — видео (со звуком) или картинка/гиф из библиотеки, sound — отдельный звук, volume — их громкость,
  // duration — сколько секунд показывать картинку (видео показывается до конца).
  alerts: {
    follow:         alert(false, '{user} теперь фолловер! Спасибо!'),
    sub:            alert(true, '{user} оформил подписку {tierName}! Спасибо!'),
    resub:          alert(true, '{user} подписан уже {monthsText}! Подписка {tierName}. {message}', { readMessage: true }),
    subgift:        alert(true, '{user} дарит подписку {tierName} зрителю {recipient}!'),
    submysterygift: alert(true, '{user} дарит {countText} {tierName} чату! Вот это щедрость!'),
    raid:           alert(true, 'Рейд с канала {user}! К нам пришли {viewersText}! Добро пожаловать!',
      { minViewers: 1, bigViewers: 0, bigMedia: '', bigSound: '' }),
    // битсы приходят через вход в Twitch в панели; {amount}/{bitsText} — сколько битс, {message} — сообщение
    cheer:          alert(true, '{user} отправляет {bitsText}! {message}', { minBits: 1, readMessage: true }),
  },
  alertVoice: '',             // голос для уведомлений (пусто = голос по умолчанию)
  alertsFirst: true,          // уведомления встают в начало очереди
  alertChime: true,           // фанфара, если у уведомления нет своего звука или видео
  alertPosition: 'center',    // где показывать уведомление: top | center | bottom
  alertSpeakMode: 'after',    // озвучка текста: after — после видео/звука, together — одновременно

  // --- Награды за баллы канала (вкладка «Награды») ---
  // Срабатывают при активации награды: показывают видео/картинку, играют звук, озвучивают текст.
  // Переменные текста: {user}, {reward} — название награды, {input} — текст зрителя, {cost} — цена.
  rewards: [],

  // --- Вход через Twitch (нужен для фолловов и наград без текста) ---
  twitchClientId: '',         // Client ID приложения с dev.twitch.tv
  twitchAuth: {},             // токен и данные входа (секрет — в панель не отдаётся)

  // --- Доступ к панели с телефона по локальной сети ---
  remoteAccess: false,        // открыть панель для других устройств в сети (только с паролем)
  remotePassword: {},         // { salt, hash } — сам пароль не хранится
  remoteSessions: [],         // вошедшие устройства: хэш токена и срок

  // --- Фильтры ---
  removeLinks: true,
  linkReplacement: 'ссылка',
  removeEmotes: true,
  maxRepeatChars: 3,      // "ааааааа" -> "ааа"
  maxRepeatWords: 3,      // "лол лол лол лол лол" -> "лол лол лол"
  bannedWords: [],        // запрещённые слова/фрагменты
  bannedWordsAction: 'replace', // replace | block
  bannedWordReplacement: 'пи-ип',
  bannedUsers: ['nightbot', 'streamelements', 'moobot', 'fossabot', 'wizebot', 'streamlabs'],

  // --- Голоса для зрителей ---
  allowViewerVoice: true,       // зрители могут выбирать голос
  allowInlineVoice: true,       // "!!! [бурундук] текст" — голос на одно сообщение
  voiceCommand: '!голос',
  voicesCommand: '!голоса',
  modCommand: '!tts',

  // engine: edge    — нейронные голоса Microsoft Edge (генерируются на сервере, бесплатно)
  //         google  — голос Google Переводчика; в поле voice — код языка (ru, uk, en…)
  //         browser — голоса браузера/Windows (Web Speech API), работает без интернета
  // rate/pitch у голоса добавляются к общим настройкам — так делаются «приколы».
  // voiceEn — голос для английских слов (пусто = подобрать автоматически)
  // effect — звуковой эффект в плеере: none, echo, cave, radio, phone, robot, underwater, megaphone.
  // «Мультиязычные» голоса читают русский текст с лёгким акцентом.
  voices: [
    // --- русские ---
    v('дмитрий',   ['dmitry', 'дима'],        'edge', 'ru-RU-DmitryNeural'),
    v('светлана',  ['svetlana', 'света'],     'edge', 'ru-RU-SvetlanaNeural'),
    v('гугл',      ['google', 'гугла'],       'google', 'ru'),
    v('робот',     ['robot', 'браузер'],      'browser', ''),
    // --- мультиязычные (говорят по-русски с акцентом) ---
    v('эндрю',     ['andrew'],                'edge', 'en-US-AndrewMultilingualNeural'),
    v('эмма',      ['emma'],                  'edge', 'en-US-EmmaMultilingualNeural'),
    v('брайан',    ['brian'],                 'edge', 'en-US-BrianMultilingualNeural'),
    v('ава',       ['ava'],                   'edge', 'en-US-AvaMultilingualNeural'),
    v('уильям',    ['william'],               'edge', 'en-AU-WilliamMultilingualNeural'),
    v('флориан',   ['florian', 'немец'],      'edge', 'de-DE-FlorianMultilingualNeural'),
    v('серафина',  ['seraphina', 'немка'],    'edge', 'de-DE-SeraphinaMultilingualNeural'),
    v('реми',      ['remy', 'француз'],       'edge', 'fr-FR-RemyMultilingualNeural'),
    v('вивьен',    ['vivienne', 'француженка'], 'edge', 'fr-FR-VivienneMultilingualNeural'),
    v('джузеппе',  ['giuseppe', 'итальянец'], 'edge', 'it-IT-GiuseppeMultilingualNeural'),
    v('хёнсу',     ['хенсу', 'hyunsu', 'кореец'], 'edge', 'ko-KR-HyunsuMultilingualNeural'),
    v('талита',    ['thalita', 'бразильянка'], 'edge', 'pt-BR-ThalitaMultilingualNeural'),
    // --- украинские и казахские ---
    v('остап',     ['ostap'],                 'edge', 'uk-UA-OstapNeural'),
    v('поліна',    ['полина', 'polina'],      'edge', 'uk-UA-PolinaNeural'),
    v('даулет',    ['daulet'],                'edge', 'kk-KZ-DauletNeural'),
    v('айгуль',    ['aigul'],                 'edge', 'kk-KZ-AigulNeural'),
    // --- приколы: скорость/высота/эффекты ---
    v('бурундук',  ['chipmunk'],              'edge', 'ru-RU-SvetlanaNeural', 35, 50),
    v('гелий',     ['helium', 'шарик'],       'edge', 'ru-RU-DmitryNeural', 15, 45),
    v('демон',     ['demon'],                 'edge', 'ru-RU-DmitryNeural', -20, -50, 'cave'),
    v('великан',   ['giant'],                 'edge', 'ru-RU-DmitryNeural', -15, -35, 'echo'),
    v('улитка',    ['slow'],                  'edge', 'ru-RU-DmitryNeural', -45),
    v('торопыга',  ['fast', 'быстрый'],       'edge', 'ru-RU-SvetlanaNeural', 90),
    v('киборг',    ['cyborg'],                'edge', 'ru-RU-DmitryNeural', 0, -10, 'robot'),
    v('рация',     ['radio', 'диспетчер'],    'edge', 'ru-RU-DmitryNeural', 10, 0, 'radio'),
    v('оператор',  ['phone', 'телефон'],      'edge', 'ru-RU-SvetlanaNeural', 0, 0, 'phone'),
    v('призрак',   ['ghost'],                 'edge', 'ru-RU-SvetlanaNeural', -25, -10, 'cave'),
    v('водолаз',   ['diver'],                 'edge', 'ru-RU-DmitryNeural', -10, 0, 'underwater'),
    v('митинг',    ['megaphone', 'рупор'],    'edge', 'ru-RU-DmitryNeural', 5, 0, 'megaphone'),
  ],

  allowEffects: true,
  // Распознавать язык: русские куски читаются русским голосом, английские — английским.
  // Мультиязычные голоса читают оба языка сами; остальным напарник подбирается по полу
  // (Дмитрий → en-US-GuyNeural, Светлана → en-US-JennyNeural) или задаётся в поле voiceEn.
  detectLanguage: true,     // зрители могут добавить эффект к голосу: «!голос дмитрий+эхо»

  // Голоса зрителей: { login: voiceId } — выбранные командой или назначенные стримером
  userVoices: {},
  // Зрители, чей голос закреплён стримером: сменить его командой !голос они не могут
  lockedUsers: [],
};
