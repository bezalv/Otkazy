import { isTrustedNeutralReaction, isTrustedUnattributedReaction } from '../analysis/chat-role-trust.mjs';

// Создано bench/build-restore-rules.mjs из prototype/lib/pipeline-gate.js.
// Полнота данных: отметки по источникам и решение, можно ли выносить вердикт.
//
// Пункты 1 и 2 шага Б (документ otkazy-reshennoe-v-spin.md, п. 1). Что было:
// ошибка загрузки сессии чата, файла или голосового попадала только во внутренний список
// _warnings, который никуда не уходил — ни в анализ, ни в базу. Звонок, который не
// распознался, становился «звонком без транскрипта». Судья выносил вердикт по неполному
// материалу, и могло получиться «клиент не отвечал → неправомерен, менеджер бросил»
// с уведомлением РОПам. За 60 дней таких разборов 20 из 556, из них 3 с «неправомерен».
//
// Главное правило (решение Сани 01.10): блокирует ТОЛЬКО технический сбой — то, что помечено
// retryable. Пустой результат распознавания без ошибки — это тишина в записи, а не сбой;
// такой звонок вердикт не блокирует. Иначе каждая тихая запись стопорила бы разбор.
//
// Источник правок — этот файл. Моки: tests/pipeline-gate/run.js

// Источники данных из API Битрикса, которые читает «Обработать 1 сделку». Ключ → как писать
// в pipeline_error. Скриншотов тут нет: их метаданные приходят внутри комментариев, а сбой
// распознавания скриншота — это вторая ось, recognition.screenshots.
var PG_SOURCES = {
  calls: 'звонки',
  openlines: 'открытые линии',
  comments: 'комментарии',
  tasks: 'задачи'
};

// Голосовые этих форматов SpeechKit v2 не поддерживает. Это известное ограничение, а не сбой:
// такое голосовое остаётся в журнале текстом «[голосовое сообщение, не распознано]».
var PG_VOICE_UNSUPPORTED = ['m4a', 'wav'];

// Сколько попыток даём сделке, прежде чем перестать её держать.
var PG_MAX_ATTEMPTS = 3;

// Длина записи, выше которой пустой результат распознавания уже нельзя списать на тишину.
// Короткий звонок (сброс, недозвон) законно даёт пустой транскрипт. А в разговоре длиннее
// этого порога речь есть наверняка, и пустота означает, что расшифровать её не удалось.
// Повод: сделка 124041, входящий на 863 секунды. Стерео-проход вернул пусто, моно отбился
// по числу каналов, ошибка считалась неповторяемой — и судья вынес «неправомерен, менеджер
// бросил», хотя клиент именно в этом звонке сказал, что договор с конкурентом уже подписан.
// Перепрогон распознал запись (11 974 символа) и вердикт сменился на «правомерен».
var PG_SILENCE_MAX_SEC = 30;

// Отказ SpeechKit из-за числа каналов: «Audio has 2 channels, but 1 requested in specification».
// Тот же текст проверяет sttChannelsMismatch в prototype/lib/stt-reliability.js — списки
// держим одинаковыми, правим в обоих местах.
function pgChannelsMismatch(message) {
  var m = String(message || '');
  return /channels?/i.test(m) && /requested/i.test(m);
}

// Длительность звонка так же, как её считают сборщик фактов и b4.5: поля duration_seconds
// у событий нет, есть duration_start и duration_end.
function pgCallDuration(comm) {
  var c = comm || {};
  if (c.duration_seconds && c.duration_seconds > 0) return Number(c.duration_seconds);
  if (c.duration_start && c.duration_end) {
    var s = new Date(c.duration_start).getTime();
    var e = new Date(c.duration_end).getTime();
    if (!isNaN(s) && !isNaN(e) && e > s) return Math.round((e - s) / 1000);
  }
  return 0;
}

function pgSourceLabel(key) {
  return PG_SOURCES[key] || String(key || '');
}

// Пустая карта отметок: все источники считаются непрочитанными, пока не отметят обратное.
function pgInitMarks() {
  var marks = {};
  for (var k in PG_SOURCES) if (Object.prototype.hasOwnProperty.call(PG_SOURCES, k)) {
    marks[k] = { complete: false, error: null, attempts: 0 };
  }
  return marks;
}

function pgMarkComplete(marks, key, attempts) {
  if (!marks[key]) marks[key] = { complete: false, error: null, attempts: 0 };
  marks[key].complete = true;
  marks[key].error = null;
  marks[key].attempts = Number(attempts) || 1;
  return marks;
}

function pgMarkFailed(marks, key, error, attempts) {
  if (!marks[key]) marks[key] = { complete: false, error: null, attempts: 0 };
  marks[key].complete = false;
  marks[key].error = String(error && (error.message || error) || 'неизвестная ошибка');
  marks[key].attempts = Number(attempts) || PG_MAX_ATTEMPTS;
  return marks;
}

// Причина приходит из текста ошибки API и уходит дальше в базу (pipeline_error) и в
// суточную сводку Сане. В таком тексте может оказаться секрет: у вебхука Битрикса токен
// стоит прямо в пути (/rest/65/<токен>/), ключ SpeechKit — в заголовке, ответ Polza может
// прийти телом целиком. Поэтому причину чистим, а не подставляем как есть.
function pgSafeReason(text) {
  var s = String(text || '');
  // Вебхук Битрикса: токен стоит в пути и в двух формах — /rest/<id>/<токен>/ и /rest/<токен>/.
  s = s.replace(/\/rest\/[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)?/g, '/rest/**');
  // Логин с паролем в адресе подключения.
  s = s.replace(/\/\/[^/@\s]+:[^/@\s]+@/g, '//***@');
  // Ключи в заголовках.
  s = s.replace(/\b(Api-Key|Bearer|apikey)\b[:=\s]+\S+/gi, '$1 ***');
  // Строка запроса целиком: в причине сбоя от неё пользы нет, а секреты в ней бывают
  // и короткие — по длине их не поймать.
  s = s.replace(/\?[^\s]*/g, '?***');
  // Известные формы ключей, которые короче порога длины или содержат точки.
  s = s.replace(/\beyJ[A-Za-z0-9._-]+/g, '***');
  s = s.replace(/\b(AQVN|sb_publishable_|sb_secret_|y0_|t1\.)[A-Za-z0-9._-]+/g, '***');
  // Любая сплошная строка от 32 знаков — почти всегда ключ, подпись или сессия.
  s = s.replace(/[A-Za-z0-9_-]{32,}/g, '***');
  return s.replace(/\s+/g, ' ').trim();
}

// Какие источники так и не прочитались. Источник, которого в карте нет вовсе, считается
// непрочитанным: молчание не доказательство полноты.
function pgIncompleteSources(marks) {
  var out = [];
  var m = marks || {};
  for (var k in PG_SOURCES) {
    if (!Object.prototype.hasOwnProperty.call(PG_SOURCES, k)) continue;
    if (!m[k] || m[k].complete !== true) out.push(k);
  }
  return out;
}

// Формат голосового, который заведомо не распознается.
function pgVoiceUnsupported(fileName) {
  var ext = String(fileName || '').split('.').pop().toLowerCase();
  return PG_VOICE_UNSUPPORTED.indexOf(ext) !== -1;
}

// Технический сбой распознавания отмечается retryable или technical_failure.
// Не сбой: неподдерживаемый формат, отсутствие записи, пустой результат без ошибки,
// моно-запись после моно-прохода (у неё есть текст и свой режим).
function pgIsRecognitionFailure(item) {
  var it = item || {};
  if (it.unsupported === true) return false;
  // Новый автономный обработчик отдельно отмечает неповторяемые технические ошибки,
  // не меняя retryable, которое описывает возможность автоматического повтора.
  if (it.technical_failure === true) return true;
  if (pgVoiceUnsupported(it.file_name)) return false;
  if (it.retryable === true) return true;

  // Отказ по числу каналов на записи длиннее PG_SILENCE_MAX_SEC: подворкфлоу помечает его
  // неповторяемым (файл какой есть, такой и останется), и для короткого звонка это верно.
  // Но в разговоре на несколько минут речь была — значит мы её потеряли, и сделку надо
  // держать до повтора, а не выносить вердикт по неполному материалу.
  if (pgChannelsMismatch(it.error) && Number(it.duration_sec) > PG_SILENCE_MAX_SEC) return true;

  return false;
}

// Собирает блокирующие сбои распознавания из трёх мест конвейера.
function pgRecognitionFailures(recognition) {
  var r = recognition || {};
  var out = [];
  var kinds = [
    { list: r.calls, kind: 'звонок' },
    { list: r.voices, kind: 'голосовое' },
    { list: r.screenshots, kind: 'скриншот' }
  ];
  for (var i = 0; i < kinds.length; i++) {
    var list = kinds[i].list || [];
    for (var j = 0; j < list.length; j++) {
      if (pgIsRecognitionFailure(list[j])) {
        out.push({
          kind: kinds[i].kind,
          id: list[j].activity_id || list[j].file_id || list[j].id || null,
          // Чистим здесь, а не на выходе: этот текст уходит и в pipeline_error, и в
          // gate_failures, который видно в данных выполнений n8n.
          error: pgSafeReason(list[j].error)
        });
      }
    }
  }
  return out;
}

// Что именно не получено и почему. Причина нужна в тексте ошибки, потому что по ней
// суточная сводка группирует зависшие сделки («4 — звонки не распознаны (timeout)»), а Саня
// по ней решает, что чинить. Раньше в pipeline_error был только список звонков, без причины.
var PG_REASON_MAX = 90;
function pgFailuresText(failures) {
  var list = failures || [];
  var what = list.map(function (f) { return f.kind + (f.id ? ' ' + f.id : ''); }).join(', ');
  var prichina = '';
  for (var i = 0; i < list.length; i++) {
    var e = String((list[i] && list[i].error) || '').trim();
    if (e) {
      var ec = pgSafeReason(e);
      prichina = ec.length > PG_REASON_MAX ? ec.slice(0, PG_REASON_MAX).replace(/\s+\S*$/, '') + '…' : ec;
      break;
    }
  }
  return what + (prichina ? ' — ' + prichina : '');
}



// Причина сбоя сбора — из отметки первого непрочитанного источника. Нужна там же, где
// и причина распознавания: по ней сводка группирует зависшие сделки.
function pgSourcesReason(marks, incomplete) {
  var m = marks || {};
  var list = incomplete || [];
  for (var i = 0; i < list.length; i++) {
    var e = String((m[list[i]] && m[list[i]].error) || '').trim();
    if (e && e !== 'неизвестная ошибка') {
      var ec2 = pgSafeReason(e);
      return ' — ' + (ec2.length > PG_REASON_MAX ? ec2.slice(0, PG_REASON_MAX).replace(/\s+\S*$/, '') + '…' : ec2);
    }
  }
  return '';
}

// Главное решение: пускать ли сделку к судье.
//
// state.sources     — карта отметок полноты
// state.recognition — { calls: [], voices: [], screenshots: [] } с полями retryable/error
// state.communications — нормализованные сообщения, в том числе с флагом
// ненадёжного автора Wazzup, выставленным сборщиком конкретной коммуникации.
//
// 19.10.2026 (решение Сани): разбора при неполных данных больше нет вовсе. Раньше третья
// попытка (last_attempt) снимала блокировку по распознаванию, и сделка разбиралась на том,
// что успели собрать. При аварии 16–17.10 это дало 12 разборов на неполных данных, и у двух
// менеджеров вышло ложное «неправомерен». Теперь неполные данные — сбой процесса, а не повод
// для вердикта: сделка висит в списке зависших, сигналит в суточной сводке и поднимается
// руками воркфлоу «Отказ: Прогон зависших».
//
// Поэтому у обеих веток блокировки final = true: ждать больше нечего, нужно починить причину.
// Только строгий ручной эксперимент может пропустить уже проверенную в контексте
// короткую реплику. Маркер — оценка модели, НЕ доказательство стороны.
function pgAllowedNonmaterialUnknown(item, enabled) {
  if (enabled !== true || !item || item.type !== 'chat'
      || (item._wazzup_author_ambiguous !== true && item._wappi_author_ambiguous !== true) || item._chat_connector_unknown === true
      || (item._unknown_role_nonmaterial !== 'semantic_inference' && !isTrustedUnattributedReaction(item)) || !isTrustedNeutralReaction(item)
      || item.role !== 'unknown' || item.direction !== 'unknown') return false;
  if (item._has_audio === true || item._has_files === true || item._has_audio_transcript === true
      || item.transcript != null || item.attachments != null || item.files != null || item.file_id != null) return false;
  var connector = String(item.connector_id || '');
  if (!(item._wazzup_author_ambiguous === true && /^(?:wz_|.*wazzup)/i.test(connector))
      && !(item._wappi_author_ambiguous === true && item.connector_family === 'wappi' && connector && connector !== 'unknown')) return false;
  var text = typeof item.text === 'string' ? item.text.trim() : '';
  return isTrustedUnattributedReaction(item) || /^(?:👍\uFE0F?|спасибо[!.…]*)$/iu.test(text);
}

function pgDecide(state) {
  var s = state || {};
  var incomplete = pgIncompleteSources(s.sources);
  if (incomplete.length) {
    var labels = incomplete.map(pgSourceLabel).join(', ');
    return {
      block: true,
      kind: 'collect',
      pipeline_error: 'сбор неполный: ' + labels + pgSourcesReason(s.sources, incomplete),
      sources: incomplete,
      final: true
    };
  }

  // В некоторых чатах Wazzup один senderid используется клиентом и менеджером.
  // Содержимое сообщения есть, но установить его автора нельзя: подмена роли
  // сделала бы вердикт и его доказательства недостоверными. Повтор имеет смысл
  // после исправления источника/разбора оператором, а не как автоматический verdict.
  var communications = Array.isArray(s.communications) ? s.communications : [];
  var ambiguous = communications.filter(function (item) {
    return item && (item._wazzup_author_ambiguous === true || item._wappi_author_ambiguous === true)
      && !pgAllowedNonmaterialUnknown(item, s.allowNonmaterialUnknown);
  });
  if (ambiguous.length) {
    return {
      block: true,
      kind: 'author_ambiguous',
      pipeline_error: 'не определён автор сообщения чата: требуется проверка источника (' + ambiguous.length + ')',
      final: true
    };
  }

  var unknownConnector = communications.filter(function (item) {
    return item && item._chat_connector_unknown === true;
  });
  if (unknownConnector.length) {
    return {
      block: true,
      kind: 'chat_connector_unknown',
      pipeline_error: 'не определён коннектор и автор сообщения чата: требуется проверка источника (' + unknownConnector.length + ')',
      final: true
    };
  }

  var failures = pgRecognitionFailures(s.recognition);
  if (failures.length) {
    return {
      block: true,
      kind: 'recognition',
      pipeline_error: 'технический сбой распознавания: ' + pgFailuresText(failures),
      failures: failures,
      final: true
    };
  }

  return {
    block: false,
    kind: 'ok',
    failures: []
  };
}

// Текст факта для звонка, у которого запись есть, а текста нет.
// Раньше такой звонок давал «Звонок outgoing, N сек, без транскрипта» — судья читал это
// как отсутствие разговора. Теперь прямо сказано, что содержание неизвестно.
function pgUnrecognizedCallFact(direction, durationSec, hasRecording) {
  var dir = direction || '?';
  var dur = Number(durationSec) || 0;
  if (!hasRecording) {
    return 'Звонок ' + dir + ', ' + dur + ' сек, записи нет';
  }
  return 'Звонок ' + dir + ', ' + dur
    + ' сек: запись есть, но не распознана — содержание неизвестно';
}

export { pgDecide, pgInitMarks, pgMarkComplete, pgMarkFailed, pgSafeReason, pgUnrecognizedCallFact };
